import * as path from "node:path";
import {
  CfnOutput,
  Duration,
  RemovalPolicy,
  Stack,
  type StackProps,
  Tags,
  aws_apigatewayv2 as apigw,
  aws_apigatewayv2_authorizers as authorizers,
  aws_apigatewayv2_integrations as integrations,
  aws_budgets as budgets,
  aws_cloudfront as cloudfront,
  aws_cloudfront_origins as origins,
  aws_cloudwatch as cw,
  aws_cloudwatch_actions as cwActions,
  aws_cognito as cognito,
  aws_dynamodb as dynamodb,
  aws_events as events,
  aws_events_targets as targets,
  aws_iam as iam,
  aws_lambda as lambda,
  aws_lambda_event_sources as sources,
  aws_logs as logs,
  aws_s3 as s3,
  aws_s3_deployment as s3deploy,
  aws_sns as sns,
  aws_sns_subscriptions as subs,
  aws_sqs as sqs,
} from "aws-cdk-lib";
import type { Construct } from "constructs";
import { DEFAULT_TAGS, localUsersEnabled, type TrailviewConfig, trailKeyPrefix } from "./config.js";
import { viewerRequestCode } from "./ip-allowlist.js";
import { type ReleaseOptions, releaseAssets, releaseParameters } from "./release.js";

export interface TrailviewStackProps extends StackProps {
  /** Deployment configuration. Required unless `release` is set (then the settings are template parameters). */
  config?: TrailviewConfig;
  /** Build the standalone CloudFormation release (use with ReleaseSynthesizer). */
  release?: ReleaseOptions;
  /** Built SPA directory (web/dist). */
  webAssetPath: string;
  /** Python sources (services/src). */
  servicesPath?: string;
}

export const IDP_NAME = "IdentityCenter";
export const INGEST_ROLE_NAME = "trailview-ingest";
export const API_ROLE_NAME = "trailview-api";
const INGEST_TIMEOUT = Duration.minutes(2);

export class TrailviewStack extends Stack {
  /** Runtime configuration served to the SPA as /config.json. */
  public readonly webConfig: Record<string, unknown>;

  constructor(scope: Construct, id: string, props: TrailviewStackProps) {
    super(scope, id, props);
    const rel = props.release ? releaseParameters(this) : undefined;
    const c = rel?.config ?? props.config;
    if (!c) throw new Error("TrailviewStack needs config or release");
    const destroy = c.removalPolicy === "destroy";
    const removalPolicy = destroy ? RemovalPolicy.DESTROY : RemovalPolicy.RETAIN;
    const retentionDays = rel?.retentionDays ?? String(c.retentionDays ?? 90);
    const prefix = rel?.prefix ?? trailKeyPrefix(c);
    const servicesPath = props.servicesPath ?? path.resolve(import.meta.dirname, "..", "..", "services", "src");

    const tags = c.tags ?? DEFAULT_TAGS;
    const ic = c.identityCenter ?? {};
    const alarmEmail = c.alarmEmail || c.adminEmail;
    for (const [k, v] of Object.entries(tags)) Tags.of(this).add(k, v);

    // ---------------------------------------------------------------- storage
    const table = new dynamodb.Table(this, "Events", {
      tableName: "trailview-events",
      partitionKey: { name: "pk", type: dynamodb.AttributeType.STRING },
      sortKey: { name: "sk", type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: "ttl",
      encryption: dynamodb.TableEncryption.DEFAULT,
      pointInTimeRecoverySpecification: { pointInTimeRecoveryEnabled: false },
      removalPolicy,
    });

    // ---------------------------------------------------------------- ingestion
    const logBucket = s3.Bucket.fromBucketName(this, "LogBucket", c.logBucketName);
    if (c.enableBucketEventBridge ?? true) {
      // For imported buckets CDK merges with (and preserves) notifications it does not manage.
      logBucket.enableEventBridgeNotification();
    }

    const dlq = new sqs.Queue(this, "IngestDlq", {
      queueName: "trailview-ingest-dlq",
      retentionPeriod: Duration.days(14),
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
    });
    const queue = new sqs.Queue(this, "IngestQueue", {
      queueName: "trailview-ingest",
      visibilityTimeout: Duration.seconds(INGEST_TIMEOUT.toSeconds() * 6),
      retentionPeriod: Duration.days(4),
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      deadLetterQueue: { queue: dlq, maxReceiveCount: 5 },
    });

    new events.Rule(this, "LogObjectCreated", {
      ruleName: "trailview-log-object-created",
      description: "New organization CloudTrail log files",
      eventPattern: {
        source: ["aws.s3"],
        detailType: ["Object Created"],
        detail: {
          bucket: { name: [c.logBucketName] },
          object: { key: events.Match.wildcard(`${prefix}*/CloudTrail/*.json.gz`) },
        },
      },
      targets: [new targets.SqsQueue(queue)],
    });

    const code = lambda.Code.fromAsset(servicesPath, { exclude: ["**/__pycache__", "**/*.pyc"] });
    const fnDefaults = {
      runtime: lambda.Runtime.PYTHON_3_12,
      architecture: lambda.Architecture.ARM_64,
      code,
      memorySize: 512,
      environment: {
        TABLE_NAME: table.tableName,
        LOG_BUCKET: c.logBucketName,
        LOG_PREFIX: prefix,
        RETENTION_DAYS: retentionDays,
      },
    };
    const logGroup = (name: string) =>
      new logs.LogGroup(this, `${name}Logs`, {
        logGroupName: `/aws/lambda/trailview-${name.toLowerCase()}`,
        retention: logs.RetentionDays.TWO_WEEKS,
        removalPolicy: RemovalPolicy.DESTROY,
      });

    const readLogs = [
      new iam.PolicyStatement({
        actions: ["s3:GetObject"],
        resources: [logBucket.arnForObjects(`${prefix}*`)],
      }),
      // SSE-KMS logs. Without a configured key ARN any key is allowed, but only via S3 in this region,
      // so it only decrypts objects the role can already read (the trail prefix above).
      new iam.PolicyStatement({
        actions: ["kms:Decrypt"],
        resources: [c.logKmsKeyArn || "*"],
        conditions: { StringEquals: { "kms:ViaService": `s3.${c.region}.amazonaws.com` } },
      }),
    ];

    const ingestRole = new iam.Role(this, "IngestRole", {
      roleName: INGEST_ROLE_NAME,
      assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName("service-role/AWSLambdaBasicExecutionRole")],
    });
    readLogs.forEach((s) => ingestRole.addToPolicy(s));
    if (c.lookupRoleArn) {
      ingestRole.addToPolicy(new iam.PolicyStatement({ actions: ["sts:AssumeRole"], resources: [c.lookupRoleArn] }));
    }

    const ingestFn = new lambda.Function(this, "Ingest", {
      ...fnDefaults,
      functionName: "trailview-ingest",
      description: "Normalizes new CloudTrail log files into the trailview table",
      handler: "trailview.ingest.handler",
      timeout: INGEST_TIMEOUT,
      role: ingestRole,
      logGroup: logGroup("Ingest"),
      environment: {
        ...fnDefaults.environment,
        LOOKUP_ROLE_ARN: c.lookupRoleArn ?? "",
        IDENTITY_STORE_ID: ic.identityStoreId ?? "",
        IDENTITY_CENTER_REGION: ic.region ?? "",
        TRACK_IAM_USERS: rel?.trackIamUsers ?? String(c.trackIamUsers ?? true),
      },
    });
    table.grantReadWriteData(ingestFn);
    ingestFn.addEventSource(
      new sources.SqsEventSource(queue, {
        batchSize: 10,
        maxBatchingWindow: Duration.seconds(30),
        reportBatchItemFailures: true,
        maxConcurrency: 5,
      }),
    );

    // ---------------------------------------------------------------- auth
    const localUsers = localUsersEnabled(c);
    const mfa = c.localUsers?.mfa ?? "required";
    const userPool = new cognito.UserPool(this, "UserPool", {
      userPoolName: "trailview",
      selfSignUpEnabled: false,
      featurePlan: cognito.FeaturePlan.LITE,
      signInAliases: { email: true },
      customAttributes: { groups: new cognito.StringAttribute({ maxLen: 2048, mutable: true }) },
      // Local users only: admins create them (adminEmail, scripts/manage-user.sh) and reset passwords
      // with admin-set-user-password; there is no self-service recovery.
      accountRecovery: cognito.AccountRecovery.NONE,
      passwordPolicy: {
        minLength: 14,
        requireLowercase: true,
        requireUppercase: true,
        requireDigits: true,
        requireSymbols: true,
        tempPasswordValidity: Duration.days(3),
      },
      // MFA applies to local users only; federated users authenticate at Identity Center.
      mfa: mfa === "required" ? cognito.Mfa.REQUIRED : mfa === "optional" ? cognito.Mfa.OPTIONAL : cognito.Mfa.OFF,
      mfaSecondFactor: mfa === "off" ? undefined : { otp: true, sms: false },
      removalPolicy,
    });
    const domainPrefix = `trailview-${c.account}`;
    userPool.addDomain("Domain", { cognitoDomain: { domainPrefix } });
    const cognitoHost = `${domainPrefix}.auth.${c.region}.amazoncognito.com`;

    let idp: cognito.UserPoolIdentityProviderSaml | undefined;
    if (ic.samlMetadataUrl) {
      idp = new cognito.UserPoolIdentityProviderSaml(this, "IdentityCenterIdp", {
        userPool,
        name: IDP_NAME,
        metadata: cognito.UserPoolIdentityProviderSamlMetadata.url(ic.samlMetadataUrl),
        attributeMapping: {
          email: cognito.ProviderAttribute.other("email"),
          fullname: cognito.ProviderAttribute.other("name"),
          custom: { "custom:groups": cognito.ProviderAttribute.other("groups") },
        },
        idpSignout: false,
      });
    }

    // ---------------------------------------------------------------- web hosting
    const webBucket = new s3.Bucket(this, "Web", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      removalPolicy,
      autoDeleteObjects: destroy,
    });

    const api = new apigw.HttpApi(this, "Api", { apiName: "trailview-api", createDefaultStage: true });

    const csp = [
      "default-src 'self'",
      "script-src 'self'",
      "style-src 'self'",
      "img-src 'self' data:",
      `connect-src 'self' https://cognito-idp.${c.region}.amazonaws.com https://${cognitoHost}`,
      `form-action 'self' https://${cognitoHost}`,
      "frame-ancestors 'none'",
      "base-uri 'self'",
      "object-src 'none'",
    ].join("; ");
    const headers = new cloudfront.ResponseHeadersPolicy(this, "SecurityHeaders", {
      responseHeadersPolicyName: "trailview-security-headers",
      securityHeadersBehavior: {
        contentSecurityPolicy: { contentSecurityPolicy: csp, override: true },
        strictTransportSecurity: {
          accessControlMaxAge: Duration.days(365),
          includeSubdomains: true,
          preload: false,
          override: true,
        },
        contentTypeOptions: { override: true },
        frameOptions: { frameOption: cloudfront.HeadersFrameOption.DENY, override: true },
        referrerPolicy: { referrerPolicy: cloudfront.HeadersReferrerPolicy.NO_REFERRER, override: true },
      },
    });

    // Viewer-request functions: optional IP allow list on every behavior, SPA routing only for
    // the web behavior (API 404s must stay 404s).
    const allowedCidrs = c.allowedCidrs ?? [];
    const spaRewrite = new cloudfront.Function(this, "SpaRewrite", {
      functionName: "trailview-spa-rewrite",
      comment: allowedCidrs.length ? `SPA routing + IP allow list (${allowedCidrs.length})` : "SPA routing",
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      code: cloudfront.FunctionCode.fromInline(viewerRequestCode(allowedCidrs, { spaRewrite: true })),
    });
    const apiAllowList = allowedCidrs.length
      ? new cloudfront.Function(this, "ApiAllowList", {
          functionName: "trailview-api-allow-list",
          comment: `IP allow list (${allowedCidrs.length})`,
          runtime: cloudfront.FunctionRuntime.JS_2_0,
          code: cloudfront.FunctionCode.fromInline(viewerRequestCode(allowedCidrs, { spaRewrite: false })),
        })
      : undefined;

    const distribution = new cloudfront.Distribution(this, "Distribution", {
      comment: "trailview",
      defaultRootObject: "index.html",
      priceClass: cloudfront.PriceClass.PRICE_CLASS_100,
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
      defaultBehavior: {
        origin: origins.S3BucketOrigin.withOriginAccessControl(webBucket),
        viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
        cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED,
        responseHeadersPolicy: headers,
        functionAssociations: [{ function: spaRewrite, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST }],
      },
      additionalBehaviors: {
        "/api/*": {
          origin: new origins.HttpOrigin(`${api.apiId}.execute-api.${c.region}.amazonaws.com`),
          viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.HTTPS_ONLY,
          allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
          cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
          originRequestPolicy: cloudfront.OriginRequestPolicy.ALL_VIEWER_EXCEPT_HOST_HEADER,
          responseHeadersPolicy: headers,
          functionAssociations: apiAllowList
            ? [{ function: apiAllowList, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST }]
            : undefined,
        },
      },
    });
    const siteUrl = `https://${distribution.distributionDomainName}/`;
    const extra = c.extraCallbackUrls ?? [];

    // Invitation email for local users, with the sign-in URL.
    (userPool.node.defaultChild as cognito.CfnUserPool).addPropertyOverride(
      "AdminCreateUserConfig.InviteMessageTemplate",
      {
        EmailSubject: "Your trailview account",
        EmailMessage:
          `You have been given access to trailview.<br><br>Open ${siteUrl} and sign in with<br>` +
          "Email: {username}<br>Temporary password: {####}<br><br>" +
          "You will choose a new password at first sign-in. The temporary password expires in 3 days.",
      },
    );
    if (c.adminEmail && localUsers) {
      new cognito.CfnUserPoolUser(this, "AdminUser", {
        userPoolId: userPool.userPoolId,
        username: c.adminEmail,
        desiredDeliveryMediums: ["EMAIL"],
        userAttributes: [
          { name: "email", value: c.adminEmail },
          { name: "email_verified", value: "true" },
        ],
      });
    }

    const client = userPool.addClient("WebClient", {
      userPoolClientName: "trailview-web",
      generateSecret: false,
      preventUserExistenceErrors: true,
      enableTokenRevocation: true,
      // SRP only (no plaintext password flows); the managed login page does not depend on these.
      authFlows: { userSrp: true },
      idTokenValidity: Duration.hours(1),
      accessTokenValidity: Duration.hours(1),
      refreshTokenValidity: Duration.hours(8),
      supportedIdentityProviders: [
        ...(localUsers || !idp ? [cognito.UserPoolClientIdentityProvider.COGNITO] : []),
        ...(idp ? [cognito.UserPoolClientIdentityProvider.custom(IDP_NAME)] : []),
      ],
      oAuth: {
        flows: { authorizationCodeGrant: true },
        scopes: [cognito.OAuthScope.OPENID, cognito.OAuthScope.EMAIL, cognito.OAuthScope.PROFILE],
        callbackUrls: [`${siteUrl}callback`, ...extra.map((u) => `${u}callback`)],
        logoutUrls: [siteUrl, ...extra],
      },
    });
    if (idp) client.node.addDependency(idp);

    // ---------------------------------------------------------------- API
    const apiRole = new iam.Role(this, "ApiRole", {
      roleName: API_ROLE_NAME,
      assumedBy: new iam.ServicePrincipal("lambda.amazonaws.com"),
      managedPolicies: [iam.ManagedPolicy.fromAwsManagedPolicyName("service-role/AWSLambdaBasicExecutionRole")],
    });
    readLogs.forEach((s) => apiRole.addToPolicy(s));
    const apiFn = new lambda.Function(this, "ApiFn", {
      ...fnDefaults,
      functionName: "trailview-api",
      description: "trailview query API",
      handler: "trailview.api.handler",
      timeout: Duration.seconds(15),
      role: apiRole,
      logGroup: logGroup("Api"),
      environment: { ...fnDefaults.environment, ADMIN_GROUP_ID: ic.adminGroupId ?? "" },
    });
    table.grantReadData(apiFn);

    const authorizer = new authorizers.HttpJwtAuthorizer(
      "CognitoAuthorizer",
      `https://cognito-idp.${c.region}.amazonaws.com/${userPool.userPoolId}`,
      { jwtAudience: [client.userPoolClientId], authorizerName: "trailview-cognito" },
    );
    const integration = new integrations.HttpLambdaIntegration("ApiIntegration", apiFn);
    for (const p of ["/api/me", "/api/users", "/api/accounts", "/api/users/{user}/events", "/api/events/detail"]) {
      api.addRoutes({ path: p, methods: [apigw.HttpMethod.GET], integration, authorizer });
    }
    const stage = api.defaultStage!.node.defaultChild as apigw.CfnStage;
    stage.defaultRouteSettings = { throttlingRateLimit: 20, throttlingBurstLimit: 40 };

    // ---------------------------------------------------------------- SPA deploy
    this.webConfig = {
      region: c.region,
      authority: `https://cognito-idp.${c.region}.amazonaws.com/${userPool.userPoolId}`,
      clientId: client.userPoolClientId,
      cognitoDomain: `https://${cognitoHost}`,
      // Skip the Cognito login page and go straight to Identity Center only when local users are off.
      identityProvider: idp && !localUsers ? IDP_NAME : null,
      apiBase: "/api",
    };
    new s3deploy.BucketDeployment(this, "WebDeploy", {
      destinationBucket: webBucket,
      distribution,
      distributionPaths: ["/index.html", "/config.json"],
      memoryLimit: 256,
      sources: [
        s3deploy.Source.asset(props.webAssetPath),
        s3deploy.Source.jsonData("config.json", this.webConfig),
      ],
    });

    // ---------------------------------------------------------------- operations
    const topic = new sns.Topic(this, "Alarms", { topicName: "trailview-alarms", enforceSSL: true });
    if (alarmEmail) topic.addSubscription(new subs.EmailSubscription(alarmEmail));
    const alarm = (id: string, metric: cw.IMetric, threshold: number, description: string) => {
      const a = new cw.Alarm(this, id, {
        alarmName: `trailview-${id.replace(/([a-z])([A-Z])/g, "$1-$2").toLowerCase()}`,
        alarmDescription: description,
        metric,
        threshold,
        evaluationPeriods: 1,
        comparisonOperator: cw.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
        treatMissingData: cw.TreatMissingData.NOT_BREACHING,
      });
      a.addAlarmAction(new cwActions.SnsAction(topic));
      return a;
    };
    const p15 = { period: Duration.minutes(15) };
    alarm("DlqMessages", dlq.metricApproximateNumberOfMessagesVisible({ ...p15, statistic: "Maximum" }), 1,
      "Log files failed ingestion repeatedly; see scripts/redrive-dlq.sh");
    alarm("IngestErrors", ingestFn.metricErrors({ ...p15, statistic: "Sum" }), 5, "Ingest Lambda errors");
    alarm("IngestThrottles", ingestFn.metricThrottles({ ...p15, statistic: "Sum" }), 1, "Ingest Lambda throttled");
    alarm("IngestBacklog", queue.metricApproximateAgeOfOldestMessage({ ...p15, statistic: "Maximum" }), 3600,
      "Ingest queue backlog older than 1 hour");
    alarm("ApiErrors", apiFn.metricErrors({ ...p15, statistic: "Sum" }), 5, "API Lambda errors");

    new budgets.CfnBudget(this, "Budget", {
      budget: {
        budgetName: "trailview-monthly",
        budgetType: "COST",
        timeUnit: "MONTHLY",
        budgetLimit: { amount: c.monthlyBudgetUsd ?? 25, unit: "USD" },
        costFilters: { TagKeyValue: [`user:app$${tags.app ?? "trailview"}`] },
      },
      notificationsWithSubscribers: alarmEmail
        ? [
            {
              notification: {
                notificationType: "ACTUAL",
                comparisonOperator: "GREATER_THAN",
                threshold: 80,
                thresholdType: "PERCENTAGE",
              },
              subscribers: [{ subscriptionType: "EMAIL", address: alarmEmail }],
            },
          ]
        : [],
    });

    // ---------------------------------------------------------------- outputs
    const out = (id: string, value: string, description?: string) => new CfnOutput(this, id, { value, description });
    out("Url", siteUrl, "trailview UI");
    out("UserPoolId", userPool.userPoolId);
    out("LocalUsers", localUsers ? `enabled (MFA ${mfa})` : "disabled");
    out("ClientId", client.userPoolClientId);
    out("CognitoDomain", `https://${cognitoHost}`);
    out("SamlAudience", `urn:amazon:cognito:sp:${userPool.userPoolId}`, "Identity Center app: Application SAML audience");
    out("SamlAcsUrl", `https://${cognitoHost}/saml2/idpresponse`, "Identity Center app: Application ACS URL");
    out("TableName", table.tableName);
    out("IngestQueueUrl", queue.queueUrl);
    out("IngestDlqUrl", dlq.queueUrl);
    out("IngestRoleArn", ingestRole.roleArn);
    out("ApiRoleArn", apiRole.roleArn);
    out("ApiEndpoint", api.apiEndpoint);

    if (props.release) releaseAssets(this, props.release);
  }
}
