#!/bin/sh
# Run from any directory on a Mac with Xcode. No simulator is booted or changed.
set -eu
cd "$(dirname "$0")/../.."
work=$(mktemp -d "${TMPDIR:-/tmp}/caibao-live-photo.XXXXXX")
echo "Temporary build directory: $work"
app="$work/Probe.app"
node scripts/verify-live-photo.mjs "$work/samples"
mkdir "$app"
cp "$work/samples/Live.jpg" "$work/samples/Live.mov" tests/ios/Info.plist "$app/"
xcrun --sdk iphonesimulator swiftc -parse-as-library \
  -target "$(uname -m)-apple-ios17.0-simulator" \
  -sdk "$(xcrun --sdk iphonesimulator --show-sdk-path)" \
  -module-cache-path "$work/ios-cache" \
  tests/ios/LivePhotoProbe.swift -o "$app/Probe"
plutil -lint "$app/Info.plist"
codesign --force --sign - "$app"
echo "Simulator-only test bundle: $app"
