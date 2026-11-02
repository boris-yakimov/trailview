import fixtures as fx
from trailview.enrich import Directory


class Clock:
    def __init__(self):
        self.t = 1_000_000.0

    def __call__(self):
        return self.t


class FakeIds:
    def __init__(self):
        self.calls = 0
        self.fail = False

    def describe_user(self, IdentityStoreId, UserId):  # noqa: N803
        self.calls += 1
        if self.fail:
            raise RuntimeError("throttled")
        return {"UserName": fx.USERNAME, "DisplayName": "Jane Doe", "Emails": [{"Value": "jane@x"}]}

    def get_user_id(self, IdentityStoreId, AlternateIdentifier):  # noqa: N803
        self.calls += 1
        if self.fail:
            raise RuntimeError("throttled")
        return {"UserId": fx.USER_ID}


class FakeOrg:
    def __init__(self):
        self.calls = 0
        self.fail = False

    def get_paginator(self, name):
        org = self

        class P:
            def paginate(self):
                org.calls += 1
                if org.fail:
                    raise RuntimeError("denied")
                return [{"Accounts": [{"Id": "1", "Name": "A"}]}, {"Accounts": [{"Id": "2", "Name": "B"}]}]

        return P()


def _dir(aws, clock, ids, org, role="arn:aws:iam::333333333333:role/TrailviewLookupRole"):
    return Directory(
        aws["table"],
        lookup_role_arn=role,
        identity_store_id="d-0000000000",
        identity_center_region="eu-central-1",
        client_factory=lambda svc, _r: ids if svc == "identitystore" else org,
        clock=clock,
    )


def test_accounts_cached_and_refreshed(aws):
    clock, org = Clock(), FakeOrg()
    d = _dir(aws, clock, FakeIds(), org)
    assert d.accounts() == {"1": "A", "2": "B"}
    d.accounts()
    assert org.calls == 1
    clock.t += 6 * 3600 + 1
    d.accounts()
    assert org.calls == 2


def test_lookup_failure_falls_back_and_backs_off(aws):
    clock, ids = Clock(), FakeIds()
    ids.fail = True
    d = _dir(aws, clock, ids, FakeOrg())
    assert d.username_for(fx.USER_ID) is None
    assert d.username_for(fx.USER_ID) is None
    assert ids.calls == 1  # second call suppressed by backoff
    clock.t += 301
    ids.fail = False
    assert d.username_for(fx.USER_ID) == fx.USERNAME


def test_username_for_uses_cache(aws):
    ids = FakeIds()
    d = _dir(aws, Clock(), ids, FakeOrg())
    assert d.username_for(fx.USER_ID) == fx.USERNAME
    assert d.username_for(fx.USER_ID) == fx.USERNAME
    assert ids.calls == 1
    alias = aws["table"].get_item(Key={"pk": f"UID#{fx.USER_ID}", "sk": "USER"})["Item"]
    assert alias["username"] == fx.USERNAME


def test_profile_by_name(aws):
    d = _dir(aws, Clock(), FakeIds(), FakeOrg())
    p = d.profile(fx.USERNAME, None)
    assert p == {"userId": fx.USER_ID, "displayName": "Jane Doe", "email": "jane@x"}


def test_disabled_without_role(aws):
    ids, org = FakeIds(), FakeOrg()
    d = _dir(aws, Clock(), ids, org, role=None)
    assert d.accounts() == {}
    assert d.username_for(fx.USER_ID) is None
    assert ids.calls == 0 and org.calls == 0
