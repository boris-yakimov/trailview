import json

import pytest

import fixtures as fx
from trailview import api, ingest
from trailview.enrich import Directory

CLAIMS = {"sub": "abc", "email": "admin@example.com", "custom:groups": "[g-admins, g-other]"}


def _event(route, path=None, qs=None, claims=CLAIMS):
    return {
        "routeKey": route,
        "pathParameters": path,
        "queryStringParameters": qs,
        "requestContext": {"authorizer": {"jwt": {"claims": claims}}} if claims is not None else {},
    }


@pytest.fixture
def loaded(aws, monkeypatch):
    key = fx.log_key()
    aws["s3"].put_object(Bucket="example-cloudtrail-logs", Key=key, Body=fx.log_bytes())
    deps = {
        **aws,
        "directory": Directory(aws["table"], lookup_role_arn=None, identity_store_id=None, identity_center_region=None),
    }
    ingest.process_object("example-cloudtrail-logs", key, deps)
    aws["table"].put_item(Item={"pk": "META", "sk": "ACCOUNTS", "accounts": {fx.MEMBER: "Prod"}})
    monkeypatch.setattr(api, "_deps", lambda: {"table": aws["table"], "s3": aws["s3"]})
    return key


def call(*a, **kw):
    r = api.handler(_event(*a, **kw), None)
    return r["statusCode"], json.loads(r["body"])


def test_requires_claims(loaded):
    assert call("GET /api/users", claims=None)[0] == 401


def test_admin_group_enforced(loaded, monkeypatch):
    monkeypatch.setenv("ADMIN_GROUP_ID", "g-admins")
    assert call("GET /api/users")[0] == 200
    monkeypatch.setenv("ADMIN_GROUP_ID", "g-missing")
    assert call("GET /api/users")[0] == 403


def test_me(loaded):
    status, body = call("GET /api/me")
    assert status == 200 and body["email"] == "admin@example.com"


def test_users_and_accounts(loaded):
    status, body = call("GET /api/users")
    assert status == 200
    (u,) = body["users"]
    assert u["user"] == fx.USERNAME and u["eventCount"] == 10
    assert sorted(u["accounts"]) == sorted([fx.MGMT, fx.MEMBER])
    assert call("GET /api/accounts")[1] == {"accounts": {fx.MEMBER: "Prod"}}


def test_events_newest_first_without_internal_keys(loaded):
    status, body = call("GET /api/users/{user}/events", {"user": fx.USERNAME})
    assert status == 200
    times = [e["eventTime"] for e in body["events"]]
    assert times == sorted(times, reverse=True) and len(times) == 10
    assert "pk" not in body["events"][0] and "ttl" not in body["events"][0]
    assert body["cursor"] is None


def test_pagination(loaded):
    seen, cursor = [], None
    for _ in range(10):
        qs = {"limit": "3", **({"cursor": cursor} if cursor else {})}
        _, body = call("GET /api/users/{user}/events", {"user": fx.USERNAME}, qs)
        seen += [e["eventId"] for e in body["events"]]
        cursor = body["cursor"]
        if not cursor:
            break
    assert len(seen) == 10 and len(set(seen)) == 10


@pytest.mark.parametrize(
    ("qs", "expected"),
    [
        ({"category": "write"}, {"RebootDBInstance", "PutSecretValue", "PutRolePolicy"}),
        ({"category": "error"}, {"DeleteBucket"}),
        ({"q": "orders-db"}, {"RebootDBInstance"}),
        ({"q": "SECRETSMANAGER"}, {"PutSecretValue"}),
        ({"from": "2026-11-02T09:06", "to": "2026-11-02T09:07:59Z"}, {"PutSecretValue", "GetObject"}),
    ],
)
def test_filters(loaded, qs, expected):
    _, body = call("GET /api/users/{user}/events", {"user": fx.USERNAME}, qs)
    assert {e["eventName"] for e in body["events"]} == expected


def test_read_only_excluded(loaded):
    _, body = call("GET /api/users/{user}/events", {"user": fx.USERNAME}, {"readOnly": "false"})
    names = {e["eventName"] for e in body["events"]}
    assert "DescribeInstances" not in names and "RebootDBInstance" in names


def test_account_filter(loaded):
    _, body = call("GET /api/users/{user}/events", {"user": fx.USERNAME}, {"account": fx.MGMT})
    assert {e["eventName"] for e in body["events"]} == {"UserAuthentication", "Federate"}
    _, body = call("GET /api/users/{user}/events", {"user": fx.USERNAME}, {"account": fx.MEMBER})
    assert "Federate" in {e["eventName"] for e in body["events"]}  # target account matches too


@pytest.mark.parametrize(
    "qs",
    [{"from": "yesterday"}, {"limit": "x"}, {"category": "bogus"}, {"cursor": "!!!"}, {"cursor": "eyJzayI6IngifQ"}],
)
def test_bad_params(loaded, qs):
    assert call("GET /api/users/{user}/events", {"user": fx.USERNAME}, qs)[0] == 400


def test_detail(loaded):
    status, body = call(
        "GET /api/events/detail", qs={"rawKey": loaded, "eventId": "e0000000-0000-4000-8000-000000000004"}
    )
    assert status == 200 and body["event"]["eventName"] == "RebootDBInstance"


@pytest.mark.parametrize(
    "raw_key",
    [
        "AWSLogs/o-exampleorg1/../../etc/passwd",
        "AWSLogs/o-exampleorg1/222222222222/CloudTrail/eu-central-1/2026/11/02/../../../../../secret.json.gz",
        "other/AWSLogs/o-exampleorg1/222222222222/CloudTrail/eu-central-1/2026/11/02/x.json.gz",
        "AWSLogs/o-exampleorg1/222222222222/CloudTrail-Digest/eu-central-1/2026/11/02/x.json.gz",
        "",
    ],
)
def test_detail_rejects_keys_outside_trail(loaded, raw_key):
    assert call("GET /api/events/detail", qs={"rawKey": raw_key, "eventId": "e0000000-0000"})[0] == 400


def test_detail_not_found(loaded):
    assert call("GET /api/events/detail", qs={"rawKey": loaded, "eventId": "ffffffff-ffff"})[0] == 404
    missing = fx.log_key(name="nope")
    assert call("GET /api/events/detail", qs={"rawKey": missing, "eventId": "ffffffff-ffff"})[0] == 404


def test_unknown_route(loaded):
    assert call("GET /api/nope")[0] == 404
