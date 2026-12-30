"""Normalize CloudTrail log files into compact per-user timeline records.

Only activity performed by people is kept:
  * IAM Identity Center users:
    * calls made with ``AWSReservedSSO_<PermissionSet>_<hash>`` role sessions,
    * Identity Center portal / sign-in events (``userIdentity.type == IdentityCenterUser``),
    * ``AssumeRoleWithSAML`` exchanges into ``AWSReservedSSO_`` roles (``SAMLUser``),
  * IAM users (``iam:<account>:<name>``) and the root user (``root:<account>``), unless
    ``include_iam`` is off. Roles assumed by services and workloads are ignored.

Usage as a CLI (prints a text timeline):
    python -m trailview.normalize file.json.gz [file2.json.gz ...]
"""

from __future__ import annotations

import gzip
import json
import re
import sys
from collections.abc import Iterable, Iterator
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

RETENTION_DAYS = 90
DEFAULT_PARAMS_LIMIT = 2048
MAX_RESOURCES = 10
MAX_TEXT = 256

SSO_ROLE_ARN = re.compile(
    r"^arn:aws[a-z-]*:sts::(?P<account>\d{12}):assumed-role/"
    r"AWSReservedSSO_(?P<permset>.+)_(?P<hash>[0-9a-f]{16})/(?P<session>.+)$"
)
SSO_IAM_ROLE_ARN = re.compile(
    r"^arn:aws[a-z-]*:iam::(?P<account>\d{12}):role/(?:aws-reserved/sso\.amazonaws\.com/(?:[a-z0-9-]+/)?)?"
    r"AWSReservedSSO_(?P<permset>.+)_(?P<hash>[0-9a-f]{16})$"
)
# Only regular CloudTrail log files; digest and insight files are skipped.
LOG_KEY = re.compile(
    r"^(?:.+/)?AWSLogs/(?:o-[a-z0-9]{10,32}/)?\d{12}/CloudTrail/[a-z0-9-]+/\d{4}/\d{2}/\d{2}/"
    r"[A-Za-z0-9_.-]+\.json\.gz$"
)

SIGNIN_SOURCES = {"signin.amazonaws.com", "sso.amazonaws.com", "portal.sso.amazonaws.com"}

# requestParameters keys that identify the resource being acted upon, in priority order.
RESOURCE_PARAM_KEYS = (
    "secretId",
    "name",
    "Name",
    "dBInstanceIdentifier",
    "dBClusterIdentifier",
    "functionName",
    "tableName",
    "roleName",
    "userName",
    "groupName",
    "policyArn",
    "stackName",
    "clusterName",
    "logGroupName",
    "keyId",
    "queueUrl",
    "topicArn",
    "repositoryName",
    "instanceId",
    "parameterName",
    "resourceArn",
    "arn",
)


IAM_USER_LABEL = "IAM user"
ROOT_LABEL = "root user"


@dataclass(frozen=True)
class Actor:
    user_id: str | None
    username: str | None
    account_id: str | None
    permission_set: str | None
    session_key: str | None
    kind: str = "idc"  # idc | iam | root


def is_log_key(key: str) -> bool:
    return bool(LOG_KEY.match(key))


def _truncate(text: str | None, limit: int = MAX_TEXT) -> str | None:
    if text is None:
        return None
    text = str(text)
    return text if len(text) <= limit else text[: limit - 1] + "…"


def _iam_actor(ui: dict[str, Any], record: dict[str, Any]) -> Actor | None:
    acct = ui.get("accountId") or record.get("recipientAccountId")
    if not acct:
        return None
    created = ((ui.get("sessionContext") or {}).get("attributes") or {}).get("creationDate")
    if ui.get("type") == "Root":
        kind, label, username = "root", ROOT_LABEL, f"root:{acct}"
    else:
        name = ui.get("userName") or (ui.get("arn") or "").rpartition("/")[2]
        if not name:
            return None
        kind, label, username = "iam", IAM_USER_LABEL, f"iam:{acct}:{name}"
    return Actor(
        user_id=None,
        username=username,
        account_id=acct,
        permission_set=label,
        session_key=f"{acct}:{label}:{created}" if created else f"{acct}:{label}",
        kind=kind,
    )


def identify_actor(record: dict[str, Any], include_iam: bool = True) -> Actor | None:
    """Return the person behind a record, or None if it is not human activity we track."""
    ui = record.get("userIdentity") or {}
    utype = ui.get("type")
    on_behalf = (ui.get("onBehalfOf") or {}).get("userId")

    if utype in ("IAMUser", "Root"):
        # AWS services acting on a user's behalf (invokedBy) are kept: the user caused them.
        return _iam_actor(ui, record) if include_iam else None

    if utype == "AssumedRole":
        m = SSO_ROLE_ARN.match(ui.get("arn") or "")
        if not m:
            return None
        created = ((ui.get("sessionContext") or {}).get("attributes") or {}).get("creationDate")
        acct, permset = m["account"], m["permset"]
        return Actor(
            user_id=on_behalf,
            username=m["session"],
            account_id=acct,
            permission_set=permset,
            session_key=f"{acct}:{permset}:{created}" if created else f"{acct}:{permset}",
        )

    if utype == "IdentityCenterUser":
        extra = record.get("additionalEventData") or {}
        user_id = on_behalf or extra.get("identitystore:UserId")
        if not user_id:
            return None
        return Actor(
            user_id=user_id,
            username=extra.get("UserName"),
            account_id=ui.get("accountId") or record.get("recipientAccountId"),
            permission_set=None,
            session_key=None,
        )

    if utype == "SAMLUser" and record.get("eventName") == "AssumeRoleWithSAML":
        params = record.get("requestParameters") or {}
        m = SSO_IAM_ROLE_ARN.match(params.get("roleArn") or "")
        if not m or "saml-provider/AWSSSO_" not in (params.get("principalArn") or ""):
            return None
        return Actor(
            user_id=None,
            username=params.get("roleSessionName") or ui.get("userName"),
            account_id=m["account"],
            permission_set=m["permset"],
            session_key=None,
        )

    return None


def categorize(record: dict[str, Any]) -> str:
    if record.get("errorCode"):
        return "error"
    source = record.get("eventSource")
    if source in SIGNIN_SOURCES or record.get("eventType") == "AwsConsoleSignIn":
        return "signin"
    if record.get("eventName") == "AssumeRoleWithSAML":
        return "signin"
    if record.get("eventCategory") == "Data":
        return "data"
    return "read" if record.get("readOnly") is True else "write"


def summarize_resources(record: dict[str, Any]) -> list[str]:
    out: list[str] = []
    for res in record.get("resources") or []:
        arn = res.get("ARN") or res.get("arn")
        if arn and arn not in out:
            out.append(arn)
    params = record.get("requestParameters")
    if isinstance(params, dict):
        bucket = params.get("bucketName")
        if bucket and not any(bucket in r for r in out):
            key = params.get("key")
            out.insert(0, f"s3://{bucket}/{key}" if key else f"s3://{bucket}")
        if not out:
            for k in RESOURCE_PARAM_KEYS:
                v = params.get(k)
                if isinstance(v, str) and v:
                    out.append(v)
                    break
            ids = params.get("instancesSet", {}).get("items") if isinstance(params.get("instancesSet"), dict) else None
            if not out and isinstance(ids, list):
                out.extend(i.get("instanceId") for i in ids if isinstance(i, dict) and i.get("instanceId"))
    svc = record.get("serviceEventDetails")
    if isinstance(svc, dict) and svc.get("account_id") and svc.get("role_name"):
        out.append(f"{svc['account_id']}/{svc['role_name']}")
    return [_truncate(r, 512) for r in out[:MAX_RESOURCES]]  # type: ignore[misc]


def _params_json(params: Any, limit: int) -> tuple[str | None, bool]:
    if params in (None, {}, ""):
        return None, False
    text = json.dumps(params, separators=(",", ":"), default=str, sort_keys=True)
    if len(text.encode()) <= limit:
        return text, False
    return text.encode()[:limit].decode(errors="ignore"), True


def epoch(event_time: str) -> int:
    return int(datetime.strptime(event_time, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=UTC).timestamp())


def normalize_record(
    record: dict[str, Any],
    raw_key: str | None = None,
    params_limit: int = DEFAULT_PARAMS_LIMIT,
    retention_days: int = RETENTION_DAYS,
    include_iam: bool = True,
) -> dict[str, Any] | None:
    actor = identify_actor(record, include_iam)
    if actor is None or not record.get("eventTime") or not record.get("eventID"):
        return None
    if not (actor.user_id or actor.username):
        return None

    params, truncated = _params_json(record.get("requestParameters"), params_limit)
    svc = record.get("serviceEventDetails") if isinstance(record.get("serviceEventDetails"), dict) else {}
    recipient = record.get("recipientAccountId")
    out: dict[str, Any] = {
        "eventId": record["eventID"],
        "eventTime": record["eventTime"],
        "userId": actor.user_id,
        "username": actor.username,
        "actorType": actor.kind if actor.kind != "idc" else None,
        "accountId": actor.account_id,
        "recipientAccountId": recipient if recipient and recipient != actor.account_id else None,
        "permissionSet": actor.permission_set or svc.get("role_name"),
        "targetAccountId": svc.get("account_id"),
        "sessionKey": actor.session_key,
        "region": record.get("awsRegion"),
        "eventSource": record.get("eventSource"),
        "eventName": record.get("eventName"),
        "eventType": record.get("eventType"),
        "readOnly": record.get("readOnly") is True,
        "category": categorize(record),
        "console": record.get("sessionCredentialFromConsole") == "true"
        or record.get("eventType") == "AwsConsoleSignIn",
        "resources": summarize_resources(record),
        "sourceIp": record.get("sourceIPAddress"),
        "userAgent": _truncate(record.get("userAgent")),
        "errorCode": record.get("errorCode"),
        "errorMessage": _truncate(record.get("errorMessage")),
        "requestParameters": params,
        "paramsTruncated": truncated or None,
        "rawKey": raw_key,
        "ttl": epoch(record["eventTime"]) + retention_days * 86400,
    }
    return {k: v for k, v in out.items() if v not in (None, [], "", False) or k in ("readOnly",)}


def read_log(data: bytes) -> list[dict[str, Any]]:
    body = gzip.decompress(data) if data[:2] == b"\x1f\x8b" else data
    doc = json.loads(body)
    return doc.get("Records") or []


def normalize_log(
    data: bytes,
    raw_key: str | None = None,
    params_limit: int = DEFAULT_PARAMS_LIMIT,
    retention_days: int = RETENTION_DAYS,
    include_iam: bool = True,
) -> Iterator[dict[str, Any]]:
    for record in read_log(data):
        item = normalize_record(record, raw_key, params_limit, retention_days, include_iam)
        if item:
            yield item


def format_line(item: dict[str, Any]) -> str:
    who = item.get("username") or item.get("userId")
    where = item.get("accountId", "-")
    if item.get("permissionSet"):
        where += f"/{item['permissionSet']}"
    res = ", ".join(item.get("resources", [])[:2])
    err = f" !{item['errorCode']}" if item.get("errorCode") else ""
    return (
        f"{item['eventTime']}  {who:<28} {item['category']:<6} {where:<32} "
        f"{item.get('region', '-'):<14} {item['eventSource'].split('.')[0]}:{item['eventName']}{err}  {res}"
    )


def main(argv: Iterable[str]) -> int:
    paths = list(argv)
    if not paths:
        print(__doc__, file=sys.stderr)
        return 2
    items: list[dict[str, Any]] = []
    for path in paths:
        with open(path, "rb") as fh:
            items.extend(normalize_log(fh.read(), raw_key=path))
    for item in sorted(items, key=lambda i: (i.get("username") or i.get("userId") or "", i["eventTime"])):
        print(format_line(item))
    print(f"\n{len(items)} user events", file=sys.stderr)
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
