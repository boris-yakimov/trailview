#!/usr/bin/env bash
# Move messages from the trailview ingest DLQ back to the ingest queue after fixing the cause.
#   AWS_PROFILE=<log-archive> scripts/redrive-dlq.sh [region]
set -euo pipefail
REGION="${1:-${AWS_REGION:-eu-central-1}}"
ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
DLQ_ARN="arn:aws:sqs:${REGION}:${ACCOUNT}:trailview-ingest-dlq"
SRC_ARN="arn:aws:sqs:${REGION}:${ACCOUNT}:trailview-ingest"
aws sqs start-message-move-task --region "$REGION" --source-arn "$DLQ_ARN" --destination-arn "$SRC_ARN"
echo "redrive started; check progress with: aws sqs list-message-move-tasks --source-arn $DLQ_ARN --region $REGION"
