"""The inline AssetFetcher Lambda of the CloudFormation release (infra/lib/release.ts)."""

import hashlib
import io
import re
import sys
import types
import zipfile
from pathlib import Path

import boto3
import pytest
from moto import mock_aws

SOURCE = Path(__file__).resolve().parents[2] / "infra" / "lib" / "release.ts"
BUCKET = "staging"


def _bundle() -> bytes:
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        z.writestr("abc.zip", b"code")
        z.writestr("def.zip", b"web")
    return buf.getvalue()


@pytest.fixture
def fetcher(monkeypatch):
    code = re.search(r"const FETCHER_CODE = `(.*?)`;", SOURCE.read_text(), re.S).group(1)
    sent = []
    cfn = types.ModuleType("cfnresponse")
    cfn.SUCCESS, cfn.FAILED = "SUCCESS", "FAILED"
    cfn.send = lambda event, context, status, data, pid, reason=None: sent.append((status, reason))
    monkeypatch.setitem(sys.modules, "cfnresponse", cfn)
    with mock_aws():
        boto3.client("s3").create_bucket(
            Bucket=BUCKET, CreateBucketConfiguration={"LocationConstraint": "eu-central-1"}
        )
        mod = types.ModuleType("fetcher")
        exec(compile(code, "fetcher", "exec"), mod.__dict__)  # noqa: S102 - code under test
        yield mod, sent


def _event(kind, data, sha=None, url="https://example.com/a.zip"):
    props = {"Bucket": BUCKET, "Url": url, "Sha256": sha or hashlib.sha256(data).hexdigest()}
    return {"RequestType": kind, "ResourceProperties": props}


def _serve(monkeypatch, mod, data):
    class R(io.BytesIO):
        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

    monkeypatch.setattr(mod.urllib.request, "urlopen", lambda url, timeout: R(data))


def _keys():
    return sorted(o["Key"] for o in boto3.client("s3").list_objects_v2(Bucket=BUCKET).get("Contents", []))


def test_create_copies_assets_after_checksum(fetcher, monkeypatch):
    mod, sent = fetcher
    data = _bundle()
    _serve(monkeypatch, mod, data)
    mod.handler(_event("Create", data), None)
    assert sent == [("SUCCESS", None)]
    assert _keys() == ["abc.zip", "def.zip"]


def test_checksum_mismatch_fails_without_writing(fetcher, monkeypatch):
    mod, sent = fetcher
    data = _bundle()
    _serve(monkeypatch, mod, data)
    mod.handler(_event("Create", data, sha="0" * 64), None)
    assert sent[0][0] == "FAILED" and "checksum mismatch" in sent[0][1]
    assert _keys() == []


def test_rejects_non_https(fetcher, monkeypatch):
    mod, sent = fetcher
    mod.handler(_event("Update", b"", url="http://example.com/a.zip"), None)
    assert sent[0][0] == "FAILED"


def test_delete_empties_the_bucket(fetcher, monkeypatch):
    mod, sent = fetcher
    data = _bundle()
    _serve(monkeypatch, mod, data)
    mod.handler(_event("Create", data), None)
    mod.handler(_event("Delete", data), None)
    assert sent[-1] == ("SUCCESS", None)
    assert _keys() == []
