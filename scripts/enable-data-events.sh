#!/usr/bin/env bash
# Add S3 object data events for Identity Center (AWSReservedSSO_*) sessions to the org trail,
# keeping ALL management events. Run with credentials for the management account (SCPs on
# member accounts may deny cloudtrail:PutEventSelectors / UpdateTrail).
#
#   scripts/enable-data-events.sh --trail <trail-arn-or-name> --region <home-region> [--apply]
#   scripts/enable-data-events.sh --trail <...> --region <...> --rollback <backup.json> --apply
#
# Without --apply it prints the selectors it would set. The current selectors are saved to
# ./trail-selectors-backup-<timestamp>.json before any change. Re-run after adding accounts.
# If the trail is managed by Terraform, mirror the result in its advanced_event_selector blocks
# or the next apply will revert it.
set -euo pipefail

TRAIL="" REGION="" APPLY=0 ROLLBACK=""
while [[ $# -gt 0 ]]; do
  case "$1" in
    --trail) TRAIL="$2"; shift 2 ;;
    --region) REGION="$2"; shift 2 ;;
    --apply) APPLY=1; shift ;;
    --rollback) ROLLBACK="$2"; shift 2 ;;
    *) echo "unknown argument: $1" >&2; exit 2 ;;
  esac
done
[[ -n "$TRAIL" && -n "$REGION" ]] || { echo "usage: $0 --trail <arn|name> --region <region> [--apply] [--rollback file]" >&2; exit 2; }

if [[ -n "$ROLLBACK" ]]; then
  [[ $APPLY -eq 1 ]] || { echo "rollback requires --apply"; exit 2; }
  if jq -e '.AdvancedEventSelectors' "$ROLLBACK" >/dev/null; then
    aws cloudtrail put-event-selectors --region "$REGION" --trail-name "$TRAIL" \
      --advanced-event-selectors "$(jq -c '.AdvancedEventSelectors' "$ROLLBACK")"
  else
    aws cloudtrail put-event-selectors --region "$REGION" --trail-name "$TRAIL" \
      --event-selectors "$(jq -c '.EventSelectors' "$ROLLBACK")"
  fi
  echo "restored selectors from $ROLLBACK"; exit 0
fi

ACCOUNTS=$(aws organizations list-accounts --query 'Accounts[?Status==`ACTIVE`].Id' --output text)
PREFIXES=$(for a in $ACCOUNTS; do echo "arn:aws:sts::${a}:assumed-role/AWSReservedSSO_"; done | jq -R . | jq -sc .)

SELECTORS=$(jq -nc --argjson p "$PREFIXES" '[
  {Name: "All management events", FieldSelectors: [{Field: "eventCategory", Equals: ["Management"]}]},
  {Name: "trailview: S3 object access by Identity Center users", FieldSelectors: [
    {Field: "eventCategory", Equals: ["Data"]},
    {Field: "resources.type", Equals: ["AWS::S3::Object"]},
    {Field: "userIdentity.arn", StartsWith: $p}
  ]}
]')

echo "Accounts: $(wc -w <<<"$ACCOUNTS")"
echo "$SELECTORS" | jq .
if [[ $APPLY -eq 0 ]]; then echo "dry run; add --apply to set these selectors"; exit 0; fi

BACKUP="trail-selectors-backup-$(date -u +%Y%m%dT%H%M%SZ).json"
aws cloudtrail get-event-selectors --region "$REGION" --trail-name "$TRAIL" > "$BACKUP"
echo "saved current selectors to $BACKUP"
aws cloudtrail put-event-selectors --region "$REGION" --trail-name "$TRAIL" --advanced-event-selectors "$SELECTORS" >/dev/null
echo "applied. Roll back with: $0 --trail $TRAIL --region $REGION --rollback $BACKUP --apply"
