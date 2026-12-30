import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { App } from "aws-cdk-lib";
import { loadConfig } from "../lib/config.js";
import { LookupRoleStack } from "../lib/lookup-role-stack.js";
import { TrailviewStack } from "../lib/trailview-stack.js";

const app = new App();
const configName = app.node.tryGetContext("config") ?? process.env.TRAILVIEW_CONFIG ?? "example";
const config = loadConfig(configName);

const webAssetPath = resolve(import.meta.dirname, "..", "..", "web", "dist");
if (!existsSync(resolve(webAssetPath, "index.html"))) {
  throw new Error(`Web build not found at ${webAssetPath}. Run "npm run build -w web" first.`);
}

new TrailviewStack(app, "TrailviewStack", {
  env: { account: config.account, region: config.region },
  description: "trailview: Identity Center user activity timeline",
  config,
  webAssetPath,
});

if (config.lookupRoleAccount) {
  new LookupRoleStack(app, "TrailviewLookupRoleStack", {
    env: { account: config.lookupRoleAccount, region: config.identityCenter?.region ?? config.region },
    description: "trailview: read-only lookup role (Organizations, Identity Store)",
    config,
  });
}
