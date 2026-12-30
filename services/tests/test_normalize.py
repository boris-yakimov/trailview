import json

import pytest

import fixtures as fx
from trailview import normalize as n


def _by_id(records):
    return {r["eventId"]: r for r in n.normalize_log(fx.log_bytes(records), raw_key="k")}


def test_filters_to_identity_center_activity_only():
    out = _by_id(fx.all_records())
    assert "e0000000-0000-4000-8000-000000000011" not in out  # workload role
    assert "e0000000-0000-4000-8000-000000000012" not in out  # AWS service
    assert len(out) == 10


def test_assumed_role_fields():
    r = _by_id([fx.rds_reboot()])["e0000000-0000-4000-8000-000000000004"]
    assert r["username"] == fx.USERNAME
    assert r["userId"] == fx.USER_ID
    assert r["accountId"] == fx.MEMBER
    assert r["permissionSet"] == "Prod-Admin"
    assert r["sessionKey"] == f"{fx.MEMBER}:Prod-Admin:2026-11-02T09:00:00Z"
    assert r["category"] == "write"
    assert r["readOnly"] is False
    assert r["console"] is True
    assert r["resources"] == ["orders-db"]
    assert r["rawKey"] == "k"
    assert r["ttl"] == n.epoch("2026-11-02T09:05:00Z") + 90 * 86400


@pytest.mark.parametrize(
    ("factory", "category"),
    [
        (fx.idc_signin, "signin"),
        (fx.portal_federate, "signin"),
        (fx.console_login, "signin"),
        (fx.assume_role_with_saml, "signin"),
        (fx.describe_instances, "read"),
        (fx.put_secret, "write"),
        (fx.s3_get_object, "data"),
        (fx.access_denied, "error"),
    ],
)
def test_categories(factory, category):
    (r,) = _by_id([factory()]).values()
    assert r["category"] == category


def test_identity_center_portal_event_uses_user_id():
    r = _by_id([fx.portal_federate()])["e0000000-0000-4000-8000-000000000002"]
    assert r["userId"] == fx.USER_ID
    assert "username" not in r
    assert r["targetAccountId"] == fx.MEMBER
    assert r["permissionSet"] == "Prod-Admin"
    assert f"{fx.MEMBER}/Prod-Admin" in r["resources"]


def test_saml_exchange_maps_permission_set():
    r = _by_id([fx.assume_role_with_saml()])["e0000000-0000-4000-8000-000000000010"]
    assert r["username"] == fx.USERNAME
    assert r["permissionSet"] == "Prod-Admin"
    assert r["accountId"] == fx.MEMBER


def test_saml_into_non_sso_role_is_ignored():
    rec = fx.assume_role_with_saml()
    rec["requestParameters"]["roleArn"] = f"arn:aws:iam::{fx.MEMBER}:role/custom-saml-role"
    assert _by_id([rec]) == {}


def test_s3_object_resource_first():
    r = _by_id([fx.s3_get_object()])["e0000000-0000-4000-8000-000000000006"]
    assert r["resources"][0] == "arn:aws:s3:::orders-exports/2026/11/report.csv"
    assert r["readOnly"] is True


def test_s3_bucket_from_params_when_no_resources():
    r = _by_id([fx.access_denied()])["e0000000-0000-4000-8000-000000000008"]
    assert r["resources"] == ["s3://orders-exports"]
    assert r["errorCode"] == "AccessDenied"


def test_secret_values_are_not_expanded_and_params_kept():
    r = _by_id([fx.put_secret()])["e0000000-0000-4000-8000-000000000005"]
    assert json.loads(r["requestParameters"])["secretId"] == "prod/orders/db"
    assert r["resources"] == ["prod/orders/db"]


def test_oversized_params_truncated():
    r = _by_id([fx.oversized()])["e0000000-0000-4000-8000-000000000009"]
    assert len(r["requestParameters"].encode()) <= n.DEFAULT_PARAMS_LIMIT
    assert r["paramsTruncated"] is True


def test_retention_override():
    (r,) = n.normalize_log(fx.log_bytes([fx.rds_reboot()]), retention_days=7)
    assert r["ttl"] == n.epoch("2026-11-02T09:05:00Z") + 7 * 86400


def test_plain_json_accepted():
    data = json.dumps({"Records": [fx.rds_reboot()]}).encode()
    assert len(list(n.normalize_log(data))) == 1


@pytest.mark.parametrize(
    ("key", "ok"),
    [
        (fx.log_key(), True),
        ("prefix/AWSLogs/o-exampleorg1/222222222222/CloudTrail/us-east-1/2026/11/02/x_CloudTrail.json.gz", True),
        ("AWSLogs/222222222222/CloudTrail/us-east-1/2026/11/02/x.json.gz", True),
        ("AWSLogs/o-exampleorg1/222222222222/CloudTrail-Digest/us-east-1/2026/11/02/x.json.gz", False),
        ("AWSLogs/o-exampleorg1/222222222222/CloudTrail-Insight/us-east-1/2026/11/02/x.json.gz", False),
        ("AWSLogs/o-exampleorg1/222222222222/CloudTrail/us-east-1/2026/11/02/../../x.json.gz", False),
        ("AWSLogs/o-exampleorg1/222222222222/CloudTrail/us-east-1/2026/11/02/x.json", False),
    ],
)
def test_is_log_key(key, ok):
    assert n.is_log_key(key) is ok


def test_cli(tmp_path, capsys):
    p = tmp_path / "log.json.gz"
    p.write_bytes(fx.log_bytes())
    assert n.main([str(p)]) == 0
    out = capsys.readouterr().out
    assert "rds:RebootDBInstance" in out
    assert "app-task-role" not in out


def test_iam_user_is_tracked_with_account_scoped_name():
    r = _by_id([fx.iam_user_call()])["e0000000-0000-4000-8000-000000000021"]
    assert r["username"] == f"iam:{fx.MEMBER}:deploy-bot"
    assert r["actorType"] == "iam"
    assert r["permissionSet"] == "IAM user"
    assert r["sessionKey"] == f"{fx.MEMBER}:IAM user"
    assert "userId" not in r


def test_iam_user_console_login_is_a_signin():
    r = _by_id([fx.iam_user_console_login()])["e0000000-0000-4000-8000-000000000022"]
    assert r["username"] == f"iam:{fx.MEMBER}:Alice"
    assert r["category"] == "signin"


def test_root_user_is_tracked_with_its_session():
    r = _by_id([fx.root_call()])["e0000000-0000-4000-8000-000000000023"]
    assert r["username"] == f"root:{fx.MEMBER}"
    assert r["actorType"] == "root"
    assert r["sessionKey"] == f"{fx.MEMBER}:root user:2026-11-02T10:09:00Z"


def test_iam_users_can_be_excluded():
    records = [fx.iam_user_call(), fx.root_call(), fx.rds_reboot()]
    out = list(n.normalize_log(fx.log_bytes(records), raw_key="k", include_iam=False))
    assert [r["eventName"] for r in out] == ["RebootDBInstance"]
