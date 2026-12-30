#!/usr/bin/env bash
# Manage local trailview (Cognito) users. Run with credentials for the account trailview is deployed in.
#
#   scripts/manage-user.sh create  <email>   # emails a temporary password
#   scripts/manage-user.sh reset   <email>   # new temporary password by email
#   scripts/manage-user.sh disable <email>
#   scripts/manage-user.sh delete  <email>
#   scripts/manage-user.sh list
#
# Region: AWS_REGION, else your CLI default. Stack name: TRAILVIEW_STACK (default TrailviewStack).
#
# On first sign-in the user sets a new password and, with MFA required, enrolls an authenticator app.
# Cognito's default email sender is limited to 50 emails per day; check spam if the invite doesn't arrive.
set -euo pipefail

REGION="${AWS_REGION:-${AWS_DEFAULT_REGION:-$(aws configure get region || true)}}"
[[ -n "$REGION" ]] || { echo "set AWS_REGION to the region trailview is deployed in" >&2; exit 1; }
STACK="${TRAILVIEW_STACK:-TrailviewStack}"
POOL_ID=$(aws cloudformation describe-stacks --region "$REGION" --stack-name "$STACK" \
  --query 'Stacks[0].Outputs[?OutputKey==`UserPoolId`].OutputValue' --output text)
[[ "$POOL_ID" =~ ^[a-z0-9-]+_[A-Za-z0-9]+$ ]] || { echo "$STACK UserPoolId not found in $REGION" >&2; exit 1; }

cmd="${1:-}"; email="${2:-}"
need_email() { [[ "$email" =~ ^[^@[:space:]]+@[^@[:space:]]+\.[^@[:space:]]+$ ]] || { echo "a valid email is required" >&2; exit 2; }; }
cog() { aws cognito-idp --region "$REGION" "$@"; }

case "$cmd" in
  create)
    need_email
    cog admin-create-user --user-pool-id "$POOL_ID" --username "$email" \
      --user-attributes Name=email,Value="$email" Name=email_verified,Value=true \
      --desired-delivery-mediums EMAIL --query 'User.UserStatus' --output text
    echo "invited $email; a temporary password was emailed (valid 3 days)"
    ;;
  reset)
    need_email
    # Re-sends an invite with a new temporary password (works while the user has not signed in yet).
    if [[ "$(cog admin-get-user --user-pool-id "$POOL_ID" --username "$email" --query UserStatus --output text)" == "FORCE_CHANGE_PASSWORD" ]]; then
      cog admin-create-user --user-pool-id "$POOL_ID" --username "$email" --message-action RESEND \
        --desired-delivery-mediums EMAIL >/dev/null
    else
      # Account recovery is disabled, so generate a temporary password and email it via a fresh invite.
      cog admin-delete-user --user-pool-id "$POOL_ID" --username "$email"
      cog admin-create-user --user-pool-id "$POOL_ID" --username "$email" \
        --user-attributes Name=email,Value="$email" Name=email_verified,Value=true \
        --desired-delivery-mediums EMAIL >/dev/null
    fi
    echo "sent a new temporary password to $email (MFA must be enrolled again)"
    ;;
  disable)
    need_email
    cog admin-disable-user --user-pool-id "$POOL_ID" --username "$email"
    cog admin-user-global-sign-out --user-pool-id "$POOL_ID" --username "$email"
    echo "disabled $email and revoked refresh tokens (ID tokens already issued expire within 1 hour)"
    ;;
  delete)
    need_email
    cog admin-user-global-sign-out --user-pool-id "$POOL_ID" --username "$email" || true
    cog admin-delete-user --user-pool-id "$POOL_ID" --username "$email"
    echo "deleted $email"
    ;;
  list)
    cog list-users --user-pool-id "$POOL_ID" \
      --query 'Users[].[Attributes[?Name==`email`]|[0].Value,UserStatus,Enabled,UserCreateDate]' --output table
    ;;
  *)
    sed -n '2,11p' "$0"; exit 2 ;;
esac
