import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { describe, expect, it } from "vitest";
import { loadConfig, type TrailviewConfig, trailKeyPrefix, validateConfig } from "../lib/config.js";
import { LookupRoleStack } from "../lib/lookup-role-stack.js";
import { ASSETS_SHA256_PLACEHOLDER, ReleaseSynthesizer } from "../lib/release.js";
import { TrailviewStack } from "../lib/trailview-stack.js";

const configDir = resolve(import.meta.dirname, "..", "config");
const base = loadConfig("example.full", configDir);
const minimal = loadConfig("example", configDir);
const web = mkdtempSync(join(tmpdir(), "trailview-web-"));
writeFileSync(join(web, "index.html"), "<!doctype html>");

function synth(overrides: Partial<TrailviewConfig> = {}, from: TrailviewConfig = base) {
  const config = validateConfig({ ...from, ...overrides, identityCenter: { ...from.identityCenter, ...overrides.identityCenter } });
  const app = new App();
  const stack = new TrailviewStack(app, "TrailviewStack", {
    env: { account: config.account, region: config.region },
    config,
    webAssetPath: web,
  });
  return Template.fromStack(stack);
}

const withSaml = {
  identityCenter: { ...base.identityCenter, samlMetadataUrl: "https://portal.sso.eu-central-1.amazonaws.com/saml/metadata/abc" },
  lookupRoleArn: "arn:aws:iam::222222222222:role/TrailviewLookupRole",
};

describe("config", () => {
  it("rejects invalid values", () => {
    expect(() => validateConfig({ ...base, account: "123" })).toThrow(/account/);
    expect(() => validateConfig({ ...base, logKmsKeyArn: "alias/x" })).toThrow(/KMS key ARN/);
    expect(() => validateConfig({ ...base, logPrefix: "/x/" })).toThrow(/logPrefix/);
  });
  it("builds the org trail prefix", () => {
    expect(trailKeyPrefix(base)).toBe("AWSLogs/o-exampleorg1/");
    expect(trailKeyPrefix({ ...base, logPrefix: "trail" })).toBe("trail/AWSLogs/o-exampleorg1/");
  });
  it("reads all trails under AWSLogs/ without an organization ID", () => {
    expect(trailKeyPrefix(minimal)).toBe("AWSLogs/");
    expect(trailKeyPrefix({ logPrefix: "trail" })).toBe("trail/AWSLogs/");
  });
  it("needs only account, region and bucket", () => {
    expect(() => validateConfig({ account: "111111111111", region: "us-east-1", logBucketName: "b" })).not.toThrow();
    expect(() => validateConfig({ ...minimal, adminEmail: "nope" })).toThrow(/adminEmail/);
    expect(() => validateConfig({ ...minimal, lookupRoleAccount: "222222222222" })).toThrow(/identityStoreId/);
  });
});

describe("TrailviewStack", () => {
  const t = synth(withSaml);

  it("table: on-demand, TTL, PITR off, tagged", () => {
    t.hasResourceProperties("AWS::DynamoDB::Table", {
      TableName: "trailview-events",
      BillingMode: "PAY_PER_REQUEST",
      TimeToLiveSpecification: { AttributeName: "ttl", Enabled: true },
      PointInTimeRecoverySpecification: { PointInTimeRecoveryEnabled: false },
      Tags: Match.arrayWith([{ Key: "app", Value: "trailview" }]),
    });
  });

  it("every Lambda function carries the tags required by tagging SCPs", () => {
    const fns = t.findResources("AWS::Lambda::Function");
    expect(Object.keys(fns).length).toBeGreaterThanOrEqual(3);
    for (const fn of Object.values(fns)) {
      expect(fn.Properties.Tags).toEqual(expect.arrayContaining([{ Key: "Application", Value: "trailview" }]));
    }
  });

  it("EventBridge rule matches only CloudTrail log files under the org prefix", () => {
    t.hasResourceProperties("AWS::Events::Rule", {
      EventPattern: {
        source: ["aws.s3"],
        "detail-type": ["Object Created"],
        detail: {
          bucket: { name: ["example-cloudtrail-logs"] },
          object: { key: [{ wildcard: "AWSLogs/o-exampleorg1/*/CloudTrail/*.json.gz" }] },
        },
      },
    });
  });

  it("enables EventBridge on the existing bucket without taking over its notifications", () => {
    t.hasResourceProperties("Custom::S3BucketNotifications", {
      BucketName: "example-cloudtrail-logs",
      Managed: false,
      NotificationConfiguration: { EventBridgeConfiguration: {} },
    });
  });

  it("ingest queue has a DLQ and SQS-managed encryption", () => {
    t.hasResourceProperties("AWS::SQS::Queue", {
      QueueName: "trailview-ingest",
      SqsManagedSseEnabled: true,
      RedrivePolicy: { maxReceiveCount: 5, deadLetterTargetArn: Match.anyValue() },
      VisibilityTimeout: 720,
    });
    t.hasResourceProperties("AWS::Lambda::EventSourceMapping", {
      BatchSize: 10,
      FunctionResponseTypes: ["ReportBatchItemFailures"],
    });
  });

  it("log read access is scoped to the trail prefix and KMS via S3", () => {
    const policies = Object.values(t.findResources("AWS::IAM::Policy"));
    const stmts = policies.flatMap((p) => p.Properties.PolicyDocument.Statement);
    const s3Reads = stmts.filter((s) => [s.Action].flat().includes("s3:GetObject") && JSON.stringify(s.Resource).includes("example-cloudtrail-logs"));
    expect(s3Reads.length).toBe(2);
    for (const s of s3Reads) expect(JSON.stringify(s.Resource)).toContain("AWSLogs/o-exampleorg1/*");
    const kms = stmts.filter((s) => s.Action === "kms:Decrypt");
    expect(kms.length).toBe(2);
    for (const s of kms) expect(s.Condition).toEqual({ StringEquals: { "kms:ViaService": "s3.eu-central-1.amazonaws.com" } });
    expect(stmts.some((s) => s.Action === "sts:AssumeRole" && s.Resource === withSaml.lookupRoleArn)).toBe(true);
    expect(stmts.some((s) => s.Action === "*" || s.Resource === "*" && String(s.Action).startsWith("s3:"))).toBe(false);
  });

  it("every API route requires the JWT authorizer", () => {
    const routes = Object.values(t.findResources("AWS::ApiGatewayV2::Route"));
    expect(routes.length).toBe(5);
    for (const r of routes) {
      expect(r.Properties.AuthorizationType).toBe("JWT");
      expect(r.Properties.RouteKey).toMatch(/^GET \/api\//);
    }
    t.hasResourceProperties("AWS::ApiGatewayV2::Authorizer", { AuthorizerType: "JWT" });
    // Same-origin through CloudFront: no CORS configuration on the API.
    t.hasResourceProperties("AWS::ApiGatewayV2::Api", { CorsConfiguration: Match.absent() });
  });

  it("Cognito: no self sign-up, federated only to Identity Center, code flow", () => {
    t.hasResourceProperties("AWS::Cognito::UserPool", {
      AdminCreateUserConfig: { AllowAdminCreateUserOnly: true },
      UserPoolTier: "LITE",
    });
    t.hasResourceProperties("AWS::Cognito::UserPoolIdentityProvider", { ProviderName: "IdentityCenter", ProviderType: "SAML" });
    t.hasResourceProperties("AWS::Cognito::UserPoolClient", {
      GenerateSecret: false,
      AllowedOAuthFlows: ["code"],
      SupportedIdentityProviders: ["IdentityCenter"],
    });
  });

  it("CloudFront: private S3 via OAC, HTTPS, security headers, uncached API", () => {
    t.resourceCountIs("AWS::CloudFront::OriginAccessControl", 1);
    t.hasResourceProperties("AWS::S3::Bucket", {
      PublicAccessBlockConfiguration: { BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true },
    });
    t.hasResourceProperties("AWS::CloudFront::ResponseHeadersPolicy", {
      ResponseHeadersPolicyConfig: {
        SecurityHeadersConfig: Match.objectLike({
          ContentSecurityPolicy: Match.objectLike({ ContentSecurityPolicy: Match.stringLikeRegexp("frame-ancestors 'none'") }),
          FrameOptions: Match.objectLike({ FrameOption: "DENY" }),
          StrictTransportSecurity: Match.objectLike({ AccessControlMaxAgeSec: 31536000 }),
        }),
      },
    });
    t.hasResourceProperties("AWS::CloudFront::Distribution", {
      DistributionConfig: Match.objectLike({
        DefaultCacheBehavior: Match.objectLike({ ViewerProtocolPolicy: "redirect-to-https" }),
        CacheBehaviors: [Match.objectLike({ PathPattern: "/api/*", ViewerProtocolPolicy: "https-only", AllowedMethods: ["GET", "HEAD"] })],
      }),
    });
  });

  it("operations: alarms, 14-day log retention, budget", () => {
    for (const name of ["trailview-dlq-messages", "trailview-ingest-errors", "trailview-ingest-throttles", "trailview-ingest-backlog", "trailview-api-errors"]) {
      t.hasResourceProperties("AWS::CloudWatch::Alarm", { AlarmName: name });
    }
    for (const lg of Object.values(t.findResources("AWS::Logs::LogGroup"))) expect(lg.Properties.RetentionInDays).toBe(14);
    t.hasResourceProperties("AWS::Budgets::Budget", {
      Budget: Match.objectLike({ BudgetLimit: { Amount: 25, Unit: "USD" }, CostFilters: { TagKeyValue: ["user:app$trailview"] } }),
    });
  });

  it("retains data by default", () => {
    t.hasResource("AWS::DynamoDB::Table", { DeletionPolicy: "Retain" });
  });
});

describe("TrailviewStack without Identity Center app yet", () => {
  const t = synth();
  it("creates no IdP and keeps login closed (no self sign-up, no users)", () => {
    t.resourceCountIs("AWS::Cognito::UserPoolIdentityProvider", 0);
    t.hasResourceProperties("AWS::Cognito::UserPoolClient", { SupportedIdentityProviders: ["COGNITO"] });
    t.hasResourceProperties("AWS::Cognito::UserPool", { AdminCreateUserConfig: { AllowAdminCreateUserOnly: true } });
  });
  it("does not allow assuming a lookup role", () => {
    const stmts = Object.values(t.findResources("AWS::IAM::Policy")).flatMap((p) => p.Properties.PolicyDocument.Statement);
    expect(stmts.some((s) => s.Action === "sts:AssumeRole")).toBe(false);
  });
  it("can skip bucket EventBridge enablement", () => {
    synth({ enableBucketEventBridge: false }).resourceCountIs("Custom::S3BucketNotifications", 0);
  });
});

describe("IP allow list", () => {
  it("public when unset: no API function, web function has no check", () => {
    const t = synth();
    t.resourceCountIs("AWS::CloudFront::Function", 1);
    const fn = Object.values(t.findResources("AWS::CloudFront::Function"))[0];
    expect(fn.Properties.FunctionCode).not.toContain("statusCode: 403");
  });

  it("restricts both the web and API behaviors", () => {
    const t = synth({ allowedCidrs: ["84.238.141.124/32", "2001:db8::/32"] });
    const fns = Object.values(t.findResources("AWS::CloudFront::Function"));
    expect(fns).toHaveLength(2);
    for (const f of fns) expect(f.Properties.FunctionCode).toContain("statusCode: 403");
    const dist = Object.values(t.findResources("AWS::CloudFront::Distribution"))[0].Properties.DistributionConfig;
    expect(dist.DefaultCacheBehavior.FunctionAssociations).toHaveLength(1);
    expect(dist.CacheBehaviors[0].FunctionAssociations).toHaveLength(1);
    expect(dist.CacheBehaviors[0].FunctionAssociations[0].EventType).toBe("viewer-request");
  });

  it("rejects invalid or open-to-all entries", () => {
    expect(() => validateConfig({ ...base, allowedCidrs: ["0.0.0.0/0"] })).toThrow(/allowedCidrs/);
    expect(() => validateConfig({ ...base, allowedCidrs: ["1.2.3.4/40"] })).toThrow(/allowedCidrs/);
  });
});

describe("local Cognito users", () => {
  const webConfig = (overrides: Partial<TrailviewConfig>) => {
    const config = validateConfig({ ...base, ...overrides });
    return new TrailviewStack(new App(), "S", { env: { account: config.account, region: config.region }, config, webAssetPath: web }).webConfig;
  };

  it("enabled alone: Cognito login, strong passwords, TOTP MFA required, no self sign-up", () => {
    const t = synth({ localUsers: { enabled: true } });
    t.hasResourceProperties("AWS::Cognito::UserPool", {
      AdminCreateUserConfig: { AllowAdminCreateUserOnly: true },
      MfaConfiguration: "ON",
      EnabledMfas: ["SOFTWARE_TOKEN_MFA"],
      Policies: {
        PasswordPolicy: Match.objectLike({
          MinimumLength: 14,
          RequireSymbols: true,
          RequireNumbers: true,
          RequireUppercase: true,
          RequireLowercase: true,
          TemporaryPasswordValidityDays: 3,
        }),
      },
    });
    t.hasResourceProperties("AWS::Cognito::UserPoolClient", {
      SupportedIdentityProviders: ["COGNITO"],
      ExplicitAuthFlows: ["ALLOW_USER_SRP_AUTH", "ALLOW_REFRESH_TOKEN_AUTH"],
    });
  });

  it("can relax MFA explicitly", () => {
    synth({ localUsers: { enabled: true, mfa: "optional" } }).hasResourceProperties("AWS::Cognito::UserPool", {
      MfaConfiguration: "OPTIONAL",
    });
  });

  it("alongside Identity Center: both providers, login page not skipped", () => {
    const t = synth({ ...withSaml, localUsers: { enabled: true } });
    t.hasResourceProperties("AWS::Cognito::UserPoolClient", { SupportedIdentityProviders: ["COGNITO", "IdentityCenter"] });
    expect(webConfig({ ...withSaml, localUsers: { enabled: true } }).identityProvider).toBeNull();
  });

  it("disabled with Identity Center: federated only and login goes straight to Identity Center", () => {
    const t = synth({ ...withSaml, localUsers: { enabled: false } });
    t.hasResourceProperties("AWS::Cognito::UserPoolClient", { SupportedIdentityProviders: ["IdentityCenter"] });
    expect(webConfig({ ...withSaml, localUsers: { enabled: false } }).identityProvider).toBe("IdentityCenter");
  });

  it("rejects an invalid MFA mode", () => {
    expect(() => validateConfig({ ...base, localUsers: { enabled: true, mfa: "sms" as "off" } })).toThrow(/localUsers.mfa/);
  });
});

describe("LookupRoleStack", () => {
  it("trusts only the ingest role and grants read-only lookups", () => {
    const app = new App();
    const t = Template.fromStack(new LookupRoleStack(app, "L", { env: { account: "222222222222", region: "eu-central-1" }, config: base }));
    t.hasResourceProperties("AWS::IAM::Role", {
      RoleName: "TrailviewLookupRole",
      AssumeRolePolicyDocument: {
        Statement: [
          Match.objectLike({
            Condition: { ArnEquals: { "aws:PrincipalArn": "arn:aws:iam::111111111111:role/trailview-ingest" } },
          }),
        ],
      },
    });
    const stmts = Object.values(t.findResources("AWS::IAM::Policy")).flatMap((p) => p.Properties.PolicyDocument.Statement);
    const actions = stmts.flatMap((s) => [s.Action].flat());
    expect(actions.sort()).toEqual(["identitystore:DescribeUser", "identitystore:GetUserId", "organizations:ListAccounts"]);
  });
});

describe("TrailviewStack with the minimal config (any account, any trail)", () => {
  const t = synth({}, minimal);

  it("matches log files of organization and single-account trails", () => {
    t.hasResourceProperties("AWS::Events::Rule", {
      EventPattern: Match.objectLike({
        detail: { bucket: { name: ["example-cloudtrail-logs"] }, object: { key: [{ wildcard: "AWSLogs/*/CloudTrail/*.json.gz" }] } },
      }),
    });
  });

  it("decrypts SSE-KMS logs only through S3 when no key is configured", () => {
    t.hasResourceProperties("AWS::IAM::Policy", {
      PolicyDocument: {
        Statement: Match.arrayWith([
          Match.objectLike({
            Action: "kms:Decrypt",
            Resource: "*",
            Condition: { StringEquals: { "kms:ViaService": "s3.eu-central-1.amazonaws.com" } },
          }),
        ]),
      },
    });
  });

  it("creates the first admin as a local user and emails the sign-in URL", () => {
    t.hasResourceProperties("AWS::Cognito::UserPoolUser", {
      Username: "admin@example.com",
      DesiredDeliveryMediums: ["EMAIL"],
    });
    t.hasResourceProperties("AWS::Cognito::UserPoolClient", { SupportedIdentityProviders: ["COGNITO"] });
    t.hasResourceProperties("AWS::Cognito::UserPool", {
      AdminCreateUserConfig: Match.objectLike({
        AllowAdminCreateUserOnly: true,
        InviteMessageTemplate: Match.objectLike({ EmailSubject: "Your trailview account" }),
      }),
    });
  });

  it("records IAM users and sends alarms to the admin", () => {
    t.hasResourceProperties("AWS::Lambda::Function", {
      FunctionName: "trailview-ingest",
      Environment: { Variables: Match.objectLike({ TRACK_IAM_USERS: "true", IDENTITY_STORE_ID: "" }) },
    });
    t.hasResourceProperties("AWS::SNS::Subscription", { Protocol: "email", Endpoint: "admin@example.com" });
  });

  it("tags resources with app=trailview by default", () => {
    t.hasResourceProperties("AWS::DynamoDB::Table", { Tags: [{ Key: "app", Value: "trailview" }] });
  });
});

describe("CloudFormation release (no CDK needed to deploy)", () => {
  const app = new App({ context: { "aws:cdk:enable-path-metadata": false } });
  const stack = new TrailviewStack(app, "trailview", {
    synthesizer: new ReleaseSynthesizer(),
    analyticsReporting: false,
    release: { version: "1.2.3", assetsUrl: "https://example.com/trailview-assets.zip" },
    webAssetPath: web,
  });
  const t = Template.fromStack(stack);
  const json = JSON.stringify(t.toJSON());

  it("asks only for the bucket and admin email; the rest has defaults", () => {
    const params = t.toJSON().Parameters as Record<string, { Default?: unknown }>;
    expect(Object.keys(params).sort()).toEqual(
      ["AdminEmail", "AssetsUrl", "LogBucketName", "LogPrefix", "RetentionDays", "TrackIamUsers"].sort(),
    );
    const required = Object.entries(params).filter(([, p]) => p.Default === undefined).map(([k]) => k);
    expect(required.sort()).toEqual(["AdminEmail", "LogBucketName"]);
  });

  it("does not depend on CDK bootstrap", () => {
    expect(json).not.toMatch(/cdk-hnb659fds|BootstrapVersion|AWS::CDK::Metadata/);
  });

  it("loads all code from the staging bucket after the checksum-verified fetch", () => {
    t.hasResourceProperties("Custom::TrailviewAssets", {
      Url: { Ref: "AssetsUrl" },
      Sha256: ASSETS_SHA256_PLACEHOLDER,
      Version: "1.2.3",
    });
    const fns = t.findResources("AWS::Lambda::Function");
    for (const [id, fn] of Object.entries(fns)) {
      if (fn.Properties.Code.ZipFile) continue;
      expect(fn.Properties.Code.S3Bucket).toEqual({ Ref: "ReleaseAssets" });
      expect(fn.DependsOn, id).toContain("Assets");
    }
  });

  it("uses the parameters at deploy time", () => {
    t.hasResourceProperties("AWS::Lambda::Function", {
      FunctionName: "trailview-ingest",
      Environment: {
        Variables: Match.objectLike({
          LOG_BUCKET: { Ref: "LogBucketName" },
          RETENTION_DAYS: { Ref: "RetentionDays" },
          TRACK_IAM_USERS: { Ref: "TrackIamUsers" },
        }),
      },
    });
    t.hasResourceProperties("AWS::Cognito::UserPoolUser", { Username: { Ref: "AdminEmail" } });
  });
});
