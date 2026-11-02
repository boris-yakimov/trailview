#!/usr/bin/env bash
# Deploy TrailviewLookupRole into the lookup account (management account, or the account that is
# delegated admin for Organizations + Identity Center). Uses plain CloudFormation, no bootstrap.
#   AWS_PROFILE=<lookup-account> scripts/deploy-lookup-role.sh <config-name>
# Then set "lookupRoleArn" in infra/config/<config-name>.json and redeploy TrailviewStack.
set -euo pipefail
CONFIG="${1:?config name, e.g. itgix.local}"
cd "$(dirname "$0")/../infra"
npx cdk synth TrailviewLookupRoleStack -c config="$CONFIG" -q
REGION=$(jq -r '.identityCenter.region' "config/${CONFIG}.json")
aws cloudformation deploy --region "$REGION" --stack-name TrailviewLookupRoleStack \
  --template-file cdk.out/TrailviewLookupRoleStack.template.json --capabilities CAPABILITY_NAMED_IAM
aws cloudformation describe-stacks --region "$REGION" --stack-name TrailviewLookupRoleStack \
  --query 'Stacks[0].Outputs[?OutputKey==`LookupRoleArn`].OutputValue' --output text
