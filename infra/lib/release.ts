/**
 * Standalone CloudFormation release of TrailviewStack: no CDK, Node or bootstrap needed to deploy.
 *
 * - Deploy-time settings are CloudFormation parameters (bucket, admin email, prefix, retention, IAM users).
 * - Lambda code, the web app and CDK helper code (file assets) are not in the template. They are published
 *   as one zip next to the template. A small inline Lambda (AssetFetcher) downloads that zip at deploy time,
 *   checks its SHA-256 (fixed in the template at build time) and copies the files into a staging bucket that
 *   the functions load their code from. On stack deletion it empties the staging bucket.
 */
import { extname } from "node:path";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  Aws,
  CfnCondition,
  CfnParameter,
  CfnResource,
  type DockerImageAssetLocation,
  type FileAssetLocation,
  type FileAssetSource,
  Fn,
  type ISynthesisSession,
  Stack,
  StackSynthesizer,
  aws_iam as iam,
  aws_lambda as lambda,
  aws_s3 as s3,
  CustomResource,
  Duration,
} from "aws-cdk-lib";
import type { TrailviewConfig } from "./config.js";

export const STAGING_BUCKET_ID = "ReleaseAssets";
export const ASSETS_SHA256_PLACEHOLDER = "@@TRAILVIEW_ASSETS_SHA256@@";
export const RELEASE_MANIFEST = "release-assets.json";

export interface ReleaseOptions {
  /** Release version, e.g. 0.2.0. */
  version: string;
  /** Default download URL of the assets zip (can be overridden with the AssetsUrl parameter). */
  assetsUrl: string;
}

export interface ReleaseAsset {
  /** Object key in the staging bucket and member name in the assets zip. */
  key: string;
  /** Path relative to the cloud assembly directory. */
  path: string;
  packaging: "zip" | "file";
}

/** Maps every file asset to <sourceHash><ext> in the stack's staging bucket and lists them for packaging. */
export class ReleaseSynthesizer extends StackSynthesizer {
  readonly assets: ReleaseAsset[] = [];

  addFileAsset(asset: FileAssetSource): FileAssetLocation {
    if (!asset.fileName || asset.executable) throw new Error("release: only file assets with a fileName are supported");
    const packaging = asset.packaging === "zip" ? "zip" : "file";
    const ext = packaging === "zip" ? ".zip" : extname(asset.fileName) || ".bin";
    const key = `${asset.sourceHash}${ext}`;
    if (!this.assets.some((a) => a.key === key)) this.assets.push({ key, path: asset.fileName, packaging });
    const bucketName = Fn.ref(STAGING_BUCKET_ID);
    return {
      bucketName,
      objectKey: key,
      httpUrl: `https://s3.${Aws.REGION}.${Aws.URL_SUFFIX}/${bucketName}/${key}`,
      s3ObjectUrl: `s3://${bucketName}/${key}`,
    };
  }

  addDockerImageAsset(): DockerImageAssetLocation {
    throw new Error("release: Docker image assets are not supported");
  }

  synthesize(session: ISynthesisSession): void {
    this.synthesizeTemplate(session);
    this.emitArtifact(session);
    writeFileSync(join(session.outdir, RELEASE_MANIFEST), JSON.stringify(this.assets, null, 2));
  }
}

export interface ReleaseSettings {
  config: TrailviewConfig;
  /** Trail key prefix expression (AWSLogs/ or <LogPrefix>/AWSLogs/). */
  prefix: string;
  retentionDays: string;
  trackIamUsers: string;
}

/** Creates the template parameters and returns a config whose values resolve at deploy time. */
export function releaseParameters(stack: Stack): ReleaseSettings {
  const p = (id: string, props: ConstructorParameters<typeof CfnParameter>[2]) => new CfnParameter(stack, id, props);
  const bucket = p("LogBucketName", {
    type: "String",
    description: "S3 bucket that CloudTrail writes to. It must be in this account and this region.",
    allowedPattern: "^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$",
    constraintDescription: "an S3 bucket name",
  });
  const adminEmail = p("AdminEmail", {
    type: "String",
    description: "Your email. You get a sign-in invitation and the alarm emails here.",
    allowedPattern: "^[^@\\s]+@[^@\\s]+\\.[^@\\s]+$",
    constraintDescription: "an email address",
  });
  const logPrefix = p("LogPrefix", {
    type: "String",
    default: "",
    description: "Optional S3 key prefix of the trail (the part before AWSLogs/). Leave empty if there is none.",
    allowedPattern: "^([^/].*[^/]|[^/])?$",
    constraintDescription: "no leading or trailing slash",
  });
  const retention = p("RetentionDays", {
    type: "Number",
    default: 90,
    minValue: 1,
    maxValue: 3650,
    description: "How many days of activity to keep.",
  });
  const trackIam = p("TrackIamUsers", {
    type: "String",
    default: "true",
    allowedValues: ["true", "false"],
    description: "Also record IAM users and the root user, not only Identity Center users.",
  });
  stack.templateOptions.metadata = {
    "AWS::CloudFormation::Interface": {
      ParameterGroups: [
        { Label: { default: "Required" }, Parameters: ["LogBucketName", "AdminEmail"] },
        { Label: { default: "Optional" }, Parameters: ["LogPrefix", "RetentionDays", "TrackIamUsers", "AssetsUrl"] },
      ],
    },
  };

  const hasPrefix = new CfnCondition(stack, "HasLogPrefix", {
    expression: Fn.conditionNot(Fn.conditionEquals(logPrefix.valueAsString, "")),
  });
  const prefix = Fn.conditionIf(
    hasPrefix.logicalId,
    Fn.join("", [logPrefix.valueAsString, "/AWSLogs/"]),
    "AWSLogs/",
  ).toString();

  return {
    config: {
      account: Aws.ACCOUNT_ID,
      region: Aws.REGION,
      logBucketName: bucket.valueAsString,
      adminEmail: adminEmail.valueAsString,
    },
    prefix,
    retentionDays: retention.valueAsString,
    trackIamUsers: trackIam.valueAsString,
  };
}

const FETCHER_CODE = `
import hashlib, io, json, urllib.request, zipfile
import boto3, cfnresponse

s3 = boto3.client("s3")

def handler(event, context):
    props = event["ResourceProperties"]
    bucket = props["Bucket"]
    try:
        if event["RequestType"] == "Delete":
            paginator = s3.get_paginator("list_objects_v2")
            for page in paginator.paginate(Bucket=bucket):
                objs = [{"Key": o["Key"]} for o in page.get("Contents", [])]
                if objs:
                    s3.delete_objects(Bucket=bucket, Delete={"Objects": objs})
        else:
            url = props["Url"]
            if not url.startswith("https://"):
                raise ValueError("AssetsUrl must be https")
            with urllib.request.urlopen(url, timeout=120) as r:
                data = r.read()
            digest = hashlib.sha256(data).hexdigest()
            if digest != props["Sha256"]:
                raise ValueError(f"checksum mismatch for {url}: got {digest}")
            with zipfile.ZipFile(io.BytesIO(data)) as z:
                for name in z.namelist():
                    s3.put_object(Bucket=bucket, Key=name, Body=z.read(name))
        cfnresponse.send(event, context, cfnresponse.SUCCESS, {}, f"assets-{bucket}")
    except Exception as e:
        print(e)
        cfnresponse.send(event, context, cfnresponse.FAILED, {}, f"assets-{bucket}", reason=str(e)[:200])
`;

/** Staging bucket plus the fetcher; every Lambda function and layer waits for the assets. */
export function releaseAssets(stack: Stack, opts: ReleaseOptions): void {
  const url = new CfnParameter(stack, "AssetsUrl", {
    type: "String",
    default: opts.assetsUrl,
    description: "Where to download the trailview code from. Its SHA-256 is checked, so a mirror can't change it.",
  });

  const bucket = new s3.CfnBucket(stack, STAGING_BUCKET_ID, {
    bucketEncryption: { serverSideEncryptionConfiguration: [{ serverSideEncryptionByDefault: { sseAlgorithm: "AES256" } }] },
    publicAccessBlockConfiguration: {
      blockPublicAcls: true,
      blockPublicPolicy: true,
      ignorePublicAcls: true,
      restrictPublicBuckets: true,
    },
    ownershipControls: { rules: [{ objectOwnership: "BucketOwnerEnforced" }] },
  });
  bucket.overrideLogicalId(STAGING_BUCKET_ID);

  const role = new iam.Role(stack, "AssetFetcherRole", {
    assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
    managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName("service-role/AWSLambdaBasicExecutionRole")],
  });
  role.addToPolicy(
    new iam.PolicyStatement({
      actions: ["s3:PutObject", "s3:DeleteObject", "s3:ListBucket"],
      resources: [bucket.attrArn, `${bucket.attrArn}/*`],
    }),
  );
  const fn = new lambda.Function(stack, "AssetFetcher", {
    runtime: lambda.Runtime.PYTHON_3_12,
    architecture: lambda.Architecture.ARM_64,
    handler: "index.handler",
    code: lambda.Code.fromInline(FETCHER_CODE.trim()),
    timeout: Duration.minutes(5),
    memorySize: 1024,
    role,
    description: `trailview ${opts.version}: copies release assets into the staging bucket`,
  });
  const fetch = new CustomResource(stack, "Assets", {
    serviceToken: fn.functionArn,
    resourceType: "Custom::TrailviewAssets",
    properties: { Bucket: bucket.ref, Url: url.valueAsString, Sha256: ASSETS_SHA256_PLACEHOLDER, Version: opts.version },
  });
  const fetchRes = fetch.node.defaultChild as CfnResource;
  const fetcherFn = fn.node.defaultChild as CfnResource;

  for (const c of stack.node.findAll()) {
    if (!(c instanceof CfnResource) || c === fetcherFn) continue;
    if (c.cfnResourceType === "AWS::Lambda::Function" || c.cfnResourceType === "AWS::Lambda::LayerVersion") {
      c.addResourceDependency(fetchRes);
    }
  }
}
