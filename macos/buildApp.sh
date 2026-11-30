#!/usr/bin/env bash
set -euo pipefail

SCRIPT_DIR="$(cd -P "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd -P "$SCRIPT_DIR/.." && pwd)"
DIST_DIR="$REPO_ROOT/dist"
APP_NAME="TraceCompanion.app"
APP_DIR="$DIST_DIR/$APP_NAME"
STAGE_DIR="$DIST_DIR/.${APP_NAME}.stage.$$"

cleanup() {
  rm -rf "$STAGE_DIR"
}
trap cleanup EXIT

mkdir -p "$DIST_DIR"
mkdir -p "$STAGE_DIR/Contents/MacOS" "$STAGE_DIR/Contents/Resources"

SDK_PATH="$(xcrun --show-sdk-path)"
BIN_PATH="$STAGE_DIR/Contents/MacOS/TraceCompanion"

SOURCES=(
  "$SCRIPT_DIR/appConfig.swift"
  "$SCRIPT_DIR/wezTermDock.swift"
  "$SCRIPT_DIR/glassSurface.swift"
  "$SCRIPT_DIR/glassWindowController.swift"
  "$SCRIPT_DIR/main.swift"
)

swiftc \
  -O \
  -whole-module-optimization \
  -swift-version 6 \
  -target arm64-apple-macosx14.0 \
  -sdk "$SDK_PATH" \
  -framework AppKit \
  -framework WebKit \
  -framework CoreGraphics \
  -framework QuartzCore \
  -o "$BIN_PATH" \
  "${SOURCES[@]}"

cp "$SCRIPT_DIR/Info.plist" "$STAGE_DIR/Contents/Info.plist"
printf 'APPL????' > "$STAGE_DIR/Contents/PkgInfo"
chmod +x "$BIN_PATH"

codesign --force --deep --sign - "$STAGE_DIR"
codesign --verify --deep --strict "$STAGE_DIR"

# Replace only dist/TraceCompanion.app so other files in dist/ remain untouched.
rm -rf "$APP_DIR"
mv "$STAGE_DIR" "$APP_DIR"

echo "Built and signed $APP_DIR"
