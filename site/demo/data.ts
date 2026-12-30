/** Fictional accounts, users and events for the demo recording. Nothing here comes from a real organization. */
import type { Accounts, Action, TrailEvent, UserSummary } from "../../web/src/types";

export const accounts: Accounts = {
  "111111111111": "prod",
  "222222222222": "staging",
  "333333333333": "sandbox",
  "999999999999": "management",
};

const MGMT = "999999999999";
const IP = "203.0.113.24";
const UA_CONSOLE = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0 Safari/537.36";
const UA_CLI = "aws-cli/2.22.4 md/Python#3.12.6 ua/2.0 os/linux#6.12";

type Spec = {
  t: string;
  src: string;
  name: string;
  action: Action;
  acct?: string;
  ps?: string;
  started?: string;
  target?: string;
  res?: string[];
  err?: [string, string];
  region?: string;
  cli?: boolean;
  params?: Record<string, unknown>;
};

let seq = 0;
function ev(user: string, s: Spec): TrailEvent {
  seq++;
  const eventId = `0d1c${String(seq).padStart(4, "0")}-5e7a-4b1f-9c3e-${String(seq * 7919).padStart(12, "0")}`;
  const portal = !s.started;
  const acct = s.acct ?? MGMT;
  const region = s.region ?? "eu-central-1";
  const day = s.t.slice(0, 10).replaceAll("-", "/");
  return {
    sk: `${s.t}#${eventId}`,
    eventId,
    eventTime: s.t,
    username: user,
    accountId: acct,
    recipientAccountId: acct,
    targetAccountId: s.target,
    permissionSet: s.ps,
    sessionKey: portal ? undefined : `${acct}:${s.ps}:${s.started}`,
    region,
    eventSource: s.src,
    eventName: s.name,
    readOnly: s.action === "read",
    category: s.err ? "error" : s.action === "signin" ? "signin" : s.action === "read" ? "read" : "write",
    action: s.action,
    resources: s.res,
    sourceIp: IP,
    userAgent: s.cli ? UA_CLI : UA_CONSOLE,
    errorCode: s.err?.[0],
    errorMessage: s.err?.[1],
    requestParameters: s.params ? JSON.stringify(s.params) : undefined,
    rawKey: `AWSLogs/o-example123/${acct}/CloudTrail/${region}/${day}/${acct}_CloudTrail_${region}_demo.json.gz`,
  };
}

const reads = (t0: string, acct: string, ps: string, started: string, calls: [string, string, string?][]): Spec[] => {
  const base = Date.parse(t0);
  return calls.map(([src, name, res], i) => ({
    t: new Date(base + i * 4000).toISOString().replace(".000", ""),
    src,
    name,
    action: "read" as const,
    acct,
    ps,
    started,
    res: res ? [res] : undefined,
  }));
};

function maria(): TrailEvent[] {
  const u = "maria.ivanova";
  const P = "111111111111";
  const S = "222222222222";
  const pS = "2026-12-29T08:59:12Z";
  const sS = "2026-12-29T13:41:05Z";
  const specs: Spec[] = [
    // Previous day: sandbox clean-up
    { t: "2026-12-28T16:02:11Z", src: "sso.amazonaws.com", name: "Federate", action: "signin", target: "333333333333", ps: "PowerUserAccess" },
    { t: "2026-12-28T16:02:15Z", src: "signin.amazonaws.com", name: "ConsoleLogin", action: "signin", acct: "333333333333", ps: "PowerUserAccess", started: "2026-12-28T16:02:14Z" },
    ...reads("2026-12-28T16:02:40Z", "333333333333", "PowerUserAccess", "2026-12-28T16:02:14Z", [
      ["ec2.amazonaws.com", "DescribeInstances"], ["ec2.amazonaws.com", "DescribeVpcs"], ["s3.amazonaws.com", "ListBuckets"],
    ]),
    { t: "2026-12-28T16:05:02Z", src: "s3.amazonaws.com", name: "DeleteBucket", action: "delete", acct: "333333333333", ps: "PowerUserAccess", started: "2026-12-28T16:02:14Z", res: ["arn:aws:s3:::poc-exports-2026"] },
    { t: "2026-12-28T16:06:30Z", src: "ec2.amazonaws.com", name: "TerminateInstances", action: "delete", acct: "333333333333", ps: "PowerUserAccess", started: "2026-12-28T16:02:14Z", res: ["i-0a1b2c3d4e5f60718"] },

    // Morning: portal sign-in, then prod console
    { t: "2026-12-29T08:58:40Z", src: "signin.amazonaws.com", name: "UserAuthentication", action: "signin" },
    { t: "2026-12-29T08:58:44Z", src: "sso.amazonaws.com", name: "Authenticate", action: "signin" },
    { t: "2026-12-29T08:59:10Z", src: "sso.amazonaws.com", name: "Federate", action: "signin", target: P, ps: "AdministratorAccess" },
    { t: "2026-12-29T08:59:13Z", src: "signin.amazonaws.com", name: "ConsoleLogin", action: "signin", acct: P, ps: "AdministratorAccess", started: pS },
    ...reads("2026-12-29T08:59:30Z", P, "AdministratorAccess", pS, [
      ["rds.amazonaws.com", "DescribeDBInstances"], ["rds.amazonaws.com", "DescribeDBClusters"],
      ["cloudwatch.amazonaws.com", "GetMetricData"], ["rds.amazonaws.com", "DescribeDBParameterGroups"],
      ["rds.amazonaws.com", "DescribeEvents"], ["pi.amazonaws.com", "GetResourceMetrics"],
    ]),
    { t: "2026-12-29T09:04:18Z", src: "rds.amazonaws.com", name: "CreateDBSnapshot", action: "create", acct: P, ps: "AdministratorAccess", started: pS, res: ["arn:aws:rds:eu-central-1:111111111111:snapshot:orders-db-pre-upgrade"], params: { dBInstanceIdentifier: "orders-db", dBSnapshotIdentifier: "orders-db-pre-upgrade" } },
    { t: "2026-12-29T09:11:52Z", src: "rds.amazonaws.com", name: "ModifyDBInstance", action: "change", acct: P, ps: "AdministratorAccess", started: pS, res: ["arn:aws:rds:eu-central-1:111111111111:db:orders-db"], params: { dBInstanceIdentifier: "orders-db", dBInstanceClass: "db.r7g.xlarge", applyImmediately: true } },
    { t: "2026-12-29T09:20:07Z", src: "rds.amazonaws.com", name: "RebootDBInstance", action: "change", acct: P, ps: "AdministratorAccess", started: pS, res: ["arn:aws:rds:eu-central-1:111111111111:db:orders-db"], params: { dBInstanceIdentifier: "orders-db" } },
    ...reads("2026-12-29T09:24:00Z", P, "AdministratorAccess", pS, [
      ["secretsmanager.amazonaws.com", "ListSecrets"], ["secretsmanager.amazonaws.com", "DescribeSecret", "arn:aws:secretsmanager:eu-central-1:111111111111:secret:orders/db"],
      ["kms.amazonaws.com", "DescribeKey"], ["secretsmanager.amazonaws.com", "GetResourcePolicy"],
    ]),
    { t: "2026-12-29T09:26:41Z", src: "secretsmanager.amazonaws.com", name: "PutSecretValue", action: "change", acct: P, ps: "AdministratorAccess", started: pS, res: ["arn:aws:secretsmanager:eu-central-1:111111111111:secret:orders/db"], params: { secretId: "orders/db", secretString: "HIDDEN_DUE_TO_SECURITY_REASONS" } },
    { t: "2026-12-29T09:31:09Z", src: "s3.amazonaws.com", name: "GetObject", action: "read", acct: P, ps: "AdministratorAccess", started: pS, res: ["arn:aws:s3:::orders-exports/2026/12/28/daily.csv"] },
    { t: "2026-12-29T09:33:25Z", src: "iam.amazonaws.com", name: "DeleteRole", action: "delete", acct: P, ps: "AdministratorAccess", started: pS, region: "us-east-1", res: ["arn:aws:iam::111111111111:role/legacy-batch"], err: ["DeleteConflictException", "Cannot delete entity, must detach all policies first."] },
    { t: "2026-12-29T09:34:02Z", src: "iam.amazonaws.com", name: "DetachRolePolicy", action: "delete", acct: P, ps: "AdministratorAccess", started: pS, region: "us-east-1", res: ["arn:aws:iam::111111111111:role/legacy-batch"] },
    { t: "2026-12-29T09:34:20Z", src: "iam.amazonaws.com", name: "DeleteRole", action: "delete", acct: P, ps: "AdministratorAccess", started: pS, region: "us-east-1", res: ["arn:aws:iam::111111111111:role/legacy-batch"], params: { roleName: "legacy-batch" } },
    ...reads("2026-12-29T09:35:00Z", P, "AdministratorAccess", pS, [
      ["ec2.amazonaws.com", "DescribeSecurityGroups"], ["ec2.amazonaws.com", "DescribeNetworkInterfaces"], ["ec2.amazonaws.com", "DescribeInstances"],
    ]),
    { t: "2026-12-29T09:36:48Z", src: "ec2.amazonaws.com", name: "DeleteSecurityGroup", action: "delete", acct: P, ps: "AdministratorAccess", started: pS, res: ["sg-0f1e2d3c4b5a69788"], params: { groupId: "sg-0f1e2d3c4b5a69788" } },

    // Afternoon: CLI into staging
    { t: "2026-12-29T13:40:51Z", src: "sso.amazonaws.com", name: "CreateToken", action: "signin", cli: true },
    { t: "2026-12-29T13:41:04Z", src: "sso.amazonaws.com", name: "GetRoleCredentials", action: "signin", target: S, ps: "DevOps", cli: true },
    ...reads("2026-12-29T13:41:20Z", S, "DevOps", sS, [
      ["sts.amazonaws.com", "GetCallerIdentity"], ["lambda.amazonaws.com", "GetFunction", "arn:aws:lambda:eu-central-1:222222222222:function:orders-api"],
      ["lambda.amazonaws.com", "ListVersionsByFunction"], ["logs.amazonaws.com", "FilterLogEvents"],
    ]).map((r) => ({ ...r, cli: true })),
    { t: "2026-12-29T13:43:10Z", src: "lambda.amazonaws.com", name: "UpdateFunctionCode20150331v2", action: "change", acct: S, ps: "DevOps", started: sS, cli: true, res: ["arn:aws:lambda:eu-central-1:222222222222:function:orders-api"] },
    { t: "2026-12-29T13:47:33Z", src: "cloudformation.amazonaws.com", name: "CreateStack", action: "create", acct: S, ps: "DevOps", started: sS, cli: true, res: ["arn:aws:cloudformation:eu-central-1:222222222222:stack/orders-canary/1f2e3d4c"] },
    { t: "2026-12-29T13:52:02Z", src: "ssm.amazonaws.com", name: "PutParameter", action: "change", acct: S, ps: "DevOps", started: sS, cli: true, res: ["arn:aws:ssm:eu-central-1:222222222222:parameter/orders/feature-flags"] },
  ];
  return specs.map((s) => ev(u, s)).reverse();
}

function short(user: string, acct: string, ps: string, day: string, writes: [string, string, Action, string][]): TrailEvent[] {
  const started = `${day}T10:00:05Z`;
  const specs: Spec[] = [
    { t: `${day}T10:00:01Z`, src: "sso.amazonaws.com", name: "Federate", action: "signin", target: acct, ps },
    { t: `${day}T10:00:06Z`, src: "signin.amazonaws.com", name: "ConsoleLogin", action: "signin", acct, ps, started },
    ...writes.map(([src, name, action, res], i) => ({
      t: `${day}T10:${String(5 + i * 7).padStart(2, "0")}:12Z`, src, name, action, acct, ps, started, res: [res],
    })),
  ];
  return specs.map((s) => ev(user, s)).reverse();
}

export const events: Record<string, TrailEvent[]> = {
  "maria.ivanova": maria(),
  "alex.chen": short("alex.chen", "222222222222", "DevOps", "2026-12-29", [
    ["ecs.amazonaws.com", "UpdateService", "change", "arn:aws:ecs:eu-central-1:222222222222:service/web/checkout"],
    ["ecr.amazonaws.com", "PutImage", "create", "arn:aws:ecr:eu-central-1:222222222222:repository/checkout"],
  ]),
  "priya.patel": short("priya.patel", "999999999999", "SecurityAudit", "2026-12-28", [
    ["guardduty.amazonaws.com", "ArchiveFindings", "change", "arn:aws:guardduty:eu-central-1:999999999999:detector/demo"],
  ]),
  "sam.okafor": short("sam.okafor", "333333333333", "PowerUserAccess", "2026-12-27", [
    ["dynamodb.amazonaws.com", "CreateTable", "create", "arn:aws:dynamodb:eu-central-1:333333333333:table/experiments"],
    ["dynamodb.amazonaws.com", "DeleteTable", "delete", "arn:aws:dynamodb:eu-central-1:333333333333:table/experiments-old"],
  ]),
};

const names: Record<string, string> = {
  "maria.ivanova": "Maria Ivanova",
  "alex.chen": "Alex Chen",
  "priya.patel": "Priya Patel",
  "sam.okafor": "Sam Okafor",
};

export const users: UserSummary[] = Object.entries(events).map(([user, evs]) => ({
  user,
  username: user,
  displayName: names[user],
  email: `${user}@example.com`,
  lastSeen: evs[0].eventTime,
  firstSeen: evs[evs.length - 1].eventTime,
  eventCount: evs.length,
  accounts: [...new Set(evs.map((e) => e.targetAccountId ?? e.accountId).filter(Boolean) as string[])],
}));
