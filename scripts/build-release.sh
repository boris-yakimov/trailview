#!/usr/bin/env bash
# Build the standalone CloudFormation release into dist/release/:
#   trailview.template.json  the template (deploy with the console or `aws cloudformation deploy`)
#   trailview-assets.zip     Lambda code, web app and CDK helpers, downloaded by the stack at deploy time
#   SHA256SUMS
# Usage: scripts/build-release.sh <version>     e.g. scripts/build-release.sh 0.2.0
set -euo pipefail
VERSION="${1:?version, e.g. 0.2.0}"
ROOT="$(cd "$(dirname "$0")/.." && pwd)"
OUT="$ROOT/dist/release"
ASM="$OUT/cdk.out"

rm -rf "$OUT"
mkdir -p "$OUT"
npm run build -w web --prefix "$ROOT" >/dev/null
(cd "$ROOT/infra" && npx tsx bin/release.ts "$VERSION" "$ASM")

python3 - "$ASM" "$OUT" <<'EOF'
import hashlib, json, os, sys, zipfile

asm, out = sys.argv[1], sys.argv[2]
FIXED = (1980, 1, 1, 0, 0, 0)  # reproducible zips


def add(z, name, data):
    info = zipfile.ZipInfo(name, FIXED)
    info.compress_type = zipfile.ZIP_DEFLATED
    info.external_attr = 0o644 << 16
    z.writestr(info, data)


def dir_zip(path):
    import io
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w") as z:
        for root, dirs, files in os.walk(path):
            dirs.sort()
            for f in sorted(files):
                full = os.path.join(root, f)
                with open(full, "rb") as fh:
                    add(z, os.path.relpath(full, path), fh.read())
    return buf.getvalue()


assets = json.load(open(os.path.join(asm, "release-assets.json")))
bundle = os.path.join(out, "trailview-assets.zip")
with zipfile.ZipFile(bundle, "w") as z:
    for a in sorted(assets, key=lambda a: a["key"]):
        src = os.path.join(asm, a["path"])
        data = dir_zip(src) if a["packaging"] == "zip" else open(src, "rb").read()
        add(z, a["key"], data)
digest = hashlib.sha256(open(bundle, "rb").read()).hexdigest()

template = json.load(open(os.path.join(asm, "trailview.template.json")))
text = json.dumps(template, separators=(",", ":")).replace("@@TRAILVIEW_ASSETS_SHA256@@", digest)
if len(text.encode()) > 51200:
    sys.exit(f"template is {len(text.encode())} bytes; the CloudFormation TemplateBody limit is 51200")
tpl = os.path.join(out, "trailview.template.json")
open(tpl, "w").write(text)

with open(os.path.join(out, "SHA256SUMS"), "w") as fh:
    for p in (tpl, bundle):
        fh.write(f"{hashlib.sha256(open(p, 'rb').read()).hexdigest()}  {os.path.basename(p)}\n")
print(f"{tpl} ({len(text.encode())} bytes)\n{bundle} ({os.path.getsize(bundle)} bytes, sha256 {digest})")
EOF
rm -rf "$ASM"
