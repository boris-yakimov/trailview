import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseCidr } from "./ip-allowlist.js";

/** Deployment configuration. See config/example.json. */
export interface TrailviewConfig {
  /** Account that owns the CloudTrail bucket; trailview is deployed here. */
  account: string;
  /** Region of the CloudTrail bucket; trailview is deployed here. */
  region: string;
  /** CloudTrail log bucket name. */
  logBucketName: string;
  /** Optional trail S3 key prefix (without trailing slash). Empty when the trail has none. */
  logPrefix?: string;
  /**
   * Optional Organization ID (o-...). When set, only organization trail logs under AWSLogs/<org>/ are read.
   * When unset, every trail log under AWSLogs/ is read (organization and single-account trails).
   */
  organizationId?: string;
  /**
   * Optional KMS key ARN of SSE-KMS encrypted logs, to scope kms:Decrypt to that key. When unset, Decrypt is
   * allowed for any key but only through S3 in this region, i.e. only for log objects the roles can read.
   */
  logKmsKeyArn?: string;
  /** Email of the first admin. A local user is created and gets a temporary password by email. */
  adminEmail?: string;
  /** Also record IAM users and the root user (not only Identity Center users). Default true. */
  trackIamUsers?: boolean;
  /** Turn on S3 -> EventBridge for the log bucket (preserves existing notifications). Default true. */
  enableBucketEventBridge?: boolean;
  /** Optional Identity Center settings: SSO sign-in and user display names. */
  identityCenter?: {
    identityStoreId?: string;
    region?: string;
    /** SAML metadata URL of the trailview customer-managed application. Leave empty until created. */
    samlMetadataUrl?: string;
    /** Optional group ID; when set, the API also requires it in the token's custom:groups claim. */
    adminGroupId?: string;
  };
  /** ARN of TrailviewLookupRole (Organizations + Identity Store read). Optional; without it no names are resolved. */
  lookupRoleArn?: string;
  /**
   * Local Cognito users, created by an admin (adminEmail, scripts/manage-user.sh); there is no self
   * sign-up. Default: enabled unless Identity Center sign-in (samlMetadataUrl) is configured.
   */
  localUsers?: {
    enabled: boolean;
    /** TOTP MFA for local users. Default "required". */
    mfa?: "required" | "optional" | "off";
  };
  /** Account that will host TrailviewLookupRole (used by TrailviewLookupRoleStack). */
  lookupRoleAccount?: string;
  /** Event retention in days. Default 90. */
  retentionDays?: number;
  /** Email for alarms and budget notifications. Optional. */
  alarmEmail?: string;
  /**
   * IPv4/IPv6 addresses or CIDRs allowed to reach the UI and API through CloudFront.
   * Empty or unset = public. Enforced by a CloudFront Function (403 for other IPs).
   */
  allowedCidrs?: string[];
  /** Monthly budget in USD for the app=trailview tag. Default 25. */
  monthlyBudgetUsd?: number;
  /** Tags applied to every resource (must satisfy org tagging SCPs). Default { app: "trailview" }. */
  tags?: Record<string, string>;
  /** "retain" (default) or "destroy" for the DynamoDB table and web bucket. */
  removalPolicy?: "retain" | "destroy";
  /** Extra OAuth callback/logout URLs (e.g. http://localhost:5173/). */
  extraCallbackUrls?: string[];
}

const ACCOUNT = /^\d{12}$/;

export function validateConfig(c: TrailviewConfig): TrailviewConfig {
  const errors: string[] = [];
  if (!ACCOUNT.test(c.account ?? "")) errors.push("account must be a 12-digit account ID");
  if (!/^[a-z]{2}(-[a-z]+)+-\d$/.test(c.region ?? "")) errors.push("region is invalid");
  if (c.organizationId && !/^o-[a-z0-9]{10,32}$/.test(c.organizationId)) errors.push("organizationId is invalid");
  if (!c.logBucketName) errors.push("logBucketName is required");
  if (c.logKmsKeyArn && !/^arn:aws[a-z-]*:kms:[a-z0-9-]+:\d{12}:key\/[a-f0-9-]+$/.test(c.logKmsKeyArn))
    errors.push("logKmsKeyArn must be a KMS key ARN (not an alias)");
  if (c.adminEmail && !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(c.adminEmail)) errors.push("adminEmail is invalid");
  const ic = c.identityCenter ?? {};
  if ((ic.identityStoreId || ic.samlMetadataUrl) && !ic.region) errors.push("identityCenter.region is required");
  if ((c.lookupRoleArn || c.lookupRoleAccount) && !ic.identityStoreId)
    errors.push("identityCenter.identityStoreId is required with a lookup role");
  if (c.identityCenter?.samlMetadataUrl && !c.identityCenter.samlMetadataUrl.startsWith("https://"))
    errors.push("identityCenter.samlMetadataUrl must be https");
  if (c.lookupRoleArn && !/^arn:aws[a-z-]*:iam::\d{12}:role\/.+$/.test(c.lookupRoleArn))
    errors.push("lookupRoleArn is invalid");
  if (c.lookupRoleAccount && !ACCOUNT.test(c.lookupRoleAccount)) errors.push("lookupRoleAccount is invalid");
  if (c.logPrefix && (c.logPrefix.startsWith("/") || c.logPrefix.endsWith("/")))
    errors.push("logPrefix must not start or end with '/'");
  if (c.retentionDays !== undefined && (c.retentionDays < 1 || c.retentionDays > 3650))
    errors.push("retentionDays must be 1..3650");
  if (c.localUsers?.mfa && !["required", "optional", "off"].includes(c.localUsers.mfa))
    errors.push("localUsers.mfa must be required, optional or off");
  for (const cidr of c.allowedCidrs ?? []) {
    try {
      parseCidr(cidr);
    } catch (e) {
      errors.push(`allowedCidrs: ${(e as Error).message}`);
    }
  }
  if (c.tags && Object.keys(c.tags).length === 0) errors.push("tags must not be empty when set");
  if (errors.length) throw new Error(`Invalid trailview config:\n - ${errors.join("\n - ")}`);
  return c;
}

export function loadConfig(name: string, dir = resolve(import.meta.dirname, "..", "config")): TrailviewConfig {
  const file = resolve(dir, `${name}.json`);
  return validateConfig(JSON.parse(readFileSync(file, "utf8")) as TrailviewConfig);
}

/** S3 key prefix under which trail log files are written. */
export function trailKeyPrefix(c: Pick<TrailviewConfig, "logPrefix" | "organizationId">): string {
  return `${c.logPrefix ? `${c.logPrefix}/` : ""}AWSLogs/${c.organizationId ? `${c.organizationId}/` : ""}`;
}

export const DEFAULT_TAGS: Record<string, string> = { app: "trailview" };

/** Local users are on by default, unless Identity Center sign-in is configured. */
export function localUsersEnabled(c: TrailviewConfig): boolean {
  return c.localUsers?.enabled ?? !c.identityCenter?.samlMetadataUrl;
}
