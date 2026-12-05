#!/bin/bash
set -euo pipefail
export PATH=/usr/bin:/bin:/usr/sbin:/sbin
export LC_ALL=C

# This script is staged alongside two local test artifacts, the pilot Mach-O
# and its checksum. Only start/stop need macOS administrator authorization.
label=io.github.kk12091209.caibo.power-pilot
production=io.github.kk12091209.caibo.power
job="system/$label"
folder="/private/var/db/$label"
plist="/Library/LaunchDaemons/$label.plist"
program="$folder/CaiboPowerPilot"
owner_pid=''
if [[ "$0" == caibo-power-test ]]; then
  [[ $# == 4 && "$1" == start && "$2" == /* && "$3" =~ ^[a-f0-9]{64}$ && "$4" =~ ^[1-9][0-9]{1,8}$ ]] || exit 64
  local_dir="$2"
  expected="$3"
  owner_pid="$4"
  set -- start
else
  local_dir="$(cd "$(dirname "$0")" && pwd -P)"
  expected=''
fi

if [[ "${1:-}" == status && $# == 1 ]]; then
  exec "$local_dir/CaiboPowerPilot" --preflight
fi
if [[ $# != 1 || ( "$1" != start && "$1" != stop && "$1" != verify-recovery ) ]]; then
  echo '用法：macos-closed-lid-pilot.sh start | stop | status | verify-recovery' >&2
  exit 64
fi
if (( EUID != 0 )); then
  echo '启动和结束限时试验需要 macOS 管理员授权。' >&2
  exit 77
fi

stop_pilot() {
  [[ -d "$folder" && ! -L "$folder" && -x "$program" && ! -L "$program" ]] || return 1
  [[ "$(stat -f %u "$folder")" == 0 && "$(stat -f %u "$program")" == 0 ]] || return 1
  if launchctl print "$job" >/dev/null 2>&1; then
    launchctl bootout "$job" || return 1
  fi
  local restored=false
  for attempt in {1..4}; do
    if "$program" --restore; then restored=true; break; fi
    sleep 1
  done
  if [[ "$restored" != true ]]; then
    # Keep the installed recovery job available. The start window has expired
    # or its run-once marker has already been written.
    if [[ -f "$plist" ]]; then launchctl bootstrap system "$plist" || true; fi
    echo '尚未核实系统休眠恢复，保留恢复程序以便重试。' >&2
    return 1
  fi
  rm -f "$plist" "$program" "$folder/stdout.log" "$folder/stderr.log" "$folder/stop-request" "$folder/owner-pid" "$folder/heartbeat"
  rmdir "$folder"
  echo '限时试验已结束，已核对系统休眠设置。'
}

if [[ "$1" == stop ]]; then
  stop_pilot
  exit
fi

if [[ "$1" == verify-recovery ]]; then
  if [[ "$( "$local_dir/CaiboPowerPilot" --preflight )" != *'disabled=false' ]]; then
    echo '无法以现有初始休眠设置验证崩溃恢复。' >&2
    exit 75
  fi
  /bin/bash "$local_dir/macos-closed-lid-pilot.sh" start
  if ! launchctl kill SIGKILL "$job"; then
    stop_pilot
    exit 1
  fi
  for attempt in {1..30}; do
    if [[ "$( "$program" --preflight )" == *'disabled=false' ]]; then
      stop_pilot
      echo '故障注入通过，试验进程被终止后已恢复原休眠行为。'
      exit 0
    fi
    sleep 1
  done
  stop_pilot
  echo 'launchd 未能在预期时间内自动恢复，复查后才能继续合盖。' >&2
  exit 1
fi

# A successful app-owned run removes its files. launchd may still retain the
# inactive registration until the next invocation or restart.
if [[ ! -e "$folder" && ! -e "$plist" ]] && launchctl print "$job" >/dev/null 2>&1; then
  launchctl bootout "$job"
fi
if [[ -e "$folder" || -e "$plist" ]] || launchctl print "$job" >/dev/null 2>&1; then
  echo '已有合盖试验，请先结束上一轮。' >&2
  exit 75
fi
if launchctl print "system/$production" >/dev/null 2>&1; then
  echo '正式辅助程序正在运行，限时试验不会与它同时修改系统设置。' >&2
  exit 75
fi
if [[ -z "$expected" ]]; then expected="$(cat "$local_dir/CaiboPowerPilot.sha256")"; fi
[[ "$expected" =~ ^[a-f0-9]{64}$ ]] || exit 65
(
  cd "$local_dir"
  actual="$(shasum -a 256 CaiboPowerPilot)"
  [[ "${actual%% *}" == "$expected" ]]
  codesign --verify --strict CaiboPowerPilot
)
owner_arg=''
if [[ -n "$owner_pid" ]]; then
  owner_uid="$(/bin/ps -o uid= -p "$owner_pid" | awk 'NF==1 {print $1}')"
  [[ "$owner_uid" =~ ^[1-9][0-9]{1,8}$ ]] || exit 65
  owner_arg="<string>$owner_pid</string>"
fi
mkdir -m 700 "$folder"
install -o root -g wheel -m 500 "$local_dir/CaiboPowerPilot" "$program"
actual="$(shasum -a 256 "$program")"
[[ "${actual%% *}" == "$expected" ]]
if [[ -n "$owner_pid" ]]; then
  umask 022
  printf '%s\n' "$owner_pid" > "$folder/owner-pid"
  /usr/bin/install -o "$owner_uid" -m 600 /dev/null "$folder/stop-request"
  /usr/bin/install -o "$owner_uid" -m 600 /dev/null "$folder/heartbeat"
  chmod 755 "$folder"
fi
start_by="$(( $(date +%s) + 60 ))"
umask 022
set -o noclobber
cat > "$plist" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$label</string>
  <key>ProgramArguments</key><array><string>$program</string><string>--pilot</string><string>$start_by</string>$owner_arg</array>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><dict><key>SuccessfulExit</key><false/></dict>
  <key>StandardOutPath</key><string>$folder/stdout.log</string>
  <key>StandardErrorPath</key><string>$folder/stderr.log</string>
</dict>
</plist>
EOF
set +o noclobber
if plutil -lint "$plist" && launchctl bootstrap system "$plist"; then
  for attempt in {1..15}; do
    if [[ -f "$folder/stdout.log" ]] && grep -qx 'Pilot armed' "$folder/stdout.log"; then
      "$program" --preflight
      echo '试验保护已生效。'
      exit 0
    fi
    sleep 1
  done
fi
echo '未在预期时间内确认试验保护，开始恢复。' >&2
stop_pilot
exit 1
