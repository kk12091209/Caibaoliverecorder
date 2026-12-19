#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd -P)"
source "$ROOT/live-editor/scripts/dev-env.sh"
[[ $(uname -m) == arm64 ]] || { echo '当前候选包仅支持 Apple Silicon。' >&2; exit 1; }
VERSION=$(node -p "JSON.parse(require('fs').readFileSync(process.argv[1],'utf8')).version" "$ROOT/live-editor/package.json")
OUTPUT="${1:-$ROOT/release/macOS/$VERSION}"
[[ ! -e "$OUTPUT" ]] || { echo "输出目录已存在，请选择新目录：$OUTPUT" >&2; exit 1; }
for tool in node dotnet swiftc; do command -v "$tool" >/dev/null || { echo '请先运行 prepare-macos.sh'; exit 1; }; done
IDENTITY="${MACOS_SIGN_IDENTITY:--}"
if [[ "$IDENTITY" != '-' && "$IDENTITY" != 'Developer ID Application:'* ]]; then echo '公开签名请使用 Developer ID Application 证书。' >&2; exit 1; fi
MAC_POWER_TEST="${CAIBO_MAC_POWER_TEST:-0}"
# Explicit opt-in for ad-hoc builds. The bundled helper still requires
# administrator authorization and expires when its desktop heartbeat ends.
if [[ "$MAC_POWER_TEST" != 0 ]]; then
  CHANNEL=$(node -p "require(process.argv[1]).releaseChannel" "$ROOT/live-editor/package.json")
  if [[ "$MAC_POWER_TEST" != 1 || "$IDENTITY" != '-' || ( "$CHANNEL" != beta && "$CHANNEL" != stable ) ]]; then
    echo '合盖保护辅助程序只可随明确标记渠道的临时签名包发布。' >&2
    exit 1
  fi
fi
cd "$ROOT/live-editor"
npm run build
cd "$ROOT"
# Publish into a fresh directory so cached development state can never enter
# the application. Only this build's generated runtime is copied below.
PUBLISH=$(mktemp -d "$ROOT/.tools/recorder-publish.XXXXXX")
trap 'rm -rf "$PUBLISH"' EXIT
dotnet publish BililiveRecorder.Cli/BililiveRecorder.Cli.csproj -c Release -m:2 -r osx-arm64 -p:RuntimeIdentifiers=osx-arm64 --self-contained true -o "$PUBLISH"
mkdir -p "$OUTPUT"
APP="$OUTPUT/菜播·录包机.app"
CONTENTS="$APP/Contents"
RESOURCES="$CONTENTS/Resources"
mkdir -p "$CONTENTS/MacOS" "$RESOURCES/live-editor" "$RESOURCES/runtime/node" "$RESOURCES/runtime/ffmpeg" "$RESOURCES/licenses"
# Some Xcode Swift drivers trap with a non-ASCII TMPDIR. Node tests still use
# the canonical project directory; only the compiler uses macOS's temp root.
SWIFT_FLAGS=(-swift-version 5 -O -j 1 -target arm64-apple-macos14.0 -module-cache-path "$ROOT/.tools/swift-module-cache")
POWER_SOURCES=(live-editor/desktop-macos/ClosedLidLease.swift live-editor/desktop-macos/ClosedLidPower.swift live-editor/desktop-macos/ProcessOwnership.swift)
TMPDIR=/private/tmp TMP=/private/tmp TEMP=/private/tmp xcrun swiftc "${SWIFT_FLAGS[@]}" -framework AppKit -framework WebKit -framework IOKit -framework ServiceManagement -framework Security -framework Network "${POWER_SOURCES[@]}" live-editor/desktop-macos/ClosedLidBetaPilot.swift live-editor/desktop-macos/ClosedLidController.swift live-editor/desktop-macos/Repair.swift live-editor/desktop-macos/Backend.swift live-editor/desktop-macos/App.swift -o "$CONTENTS/MacOS/CaiboDesktop"
if [[ "$IDENTITY" != '-' ]]; then
  TMPDIR=/private/tmp TMP=/private/tmp TEMP=/private/tmp xcrun swiftc "${SWIFT_FLAGS[@]}" -framework IOKit -framework SystemConfiguration -framework Security "${POWER_SOURCES[@]}" live-editor/desktop-macos/ClosedLidPowerHelper.swift -o "$CONTENTS/MacOS/CaiboPowerHelper"
  mkdir -p "$CONTENTS/Library/LaunchDaemons"
  cp live-editor/desktop-macos/ClosedLidPowerDaemon.plist "$CONTENTS/Library/LaunchDaemons/io.github.kk12091209.caibo.power.plist"
  /usr/bin/plutil -lint "$CONTENTS/Library/LaunchDaemons/io.github.kk12091209.caibo.power.plist"
fi
if [[ "$MAC_POWER_TEST" == 1 ]]; then
  pilot="$RESOURCES/runtime/power-test"
  mkdir -p "$pilot"
  TMPDIR=/private/tmp TMP=/private/tmp TEMP=/private/tmp xcrun swiftc "${SWIFT_FLAGS[@]}" -framework IOKit -framework SystemConfiguration -framework Security -D CAIBO_POWER_PILOT "${POWER_SOURCES[@]}" live-editor/desktop-macos/ClosedLidPowerHelper.swift -o "$pilot/CaiboPowerPilot"
  /bin/bash -n live-editor/scripts/macos-closed-lid-pilot.sh
  cp live-editor/scripts/macos-closed-lid-pilot.sh "$pilot/"
fi
node live-editor/scripts/build-live-resource-helper.mjs "$RESOURCES/runtime/resources/live-system-resources"
node live-editor/scripts/build-cookie-helper.mjs "$RESOURCES/runtime/credentials/cookie-protection"
cp -R live-editor/server live-editor/shared live-editor/dist "$RESOURCES/live-editor/"
cp live-editor/package.json "$RESOURCES/live-editor/"
mkdir -p "$RESOURCES/shared"
cp shared/recording-policy.mjs "$RESOURCES/shared/"
UPLOAD_SDK="$RESOURCES/live-editor/server/bilibili-upload-sdk.cjs"
node live-editor/scripts/build-bilibili-upload-sdk.mjs "$UPLOAD_SDK" "$RESOURCES/licenses/bilibili-upload-sdk-NOTICES.txt"
# Installed 0.1.6 Mac helpers require this field before replacing an app.
python3 - "$RESOURCES/live-editor/package.json" <<'PY'
import json,sys
from pathlib import Path
file=Path(sys.argv[1]);info=json.loads(file.read_text());info.setdefault('buildRevision',1)
if type(info['buildRevision']) is not int or not 1<=info['buildRevision']<=99999: raise SystemExit('Invalid build revision')
file.write_text(json.dumps(info,ensure_ascii=False,indent=2)+'\n')
PY
cp "$CAIBO_MAC_NODE_ROOT/bin/node" "$RESOURCES/runtime/node/"
"$RESOURCES/runtime/node/node" -e 'const { Client } = require(require("node:path").resolve(process.argv[1])); new Client();' "$UPLOAD_SDK"
cp .tools/runtime/ffmpeg/ffmpeg .tools/runtime/ffmpeg/ffprobe "$RESOURCES/runtime/ffmpeg/"
if [[ "${CAIBO_MAC_ASS_RENDERER:-0}" == 1 ]]; then
  # Rebuild inside the new bundle. A hash or frame comparison failure stops
  # packaging before the normal nested signing and manifest checks.
  /bin/bash live-editor/scripts/build-ass-renderer-macos.sh "$RESOURCES/runtime/ffmpeg/ass"
fi
python3 - "$PUBLISH" "$RESOURCES/runtime/recorder" <<'PY'
import shutil,sys
# Local CLI runs can create logs beside cached binaries. Never publish those
# files or debug symbols; the installed Mac app writes logs under user data.
shutil.copytree(sys.argv[1],sys.argv[2],ignore=shutil.ignore_patterns('logs','*.pdb','System.Reactive.xml'))
PY
cp LICENSE THIRD_PARTY_NOTICES.md "$RESOURCES/licenses/"
cp "$CAIBO_MAC_NODE_ROOT/LICENSE" "$RESOURCES/licenses/Node-LICENSE.txt"
cp live-editor/package-lock.json "$RESOURCES/licenses/editor-dependencies.json"
cp live-editor/desktop-macos/THIRD_PARTY.md "$RESOURCES/licenses/Mac-THIRD-PARTY.md"
mkdir -p "$RESOURCES/licenses/product-notices"
cp live-editor/docs/licenses/*.txt "$RESOURCES/licenses/product-notices/"
for package in vue lucide-vue-next; do
  license=$(find "live-editor/node_modules/$package" -maxdepth 1 -iname '*license*' -type f -print -quit)
  [[ -n "$license" ]] && cp "$license" "$RESOURCES/licenses/$package-LICENSE.txt"
done
# Publish keeps .NET's runtime notices. Preserve the restore metadata and NuGet
# license files as well, without bundling the development SDK/cache.
python3 live-editor/scripts/macos-licenses.py "$RESOURCES/licenses" "$ROOT" "$RESOURCES/runtime/recorder"
ICONSET="$ROOT/.tools/Caibo.iconset"
mkdir -p "$ICONSET"
for size in 16 32 128 256 512; do
  sips -z "$size" "$size" live-editor/desktop/assets/app-original.png --out "$ICONSET/icon_${size}x${size}.png" >/dev/null
  double=$((size*2)); sips -z "$double" "$double" live-editor/desktop/assets/app-original.png --out "$ICONSET/icon_${size}x${size}@2x.png" >/dev/null
done
iconutil -c icns "$ICONSET" -o "$RESOURCES/AppIcon.icns"
python3 - "$APP" "$VERSION" <<'PY'
import sys,plistlib,re
from pathlib import Path
app=Path(sys.argv[1]);version=sys.argv[2]
match=re.fullmatch(r'(\d{1,5}\.\d{1,5}\.\d{1,5})(?:-beta\.[1-9]\d{0,4})?',version)
if not match: raise SystemExit('Invalid application version')
system_version=match[1]
p={'CFBundleIdentifier':'io.github.kk12091209.caibo','CFBundleName':'菜播·录包机','CFBundleDisplayName':'菜播·录包机','CFBundleExecutable':'CaiboDesktop','CFBundlePackageType':'APPL','CFBundleShortVersionString':system_version,'CFBundleVersion':system_version,'CaiboReleaseVersion':version,'CFBundleIconFile':'AppIcon','LSMinimumSystemVersion':'14.0','NSPrincipalClass':'NSApplication','NSHighResolutionCapable':True,'NSHumanReadableCopyright':'糊涂小菜包 · GPL-3.0','NSAppTransportSecurity':{'NSAllowsLocalNetworking':True,'NSExceptionDomains':{'127.0.0.1':{'NSExceptionAllowsInsecureHTTPLoads':True}}}}
with (app/'Contents/Info.plist').open('wb') as out:plistlib.dump(p,out)
PY
SIGN_ARGS=(--force --sign "$IDENTITY")
if [[ "$IDENTITY" != '-' ]]; then SIGN_ARGS+=(--options runtime --timestamp); fi
if [[ -f "$CONTENTS/MacOS/CaiboPowerHelper" ]]; then
  codesign "${SIGN_ARGS[@]}" --identifier io.github.kk12091209.caibo.power "$CONTENTS/MacOS/CaiboPowerHelper"
fi
while IFS= read -r -d '' file; do
  if file -b "$file" | grep -q 'Mach-O'; then
    case "$(basename "$file")" in
      node|BililiveRecorder.Cli) codesign "${SIGN_ARGS[@]}" --entitlements live-editor/desktop-macos/entitlements.plist "$file" ;;
      *) codesign "${SIGN_ARGS[@]}" "$file" ;;
    esac
  fi
done < <(find "$RESOURCES/runtime" -type f -print0)
if [[ "$MAC_POWER_TEST" == 1 ]]; then
  python3 - "$CONTENTS" <<'PY'
import hashlib,plistlib,sys
from pathlib import Path
contents=Path(sys.argv[1])
pilot=contents/'Resources/runtime/power-test'
path=contents/'Info.plist'
info=plistlib.loads(path.read_bytes())
for key,name in [('CaiboPowerTestScriptSHA256','macos-closed-lid-pilot.sh'),('CaiboPowerTestToolSHA256','CaiboPowerPilot')]:
    info[key]=hashlib.sha256((pilot/name).read_bytes()).hexdigest()
path.write_bytes(plistlib.dumps(info))
PY
fi
codesign "${SIGN_ARGS[@]}" "$APP"
codesign --verify --deep --strict "$APP"
python3 - "$APP" "$OUTPUT" "$IDENTITY" <<'PY'
import sys,hashlib,json
from pathlib import Path
app=Path(sys.argv[1]);out=Path(sys.argv[2])
files=[{'path':str(p.relative_to(app)),'bytes':p.stat().st_size,'sha256':hashlib.sha256(p.read_bytes()).hexdigest()} for p in sorted(app.rglob('*')) if p.is_file()]
info=json.loads((app/'Contents/Resources/live-editor/package.json').read_text())
(out/'manifest.json').write_text(json.dumps({'version':info['version'],'buildRevision':info['buildRevision'],'architecture':'arm64','minimumMacOS':'14.0','signing':'ad-hoc' if sys.argv[3]=='-' else 'Developer ID','notarized':False,'files':files},ensure_ascii=False,indent=2)+'\n')
PY
cp live-editor/desktop-macos/使用说明.txt "$OUTPUT/使用说明.txt"
ditto -c -k --sequesterRsrc --keepParent "$APP" "$OUTPUT/Caibo-$VERSION-macos-arm64.zip"
(cd "$OUTPUT" && shasum -a 256 "Caibo-$VERSION-macos-arm64.zip") > "$OUTPUT/SHA256SUMS.txt"
printf '已生成本地候选：%s\n' "$OUTPUT"
