[CmdletBinding()]
param([switch]$LocalCandidate)
$ErrorActionPreference = 'Stop'
$root = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent
. (Join-Path $PSScriptRoot 'dev-env.ps1') -ProjectRoot $root
Set-Location $root
. (Join-Path $PSScriptRoot 'release-version.ps1')
$version = Get-CaiboVersion -AppRoot (Join-Path $root 'live-editor')
$packageInfo = Get-Content live-editor/package.json -Raw -Encoding UTF8 | ConvertFrom-Json
$buildRevision = $packageInfo.buildRevision
if ($packageInfo.recorderRuntime.engine -cne 'caibo') { throw 'Incorrect recorder engine.' }
if ($buildRevision -notmatch '^[1-9][0-9]{0,4}$') { throw 'Expected a positive buildRevision in package.json.' }
$tag = if ($env:CAIBO_RELEASE_TAG) { $env:CAIBO_RELEASE_TAG } else { "v$version" }
if ($tag -cnotin @("v$version","v$version-beta.$buildRevision")) { throw 'Release tag does not match the build.' }
$pinned = (Get-Content -LiteralPath (Join-Path $PSScriptRoot 'release-runtime.json') -Raw -Encoding UTF8 | ConvertFrom-Json).windows
$revision = (& git rev-parse HEAD).Trim()
if ($LASTEXITCODE -ne 0) { throw 'Cannot read source revision.' }
$tools = Join-Path $root '.tools/release-tools'
$runtime = Join-Path $root '.tools/windows-runtime'
$output = Join-Path $root '.tools/windows-release'
$qa = Join-Path $root '.tools/windows-release-qa'

# Runtime components are provisioned independently of product releases.
# An existing standalone FFmpeg component can be reused after verification.
$media = $env:CAIBO_WINDOWS_FFMPEG_ROOT
& (Join-Path $PSScriptRoot 'prepare-release-tools.ps1') -ProjectRoot $root -Destination $tools -SkipMediaBuild:([bool]$media)
if (!$media) { $media = Join-Path $tools 'ffmpeg-slim' }
node live-editor/scripts/verify-ffmpeg-component.mjs $media
if ($LASTEXITCODE -ne 0) { throw 'FFmpeg runtime verification failed.' }
$nodeDirectory = Join-Path $runtime 'node'
New-Item -ItemType Directory -Force -Path $nodeDirectory | Out-Null
$nodeExecutable = Join-Path $nodeDirectory 'node.exe'
node live-editor/scripts/fetch-tool.mjs $pinned.node.url $nodeExecutable $pinned.node.sha256
if ($LASTEXITCODE -ne 0) { throw 'Node runtime verification failed.' }
$env:FFMPEG_PATH = Join-Path $media 'bin/ffmpeg.exe'
$env:FFPROBE_PATH = Join-Path $media 'bin/ffprobe.exe'
Remove-Item Env:RECORDER_PATH -ErrorAction SilentlyContinue

Set-Location (Join-Path $root 'live-editor')
npm ci
if ($LASTEXITCODE -ne 0) { throw 'Frontend dependency restore failed.' }
node --test --test-concurrency=2 test/*.test.js scripts/dev.test.js
if ($LASTEXITCODE -ne 0) { throw 'Editor regression tests failed.' }
npm run lint
if ($LASTEXITCODE -ne 0) { throw 'Editor static checks failed.' }
npm run build
if ($LASTEXITCODE -ne 0) { throw 'Frontend build failed.' }
Set-Location $root
# Keep the historical reference regression separate from packaging.
dotnet test test/BililiveRecorder.Core.UnitTests/BililiveRecorder.Core.UnitTests.csproj -c Release -f net8.0
if ($LASTEXITCODE -ne 0) { throw 'Recording core tests failed.' }
node --test live-editor/test/local-endpoint.test.js live-editor/test/core-config-upgrade.test.js live-editor/test/bili-capture-process.test.js
if ($LASTEXITCODE -ne 0) { throw 'Windows capture startup/reuse/quit test failed.' }
& ./live-editor/desktop/build.ps1

$sourceUrl = if ($LocalCandidate) { '' } else { "https://github.com/kk12091209/Caibaoliverecorder/releases/download/$tag/Caibo-$version-source.zip" }
& (Join-Path $PSScriptRoot 'build-release.ps1') -ProjectRoot $root -AppRoot (Join-Path $root 'live-editor') -DesktopRoot (Join-Path $root 'live-editor/desktop/package') -RuntimeRoot $runtime -ToolsRoot $tools -FFmpegRoot $media -OutputRoot $output -Version $version -ForPublic:(!$LocalCandidate) -SourceUrl $sourceUrl -Include7z
$name = "BiliLiveEditor-$version-win-x64"
foreach ($extension in @('zip','7z')) {
    & (Join-Path $PSScriptRoot 'test-release.ps1') -ProjectRoot $root -Package (Join-Path $output "$name.$extension") -OutputRoot (Join-Path $qa $extension) -RequireBilibiliUpload
}
$verifiedZip = Get-Content -LiteralPath (Join-Path $qa 'zip/verification.json') -Raw -Encoding UTF8 | ConvertFrom-Json
$portable = $verifiedZip.extractedRoot
foreach ($launch in @('first','reopened')) {
    $probeArgs = @('live-editor/scripts/verify-windows-ui.mjs', $portable, (Join-Path $qa "ui/$launch"))
    if ($launch -eq 'first') { $probeArgs += @('--auto-post','--scrub') } else { $probeArgs += '--capture' }
    node @probeArgs
    if ($LASTEXITCODE -ne 0) { throw "Packaged Windows desktop UI failed: $launch" }
}
$installerReport=Join-Path $qa 'installer-upgrade.json'
& (Join-Path $PSScriptRoot 'test-installer.ps1') -ProjectRoot $root -Stage (Join-Path $output $name) -ToolsRoot $tools -Version $version -RequirePrevious -ReportPath $installerReport
$install=Get-Content -LiteralPath $installerReport -Raw -Encoding UTF8 | ConvertFrom-Json
if ($install.result -ne 'passed' -or $null -eq $install.previousUpgrade -or $install.previousUpgrade.changedFiles -lt 1 -or $install.previousUpgrade.verifiedFiles -lt $install.previousUpgrade.changedFiles) {
    throw 'Missing verified upgrade from a previous Windows installation.'
}
$packagedRuntime = Join-Path $verifiedZip.componentRoot 'runtime'
& (Join-Path $packagedRuntime 'node/node.exe') (Join-Path $PSScriptRoot 'verify-capture-package.mjs') $verifiedZip.componentRoot
if ($LASTEXITCODE -ne 0) { throw 'Extracted Windows independent recorder verification failed.' }
python test/recovery-replay/verify.py --capture (Join-Path $packagedRuntime 'node/node.exe') --ffmpeg (Join-Path $packagedRuntime 'ffmpeg/ffmpeg.exe') --ffprobe (Join-Path $packagedRuntime 'ffmpeg/ffprobe.exe') --output (Join-Path $qa 'recovery-replay')
if ($LASTEXITCODE -ne 0) { throw 'Packaged recording recovery replay failed.' }
& (Join-Path $PSScriptRoot 'package-source.ps1') -ProjectRoot $root -AppRoot (Join-Path $root 'live-editor') -OutputFile (Join-Path $output "Caibo-$version-source.zip") -RepositoryUrl 'https://github.com/kk12091209/Caibaoliverecorder.git'
# The lifecycle test uses an isolated QA AppId with the same stage. Bind the
# release report to the public Setup produced by build-release.ps1.
$built = Get-Content -LiteralPath (Join-Path $output "$name-size.json") -Raw -Encoding UTF8 | ConvertFrom-Json
$setupName = "$name-setup.exe"
$setup = Get-Item -LiteralPath (Join-Path $output $setupName)
$setupSha256 = (Get-FileHash -LiteralPath $setup.FullName -Algorithm SHA256).Hash.ToLowerInvariant()
if ($built.version -cne $version -or $built.installer -cne $setupName -or $built.bytes -ne $setup.Length -or $built.sha256 -cne $setupSha256) {
    throw 'Public installer no longer matches the build output.'
}
$metadata = [ordered]@{version=$version;sourceRevision=$revision;sourceUrl=$sourceUrl;runtimeNode=$pinned.node.version;runtimeNodeSha256=$pinned.node.sha256;runtimeFFmpeg=$pinned.ffmpeg.version;runtimeFFmpegManifestSha256=(Get-FileHash -LiteralPath (Join-Path $media 'component.json') -Algorithm SHA256).Hash.ToLowerInvariant();workflowRun=$env:GITHUB_RUN_ID;nodeTests='passed';coreTests='passed';coreLifecycle='passed';portableZip='passed';portable7z='passed';installerUpgradeUninstall='passed';nativeDesktopUI='passed'}
$metadata.buildRevision=[int]$buildRevision
$metadata.packagedRecoveryReplay = 'passed'
$metadata.recorderEngine = 'caibo'
$metadata.packagedCapture = 'passed'
$metadata.previousUpgrade = $install.previousUpgrade
$metadata.assets = @{ $setupName = @{ bytes = $setup.Length; sha256 = $setupSha256 } }
if ($version -cnotmatch '-beta\.') { $metadata.buildId="$version-r$buildRevision" }
$metadata | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $output 'windows-build.json') -Encoding UTF8
$hashes = @(Get-ChildItem -LiteralPath $output -File | Sort-Object Name | ForEach-Object { ((Get-FileHash -LiteralPath $_.FullName -Algorithm SHA256).Hash.ToLowerInvariant()) + '  ' + $_.Name })
[IO.File]::WriteAllText((Join-Path $output 'SHA256SUMS.txt'),($hashes -join "`n") + "`n",[Text.UTF8Encoding]::new($false))
Write-Output "Verified Windows $version release files: $output"
