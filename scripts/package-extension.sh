#!/bin/bash
set -e

echo "📦 Packaging PressProtocol Browser Extension (Chromium & Firefox MV3)..."

ROOT_DIR="$(pwd)"
EXT_DIR="$ROOT_DIR/integrations/browser-extension"
DIST_DIR="$EXT_DIR/dist"
FIREFOX_DIST_DIR="$EXT_DIR/dist-firefox"
OUTPUT_DIR="$ROOT_DIR/apps/web/public/downloads"

mkdir -p "$OUTPUT_DIR"

# 1. Build extension with pnpm
echo "🔨 Building extension TypeScript & copying assets..."
pnpm --filter pressprotocol-extension build

# 2. Prepare Firefox MV3 unpacked build directory
echo "🦊 Preparing Firefox MV3 manifest & target bundle..."
rm -rf "$FIREFOX_DIST_DIR"
cp -R "$DIST_DIR" "$FIREFOX_DIST_DIR"
node -e '
const fs = require("fs");
const path = require("path");
const manifestPath = path.join(process.argv[1], "manifest.json");
const manifest = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
const bg = manifest.background || {};
const workerFile = bg.service_worker || "background.js";
const workerSource = fs.readFileSync(path.join(process.argv[1], workerFile), "utf8");
const hasTopLevelEsm = /^\s*(import|export)\b/m.test(workerSource);
manifest.background = hasTopLevelEsm
  ? { scripts: [workerFile], type: "module" }
  : { scripts: [workerFile] };
manifest.browser_specific_settings = {
  gecko: {
    id: "pressprotocol-clipper@pressprotocol.com",
    strict_min_version: hasTopLevelEsm ? "112.0" : "109.0",
  },
};
fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + "\n");
' "$FIREFOX_DIST_DIR"

# 3. Package Chromium & Firefox release zip bundles
echo "🗜️  Creating release zip bundles..."
rm -f \
  "$OUTPUT_DIR/PressProtocol_Browser_Extension.zip" \
  "$OUTPUT_DIR/press-protocol-extension.zip" \
  "$OUTPUT_DIR/PressProtocol_Chrome.zip" \
  "$OUTPUT_DIR/PressProtocol_Firefox.zip" \
  "$OUTPUT_DIR/press-protocol-firefox.zip"

(cd "$DIST_DIR" && zip -r "$OUTPUT_DIR/PressProtocol_Browser_Extension.zip" . -q)
cp "$OUTPUT_DIR/PressProtocol_Browser_Extension.zip" "$OUTPUT_DIR/press-protocol-extension.zip"
cp "$OUTPUT_DIR/PressProtocol_Browser_Extension.zip" "$OUTPUT_DIR/PressProtocol_Chrome.zip"

(cd "$FIREFOX_DIST_DIR" && zip -r "$OUTPUT_DIR/PressProtocol_Firefox.zip" . -q)
cp "$OUTPUT_DIR/PressProtocol_Firefox.zip" "$OUTPUT_DIR/press-protocol-firefox.zip"

echo "✅ Extensions packaged successfully:"
echo "   - $OUTPUT_DIR/PressProtocol_Browser_Extension.zip (Chrome)"
echo "   - $OUTPUT_DIR/press-protocol-extension.zip (Chrome)"
echo "   - $OUTPUT_DIR/PressProtocol_Chrome.zip (Chrome)"
echo "   - $OUTPUT_DIR/PressProtocol_Firefox.zip (Firefox)"
echo "   - $OUTPUT_DIR/press-protocol-firefox.zip (Firefox)"
