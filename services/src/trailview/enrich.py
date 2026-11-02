"""Resolve Identity Center user names, display names and account names.

Lookups go through TrailviewLookupRole (Organizations + Identity Store read access) when
configured, are cached in memory for ``ttl`` seconds and fail open: if a lookup fails the
record is stored unenriched and the next attempt is delayed by ``backoff`` seconds.
"""

from __future__ import annotations

import logging
import time
from collections.abc import Callable
from typing import Any

import boto3

from . import keys

log = logging.getLogger(__name__)

ClientFactory = Callable[[str, str], Any]


class Directory:
    def __init__(
        self,
        table: Any,
        *,
        lookup_role_arn: str | None,
        identity_store_id: str | None,
        identity_center_region: str | None,
        ttl: int = 6 * 3600,
        backoff: int = 300,
        client_factory: ClientFactory | None = None,
        clock: Callable[[], float] = time.time,
    ) -> None:
        self.table = table
        self.role_arn = lookup_role_arn or None
        self.store_id = identity_store_id or None
        self.ic_region = identity_center_region
        self.ttl = ttl
        self.backoff = backoff
        self.clock = clock
        self._factory = client_factory or self._assumed_client
        self._creds: dict[str, Any] | None = None
        self._creds_exp = 0.0
        self._accounts: dict[str, str] = {}
        self._accounts_at = 0.0
        self._users_by_id: dict[str, dict[str, Any] | None] = {}
        self._ids_by_name: dict[str, str | None] = {}
        self._users_at: dict[str, float] = {}
        self._aliases_written: set[str] = set()
        self._down_until = 0.0

    # -- plumbing ---------------------------------------------------------------------------

    @property
    def enabled(self) -> bool:
        return bool(self.role_arn)

    def _available(self) -> bool:
        return self.enabled and self.clock() >= self._down_until

    def _failed(self, what: str, exc: Exception) -> None:
        log.warning("lookup %s failed, continuing without enrichment: %s", what, exc)
        self._down_until = self.clock() + self.backoff

    def _assumed_client(self, service: str, region: str) -> Any:
        now = self.clock()
        if not self._creds or now > self._creds_exp - 300:
            resp = boto3.client("sts").assume_role(RoleArn=self.role_arn, RoleSessionName="trailview-ingest")
            self._creds = resp["Credentials"]
            self._creds_exp = self._creds["Expiration"].timestamp()
        c = self._creds
        return boto3.client(
            service,
            region_name=region,
            aws_access_key_id=c["AccessKeyId"],
            aws_secret_access_key=c["SecretAccessKey"],
            aws_session_token=c["SessionToken"],
        )

    # -- accounts ---------------------------------------------------------------------------

    def accounts(self) -> dict[str, str]:
        if self._accounts and self.clock() - self._accounts_at < self.ttl:
            return self._accounts
        if not self._available():
            return self._accounts
        try:
            org = self._factory("organizations", "us-east-1")
            found: dict[str, str] = {}
            for page in org.get_paginator("list_accounts").paginate():
                for a in page.get("Accounts", []):
                    found[a["Id"]] = a.get("Name") or a["Id"]
        except Exception as exc:  # noqa: BLE001 - fail open
            self._failed("accounts", exc)
            return self._accounts
        self._accounts, self._accounts_at = found, self.clock()
        try:
            self.table.put_item(
                Item={"pk": keys.META_PK, "sk": keys.ACCOUNTS_SK, "accounts": found, "updatedAt": int(self.clock())}
            )
        except Exception as exc:  # noqa: BLE001
            log.warning("could not persist account names: %s", exc)
        return found

    # -- users ------------------------------------------------------------------------------

    def _fresh(self, key: str) -> bool:
        return self.clock() - self._users_at.get(key, -1e18) < self.ttl

    def _describe(self, user_id: str) -> dict[str, Any] | None:
        if self._fresh(f"id:{user_id}"):
            return self._users_by_id.get(user_id)
        if not (self._available() and self.store_id):
            return None
        try:
            ids = self._factory("identitystore", self.ic_region)
            u = ids.describe_user(IdentityStoreId=self.store_id, UserId=user_id)
        except Exception as exc:  # noqa: BLE001
            if type(exc).__name__ == "ResourceNotFoundException" or "ResourceNotFound" in str(exc):
                profile = None
            else:
                self._failed("user", exc)
                return None
        else:
            emails = u.get("Emails") or []
            primary = next((e for e in emails if e.get("Primary")), emails[0] if emails else {})
            profile = {
                "userId": user_id,
                "username": u.get("UserName"),
                "displayName": u.get("DisplayName"),
                "email": primary.get("Value"),
            }
        self._users_by_id[user_id] = profile
        self._users_at[f"id:{user_id}"] = self.clock()
        return profile

    def _id_for_name(self, username: str) -> str | None:
        key = f"name:{keys.user_key(username)}"
        if self._fresh(key):
            return self._ids_by_name.get(key)
        if not (self._available() and self.store_id):
            return None
        try:
            ids = self._factory("identitystore", self.ic_region)
            resp = ids.get_user_id(
                IdentityStoreId=self.store_id,
                AlternateIdentifier={"UniqueAttribute": {"AttributePath": "userName", "AttributeValue": username}},
            )
            user_id = resp.get("UserId")
        except Exception as exc:  # noqa: BLE001
            if type(exc).__name__ == "ResourceNotFoundException" or "ResourceNotFound" in str(exc):
                user_id = None
            else:
                self._failed("user id", exc)
                return None
        self._ids_by_name[key] = user_id
        self._users_at[key] = self.clock()
        return user_id

    def username_for(self, user_id: str) -> str | None:
        """Map an Identity Center user ID to a user name (alias item, then Identity Store)."""
        cached = self._users_by_id.get(user_id)
        if cached and cached.get("username"):
            return cached["username"]
        try:
            item = self.table.get_item(Key={"pk": keys.alias_pk(user_id), "sk": keys.ALIAS_SK}).get("Item")
        except Exception as exc:  # noqa: BLE001
            log.warning("alias read failed: %s", exc)
            item = None
        if item and item.get("username"):
            self._users_by_id.setdefault(user_id, {"userId": user_id, "username": item["username"]})
            return item["username"]
        profile = self._describe(user_id)
        if profile and profile.get("username"):
            self.remember_alias(user_id, profile["username"])
            return profile["username"]
        return None

    def profile(self, username: str, user_id: str | None) -> dict[str, Any]:
        """Display name / email for the user index; empty dict when unknown."""
        uid = user_id or self._id_for_name(username)
        if not uid:
            return {}
        p = self._describe(uid) or {}
        return {k: v for k, v in p.items() if v and k in ("userId", "displayName", "email")} | {"userId": uid}

    def remember_alias(self, user_id: str, username: str) -> None:
        if not user_id or not username or user_id in self._aliases_written:
            return
        self._aliases_written.add(user_id)
        try:
            self.table.put_item(
                Item={
                    "pk": keys.alias_pk(user_id),
                    "sk": keys.ALIAS_SK,
                    "username": username,
                    "updatedAt": int(self.clock()),
                }
            )
        except Exception as exc:  # noqa: BLE001
            log.warning("alias write failed: %s", exc)
