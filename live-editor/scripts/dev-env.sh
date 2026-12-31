#!/usr/bin/env bash
# Source this file from a shell before building/testing on macOS.
if [ -n "${ZSH_VERSION:-}" ]; then
  CAIBO_ENV_FILE="${(%):-%x}"
else
  CAIBO_ENV_FILE="${BASH_SOURCE[0]}"
fi
CAIBO_SOURCE_ROOT="$(cd "$(dirname "$CAIBO_ENV_FILE")/../.." && pwd -P)"
mkdir -p "$CAIBO_SOURCE_ROOT/.tools/tmp" "$CAIBO_SOURCE_ROOT/.tools/dotnet-home" "$CAIBO_SOURCE_ROOT/.tools/nuget"
export TMPDIR="$CAIBO_SOURCE_ROOT/.tools/tmp" TMP="$CAIBO_SOURCE_ROOT/.tools/tmp" TEMP="$CAIBO_SOURCE_ROOT/.tools/tmp"
export DOTNET_CLI_HOME="$CAIBO_SOURCE_ROOT/.tools/dotnet-home" NUGET_PACKAGES="$CAIBO_SOURCE_ROOT/.tools/nuget"
export DOTNET_NOLOGO=1 DOTNET_CLI_TELEMETRY_OPTOUT=1 DOTNET_ROLL_FORWARD=Major

CAIBO_MAC_NODE_ARCHIVE="$(/usr/bin/plutil -extract macos.node.name raw -o - "$CAIBO_SOURCE_ROOT/live-editor/scripts/release-runtime.json")"
CAIBO_MAC_NODE_ROOT="$CAIBO_SOURCE_ROOT/.tools/runtime/${CAIBO_MAC_NODE_ARCHIVE%.tar.gz}"
export PATH="$CAIBO_MAC_NODE_ROOT/bin:$CAIBO_SOURCE_ROOT/.tools/dotnet:$PATH"
export FFMPEG_PATH="$CAIBO_SOURCE_ROOT/.tools/runtime/ffmpeg/ffmpeg" FFPROBE_PATH="$CAIBO_SOURCE_ROOT/.tools/runtime/ffmpeg/ffprobe"
if [[ -n "${CAIBO_MAC_PREVIEW_APP:-}" ]]; then
  if [[ ! -f "$CAIBO_MAC_PREVIEW_APP/Contents/Resources/live-editor/server/bili-capture-worker.js" ]]; then
    printf '本地预览缺少独立录制组件。\n' >&2
    return 1
  fi
fi
if [[ "${CAIBO_BILIBILI_ENGINE:-}" == legacy || "${CAIBO_COMPAT_TESTS:-0}" == 1 ]]; then
  CAIBO_RECORDER_HOST="BililiveRecorder.Cli"
  export RECORDER_PATH="${RECORDER_PATH:-$CAIBO_SOURCE_ROOT/.tools/runtime/recorder/$CAIBO_RECORDER_HOST}"
fi
