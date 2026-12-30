import { BootstraplessSynthesizer, CfnOutput, Duration, Stack, type StackProps, Tags, aws_iam as iam } from "aws-cdk-lib";
import type { Construct } from "constructs";
import { DEFAULT_TAGS, type TrailviewConfig } from "./config.js";
import { INGEST_ROLE_NAME } from "./trailview-stack.js";

export const LOOKUP_ROLE_NAME = "TrailviewLookupRole";

/**
 * Read-only role for account and Identity Center user names. Deploy it to the management
 * account or an account that is delegated admin for Organizations and Identity Center.
 * Bootstrapless: deploy the synthesized template with scripts/deploy-lookup-role.sh.
 */
export class LookupRoleStack extends Stack {
  constructor(scope: Construct, id: string, props: StackProps & { config: TrailviewConfig }) {
    super(scope, id, { ...props, synthesizer: new BootstraplessSynthesizer() });
    const c = props.config;
    for (const [k, v] of Object.entries(c.tags ?? DEFAULT_TAGS)) Tags.of(this).add(k, v);

    const role = new iam.Role(this, "LookupRole", {
      roleName: LOOKUP_ROLE_NAME,
      description: "trailview: read account names and Identity Center users",
      maxSessionDuration: Duration.hours(1),
      assumedBy: new iam.AccountPrincipal(c.account).withConditions({
        ArnEquals: { "aws:PrincipalArn": `arn:aws:iam::${c.account}:role/${INGEST_ROLE_NAME}` },
      }),
    });
    role.addToPolicy(new iam.PolicyStatement({ actions: ["organizations:ListAccounts"], resources: ["*"] }));
    role.addToPolicy(
      new iam.PolicyStatement({
        actions: ["identitystore:DescribeUser", "identitystore:GetUserId"],
        resources: [
          `arn:aws:identitystore::*:identitystore/${c.identityCenter?.identityStoreId}`,
          "arn:aws:identitystore:::user/*",
        ],
      }),
    );
    new CfnOutput(this, "LookupRoleArn", { value: role.roleArn });
  }
}
