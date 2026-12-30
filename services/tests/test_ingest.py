import json

from boto3.dynamodb.conditions import Key

import fixtures as fx
from trailview import ingest
from trailview.enrich import Directory


def _deps(aws, directory=None):
    return {
        "s3": aws["s3"],
        "ddb": aws["ddb"],
        "table": aws["table"],
        "directory": directory
        or Directory(aws["table"], lookup_role_arn=None, identity_store_id=None, identity_center_region=None),
    }


def _sqs(key, bucket="example-cloudtrail-logs", mid="m1"):
    body = {"detail-type": "Object Created", "detail": {"bucket": {"name": bucket}, "object": {"key": key}}}
    return {"messageId": mid, "body": json.dumps(body)}


def _events(table, user):
    return table.query(KeyConditionExpression=Key("pk").eq(f"USER#{user}"))["Items"]


def test_parse_message_eventbridge_and_s3_notification():
    assert ingest.parse_message(_sqs("a%2Bb.json.gz")["body"]) == ("example-cloudtrail-logs", "a+b.json.gz")
    s3n = {"Records": [{"s3": {"bucket": {"name": "b"}, "object": {"key": "k+1"}}}]}
    assert ingest.parse_message(json.dumps(s3n)) == ("b", "k 1")
    assert ingest.parse_message(json.dumps({"Event": "s3:TestEvent"})) is None


def test_process_object_stores_events_and_user_index(aws):
    key = fx.log_key()
    aws["s3"].put_object(Bucket="example-cloudtrail-logs", Key=key, Body=fx.log_bytes())
    stored = ingest.process_object("example-cloudtrail-logs", key, _deps(aws))
    assert stored == 10

    # The portal events carry only the user ID; they resolve to the name via the alias
    # learned from the assumed-role events in the same file.
    items = _events(aws["table"], fx.USERNAME)
    assert len(items) == 10
    assert all(i["rawKey"] == key for i in items)
    assert {i["eventName"] for i in items} >= {"UserAuthentication", "Federate", "RebootDBInstance", "GetObject"}

    user = aws["table"].get_item(Key={"pk": "USERS", "sk": fx.USERNAME})["Item"]
    assert user["eventCount"] == 10
    assert user["lastSeen"] == "2026-11-02T09:09:00Z"
    assert user["firstSeen"] == "2026-11-02T08:59:50Z"
    assert user["userId"] == fx.USER_ID
    assert user["accounts"] == {fx.MGMT, fx.MEMBER}

    alias = aws["table"].get_item(Key={"pk": f"UID#{fx.USER_ID}", "sk": "USER"})["Item"]
    assert alias["username"] == fx.USERNAME


def test_unresolved_user_id_falls_back_to_id_partition(aws):
    key = fx.log_key(account=fx.MGMT)
    aws["s3"].put_object(Bucket="example-cloudtrail-logs", Key=key, Body=fx.log_bytes([fx.idc_signin()]))
    ingest.process_object("example-cloudtrail-logs", key, _deps(aws))
    assert len(_events(aws["table"], f"id:{fx.USER_ID}")) == 1


def test_known_alias_used_across_files(aws):
    aws["table"].put_item(Item={"pk": f"UID#{fx.USER_ID}", "sk": "USER", "username": fx.USERNAME})
    key = fx.log_key(account=fx.MGMT)
    aws["s3"].put_object(Bucket="example-cloudtrail-logs", Key=key, Body=fx.log_bytes([fx.idc_signin()]))
    ingest.process_object("example-cloudtrail-logs", key, _deps(aws))
    assert len(_events(aws["table"], fx.USERNAME)) == 1


def test_duplicate_delivery_is_idempotent_for_events(aws):
    key = fx.log_key()
    aws["s3"].put_object(Bucket="example-cloudtrail-logs", Key=key, Body=fx.log_bytes())
    deps = _deps(aws)
    ingest.process_object("example-cloudtrail-logs", key, deps)
    ingest.process_object("example-cloudtrail-logs", key, deps)
    assert len(_events(aws["table"], fx.USERNAME)) == 10


def test_late_older_file_does_not_move_last_seen_back(aws):
    deps = _deps(aws)
    new, old = fx.log_key(name="new"), fx.log_key(name="old")
    aws["s3"].put_object(Bucket="example-cloudtrail-logs", Key=new, Body=fx.log_bytes([fx.put_secret()]))
    aws["s3"].put_object(Bucket="example-cloudtrail-logs", Key=old, Body=fx.log_bytes([fx.describe_instances()]))
    ingest.process_object("example-cloudtrail-logs", new, deps)
    ingest.process_object("example-cloudtrail-logs", old, deps)
    user = aws["table"].get_item(Key={"pk": "USERS", "sk": fx.USERNAME})["Item"]
    assert user["lastSeen"] == "2026-11-02T09:06:00Z"
    assert user["eventCount"] == 2


def test_skips_foreign_bucket_digest_and_prefix(aws):
    deps = _deps(aws)
    assert ingest.process_object("other-bucket", fx.log_key(), deps) == 0
    digest = fx.log_key().replace("/CloudTrail/", "/CloudTrail-Digest/")
    assert ingest.process_object("example-cloudtrail-logs", digest, deps) == 0
    assert ingest.process_object("example-cloudtrail-logs", "AWSLogs/o-otherorg123/x.json.gz", deps) == 0


def test_handler_partial_batch_failure(aws, monkeypatch):
    good = fx.log_key(name="good")
    aws["s3"].put_object(Bucket="example-cloudtrail-logs", Key=good, Body=fx.log_bytes())
    monkeypatch.setattr(ingest, "_deps", lambda: _deps(aws))
    event = {"Records": [_sqs(good, mid="ok"), _sqs(fx.log_key(name="missing"), mid="bad")]}
    assert ingest.handler(event, None) == {"batchItemFailures": [{"itemIdentifier": "bad"}]}
    assert len(_events(aws["table"], fx.USERNAME)) == 10


def test_large_file_batches_over_25_items(aws):
    records = []
    for i in range(60):
        r = fx.describe_instances()
        r["eventID"] = f"e0000000-0000-4000-8000-{i:012d}"
        records.append(r)
    key = fx.log_key(name="big")
    aws["s3"].put_object(Bucket="example-cloudtrail-logs", Key=key, Body=fx.log_bytes(records))
    assert ingest.process_object("example-cloudtrail-logs", key, _deps(aws)) == 60
    assert len(_events(aws["table"], fx.USERNAME)) == 60


def test_enrichment_profile_written_to_user_index(aws):
    class Ids:
        def describe_user(self, **kw):
            return {
                "UserName": fx.USERNAME,
                "DisplayName": "Jane Doe",
                "Emails": [{"Value": "jane@x", "Primary": True}],
            }

    class Org:
        def get_paginator(self, _):
            class P:
                def paginate(self):
                    return [{"Accounts": [{"Id": fx.MEMBER, "Name": "Prod"}]}]

            return P()

    d = Directory(
        aws["table"],
        lookup_role_arn="arn:aws:iam::333333333333:role/TrailviewLookupRole",
        identity_store_id="d-0000000000",
        identity_center_region="eu-central-1",
        client_factory=lambda svc, _r: Ids() if svc == "identitystore" else Org(),
    )
    key = fx.log_key()
    aws["s3"].put_object(Bucket="example-cloudtrail-logs", Key=key, Body=fx.log_bytes([fx.rds_reboot()]))
    ingest.process_object("example-cloudtrail-logs", key, _deps(aws, d))
    user = aws["table"].get_item(Key={"pk": "USERS", "sk": fx.USERNAME})["Item"]
    assert user["displayName"] == "Jane Doe"
    assert user["email"] == "jane@x"
    meta = aws["table"].get_item(Key={"pk": "META", "sk": "ACCOUNTS"})["Item"]
    assert meta["accounts"] == {fx.MEMBER: "Prod"}


def test_iam_and_root_users_get_local_display_names(aws):
    key = fx.log_key(name="iam")
    body = fx.log_bytes([fx.iam_user_call(), fx.root_call()])
    aws["s3"].put_object(Bucket="example-cloudtrail-logs", Key=key, Body=body)
    assert ingest.process_object("example-cloudtrail-logs", key, _deps(aws)) == 2

    iam = aws["table"].get_item(Key={"pk": "USERS", "sk": f"iam:{fx.MEMBER}:deploy-bot"})["Item"]
    assert iam["displayName"] == f"deploy-bot (IAM user, {fx.MEMBER})"
    root = aws["table"].get_item(Key={"pk": "USERS", "sk": f"root:{fx.MEMBER}"})["Item"]
    assert root["displayName"] == f"root user ({fx.MEMBER})"


def test_iam_tracking_can_be_turned_off(aws, monkeypatch):
    monkeypatch.setenv("TRACK_IAM_USERS", "false")
    key = fx.log_key(name="iamoff")
    aws["s3"].put_object(Bucket="example-cloudtrail-logs", Key=key, Body=fx.log_bytes([fx.iam_user_call()]))
    assert ingest.process_object("example-cloudtrail-logs", key, _deps(aws)) == 0
