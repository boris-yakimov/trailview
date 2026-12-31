# trailview

trailview turns your CloudTrail logs into a per-user activity timeline. For every person it shows sign-ins,
the accounts and roles (Identity Center permission sets) they used, every API call, and S3 object access,
grouped by day and session, with creates, changes and deletes highlighted.

![Screen recording of the trailview UI: finding a user, reading their day as sessions, filtering to deletes, and opening the raw CloudTrail event behind a change](site/public/demo.gif)

*Demo data: the users, accounts and events are fictional. [Higher-quality MP4 version](site/public/demo.mp4).*

It works with a single AWS account or a whole AWS Organization. It records IAM Identity Center users,
IAM users and the root user, and ignores roles used by services and workloads.

trailview is free and open source (GPL-3.0). It runs serverless in your own AWS account; the only cost is
the AWS bill for what it uses, typically a few dollars a month for small setups (see [COST.md](docs/COST.md)).

Website: <https://trailview.boris.contact>

## Install

### Before you start

You need a CloudTrail **trail** that writes to an S3 bucket. CloudTrail's built-in event history is not enough.
To list your trails and their buckets:

```sh
aws cloudtrail describe-trails --query 'trailList[].[Name,S3BucketName,S3KeyPrefix,HomeRegion]' --output table
```

No trail yet? In the CloudTrail console choose **Create trail**; the defaults are fine.

Install trailview **in the account and region of that bucket**. For an organization trail that writes to a
log archive account, that is the log archive account.

### Option 1: CloudFormation (recommended, nothing to install)

**Console:** download [trailview.template.json](https://github.com/boris-yakimov/trailview/releases/latest/download/trailview.template.json),
then in the AWS console, in the bucket's region: **CloudFormation → Create stack → Upload a template file**.
Name the stack `TrailviewStack`, enter the bucket name and your email, tick the IAM acknowledgement, and create it.

**CLI:**

```sh
curl -LO https://github.com/boris-yakimov/trailview/releases/latest/download/trailview.template.json
aws cloudformation deploy --stack-name TrailviewStack --template-file trailview.template.json \
  --capabilities CAPABILITY_NAMED_IAM --region <bucket-region> \
  --parameter-overrides LogBucketName=<bucket> AdminEmail=<you@example.com>
```

Optional parameters: `LogPrefix` (if the trail has an S3 key prefix), `RetentionDays` (default 90) and
`TrackIamUsers` (default `true`).

### Option 2: AWS CDK (for all options)

Needs Node.js 20+ and the AWS CLI.

```sh
git clone https://github.com/boris-yakimov/trailview.git && cd trailview
npm ci && npm run build -w web
cat > infra/config/mine.local.json <<'JSON'
{ "account": "<account-id>", "region": "<bucket-region>", "logBucketName": "<bucket>", "adminEmail": "<you@example.com>" }
JSON
npx -w infra cdk bootstrap                     # once per account and region
npx -w infra cdk deploy TrailviewStack -c config=mine.local
```

All settings are in [`infra/config/example.full.json`](infra/config/example.full.json) and [`infra/lib/config.ts`](infra/lib/config.ts).

### Sign in

Installation takes about 10 minutes. You then get an email with the trailview URL and a temporary password
(check spam). At first sign-in you choose a new password and set up an authenticator app.
The URL is also the `Url` output of the stack.

Activity appears 5–15 minutes after it happens (CloudTrail's delivery delay). Only activity after
installation is shown.

Add more people: `scripts/manage-user.sh create <email>` (also `list`, `reset`, `disable`, `delete`).

### If nothing shows up

- **Logs encrypted with a KMS key from another account** (common for organization trails): add the
  `trailview-ingest` and `trailview-api` roles (stack outputs `IngestRoleArn`, `ApiRoleArn`) to that key's
  policy with `kms:Decrypt`. With CDK you can also set `logKmsKeyArn` to scope access to that key.
- **Bucket policy** with an explicit deny for roles in the account: allow the same two roles `s3:GetObject`.
- Check the `trailview-ingest` log group in CloudWatch Logs for errors.

### Update

Deploy the new template to the same stack (CloudFormation), or `git pull` and run the same `cdk deploy`.

### Uninstall

Delete the `TrailviewStack` stack. The event table (`trailview-events`), the user pool and the web bucket are kept
so no data is lost by accident; delete them in the DynamoDB, Cognito and S3 consoles if you don't need them.
Delete the table before installing again. trailview turns on EventBridge notifications for the log bucket and
leaves them on; turn them off in the bucket's properties if nothing else uses them.

## Optional features (CDK)

- **Sign in with IAM Identity Center** instead of, or as well as, local users:
  - Identity Center console → Applications → Add application → *I have an application I want to set up* → SAML 2.0, name `trailview`.
  - Application start URL: the `Url` output. Application ACS URL: `SamlAcsUrl` output. Application SAML audience: `SamlAudience` output.
  - Copy the *IAM Identity Center SAML metadata file* URL into `identityCenter.samlMetadataUrl`, and set `identityCenter.region`.
  - Attribute mappings: `Subject` → `${user:email}` (format `emailAddress`); `email` → `${user:email}`; `name` → `${user:name}`; `groups` → `${user:groups}`.
  - Assign only the group that should use trailview. Optionally set `identityCenter.adminGroupId` so the API also checks the `groups` claim.
  - Redeploy. Local users are then off unless you set `"localUsers": { "enabled": true }`.
- **Account and Identity Center user names:** set `identityCenter.identityStoreId` and `lookupRoleAccount` (the management
  account or a delegated admin), run `AWS_PROFILE=<that-account> scripts/deploy-lookup-role.sh mine.local`, put the printed
  ARN in `lookupRoleArn` and redeploy. Without it, accounts show as IDs.
- **S3 object access by Identity Center users:** `AWS_PROFILE=<management> scripts/enable-data-events.sh --trail <trail> --region <region>`
  (dry run), then add `--apply`. It adds S3 object data events only for `AWSReservedSSO_*` sessions and saves a backup
  for `--rollback`. Re-run when accounts are added.
- **IP allow list:** `allowedCidrs` limits the UI and API to your networks.
- **Organization only:** `organizationId` limits reading to `AWSLogs/<org-id>/` when the bucket holds other trails.

## Operations

- Ingestion delay is CloudTrail's (about 5–15 minutes). Only events after installation are collected; retention is `RetentionDays` / `retentionDays` (DynamoDB TTL).
- Alarms (SNS topic `trailview-alarms`, emailed to the admin email or `alarmEmail`; confirm the subscription email): DLQ messages, ingest errors/throttles/backlog, API errors.
  After fixing a cause, `scripts/redrive-dlq.sh`.
- Budget `trailview-monthly` filters on the `app` tag. Activate `app` as a cost allocation tag in Billing for it to track spend.
- Uninstall: see [Uninstall](#uninstall).

## Security notes

- Optional IP allow list (`allowedCidrs`, IPv4/IPv6 CIDRs): a CloudFront Function returns 403 to all other viewers,
  on both the UI and `/api/*`. It does not cover the Cognito login domain or the API Gateway endpoint itself, which
  stay reachable but are protected by password and JWT respectively. Add an IP via config + redeploy (~1–2 minutes).
- Every API route requires a Cognito JWT (HTTP API JWT authorizer); the API is reached same-origin through CloudFront.
- Cognito has no self sign-up. Sign-in is federated to the Identity Center app and/or local users created by an
  admin (14+ character passwords, TOTP MFA required by default, SRP only, no self-service recovery).
- The raw event endpoint only reads CloudTrail log keys under the trail prefix; Lambda roles can read only that prefix and decrypt only via S3.
- Timeline items store request parameters truncated to 2 KB; CloudTrail already redacts secret values.

## Development

| Path | Contents |
|---|---|
| `services/` | Python 3.12 Lambdas: `normalize` (CloudTrail → timeline records), `ingest` (SQS handler), `enrich` (account/user names), `api` (HTTP API) |
| `infra/` | CDK (TypeScript): `TrailviewStack`, `TrailviewLookupRoleStack`, and the CloudFormation release (`bin/release.ts`) |
| `web/` | React + Vite SPA |
| `scripts/` | `manage-user.sh`, `enable-data-events.sh`, `deploy-lookup-role.sh`, `redrive-dlq.sh`, `build-release.sh` |
| `site/` | The project website |

```sh
npm install
python3 -m venv services/.venv && services/.venv/bin/pip install -e 'services[dev]'
npm test        # pytest + CDK assertions + web tests
npm run lint
```

Try the normalizer on a downloaded log file: `cd services && PYTHONPATH=src .venv/bin/python -m trailview.normalize file.json.gz`.

Release: `git tag v<version> && git push origin v<version>`. The release workflow runs the tests, builds the
template and `trailview-assets.zip` with `scripts/build-release.sh`, and attaches them to a GitHub release.

Background: [implementation plan](docs/PLAN.md), [cost model](docs/COST.md).

## License

trailview is free and open source software, maintained by [Boris Yakimov](https://boris.contact/).
It is licensed under the [GNU General Public License v3.0 or later](LICENSE). There is no charge to use it;
running it incurs only the AWS charges for the resources it deploys in your account (see [COST.md](docs/COST.md)).
