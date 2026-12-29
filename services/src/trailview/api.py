"""HTTP API (payload v2) Lambda behind a Cognito JWT authorizer.

Routes (all under /api, all require a valid token):
  GET /api/me
  GET /api/users
  GET /api/accounts
  GET /api/users/{user}/events?from&to&account&category&action&readOnly&q&cursor&limit
      readOnly=false hides browsing (action "read"); each event carries an "action" field.
  GET /api/events/detail?rawKey&eventId
"""

from __future__ import annotations

import base64
import binascii
import gzip
import json
import logging
import os
import re
from decimal import Decimal
from typing import Any
from urllib.parse import unquote

import boto3
from boto3.dynamodb.conditions import Key

from . import keys
from .normalize import is_log_key

log = logging.getLogger()
log.setLevel(os.environ.get("LOG_LEVEL", "INFO"))

MAX_LIMIT = 200
DEFAULT_LIMIT = 100
MAX_SCAN = 3000
DATE = re.compile(r"^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2})?Z?)?$")
EVENT_ID = re.compile(r"^[A-Za-z0-9-]{8,64}$")
CURSOR_SK = re.compile(r"^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z#[A-Za-z0-9-]{8,64}$")
USER = re.compile(r"^[^\x00-\x1f#]{1,256}$")
CATEGORIES = {"signin", "write", "read", "data", "error"}
ACTIONS = {"signin", "read", "create", "change", "delete"}
HEADERS = {
    "content-type": "application/json",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
}

_state: dict[str, Any] = {}


class HttpError(Exception):
    def __init__(self, status: int, message: str) -> None:
        super().__init__(message)
        self.status = status


def _deps() -> dict[str, Any]:
    if not _state:
        _state["table"] = boto3.resource("dynamodb").Table(os.environ["TABLE_NAME"])
        _state["s3"] = boto3.client("s3")
    return _state


def _json_default(o: Any) -> Any:
    if isinstance(o, Decimal):
        return int(o) if o == o.to_integral_value() else float(o)
    if isinstance(o, set):
        return sorted(o)
    raise TypeError(type(o).__name__)


def _resp(status: int, body: Any) -> dict[str, Any]:
    return {"statusCode": status, "headers": HEADERS, "body": json.dumps(body, default=_json_default)}


def _claims(event: dict[str, Any]) -> dict[str, Any]:
    return ((event.get("requestContext") or {}).get("authorizer") or {}).get("jwt", {}).get("claims") or {}


def authorize(event: dict[str, Any]) -> dict[str, Any]:
    """Defense in depth on top of the JWT authorizer: optional admin-group check."""
    claims = _claims(event)
    if not claims.get("sub"):
        raise HttpError(401, "unauthorized")
    group = os.environ.get("ADMIN_GROUP_ID")
    if group and group not in str(claims.get("custom:groups", "")):
        raise HttpError(403, "forbidden")
    return claims


def _encode_cursor(sk: str) -> str:
    return base64.urlsafe_b64encode(json.dumps({"sk": sk}).encode()).decode().rstrip("=")


def _decode_cursor(cursor: str) -> str:
    try:
        sk = json.loads(base64.urlsafe_b64decode(cursor + "=" * (-len(cursor) % 4)))["sk"]
    except (ValueError, KeyError, TypeError, binascii.Error) as exc:
        raise HttpError(400, "invalid cursor") from exc
    if not isinstance(sk, str) or not CURSOR_SK.match(sk):
        raise HttpError(400, "invalid cursor")
    return sk


def _public(item: dict[str, Any]) -> dict[str, Any]:
    return {k: v for k, v in item.items() if k not in ("pk", "ttl")}


# Action kinds for the audit view, by the leading verb of eventName (e.g. "Delete" in DeleteSubnet).
# Calls CloudTrail marks as read-only, and lookups it marks as writes (ListOrganizationsFeatures,
# TestState), are "read": browsing that the UI hides by default.
READ_VERBS = {
    "Get", "List", "Describe", "Lookup", "Search", "Test", "Check", "Validate", "Preview",
    "Estimate", "Simulate", "Query", "Scan", "Select", "View", "Head", "Filter", "Poll", "Download",
}
DELETE_VERBS = {
    "Delete", "Remove", "Terminate", "Detach", "Disassociate", "Revoke", "Deregister", "Disable",
    "Destroy", "Purge", "Cancel", "Reject", "Unsubscribe", "Unassign", "Release", "Decline", "Leave",
}
CREATE_VERBS = {
    "Create", "Add", "Run", "Launch", "Attach", "Associate", "Register", "Enable", "Import",
    "Allocate", "Issue", "Copy", "Subscribe", "Authorize", "Assign", "Invite", "Provision",
    "Request", "Grant", "Publish", "Upload", "Clone",
}
_VERB = re.compile(r"^(?:Batch)?([A-Z][a-z]+)")


# Sign-in events that show who got into which account; other portal and sign-in calls are browsing.
KEY_SIGNINS = {"ConsoleLogin", "Federate", "GetRoleCredentials", "Authenticate", "UserAuthentication", "CreateToken"}
SIGNIN_SOURCES = {"signin.amazonaws.com", "sso.amazonaws.com", "portal.sso.amazonaws.com", "sso-oidc.amazonaws.com"}


def action_of(item: dict[str, Any]) -> str:
    """One of signin, read, create, change, delete."""
    name = str(item.get("eventName") or "")
    if item.get("eventSource") in SIGNIN_SOURCES or name == "AssumeRoleWithSAML":
        return "signin" if name in KEY_SIGNINS else "read"
    m = _VERB.match(name)
    verb = m.group(1) if m else ""
    if item.get("readOnly") is True or verb in READ_VERBS:
        return "read"
    if verb in DELETE_VERBS or "Deletion" in name:
        return "delete"
    if verb in CREATE_VERBS:
        return "create"
    return "change"


def list_users(table: Any) -> list[dict[str, Any]]:
    users, kwargs = [], {"KeyConditionExpression": Key("pk").eq(keys.USERS_PK)}
    while True:
        page = table.query(**kwargs)
        for it in page.get("Items", []):
            u = _public(it)
            u["user"] = u.pop("sk")
            users.append(u)
        if "LastEvaluatedKey" not in page:
            break
        kwargs["ExclusiveStartKey"] = page["LastEvaluatedKey"]
    users.sort(key=lambda u: u.get("lastSeen", ""), reverse=True)
    return users


def list_accounts(table: Any) -> dict[str, str]:
    item = table.get_item(Key={"pk": keys.META_PK, "sk": keys.ACCOUNTS_SK}).get("Item") or {}
    return item.get("accounts") or {}


def _matches(item: dict[str, Any], f: dict[str, Any]) -> bool:
    if f["accounts"] and not ({item.get("accountId"), item.get("targetAccountId")} & f["accounts"]):
        return False
    if f["categories"] and item.get("category") not in f["categories"]:
        return False
    action = action_of(item)
    if not f["read_only"] and action == "read":
        return False
    if f["actions"] and action not in f["actions"]:
        return False
    if f["q"]:
        hay = " ".join(
            str(item.get(k, ""))
            for k in ("eventName", "eventSource", "region", "accountId", "errorCode", "permissionSet", "sourceIp")
        )
        hay += " " + " ".join(item.get("resources") or [])
        if f["q"] not in hay.lower():
            return False
    return True


def user_events(table: Any, user: str, params: dict[str, str]) -> dict[str, Any]:
    if not USER.match(user):
        raise HttpError(400, "invalid user")
    frm, to = params.get("from"), params.get("to")
    for v in (frm, to):
        if v and not DATE.match(v):
            raise HttpError(400, "from/to must be ISO dates")
    try:
        limit = max(1, min(int(params.get("limit", DEFAULT_LIMIT)), MAX_LIMIT))
    except ValueError as exc:
        raise HttpError(400, "invalid limit") from exc
    cats = {c for c in (params.get("category") or "").split(",") if c}
    if cats - CATEGORIES:
        raise HttpError(400, "invalid category")
    actions = {a for a in (params.get("action") or "").split(",") if a}
    if actions - ACTIONS:
        raise HttpError(400, "invalid action")
    f = {
        "actions": actions,
        "accounts": {a for a in (params.get("account") or "").split(",") if a},
        "categories": cats,
        "read_only": params.get("readOnly", "true").lower() != "false",
        "q": (params.get("q") or "").strip().lower()[:100],
    }

    lo, hi = frm or "0000", (to + "~") if to else "9999~"
    cond = Key("pk").eq(keys.event_pk(user)) & Key("sk").between(lo, hi)
    kwargs: dict[str, Any] = {"KeyConditionExpression": cond, "ScanIndexForward": False, "Limit": 500}
    if params.get("cursor"):
        kwargs["ExclusiveStartKey"] = {"pk": keys.event_pk(user), "sk": _decode_cursor(params["cursor"])}

    out: list[dict[str, Any]] = []
    scanned, last_sk, exhausted = 0, None, False
    while len(out) < limit and scanned < MAX_SCAN:
        page = table.query(**kwargs)
        for it in page.get("Items", []):
            scanned += 1
            last_sk = it["sk"]
            if _matches(it, f):
                out.append({**_public(it), "action": action_of(it)})
                if len(out) >= limit:
                    break
        else:
            if "LastEvaluatedKey" not in page:
                exhausted = True
                break
            kwargs["ExclusiveStartKey"] = page["LastEvaluatedKey"]
            continue
        break
    cursor = None if exhausted or last_sk is None else _encode_cursor(last_sk)
    return {"events": out, "cursor": cursor, "scanned": scanned}


def event_detail(s3: Any, params: dict[str, str]) -> dict[str, Any]:
    raw_key, event_id = params.get("rawKey") or "", params.get("eventId") or ""
    prefix = os.environ["LOG_PREFIX"]
    if (
        not raw_key.startswith(prefix)
        or ".." in raw_key
        or "//" in raw_key
        or not is_log_key(raw_key)
        or not EVENT_ID.match(event_id)
    ):
        raise HttpError(400, "invalid rawKey or eventId")
    try:
        obj = s3.get_object(Bucket=os.environ["LOG_BUCKET"], Key=raw_key)
    except s3.exceptions.NoSuchKey as exc:
        raise HttpError(404, "log file not found") from exc
    body = obj["Body"].read()
    if body[:2] == b"\x1f\x8b":
        body = gzip.decompress(body)
    for rec in json.loads(body).get("Records", []):
        if rec.get("eventID") == event_id:
            return rec
    raise HttpError(404, "event not found")


def handler(event: dict[str, Any], _context: Any) -> dict[str, Any]:
    try:
        claims = authorize(event)
        deps = _deps()
        route = event.get("routeKey", "")
        params = event.get("queryStringParameters") or {}
        path = event.get("pathParameters") or {}
        if route == "GET /api/me":
            return _resp(200, {k: claims.get(k) for k in ("sub", "email", "name", "custom:groups") if claims.get(k)})
        if route == "GET /api/users":
            return _resp(200, {"users": list_users(deps["table"])})
        if route == "GET /api/accounts":
            return _resp(200, {"accounts": list_accounts(deps["table"])})
        if route == "GET /api/users/{user}/events":
            return _resp(200, user_events(deps["table"], unquote(path.get("user", "")), params))
        if route == "GET /api/events/detail":
            return _resp(200, {"event": event_detail(deps["s3"], params)})
        raise HttpError(404, "not found")
    except HttpError as e:
        return _resp(e.status, {"message": str(e)})
    except Exception:  # noqa: BLE001
        log.exception("unhandled error")
        return _resp(500, {"message": "internal error"})
