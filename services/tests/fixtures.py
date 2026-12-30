"""Anonymized CloudTrail records modelled on real Identity Center log samples."""

from __future__ import annotations

import copy
import gzip
import json
from typing import Any

ORG = "o-exampleorg1"
MGMT = "111111111111"
MEMBER = "222222222222"
USER_ID = "90000000-0000-4000-8000-000000000001"
USERNAME = "jane.doe@example.com"
STORE = f"arn:aws:identitystore::{MGMT}:identitystore/d-0000000000"
ROLE = "AWSReservedSSO_Prod-Admin_0123456789abcdef"

_SSO_IDENTITY = {
    "type": "AssumedRole",
    "principalId": f"AROAEXAMPLE:{USERNAME}",
    "arn": f"arn:aws:sts::{MEMBER}:assumed-role/{ROLE}/{USERNAME}",
    "accountId": MEMBER,
    "accessKeyId": "ASIAEXAMPLE",
    "sessionContext": {
        "sessionIssuer": {
            "type": "Role",
            "principalId": "AROAEXAMPLE",
            "arn": f"arn:aws:iam::{MEMBER}:role/aws-reserved/sso.amazonaws.com/eu-central-1/{ROLE}",
            "accountId": MEMBER,
            "userName": ROLE,
        },
        "attributes": {"creationDate": "2026-11-02T09:00:00Z", "mfaAuthenticated": "false"},
    },
    "onBehalfOf": {"userId": USER_ID, "identityStoreArn": STORE},
}


def _base(event_id: str, name: str, source: str, time: str, **extra: Any) -> dict[str, Any]:
    rec = {
        "eventVersion": "1.11",
        "userIdentity": copy.deepcopy(_SSO_IDENTITY),
        "eventTime": time,
        "eventSource": source,
        "eventName": name,
        "awsRegion": "eu-central-1",
        "sourceIPAddress": "198.51.100.10",
        "userAgent": "aws-internal/3 aws-sdk-java/1.12",
        "requestParameters": None,
        "responseElements": None,
        "eventID": event_id,
        "readOnly": False,
        "eventType": "AwsApiCall",
        "managementEvent": True,
        "recipientAccountId": MEMBER,
        "eventCategory": "Management",
    }
    rec.update(extra)
    return rec


def idc_signin() -> dict[str, Any]:
    return {
        "eventVersion": "1.10",
        "userIdentity": {
            "type": "IdentityCenterUser",
            "arn": "",
            "accountId": MGMT,
            "accessKeyId": "",
            "onBehalfOf": {"userId": USER_ID, "identityStoreArn": STORE},
            "credentialId": "cred-1",
        },
        "eventTime": "2026-11-02T08:59:50Z",
        "eventSource": "signin.amazonaws.com",
        "eventName": "UserAuthentication",
        "awsRegion": "eu-central-1",
        "sourceIPAddress": "198.51.100.10",
        "userAgent": "Mozilla/5.0",
        "requestParameters": None,
        "responseElements": None,
        "additionalEventData": {"LoginTo": "https://d-0000000000.awsapps.com/start/", "CredentialType": "PASSWORD"},
        "eventID": "e0000000-0000-4000-8000-000000000001",
        "readOnly": False,
        "eventType": "AwsServiceEvent",
        "managementEvent": True,
        "recipientAccountId": MGMT,
        "serviceEventDetails": {"UserAuthentication": "Success"},
        "eventCategory": "Management",
    }


def portal_federate() -> dict[str, Any]:
    rec = idc_signin()
    rec.update(
        eventSource="sso.amazonaws.com",
        eventName="Federate",
        eventTime="2026-11-02T08:59:58Z",
        eventID="e0000000-0000-4000-8000-000000000002",
        serviceEventDetails={"role_name": "Prod-Admin", "account_id": MEMBER},
        additionalEventData=None,
    )
    return rec


def console_login() -> dict[str, Any]:
    return _base(
        "e0000000-0000-4000-8000-000000000003",
        "ConsoleLogin",
        "signin.amazonaws.com",
        "2026-11-02T09:00:01Z",
        eventType="AwsConsoleSignIn",
        responseElements={"ConsoleLogin": "Success"},
    )


def rds_reboot() -> dict[str, Any]:
    return _base(
        "e0000000-0000-4000-8000-000000000004",
        "RebootDBInstance",
        "rds.amazonaws.com",
        "2026-11-02T09:05:00Z",
        requestParameters={"dBInstanceIdentifier": "orders-db", "forceFailover": False},
        sessionCredentialFromConsole="true",
    )


def put_secret() -> dict[str, Any]:
    return _base(
        "e0000000-0000-4000-8000-000000000005",
        "PutSecretValue",
        "secretsmanager.amazonaws.com",
        "2026-11-02T09:06:00Z",
        requestParameters={"secretId": "prod/orders/db", "secretString": "HIDDEN_DUE_TO_SECURITY_REASONS"},
    )


def s3_get_object() -> dict[str, Any]:
    return _base(
        "e0000000-0000-4000-8000-000000000006",
        "GetObject",
        "s3.amazonaws.com",
        "2026-11-02T09:07:00Z",
        readOnly=True,
        managementEvent=False,
        eventCategory="Data",
        requestParameters={"bucketName": "orders-exports", "key": "2026/11/report.csv", "Host": "x"},
        resources=[
            {"type": "AWS::S3::Object", "ARN": "arn:aws:s3:::orders-exports/2026/11/report.csv"},
            {"accountId": MEMBER, "type": "AWS::S3::Bucket", "ARN": "arn:aws:s3:::orders-exports"},
        ],
    )


def describe_instances() -> dict[str, Any]:
    return _base(
        "e0000000-0000-4000-8000-000000000007",
        "DescribeInstances",
        "ec2.amazonaws.com",
        "2026-11-02T09:01:00Z",
        readOnly=True,
        requestParameters={"instancesSet": {}, "filterSet": {}},
    )


def access_denied() -> dict[str, Any]:
    return _base(
        "e0000000-0000-4000-8000-000000000008",
        "DeleteBucket",
        "s3.amazonaws.com",
        "2026-11-02T09:08:00Z",
        requestParameters={"bucketName": "orders-exports"},
        errorCode="AccessDenied",
        errorMessage="User is not authorized to perform: s3:DeleteBucket",
    )


def oversized() -> dict[str, Any]:
    return _base(
        "e0000000-0000-4000-8000-000000000009",
        "PutRolePolicy",
        "iam.amazonaws.com",
        "2026-11-02T09:09:00Z",
        requestParameters={"roleName": "app-role", "policyDocument": "x" * 10_000},
    )


def assume_role_with_saml() -> dict[str, Any]:
    return {
        "eventVersion": "1.08",
        "userIdentity": {
            "type": "SAMLUser",
            "principalId": f"abc=:{USERNAME}",
            "userName": USERNAME,
            "identityProvider": "abc=",
        },
        "eventTime": "2026-11-02T09:00:00Z",
        "eventSource": "sts.amazonaws.com",
        "eventName": "AssumeRoleWithSAML",
        "awsRegion": "eu-central-1",
        "sourceIPAddress": "198.51.100.10",
        "userAgent": "aws-internal",
        "requestParameters": {
            "roleSessionName": USERNAME,
            "roleArn": f"arn:aws:iam::{MEMBER}:role/aws-reserved/sso.amazonaws.com/eu-central-1/{ROLE}",
            "principalArn": f"arn:aws:iam::{MEMBER}:saml-provider/AWSSSO_abc_DO_NOT_DELETE",
            "durationSeconds": 3600,
        },
        "eventID": "e0000000-0000-4000-8000-000000000010",
        "readOnly": True,
        "eventType": "AwsApiCall",
        "managementEvent": True,
        "recipientAccountId": MEMBER,
        "eventCategory": "Management",
    }


def non_sso_role() -> dict[str, Any]:
    rec = _base("e0000000-0000-4000-8000-000000000011", "PutObject", "s3.amazonaws.com", "2026-11-02T09:10:00Z")
    rec["userIdentity"]["arn"] = f"arn:aws:sts::{MEMBER}:assumed-role/app-task-role/i-0abc"
    rec["userIdentity"].pop("onBehalfOf")
    return rec


def aws_service() -> dict[str, Any]:
    return {
        "eventVersion": "1.08",
        "userIdentity": {"type": "AWSService", "invokedBy": "cloudtrail.amazonaws.com"},
        "eventTime": "2026-11-02T09:10:00Z",
        "eventSource": "kms.amazonaws.com",
        "eventName": "GenerateDataKey",
        "awsRegion": "eu-central-1",
        "eventID": "e0000000-0000-4000-8000-000000000012",
        "readOnly": True,
        "eventType": "AwsApiCall",
        "recipientAccountId": MEMBER,
        "eventCategory": "Management",
    }


def all_records() -> list[dict[str, Any]]:
    return [
        idc_signin(),
        portal_federate(),
        assume_role_with_saml(),
        console_login(),
        describe_instances(),
        rds_reboot(),
        put_secret(),
        s3_get_object(),
        access_denied(),
        oversized(),
        non_sso_role(),
        aws_service(),
    ]


def log_bytes(records: list[dict[str, Any]] | None = None) -> bytes:
    return gzip.compress(json.dumps({"Records": records if records is not None else all_records()}).encode())


def log_key(account: str = MEMBER, region: str = "eu-central-1", name: str = "abc123") -> str:
    return (
        f"AWSLogs/{ORG}/{account}/CloudTrail/{region}/2026/11/02/"
        f"{account}_CloudTrail_{region}_20261102T0905Z_{name}.json.gz"
    )


def iam_user_call() -> dict[str, Any]:
    """An IAM user (access key) changing a security group."""
    return _base(
        "e0000000-0000-4000-8000-000000000021",
        "AuthorizeSecurityGroupIngress",
        "ec2.amazonaws.com",
        "2026-11-02T10:00:00Z",
        userIdentity={
            "type": "IAMUser",
            "principalId": "AIDAEXAMPLE",
            "arn": f"arn:aws:iam::{MEMBER}:user/deploy-bot",
            "accountId": MEMBER,
            "accessKeyId": "AKIAEXAMPLE",
            "userName": "deploy-bot",
        },
        requestParameters={"groupId": "sg-0123456789abcdef0"},
    )


def iam_user_console_login() -> dict[str, Any]:
    return _base(
        "e0000000-0000-4000-8000-000000000022",
        "ConsoleLogin",
        "signin.amazonaws.com",
        "2026-11-02T10:05:00Z",
        eventType="AwsConsoleSignIn",
        userIdentity={
            "type": "IAMUser",
            "principalId": "AIDAEXAMPLE2",
            "arn": f"arn:aws:iam::{MEMBER}:user/Alice",
            "accountId": MEMBER,
            "userName": "Alice",
        },
        responseElements={"ConsoleLogin": "Success"},
    )


def root_call() -> dict[str, Any]:
    return _base(
        "e0000000-0000-4000-8000-000000000023",
        "DeleteBucket",
        "s3.amazonaws.com",
        "2026-11-02T10:10:00Z",
        userIdentity={
            "type": "Root",
            "principalId": MEMBER,
            "arn": f"arn:aws:iam::{MEMBER}:root",
            "accountId": MEMBER,
            "sessionContext": {"attributes": {"creationDate": "2026-11-02T10:09:00Z", "mfaAuthenticated": "true"}},
        },
        requestParameters={"bucketName": "old-bucket"},
    )
