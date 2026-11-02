# trailview: Implementation Plan

## Problem Statement

Admins need a per-user timeline of everything IAM Identity Center users do across the AWS Organization: sign-ins, which account and permission set they used, every API call (read and write), and S3 object access. Data is collected from the day trailview is enabled, kept 90 days, and the tool should be as cheap as possible to run.

## Requirements

- Source: the existing organization CloudTrail trail delivering to a custom Log Archive bucket encrypted with SSE-KMS. CloudTrail Lake is not used. No backfill.
- Scope: all events by Identity Center users, including read-only calls and S3 data events. The UI collapses noise.
- Freshness: about 5–15 minutes of delay is acceptable.
- Retention: 90 days (DynamoDB TTL).
- Placement: everything is deployed into the Log Archive account, in the bucket's region.
- Access: only members of one Identity Center admin group. The UI is served on the default `*.cloudfront.net` domain (no custom domain, Route 53, or ACM for now).
- Stack: AWS CDK (TypeScript), Python 3.12 Lambdas, React (Vite) SPA. Serverless and pay-per-use only.
- Naming: CDK stack `TrailviewStack`, resource prefix `trailview-`, tag `app=trailview`, lookup role `TrailviewLookupRole`.

## Background

- In member accounts, Identity Center users appear as `arn:aws:sts::<acct>:assumed-role/AWSReservedSSO_<PermissionSet>_<hash>/<username>`. The session name (username) is the correlation key. Sign-in and portal events (`signin.amazonaws.com`, `sso.amazonaws.com`) land in the Identity Center account and region. A session is grouped by role ARN plus `sessionContext.attributes.creationDate`. Exact event shapes must be confirmed against real log samples in Task 2.
- Trail advanced event selectors support filtering data events by `userIdentity.arn` (`StartsWith`, `EndsWith`, `Equals`, and so on; no wildcards). S3 data events can therefore be restricted to `arn:aws:sts::<acct>:assumed-role/AWSReservedSSO_`, which needs one value per account and must be updated when accounts are added. This keeps workload S3 traffic out of the log and out of the bill. Management events cannot be identity-filtered on trails; they are already logged and the ingest Lambda filters them.
- Ingest cost scales with accounts × regions (every log file is read). Storage cost scales with user activity. See [COST.md](COST.md).
- S3 → EventBridge notifications are free and coexist with existing notification targets.

## Prerequisites

Complete these before Task 3.

1. Trail details: bucket name and region, log prefix, Organization ID (key layout `AWSLogs/o-xxxx/<acct>/CloudTrail/<region>/YYYY/MM/DD/`), KMS key ARN and which account owns it.
2. Check whether S3 Bucket Key is enabled. Without it, each log read costs a KMS Decrypt call, about $0.15 per account per month extra.
3. Record the bucket's current notification configuration (`aws s3api get-bucket-notification-configuration`). Enabling EventBridge uses the same API, so existing targets must be preserved.
4. KMS key policy: allow `kms:Decrypt` for the `trailview-ingest` and `trailview-api` Lambda roles. If the key lives in another account, the change is made there.
5. Bucket policy: confirm there is no explicit deny blocking same-account Lambda roles from `s3:GetObject`.
6. Org trail data events. Run in the management or CloudTrail delegated admin account:
   - Convert to advanced event selectors and keep a selector for all management events (read and write).
   - Add an S3 data selector: `eventCategory=Data`, `resources.type=AWS::S3::Object`, `userIdentity.arn StartsWith [arn:aws:sts::<acct>:assumed-role/AWSReservedSSO_ per account]`.
   - Optional: the same filtered selectors for `AWS::Lambda::Function` and `AWS::DynamoDB::Table`.
   - Provided as `scripts/enable-data-events.sh` (Task 3).
7. Identity Center: note the instance account, region, and Identity Store ID. Create the admin group. Create a customer-managed SAML 2.0 application for trailview and assign only the admin group (configured in Task 5).
8. `TrailviewLookupRole` in the management or Identity Center delegated admin account, trusted by the Log Archive account, with `organizations:ListAccounts`, `identitystore:ListUsers`, and `identitystore:DescribeUser`.
9. Tooling: CDK bootstrapped in the Log Archive account and bucket region, Node 20+, Python 3.12, CDK CLI, and deploy credentials.

## Proposed Solution

```mermaid
flowchart LR
  subgraph Mgmt["Management / IdC account"]
    T[Org trail<br/>+ filtered S3 data events]
    LKR[TrailviewLookupRole<br/>Orgs + Identity Store]
    IDC[Identity Center<br/>SAML app → admin group]
  end
  subgraph LA["Log Archive account (trailview)"]
    B[(Log Archive bucket<br/>SSE-KMS)]
    EB[EventBridge rule<br/>Object Created, *.json.gz]
    Q[SQS + DLQ]
    ING[Ingest Lambda<br/>filter SSO users, normalize,<br/>enrich, truncate]
    D[(DynamoDB<br/>TTL 90d)]
    API[HTTP API + JWT authorizer<br/>Query Lambda]
    COG[Cognito user pool<br/>SAML IdP = IdC]
    CF[CloudFront *.cloudfront.net<br/>+ private S3 SPA via OAC]
  end
  T --> B --> EB --> Q --> ING --> D
  ING -.assume.-> LKR
  CF --> API --> D
  API -.raw detail.-> B
  IDC --> COG --> CF
```

### Data model

A single DynamoDB table, `trailview-events`.

| Item | PK | SK | Notes |
|---|---|---|---|
| Event | `USER#<username>` | `<eventTime>#<eventID>` | accountId, accountName, region, permissionSet, sessionKey, eventSource, eventName, readOnly, category, resources, sourceIP, userAgent, errorCode, truncated requestParameters (≤2 KB), rawKey (S3 key of the source log), ttl |
| User index | `USERS` | `<username>` | displayName, email, lastSeen, ttl. Updated at most once per user per batch. |

Writes are idempotent: an SQS redelivery overwrites the same key.

### API

All routes are behind the JWT authorizer.

- `GET /me`
- `GET /users`
- `GET /users/{u}/events?from&to&account&readOnly&q&cursor`
- `GET /events/detail?rawKey&eventId`. `rawKey` must sit under the trail prefix.

### UI

- Users list, then a per-user timeline grouped by day and session ("Signed in → Account X as PermissionSet Y").
- Consecutive read-only calls collapse into "N read-only calls".
- Category colors and icons: signin, write, read, data, error.
- Filters: date range, account, include read-only, text. Filter state lives in the URL.
- Infinite scroll, and a raw JSON detail drawer.

## Task Breakdown

Each task is test-driven, ends in a demoable increment, and builds on the previous one.

### Task 1: Project scaffold

- Objective: a monorepo with `infra/` (CDK TS), `services/` (Python), and `web/` (React + Vite), plus a typed config holding bucket name, prefix, Organization ID, KMS key ARN, region, lookup role ARN, and Identity Center details.
- Guidance: empty `TrailviewStack`; pytest, Vitest, ruff, and eslint; `npm test` and `cdk synth` scripts; tag `app=trailview` on all resources.
- Tests: CDK snapshot test, placeholder pytest, placeholder Vitest.
- Demo: `cdk synth` succeeds and all test suites pass.

### Task 2: CloudTrail normalizer (pure Python)

- Objective: parse a gzipped CloudTrail file and return normalized records for Identity Center users only.
- Guidance:
  - Detect `AWSReservedSSO_` role ARNs, and `sso`/`signin` events whose userIdentity is `IdentityCenterUser`/`Unknown` with a username.
  - Extract username, permission set, and session key.
  - Assign categories, summarize resources, truncate payloads, compute the TTL.
  - Skip digest and insight files.
  - Provide a CLI: `python -m trailview.normalize file.json.gz`.
- Tests: fixtures for console sign-in, portal federation, RDS `RebootDBInstance`, Secrets Manager `PutSecretValue`, S3 `GetObject`, a read-only `Describe*` call, a non-SSO role (filtered out), an error event, and an oversized payload. Validate fixtures against real samples.
- Demo: the CLI prints a per-user timeline from a real log file.

### Task 3: Ingestion pipeline

- Objective: new log files flow into DynamoDB automatically.
- Guidance:
  - CDK resources: DynamoDB (on-demand, TTL, PITR off), SQS with a DLQ, an EventBridge rule (Object Created, prefix filter, `.json.gz` suffix filter), and the ingest Lambda (batch size 10, partial batch failures, BatchWriteItem).
  - Least-privilege IAM.
  - Enable EventBridge on the bucket while preserving the existing notification config.
  - Add `scripts/enable-data-events.sh`, which builds the selectors from `organizations list-accounts` and is run by the user in the management account.
- Tests: CDK assertions for the rule pattern, IAM scope, TTL, and DLQ. moto handler tests for batches, partial failure, and duplicate delivery.
- Demo: after deploy and the KMS grant, a test secret update in a member account appears in DynamoDB within about 15 minutes.

### Task 4: Enrichment

- Objective: add account names and Identity Center display names and emails; maintain the `USERS` index.
- Guidance: assume `TrailviewLookupRole`; in-memory cache with a 6-hour refresh; fall back to unenriched records on failure.
- Tests: stubbed boto3 clients covering cache hit and miss, lookup failure, and index writes.
- Demo: items show accountName and displayName, and the `USERS` partition lists active users.

### Task 5: Authentication

- Objective: only the Identity Center admin group can obtain tokens.
- Guidance:
  - Cognito user pool with a prefix domain and no self-signup.
  - SAML IdP from the Identity Center app metadata.
  - Authorization code + PKCE client; callbacks for the CloudFront domain and localhost.
  - HTTP API with a JWT authorizer and `GET /me`.
  - Document the Identity Center attribute mappings and group assignment.
- Tests: CDK assertions that all routes are authorized, none are unauthenticated, and CORS is restricted to the CloudFront origin.
- Demo: an admin-group user signs in and `/me` works; a non-member is rejected; a request without a token gets 401.

### Task 6: Query API

- Objective: `/users`, `/users/{u}/events`, `/events/detail`.
- Guidance: key-condition queries with filters, opaque cursors, a capped page size. The detail endpoint reads the raw gzipped log, validates that rawKey sits under the trail prefix, and finds the matching eventID. Read-only IAM.
- Tests: pagination, filters, rawKey traversal returns 400, missing event returns 404.
- Demo: curl with a token returns paged events and the raw detail.

### Task 7: SPA hosting and users list

- Objective: the React app at `*.cloudfront.net` with login and a users list.
- Guidance: private S3 with OAC, HTTPS only, a security headers policy (CSP, HSTS, frame options), BucketDeployment, `oidc-client-ts` PKCE, a runtime `config.json` from stack outputs, and a searchable users list with last-seen times.
- Tests: Vitest and React Testing Library for loading, empty, error, and search states, and the auth guard.
- Demo: sign in through Identity Center and see the active users.

### Task 8: Timeline view

- Objective: the per-user timeline UI.
- Guidance: day and session grouping, read-only collapse, category styling, filters synced to the URL, infinite scroll, a lazy-loaded detail drawer, and accessibility (keyboard navigation, ARIA list roles, contrast).
- Tests: unit tests for the grouping and collapse functions; component tests for filters, pagination, and the drawer.
- Demo: one user's sign-in, S3 reads, RDS reboot, and secret update appear in order with noise collapsed.

### Task 9: Operations and cost guardrails

- Objective: operational readiness.
- Guidance: alarms on DLQ depth and Lambda errors and throttles, notifying by SNS email; 14-day log retention; an AWS Budgets alert on tag `app=trailview` (default $25/month, configurable); a DLQ redrive script; a runbook README covering prerequisites, the KMS grant, adding accounts (re-run `enable-data-events.sh`), and teardown.
- Tests: CDK assertions for the alarms, retention, and budget.
- Demo: a malformed message triggers the DLQ alarm, and the budget is visible in Billing.

## Implementation notes

Findings from real logs and the first deployment that changed or refined the plan:

- Assumed-role events from Identity Center sessions carry `userIdentity.onBehalfOf.userId`. Portal and sign-in events (`IdentityCenterUser`) carry only the user ID, not the name. The ingester learns the ID-to-name mapping from assumed-role events in the same file and stores it as `UID#<id>` alias items, so most portal events resolve without the lookup role. Unresolved ones are stored under `id:<userId>`.
- `sts:AssumeRoleWithSAML` into `AWSReservedSSO_*` roles (a `SAMLUser` identity) is recorded as a sign-in into the member account.
- The lookup role only needs `organizations:ListAccounts`, `identitystore:DescribeUser` and `identitystore:GetUserId`. It can live in an account that is delegated admin for both services instead of the management account.
- The API is served same-origin through CloudFront at `/api/*`, so no CORS is configured. The SPA fetches `config.json` at runtime, which is written by the deployment.
- The UI can't sign anyone in until the Identity Center SAML app exists (README, Deploy step 3). Before that, Cognito has no IdP and no users.
- Lambda functions and the table carry the tags that tagging SCPs require.
