"""SQS-triggered Lambda: read new CloudTrail log files and store user events.

Each SQS message body is an EventBridge "Object Created" event for the log bucket.
Failures are reported per message (ReportBatchItemFailures) so only failed files are retried.
Writes are idempotent: a redelivered file overwrites the same keys.
"""

from __future__ import annotations

import json
import logging
import os
import time
from collections import defaultdict
from typing import Any
from urllib.parse import unquote_plus

import boto3
from boto3.dynamodb.types import TypeSerializer

from . import keys
from .enrich import Directory
from .normalize import epoch, is_log_key, normalize_log

log = logging.getLogger()
log.setLevel(os.environ.get("LOG_LEVEL", "INFO"))

_ser = TypeSerializer()
_state: dict[str, Any] = {}


def _deps() -> dict[str, Any]:
    if not _state:
        ddb = boto3.resource("dynamodb")
        table = ddb.Table(os.environ["TABLE_NAME"])
        _state.update(
            s3=boto3.client("s3"),
            ddb=boto3.client("dynamodb"),
            table=table,
            directory=Directory(
                table,
                lookup_role_arn=os.environ.get("LOOKUP_ROLE_ARN"),
                identity_store_id=os.environ.get("IDENTITY_STORE_ID"),
                identity_center_region=os.environ.get("IDENTITY_CENTER_REGION"),
            ),
        )
    return _state


def parse_message(body: str) -> tuple[str, str] | None:
    """Return (bucket, key) from an EventBridge S3 event or a native S3 notification."""
    msg = json.loads(body)
    if "detail" in msg:
        d = msg["detail"]
        return d["bucket"]["name"], unquote_plus(d["object"]["key"])
    if msg.get("Records"):
        r = msg["Records"][0]["s3"]
        return r["bucket"]["name"], unquote_plus(r["object"]["key"])
    return None


def _batch_write(ddb: Any, table_name: str, items: list[dict[str, Any]]) -> None:
    requests = [{"PutRequest": {"Item": {k: _ser.serialize(v) for k, v in it.items()}}} for it in items]
    for i in range(0, len(requests), 25):
        pending = {table_name: requests[i : i + 25]}
        for attempt in range(8):
            resp = ddb.batch_write_item(RequestItems=pending)
            pending = resp.get("UnprocessedItems") or {}
            if not pending:
                break
            time.sleep(min(2**attempt * 0.05, 2))
        else:
            raise RuntimeError(f"{len(pending.get(table_name, []))} items unprocessed after retries")


def _update_user(table: Any, user: str, summary: dict[str, Any], profile: dict[str, Any], retention: int) -> None:
    """Upsert the USERS index item. lastSeen only moves forward; counts and accounts accumulate."""
    adds_names = {"#c": "eventCount", "#fs": "firstSeen"}
    adds_values: dict[str, Any] = {":c": summary["count"], ":fs": summary["first"]}
    adds = ["#c :c"]
    if summary["accounts"]:
        adds_names["#a"] = "accounts"
        adds_values[":a"] = set(summary["accounts"])
        adds.append("#a :a")
    add_expr = f" ADD {', '.join(adds)}"

    names = {**adds_names, "#ls": "lastSeen", "#t": "ttl", "#u": "username"}
    values = {
        **adds_values,
        ":ls": summary["last"],
        ":t": epoch(summary["last"]) + retention * 86400,
        ":u": summary["username"],
    }
    sets = ["#ls = :ls", "#fs = if_not_exists(#fs, :fs)", "#t = :t", "#u = :u"]
    for attr in ("userId", "displayName", "email"):
        if profile.get(attr):
            names[f"#{attr}"] = attr
            values[f":{attr}"] = profile[attr]
            sets.append(f"#{attr} = :{attr}")
    key = {"pk": keys.USERS_PK, "sk": user}
    try:
        table.update_item(
            Key=key,
            UpdateExpression=f"SET {', '.join(sets)}{add_expr}",
            ConditionExpression="attribute_not_exists(#ls) OR #ls <= :ls",
            ExpressionAttributeNames=names,
            ExpressionAttributeValues=values,
        )
    except table.meta.client.exceptions.ConditionalCheckFailedException:
        # Older file arriving late: keep the newer lastSeen, still count the events.
        table.update_item(
            Key=key,
            UpdateExpression=f"SET #fs = if_not_exists(#fs, :fs){add_expr}",
            ExpressionAttributeNames=adds_names,
            ExpressionAttributeValues=adds_values,
        )


def process_object(bucket: str, key: str, deps: dict[str, Any] | None = None) -> int:
    deps = deps or _deps()
    retention = int(os.environ.get("RETENTION_DAYS", "90"))
    prefix = os.environ.get("LOG_PREFIX", "")
    if bucket != os.environ["LOG_BUCKET"] or not key.startswith(prefix) or not is_log_key(key):
        log.info("skip %s/%s", bucket, key)
        return 0

    body = deps["s3"].get_object(Bucket=bucket, Key=key)["Body"].read()
    directory: Directory = deps["directory"]
    if directory.enabled:
        directory.accounts()  # refresh/persist account names on the 6h cadence

    items: dict[tuple[str, str], dict[str, Any]] = {}
    summaries: dict[str, dict[str, Any]] = defaultdict(
        lambda: {"count": 0, "accounts": set(), "first": None, "last": None, "userId": None}
    )
    include_iam = os.environ.get("TRACK_IAM_USERS", "true").lower() != "false"
    records = list(normalize_log(body, raw_key=key, retention_days=retention, include_iam=include_iam))
    # First pass: learn user ID -> name from records that carry both (assumed-role events),
    # so portal/sign-in events that only carry the ID resolve without a lookup.
    names: dict[str, str] = {}
    for rec in records:
        if rec.get("userId") and rec.get("username"):
            names.setdefault(rec["userId"], rec["username"])
    for user_id, username in names.items():
        directory.remember_alias(user_id, username)

    for rec in records:
        username, user_id = rec.get("username"), rec.get("userId")
        if user_id and not username:
            username = names.get(user_id) or directory.username_for(user_id)
            if username:
                rec["username"] = username
        user = keys.user_key(username) if username else f"id:{user_id}"
        pk, sk = keys.event_pk(user), keys.event_sk(rec["eventTime"], rec["eventId"])
        items[(pk, sk)] = {"pk": pk, "sk": sk, **rec}

        s = summaries[user]
        s["count"] += 1
        s["username"] = username or user
        s["userId"] = s["userId"] or user_id
        s["accounts"].update(a for a in (rec.get("accountId"), rec.get("targetAccountId")) if a)
        t = rec["eventTime"]
        s["first"] = min(s["first"] or t, t)
        s["last"] = max(s["last"] or t, t)

    if not items:
        return 0
    _batch_write(deps["ddb"], deps["table"].name, list(items.values()))
    for user, s in summaries.items():
        local = keys.local_display_name(user)
        if local:
            profile: dict[str, Any] = {"displayName": local}
        else:
            profile = directory.profile(s["username"], s.get("userId")) if directory.enabled else {}
        if s.get("userId") and not profile.get("userId"):
            profile["userId"] = s["userId"]
        _update_user(deps["table"], user, s, profile, retention)
    log.info("stored %d events for %d users from %s", len(items), len(summaries), key)
    return len(items)


def handler(event: dict[str, Any], _context: Any) -> dict[str, Any]:
    failures = []
    for msg in event.get("Records", []):
        try:
            parsed = parse_message(msg["body"])
            if parsed:
                process_object(*parsed)
        except Exception:  # noqa: BLE001 - report and retry this message only
            log.exception("failed message %s", msg.get("messageId"))
            failures.append({"itemIdentifier": msg["messageId"]})
    return {"batchItemFailures": failures}
