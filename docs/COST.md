# trailview: Cost Model

These are estimates using us-east-1 list prices, before free tier. Verify with the [AWS Pricing Calculator](https://calculator.aws/) for your region and real volumes.

## Assumptions

- Per Identity Center user: about 5,000 management events per day (console use is heavy on Describe/List) plus about 1,000 S3 data events per day, so about 6,000 stored events per day, or 180k per month.
- Average stored item about 1.5 KB. DynamoDB rounds writes up to the next 1 KB, so each write costs 2 WRU. 90-day retention.
- Per account: about 50k CloudTrail log files per month (across active regions, roughly one file per region per 5 minutes when activity exists).
- Ingest Lambda: 512 MB and about 300 ms per file.
- SQS: about 3 requests per log file (send, receive, delete).
- S3 Bucket Key enabled on the Log Archive bucket.
- A few admins use the UI, so API, CloudFront, and Cognito usage is negligible. Cognito federated (SAML) users are free up to 50 MAU on the Lite tier.

## Unit costs

| Component | Driver | Unit price | Monthly per unit |
|---|---|---|---|
| CloudTrail S3 data events (filtered to SSO users) | 30k/user | $0.10 per 100k | ~$0.03 per user |
| DynamoDB on-demand writes | 360k WRU/user (180k items × 2 WRU) | $0.625 per M WRU | ~$0.23 per user |
| DynamoDB storage (90 days) | ~0.8 GB/user | $0.25 per GB-month | ~$0.20 per user |
| User-driven subtotal | | | ~$0.45 per user |
| S3 GET on log files | 50k/account | $0.0004 per 1k | ~$0.02 per account |
| SQS | 150k requests/account | $0.40 per M | ~$0.06 per account |
| Lambda (requests + duration) | 50k files/account, 7,500 GB-s | $0.20 per M + $0.0000166667 per GB-s | ~$0.14 per account |
| KMS Decrypt (only if Bucket Key is off) | 50k/account | $0.03 per 10k | +$0.15 per account |
| Account-driven subtotal | | | ~$0.22 per account (~$0.37 without Bucket Key) |
| Fixed: CloudWatch Logs (14-day retention), HTTP API, CloudFront, S3 SPA, Cognito, EventBridge (S3 events free) | | | ~$1–5 |
| Management events | already logged by the existing trail (first copy free) | | $0 |

## Formula

```text
monthly ≈ users × U + accounts × A + fixed

U (per user)    = data_events × $0.10/100k
                + items × WRU_per_item × $0.625/M
                + items × 3 months × item_KB / 1,048,576 × $0.25/GB
A (per account) = files × ($0.0004/1k + 3 × $0.40/M + $0.20/M + mem_GB × sec × $0.0000166667)
                + files × $0.03/10k   (only without Bucket Key)

Defaults: U ≈ $0.45, A ≈ $0.22, fixed ≈ $1–5
```

## Estimates by organization size

| Org size | Accounts | IdC users | User-driven | Account-driven | Fixed | Est. monthly |
|---|---|---|---|---|---|---|
| Small | 5 | 10 | ~$4.50 | ~$1 | ~$1 | ~$6–7 (free tier may cover much of the Lambda and SQS) |
| Medium | 20 | 20 | ~$9 | ~$4.50 | ~$2 | ~$15 |
| Large | 100 | 100 | ~$45 | ~$22 | ~$3 | ~$70 |
| Very large | 500 | 500 | ~$225 | ~$110 | ~$5 | ~$340 |

## Sensitivity and notes

- Heavy console users (10k+ events per day) roughly double the user-driven cost.
- Log files per account is the main account-driven variable. If CloudTrail delivers from all ~17 enabled regions every 5 minutes, files reach ~150k per account per month, which triples the account-driven cost.
- Without S3 Bucket Key, add about $0.15 per account per month.
- The `userIdentity.arn` filter on data-event selectors is essential. Logging all S3 data events org-wide bills workload traffic at $0.10 per 100k and can easily dominate the total.
- Storage is the largest user-driven line. Longer retention scales roughly linearly (1 year ≈ 4× storage).
- Keeping items at or under 1 KB (tighter request parameter truncation) halves write cost.
- At the very-large tier, consider storing normalized events as partitioned Parquet in S3 and querying with Athena ($5/TB scanned) instead of DynamoDB, or storing only write and data events in DynamoDB and serving read-only calls from Athena on demand.

## Cost guardrails

Implemented in Task 9 of [PLAN.md](PLAN.md):

- AWS Budgets alert on tag `app=trailview` (default $25/month, configurable).
- CloudWatch Logs retention of 14 days.
- Alarms on DLQ depth and Lambda errors and throttles, which also catch runaway retries.
