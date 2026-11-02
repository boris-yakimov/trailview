import os
import sys
from pathlib import Path

import boto3
import pytest
from moto import mock_aws

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
sys.path.insert(0, str(ROOT.parent / "src"))

TABLE = "trailview-events-test"
BUCKET = "example-cloudtrail-logs"


@pytest.fixture(autouse=True)
def aws_env(monkeypatch):
    for k, v in {
        "AWS_ACCESS_KEY_ID": "testing",
        "AWS_SECRET_ACCESS_KEY": "testing",
        "AWS_SESSION_TOKEN": "testing",
        "AWS_DEFAULT_REGION": "eu-central-1",
        "TABLE_NAME": TABLE,
        "LOG_BUCKET": BUCKET,
        "LOG_PREFIX": "AWSLogs/o-exampleorg1/",
        "RETENTION_DAYS": "90",
    }.items():
        monkeypatch.setenv(k, v)
    for k in ("AWS_PROFILE", "LOOKUP_ROLE_ARN", "ADMIN_GROUP_ID"):
        monkeypatch.delenv(k, raising=False)
    os.environ.pop("AWS_PROFILE", None)


@pytest.fixture
def aws():
    with mock_aws():
        ddb = boto3.resource("dynamodb")
        table = ddb.create_table(
            TableName=TABLE,
            KeySchema=[{"AttributeName": "pk", "KeyType": "HASH"}, {"AttributeName": "sk", "KeyType": "RANGE"}],
            AttributeDefinitions=[
                {"AttributeName": "pk", "AttributeType": "S"},
                {"AttributeName": "sk", "AttributeType": "S"},
            ],
            BillingMode="PAY_PER_REQUEST",
        )
        s3 = boto3.client("s3")
        s3.create_bucket(Bucket=BUCKET, CreateBucketConfiguration={"LocationConstraint": "eu-central-1"})
        yield {"table": table, "s3": s3, "ddb": boto3.client("dynamodb")}
