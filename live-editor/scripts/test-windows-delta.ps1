# Deliberately restricted to a fresh hosted Windows runner.
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_OS -ne 'Windows' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') { throw 'Requires disposable hosted Windows' }
$work = Join-Path $env:RUNNER_TEMP 'caibo-delta'
$install = Join-Path $work 'Recorder'
$tools = Join-Path $work 'tools'
New-Item -Type Directory -Path $work | Out-Null
if ($env:CAIBO_TEST_INDEPENDENT_UPGRADE -eq '1') {
    $staging = (Resolve-Path '.tools/windows-release').Path
    $tools = (Resolve-Path '.tools/release-tools').Path
    $old = Split-Path $env:CAIBO_PREVIOUS_DESKTOP -Parent
    $new = Join-Path $staging 'BiliLiveEditor-0.5.2-win-x64'
    $full = "$new-setup.exe"
    $expected = (Get-Content "$new-size.json" -Raw -Encoding UTF8 | ConvertFrom-Json).sha256
    if ((Get-FileHash $full).Hash.ToLowerInvariant() -cne $expected) { throw 'Full setup has changed' }
    $env:CAIBO_TEST_FULL_SHA256 = $expected
    node "$PSScriptRoot\fetch-tool.mjs" 'https://github.com/kk12091209/Caibaoliverecorder/releases/download/v0.5.1/BiliLiveEditor-0.5.1-win-x64-setup.exe' "$old-setup.exe" 'f40958d1c36459348c59fb4d613768a69ac38b2ed556b1e45267cf210976fb03'
    if ($LASTEXITCODE) { throw 'Previous Windows installer verification failed' }
} else {
$sha = @(
  @('1f47fa9b5860b2155c7c951429fdc6eaf0d3467acf766eff916a5e68fd9873af','ac87dbb79c21481d9134e11df5007aa4eadd8e96e357894bb34e15e2e316a9ea'),
  @('619033550a26f7e1927ed999d992ebbf773fd3d2b0d293f4ffae5af938a1ad62','77bd0e1fdaac23ee951f85455182aafc5a3dab61580c010d227c61de9c5b46dc')
)
$base = 'BiliLiveEditor-0.5.0-win-x64'
foreach ($i in 1,2) {
    $out = Join-Path $work "v$i"
    New-Item -Type Directory -Path $out | Out-Null
    $names = @("$base-setup.exe","$base.zip")
    foreach ($j in 0,1) {
        $file = Join-Path $out $names[$j]
        & curl.exe --retry 3 --fail --silent --show-error -L "https://github.com/kk12091209/Caibaoliverecorder/releases/download/v0.5.0-beta.$i/$($names[$j])" -o $file
        if ($LASTEXITCODE -ne 0 -or (Get-FileHash $file).Hash -ne $sha[$i-1][$j]) { throw "Release asset mismatch: $file" }
    }
    [IO.Compression.ZipFile]::ExtractToDirectory($file,$out)
}
$old = Join-Path $work "v1\$base"
$new = Join-Path $work "v2\$base"
$full = "$new-setup.exe"
& "$PSScriptRoot\prepare-release-tools.ps1" -Destination $tools -SkipMediaBuild
}
& node "$PSScriptRoot\create-update-delta.mjs" win32-x64 $old $new $full $work $tools
if ($LASTEXITCODE) { throw 'Delta generation failed' }
function Invoke-Install([string]$File,[string]$Log) {
    $arguments = '/VERYSILENT /SUPPRESSMSGBOXES /SP- /NORESTART /NOCANCEL /DIR="{0}" /LOG="{1}"' -f $install,(Join-Path $work $Log)
    $process = Start-Process -FilePath $File -ArgumentList $arguments -PassThru -Wait
    return $process.ExitCode
}
if ((Invoke-Install "$old-setup.exe" 'base.log') -ne 0) { throw 'Old install failed' }
$sentinel = Join-Path $install '程序组件\live-editor\data\delta-sentinel.txt'
New-Item -ItemType Directory -Force -Path (Split-Path $sentinel) | Out-Null
Set-Content -LiteralPath $sentinel -Value 'survive'
$patch = (Get-Item "$work\*.delta.exe").FullName
$test = Join-Path $PSScriptRoot 'test-delta-history.mjs'
& node $test $work $new $full preflight
if ($LASTEXITCODE) { throw 'Old installation not recognized' }
$lock = [IO.File]::Open((Join-Path $install '程序组件\live-editor\package.json'),'Open','Read','None')
try {
    $code = Invoke-Install $patch 'lock.log'
    if (!$code) { throw 'Locked update must be refused' }
} finally { $lock.Dispose() }
Get-Content "$work\lock.log" -Tail 12
& node $test $work $new $full preflight
if ($LASTEXITCODE) { throw 'Locked update altered original files' }
Write-Output 'LOCK_BLOCKED_ORIGINAL_INTACT'
# A reader permits the initial hash checks but denies replacement after
# earlier components have been written. Verify a real Inno rollback.
$lock = [IO.File]::Open((Join-Path $install '程序组件\live-editor\package.json'),'Open','Read','Read')
try {
    $code = Invoke-Install $patch 'rollback.log'
    if (!$code) { throw 'Write-locked update must not complete' }
} finally { $lock.Dispose() }
Get-Content "$work\rollback.log" -Tail 20
& node $test $work $new $full preflight
if ($LASTEXITCODE) { throw 'Partial update did not roll back' }
if (!(Select-String -LiteralPath "$work\rollback.log" -Pattern 'Rolling back|Rolled back|rollback started' -Quiet)) { throw 'Expected native rollback evidence' }
if (!(Select-String -LiteralPath "$work\rollback.log" -Pattern 'DELTA_BASE_RESTORED' -Quiet)) { throw 'Missing old release verification' }
Write-Output 'ROLLBACK_VERIFIED'
& node $test $work $new $full fallback
if ($LASTEXITCODE) { throw 'Full package fallback failed' }
& node $test $work $new $full
if ($LASTEXITCODE) { throw 'Native incremental update failed' }
if ((Get-Content -LiteralPath $sentinel -Raw).Trim() -ne 'survive') { throw 'User file harmed' }
$started = $false
for ($i=0; $i -lt 50; $i++) {
    $gui = Get-Process -Name '录播机' -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq "$install\录播机.exe" }
    $backend = Get-Process -Name 'node' -ErrorAction SilentlyContinue | Where-Object { $_.Path -eq "$install\程序组件\runtime\node\node.exe" }
    if ($gui -and $backend) { $started = $true; break }
    Start-Sleep -Milliseconds 500
}
if (!$started) { throw 'Updated desktop or backend not running' }
Write-Output 'DESKTOP_BACKEND_RESTARTED_AND_SENTINEL_INTACT'

if ($env:CAIBO_TEST_INDEPENDENT_UPGRADE -eq '1') {
    $legacy=Join-Path $install '程序组件/runtime/recorder'
    if ((Test-Path -LiteralPath $legacy) -and @(Get-ChildItem -LiteralPath $legacy -File).Count) { throw 'Old runtime files remain after delta upgrade' }
    Write-Output 'INDEPENDENT_CLEAN_UPGRADE'
}
