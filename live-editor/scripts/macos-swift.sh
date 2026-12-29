#!/usr/bin/env bash
# Source from the repository root for both CI and signed desktop builds.
# Some Xcode Swift drivers trap with a non-ASCII TMPDIR. Node tests still use
# the canonical project directory; only the compiler uses macOS's temp root.
SWIFT_FLAGS=(-swift-version 5 -O -j 1 -target arm64-apple-macos14.0 -module-cache-path "$PWD/.tools/swift-module-cache")
POWER_SOURCES=(live-editor/desktop-macos/ClosedLidLease.swift live-editor/desktop-macos/ClosedLidPower.swift live-editor/desktop-macos/ProcessOwnership.swift)

build_caibo_desktop() {
  TMPDIR=/private/tmp TMP=/private/tmp TEMP=/private/tmp xcrun swiftc "${SWIFT_FLAGS[@]}" \
    -framework AppKit -framework WebKit -framework IOKit -framework ServiceManagement \
    -framework Security -framework Network \
    "${POWER_SOURCES[@]}" \
    live-editor/desktop-macos/ClosedLidBetaPilot.swift \
    live-editor/desktop-macos/ClosedLidController.swift \
    live-editor/desktop-macos/Repair.swift live-editor/desktop-macos/Backend.swift \
    live-editor/desktop-macos/App.swift -o "$1"
}
