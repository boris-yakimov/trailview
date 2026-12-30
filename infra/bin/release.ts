/**
 * Synthesizes the standalone CloudFormation release into <outdir> (default dist/release/cdk.out).
 * Packaging (assets zip, checksum) is done by scripts/build-release.sh.
 *   npx tsx bin/release.ts <version> [outdir]
 */
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { App } from "aws-cdk-lib";
import { ReleaseSynthesizer } from "../lib/release.js";
import { TrailviewStack } from "../lib/trailview-stack.js";

const REPO = "boris-yakimov/trailview";
const version = process.argv[2];
if (!version || !/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) {
  throw new Error("usage: tsx bin/release.ts <version, e.g. 0.2.0> [outdir]");
}
const outdir = resolve(process.argv[3] ?? resolve(import.meta.dirname, "..", "..", "dist", "release", "cdk.out"));

const webAssetPath = resolve(import.meta.dirname, "..", "..", "web", "dist");
if (!existsSync(resolve(webAssetPath, "index.html"))) {
  throw new Error(`Web build not found at ${webAssetPath}. Run "npm run build -w web" first.`);
}

const app = new App({ outdir, context: { "aws:cdk:enable-path-metadata": false } });
new TrailviewStack(app, "trailview", {
  synthesizer: new ReleaseSynthesizer(),
  analyticsReporting: false,
  description: `trailview ${version}: per-user AWS activity timeline from CloudTrail (https://github.com/${REPO})`,
  release: {
    version,
    assetsUrl: `https://github.com/${REPO}/releases/download/v${version}/trailview-assets.zip`,
  },
  webAssetPath,
});
app.synth();
