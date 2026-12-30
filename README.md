# trailview

trailview: per-user activity timeline for AWS Organizations users managed via IAM Identity Center, built from the organization CloudTrail trail.
It shows sign-ins, the accounts and permission sets used, every API call, and S3 object access as a timeline per user.
Serverless and pay-per-use, deployed into the Log Archive account.

- [Implementation plan](docs/PLAN.md)
- [Cost model](docs/COST.md)

## Layout

| Path | Contents |
|---|---|
| `services/` | Python 3.12 Lambdas: `normalize` (CloudTrail → timeline records), `ingest` (SQS handler), `enrich` (account/user names), `api` (HTTP API) |
| `infra/` | CDK (TypeScript): `TrailviewStack` (Log Archive account), `TrailviewLookupRoleStack` (lookup account) |
| `web/` | React + Vite SPA |
| `scripts/` | `enable-data-events.sh`, `deploy-lookup-role.sh`, `redrive-dlq.sh` |

## Development

```sh
npm install
python3 -m venv services/.venv && services/.venv/bin/pip install -e 'services[dev]'
npm test        # pytest + CDK assertions + web tests
npm run lint
```

Try the normalizer on a downloaded log file: `cd services && PYTHONPATH=src .venv/bin/python -m trailview.normalize file.json.gz`.

## Deploy

1. Copy `infra/config/example.json` to `infra/config/<name>.local.json` (git-ignored) and fill it in:
   bucket, Organization ID, log KMS key ARN (not alias), Identity Store ID, and the tags your SCPs require.
   Leave `samlMetadataUrl` and `lookupRoleArn` empty on the first deploy.
2. Deploy into the Log Archive account (bucket region):
   ```sh
   export AWS_PROFILE=<log-archive-profile>
   npx -w infra cdk bootstrap aws://<account>/<region>
   npm run build -w web
   npx -w infra cdk deploy TrailviewStack -c config=<name>.local
   ```
   This turns on S3 → EventBridge notifications for the log bucket. Existing notification targets are preserved.
   The log KMS key policy must let IAM policies in this account grant `kms:Decrypt`; if it doesn't, add the
   `trailview-ingest` and `trailview-api` roles (stack outputs) to the key policy.
3. Sign-in. Pick one, or use both:
   - **Local Cognito users (temporary).** Set `"localUsers": { "enabled": true, "mfa": "required" }`, redeploy, then
     `AWS_PROFILE=<log-archive> scripts/manage-user.sh create <email>`. The user gets a temporary password by email
     (valid 3 days). At first sign-in they choose a new password (at least 14 characters, all character classes) and
     enroll an authenticator app (TOTP). Other commands: `list`, `reset`, `disable`, `delete`. There is no self sign-up
     and no self-service password recovery. When Identity Center is set up, set `enabled: false` and delete the local users.
   - **Identity Center application** (console, in the Identity Center admin account):
     - Applications → Add application → *I have an application I want to set up* → SAML 2.0, name `trailview`.
     - Application start URL: the `Url` output. Application ACS URL: `SamlAcsUrl` output. Application SAML audience: `SamlAudience` output.
     - Copy the *IAM Identity Center SAML metadata file* URL into `identityCenter.samlMetadataUrl`.
     - Attribute mappings: `Subject` → `${user:email}` (format `emailAddress`); `email` → `${user:email}`; `name` → `${user:name}`; `groups` → `${user:groups}`.
     - Assigned users and groups: only the admin group. Users outside it can't get past Identity Center.
     - Optional defense in depth: set `identityCenter.adminGroupId` to the group's ID; the API then also checks the `groups` claim.
       Local users have no `groups` claim, so leave it empty while local users are enabled.
     - Redeploy `TrailviewStack`. With local users disabled, sign-in goes straight to Identity Center; with both enabled,
       the Cognito login page offers both.
   - Without either, the UI has no working sign-in (no users, no self sign-up).
4. Optional, for display and account names: `AWS_PROFILE=<lookup-account> scripts/deploy-lookup-role.sh <name>.local`,
   put the printed ARN in `lookupRoleArn`, redeploy. The role trusts only `trailview-ingest` and can only
   list accounts and read Identity Store users. Without it, accounts show as IDs.
5. Optional, for S3 object access: `AWS_PROFILE=<management> scripts/enable-data-events.sh --trail <trail> --region <region>`
   (dry run), then add `--apply`. It keeps all management events, adds S3 object data events only for
   `AWSReservedSSO_*` sessions, and saves a backup for `--rollback`. Re-run when accounts are added.
   If the trail is managed by Terraform, mirror the selectors there or the next apply reverts them.

## Operations

- Ingestion delay is CloudTrail's (about 5–15 minutes). Only events after deployment are collected; retention is `retentionDays` (DynamoDB TTL).
- Alarms (SNS topic `trailview-alarms`, email via `alarmEmail`): DLQ messages, ingest errors/throttles/backlog, API errors.
  After fixing a cause, `scripts/redrive-dlq.sh`.
- Budget `trailview-monthly` filters on the `app` tag. Activate `app` as a cost allocation tag in Billing for it to track spend.
- Teardown: `npx -w infra cdk destroy TrailviewStack -c config=<name>.local`. With `removalPolicy: "retain"` (default)
  the table, user pool and web bucket are kept. The log bucket's EventBridge setting is left on; turn it off
  with `aws s3api put-bucket-notification-configuration` if nothing else uses it.

## Security notes

- Optional IP allow list (`allowedCidrs`, IPv4/IPv6 CIDRs): a CloudFront Function returns 403 to all other viewers,
  on both the UI and `/api/*`. It does not cover the Cognito login domain or the API Gateway endpoint itself, which
  stay reachable but are protected by password and JWT respectively. Add an IP via config + redeploy (~1–2 minutes).
- Every API route requires a Cognito JWT (HTTP API JWT authorizer); the API is reached same-origin through CloudFront.
- Cognito has no self sign-up. Sign-in is federated to the Identity Center app and/or local users created by an
  admin (14+ character passwords, TOTP MFA required by default, SRP only, no self-service recovery).
- The raw event endpoint only reads CloudTrail log keys under the trail prefix; Lambda roles can read only that prefix and decrypt only via S3.
- Timeline items store request parameters truncated to 2 KB; CloudTrail already redacts secret values.

## License

trailview is free and open source software, maintained by [Boris Yakimov](https://boris.contact/).
It is licensed under the [GNU General Public License v3.0 or later](LICENSE). There is no charge to use it;
running it incurs only the AWS charges for the resources it deploys in your account (see [COST.md](docs/COST.md)).
