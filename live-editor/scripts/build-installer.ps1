[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$Stage,
    [Parameter(Mandatory=$true)][string]$Version,
    [Parameter(Mandatory=$true)][string]$ToolsRoot,
    [Parameter(Mandatory=$true)][string]$OutputRoot,
    [string]$AppId = 'Caibo.LiveRecorder',
    [string]$BaseName = '',
    [string]$DeltaBaseSHA = '',
    [switch]$QaFastCompile
)
$ErrorActionPreference = 'Stop'
if ($Version -cnotmatch '^\d{1,5}\.\d{1,5}\.\d{1,5}(?:\.\d+|-beta\.[1-9]\d{0,4})?$') { throw 'Expected a release version or a numbered beta.' }
if ($AppId -notmatch '^[A-Za-z0-9.-]+$') { throw 'Invalid installer identity.' }
if ($QaFastCompile -and $AppId -notmatch '^Caibo\.QA\.') { throw 'Uncompressed compilation is restricted to isolated QA installers.' }
if (!$BaseName) { $BaseName = "BiliLiveEditor-$Version-win-x64-setup" }
if ($BaseName -notmatch '^[A-Za-z0-9._-]+$') { throw 'Invalid installer filename.' }
$Stage = (Resolve-Path -LiteralPath $Stage).Path
$OutputRoot = [IO.Path]::GetFullPath($OutputRoot)
$compilerRoot = Join-Path $ToolsRoot 'inno-6.7.3'
$compiler = Join-Path $compilerRoot 'ISCC.exe'
$installer = Join-Path $OutputRoot ($BaseName + '.exe')
if (Test-Path -LiteralPath $installer) { throw 'Installer output already exists.' }
$manifest = Join-Path $Stage '程序组件\release-manifest.json'
if (!(Test-Path -LiteralPath $manifest)) { throw 'A validated release stage is required.' }
$forbidden = '(?i)(^|[\\/])(data|originals|chunks|render-cache|temp|desktop-profile|node_modules|\.git)([\\/]|$)|\.(sqlite|flv|mp4|log)$'
foreach ($item in Get-ChildItem -LiteralPath $Stage -Recurse -Force) {
    $relative = $item.FullName.Substring($Stage.Length + 1)
    if (($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $relative -match $forbidden) { throw "Private or linked installer input: $relative" }
}
if ((Get-FileHash -LiteralPath $compiler -Algorithm SHA256).Hash -ne '0A8757031B33777E4C9CBFFEE40F11A5062B36D25CBE144C1DB73B6102B80AD7') { throw 'Expected pinned Inno Setup 6.7.3 compiler.' }
New-Item -ItemType Directory -Force -Path $OutputRoot | Out-Null
$assetHelper = Join-Path ([IO.Path]::GetTempPath()) ('caibo-upgrade-assets-' + [Guid]::NewGuid().ToString('N') + '.exe')
if (Test-Path -LiteralPath $assetHelper) { throw 'Installer helper output already exists.' }
$csc = Join-Path $env:WINDIR 'Microsoft.NET\Framework64\v4.0.30319\csc.exe'
$assetSource = Join-Path (Split-Path $PSScriptRoot -Parent) 'installer\UpgradeAssets.cs'
$retiredRuntime = Join-Path (Split-Path $PSScriptRoot -Parent) 'installer\retired-recorder-runtime.txt'
$retiredDlls = Join-Path (Split-Path $PSScriptRoot -Parent) 'installer\retired-recorder-dlls.txt'
$blocks = Join-Path $OutputRoot 'blocks.json'
$extra = @()
if ($DeltaBaseSHA -and (Test-Path -LiteralPath $blocks)) {
    $extra += "/resource:$blocks,DeltaBlocks"
}
& $csc @extra ("/resource:$retiredDlls,RetiredRecorderDlls") ("/resource:$retiredRuntime,RetiredRecorderRuntime") /nologo /target:exe /optimize+ /codepage:65001 /nowarn:0649 /reference:System.Runtime.Serialization.dll ("/out:$assetHelper") $assetSource | Out-Host
if ($LASTEXITCODE -ne 0) { throw 'Could not compile the installer asset verifier.' }
$numericVersion = ($Version -split '-beta\.', 2)[0]
$compilerArguments = @('/Qp',("/DStageDir=$Stage"),("/DAssetHelper=$assetHelper"),("/DAppVersion=$Version"),("/DAppNumericVersion=$numericVersion"),("/DSetupOutputDir=$OutputRoot"),("/DSetupAppId=$AppId"),("/DSetupBaseName=$BaseName"),("/DInnoLicense=" + (Join-Path $compilerRoot 'LICENSE.TXT')))
if ($DeltaBaseSHA) {
    if ($DeltaBaseSHA -cnotmatch '^[a-f0-9]{64}$' -or !$BaseName.EndsWith('.delta')) { throw 'Invalid delta base.' }
    $compilerArguments += "/DDeltaBaseSHA=$DeltaBaseSHA"
    if ($extra.Count) { $compilerArguments += ("/DDeltaInclude=" + (Join-Path $OutputRoot 'blocks.iss')) }
}
if ($QaFastCompile) { $compilerArguments += '/DQaFastCompile=1' }
try {
    & $compiler @compilerArguments (Join-Path (Split-Path $PSScriptRoot -Parent) 'installer\setup.iss') | Out-Host
    if ($LASTEXITCODE -ne 0 -or !(Test-Path -LiteralPath $installer)) { throw 'Installer compilation failed.' }
} finally { Remove-Item -LiteralPath $assetHelper -ErrorAction SilentlyContinue }
Write-Output $installer
