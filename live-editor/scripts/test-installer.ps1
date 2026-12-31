[CmdletBinding()]
param(
    [Parameter(Mandatory=$true)][string]$Stage,
    [Parameter(Mandatory=$true)][string]$ToolsRoot,
    [string]$Version = '',
    [string]$ProjectRoot = '',
    [string]$QaInstaller = '',
    [switch]$RequirePrevious,
    [string]$ReportPath = ''
)
$ErrorActionPreference = 'Stop'
if ($RequirePrevious -and !$env:CAIBO_PREVIOUS_DESKTOP) { throw 'Previous Windows package is required for release upgrade validation.' }
if ($env:CAIBO_PREVIOUS_DESKTOP -and !(Test-Path -LiteralPath $env:CAIBO_PREVIOUS_DESKTOP -PathType Leaf)) { throw 'Previous Windows launcher is missing.' }
. (Join-Path $PSScriptRoot 'release-version.ps1')
$Version = Get-CaiboVersion -AppRoot (Split-Path $PSScriptRoot -Parent) -Expected $Version
if (!$ProjectRoot) { $ProjectRoot = Split-Path (Split-Path $PSScriptRoot -Parent) -Parent }
. (Join-Path $PSScriptRoot 'dev-env.ps1') -ProjectRoot $ProjectRoot
$qaId = 'Caibo.QA.' + [Guid]::NewGuid().ToString('N')
$qaRoot = Join-Path $ProjectRoot ('.tools\release-qa\installer-' + $qaId)
if ($QaInstaller) {
    $QaInstaller=(Resolve-Path -LiteralPath $QaInstaller).Path
    $qaRoot=Split-Path $QaInstaller -Parent
    $name=Split-Path $qaRoot -Leaf
    $prefix=[IO.Path]::GetFullPath((Join-Path $ProjectRoot '.tools\release-qa')).TrimEnd('\')+'\'
    if (!$qaRoot.StartsWith($prefix,[StringComparison]::OrdinalIgnoreCase) -or $name -notmatch '^installer-(Caibo\.QA\.[a-f0-9]{32})$' -or (Split-Path $QaInstaller -Leaf) -ne 'installer-qa.exe') { throw 'Only an isolated QA installer can be reused.' }
    $qaId=$Matches[1]
}
$target = Join-Path $qaRoot ('安装测试-' + [Guid]::NewGuid().ToString('N').Substring(0,8))
$app = Join-Path $target '程序组件\live-editor'
$data = Join-Path $app 'data'
$registry = 'HKCU:\Software\Microsoft\Windows\CurrentVersion\Uninstall\' + $qaId + '_is1'
$utf8 = [Text.UTF8Encoding]::new($false)
$backend = $null
$envBefore = @{}
foreach ($key in @('NO_RECORDER','EDITOR_DATA','EDITOR_PROJECT_ROOT','EDITOR_PORT','RECORDER_PORT','EDITOR_DESKTOP_MANAGED')) { $envBefore[$key] = [Environment]::GetEnvironmentVariable($key) }
function Assert-Installer([bool]$condition, [string]$message) { if (!$condition) { throw $message } }
function Invoke-Setup([string]$exe, [string]$arguments) {
    $process = Start-Process -FilePath $exe -ArgumentList $arguments -WindowStyle Hidden -PassThru
    try {
        if (!$process.WaitForExit(90000)) { $process.Kill(); throw 'Isolated installer test timed out.' }
        return $process.ExitCode
    } finally { $process.Dispose() }
}
function Read-Endpoint { Get-Content -LiteralPath (Join-Path $data 'desktop-service.json') -Raw -Encoding UTF8 | ConvertFrom-Json }
function Wait-Endpoint {
    for ($i=0;$i -lt 100;$i++) { if (Test-Path -LiteralPath (Join-Path $data 'desktop-service.json')) { return }; Start-Sleep -Milliseconds 100 }
    throw 'Isolated backend did not publish its endpoint.'
}
function Wait-BackendExit {
    Assert-Installer ($backend.WaitForExit(15000)) 'Maintenance did not safely stop the isolated idle backend.'
}
try {
    New-Item -ItemType Directory -Force -Path $qaRoot | Out-Null
    Assert-Installer (!(Test-Path -LiteralPath $registry)) 'The QA identity is already installed.'
    $installer=$QaInstaller
    if (!$installer) { $installer = & (Join-Path $PSScriptRoot 'build-installer.ps1') -Stage $Stage -Version $Version -ToolsRoot $ToolsRoot -OutputRoot $qaRoot -AppId $qaId -BaseName 'installer-qa' -QaFastCompile }
    $shared = Join-Path $qaRoot 'shared-folder'
    New-Item -ItemType Directory -Force -Path $shared | Out-Null
    $outside = Join-Path $shared 'keep.txt'
    [IO.File]::WriteAllText($outside,'outside installation',$utf8)
    $unsafeArgs = '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /TASKS="" /DIR="{0}" /LOG="{1}"' -f $shared,(Join-Path $qaRoot 'unsafe-install.log')
    Assert-Installer ((Invoke-Setup $installer $unsafeArgs) -ne 0) 'Installer accepted a nonempty shared folder.'
    Assert-Installer ([IO.File]::ReadAllText($outside) -eq 'outside installation') 'Shared-folder rejection changed unrelated files.'
    Assert-Installer (!(Test-Path -LiteralPath $registry)) 'Rejected shared-folder install registered the application.'
    $arguments = '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /TASKS="" /DIR="{0}" /GROUP="{1}" /LOG="{2}"' -f $target,$qaId,(Join-Path $qaRoot 'install.log')
    Assert-Installer ((Invoke-Setup $installer $arguments) -eq 0) 'Fresh install failed.'
    $uninstaller = Join-Path $target '程序组件\卸载\unins000.exe'
    Assert-Installer (Test-Path -LiteralPath $uninstaller) 'Missing uninstaller executable.'
    Assert-Installer (Test-Path -LiteralPath (Join-Path $target '卸载菜播·录包机.lnk')) 'Missing root uninstall shortcut.'
    Assert-Installer (Test-Path -LiteralPath $registry) 'Missing Windows uninstall registration.'
    $installedBytes = [long]((Get-ChildItem -LiteralPath $target -File -Recurse | Measure-Object Length -Sum).Sum)
    $manifest = Get-Content (Join-Path $target '程序组件\release-manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    foreach ($file in $manifest.files) { Assert-Installer ((Get-FileHash -LiteralPath (Join-Path $target $file.path)).Hash.ToLowerInvariant() -eq $file.sha256) ('Installed file differs: ' + $file.path) }
    $preserved = @('程序组件/live-editor/data/originals/fixture.bin','程序组件/live-editor/data/chunks/fixture/00000000.flvpart','导出视频默认路径/完整素材/fixture.mp4','导出视频默认路径/导出片段/fixture.mp4',
      '程序组件/live-editor/data/render-cache/fixture/cache.mp4','程序组件/live-editor/data/temp/fixture/work.bin',
      '程序组件/live-editor/data/private-credentials/bilibili.sealed',
      '程序组件/live-editor/data/desktop-profile/fixture.cache','程序组件/live-editor/data/editor.sqlite.backup','unregistered.txt')
    foreach ($file in $preserved) { $full=Join-Path $target $file; New-Item -ItemType Directory -Force -Path (Split-Path $full -Parent) | Out-Null; [IO.File]::WriteAllText($full,'private synthetic fixture',$utf8) }
    # Older installations retain this PNG alongside the current WebP asset.
    # The upgraded app must use its own manifest rather than count both files.
    [IO.File]::WriteAllText((Join-Path $target '程序组件/live-editor/dist/assets/danmaku-style-preview-CA9CuaY9.png'),'legacy preview fixture',$utf8)
    $link = Join-Path $target 'outside-link'
    New-Item -ItemType Junction -Path $link -Target $shared | Out-Null
    $marker = Join-Path $target '程序组件/installation-owner.txt'
    Assert-Installer (Test-Path -LiteralPath $marker) 'Installation ownership marker is missing.'
    $env:NO_RECORDER='1'; $env:EDITOR_DATA=$data; $env:EDITOR_PROJECT_ROOT=$target; $env:EDITOR_PORT='0'; $env:RECORDER_PORT='0'; $env:EDITOR_DESKTOP_MANAGED='0'
    $node = Join-Path $target '程序组件\runtime\node\node.exe'
    $backend = Start-Process -FilePath $node -ArgumentList ('"' + (Join-Path $app 'server\index.js') + '"') -WorkingDirectory $app -WindowStyle Hidden -PassThru -RedirectStandardOutput (Join-Path $qaRoot 'backend-out.log') -RedirectStandardError (Join-Path $qaRoot 'backend-err.log')
    Wait-Endpoint
    $fixture = Join-Path $qaRoot 'state.mjs'
    [IO.File]::WriteAllText($fixture,@'
import {DatabaseSync} from 'node:sqlite';
const [file,action]=process.argv.slice(2),db=new DatabaseSync(file);
if(action==='busy')db.prepare("INSERT INTO sessions(id,title,room,created,status) VALUES('qa-busy','synthetic fixture',0,?,'recording')").run(new Date().toISOString());
else db.exec("UPDATE sessions SET status='finished' WHERE id='qa-busy'");
db.close();
'@,$utf8)
    & $node $fixture (Join-Path $data 'editor.sqlite') busy
    if ($LASTEXITCODE -ne 0) { throw 'Fixture creation failed.' }
    $uninstallArgs = '/VERYSILENT /SUPPRESSMSGBOXES /NORESTART /LOG="{0}"' -f (Join-Path $qaRoot 'uninstall.log')
    $expectedDesktopHash=(Get-FileHash -LiteralPath (Join-Path $Stage '录播机.exe')).Hash
    $previousDesktopVersion=$null
    $previousUpgrade=$null
    $previousPayloadFiles=@()
    $oldOnlyAssets=@()
    $retiredDlls=@(Get-Content -LiteralPath (Join-Path $PSScriptRoot '../installer/retired-recorder-dlls.txt') -Encoding UTF8 |
        ForEach-Object { '程序组件/runtime/recorder/' + $_ })
    $retiredDlls+=@(Get-Content -LiteralPath (Join-Path $PSScriptRoot '../installer/retired-recorder-runtime.txt') -Encoding UTF8 |
        ForEach-Object { '程序组件/runtime/recorder/' + $_ })
    $oldOnlyDlls=@()
    $currentFiles=@{}
    foreach ($file in $manifest.files) { $currentFiles[$file.path]=$file.sha256 }
    $oldManifest=Get-Content (Join-Path $target '程序组件/release-manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
    if ($env:CAIBO_PREVIOUS_DESKTOP) {
        $previousDesktopVersion=(Get-Item -LiteralPath $env:CAIBO_PREVIOUS_DESKTOP).VersionInfo.FileVersion
        # Shared editor fixes can leave the native launcher byte-for-byte unchanged.
        # Seed every changed packaged file from the verified previous ZIP, so the
        # upgrade must replace the actual old application payload as well.
        $previousRoot=Split-Path $env:CAIBO_PREVIOUS_DESKTOP -Parent
        $previousManifest=Get-Content (Join-Path $previousRoot '程序组件/release-manifest.json') -Raw -Encoding UTF8 | ConvertFrom-Json
        $previousApp=Join-Path $previousRoot '程序组件/live-editor'
        $previousVersion=Get-CaiboVersion -AppRoot $previousApp -Expected $env:CAIBO_PREVIOUS_RELEASE_VERSION
        Assert-Installer ($previousManifest.version -ceq $previousVersion) 'Previous package version differs from its manifest.'
        $previousPackage=Get-Content -LiteralPath (Join-Path $previousApp 'package.json') -Raw -Encoding UTF8 | ConvertFrom-Json
        $previousRevision=if ($null -eq $previousPackage.buildRevision) { 1 } else { [int]$previousPackage.buildRevision }
        Assert-Installer ($previousRevision -gt 0) 'Invalid build revision in previous package.'
        $oldManifest=$previousManifest
        foreach ($file in $previousManifest.files) {
            $changed=$currentFiles.ContainsKey($file.path) -and $currentFiles[$file.path] -ne $file.sha256
            $oldAsset=!$currentFiles.ContainsKey($file.path) -and $file.path -cmatch '^程序组件/live-editor/dist/assets/[A-Za-z0-9_.-]+-[A-Za-z0-9_-]{8}\.(js|css|png|webp|svg|jpg|woff2?)$'
            $oldDll=!$currentFiles.ContainsKey($file.path) -and $retiredDlls -ccontains $file.path
            if ($changed -or $oldAsset -or $oldDll) {
                $previousFile=Join-Path $previousRoot $file.path
                Assert-Installer ((Get-FileHash -LiteralPath $previousFile).Hash.ToLowerInvariant() -eq $file.sha256) ('Previous payload differs from its manifest: '+$file.path)
                if ($oldDll) { New-Item -ItemType Directory -Force -Path (Join-Path $target '程序组件/runtime/recorder') | Out-Null }
                Copy-Item -LiteralPath $previousFile -Destination (Join-Path $target $file.path) -Force
                if ($oldDll) { $oldOnlyDlls+=@($file.path) }
                elseif ($oldAsset) { $oldOnlyAssets+=@($file.path) }
                else { $previousPayloadFiles+=@($file.path) }
            }
        }
        Assert-Installer ($previousPayloadFiles.Count -gt 0) 'Previous application payload must differ from the replacement.'
    }
    $assetsRoot=Join-Path $app 'dist/assets'
    $vitePath=Join-Path $app 'dist/asset-manifest.json'
    $vite=Get-Content $vitePath -Raw -Encoding UTF8 | ConvertFrom-Json
    foreach ($kind in @('good','modified','linked','locked')) {
        $name="qa-$kind-AbCd1234.js"
        $path=Join-Path $assetsRoot $name
        if ($kind -eq 'linked') { New-Item -ItemType HardLink -Path $path -Target $outside | Out-Null }
        else { [IO.File]::WriteAllText($path,'old UI fixture',$utf8) }
        $row=@{path="程序组件/live-editor/dist/assets/$name";bytes=(Get-Item $path).Length;sha256=(Get-FileHash $path).Hash.ToLowerInvariant()}
        $oldManifest.files+=@($row)
        $vite | Add-Member -NotePropertyName "qa/$kind.js" -NotePropertyValue @{file="assets/$name"}
        if ($kind -eq 'modified') { [IO.File]::WriteAllText($path,'replacement user file',$utf8) }
    }
    [IO.File]::WriteAllText($vitePath,($vite | ConvertTo-Json -Depth 10),$utf8)
    $viteRow=$oldManifest.files | Where-Object path -eq '程序组件/live-editor/dist/asset-manifest.json'
    $viteRow.sha256=(Get-FileHash $vitePath).Hash.ToLowerInvariant()
    $viteRow.bytes=(Get-Item $vitePath).Length
    [IO.File]::WriteAllText((Join-Path $target '程序组件/release-manifest.json'),($oldManifest | ConvertTo-Json -Depth 10),$utf8)
    Assert-Installer ((Invoke-Setup $installer $arguments) -ne 0) 'Upgrade interrupted simulated recording.'
    Assert-Installer ((Invoke-Setup $uninstaller $uninstallArgs) -ne 0) 'Uninstall interrupted simulated recording.'
    $backend.Refresh(); Assert-Installer (!$backend.HasExited) 'Busy backend was terminated.'
    $endpoint=Read-Endpoint
    $status=Invoke-RestMethod -Uri ($endpoint.origin+'/internal/desktop') -Headers @{'X-Caibo-Instance'=$endpoint.token}
    Assert-Installer ($status.busy -and !$status.pending) 'Blocked maintenance requested a pending exit.'
    Assert-Installer (Test-Path -LiteralPath (Join-Path $assetsRoot 'qa-good-AbCd1234.js')) 'A refused upgrade removed an old UI asset.'
    & $node $fixture (Join-Path $data 'editor.sqlite') idle
    $lockedAsset=Join-Path $assetsRoot 'qa-locked-AbCd1234.js'
    $assetReader=[IO.File]::Open($lockedAsset,[IO.FileMode]::Open,[IO.FileAccess]::Read,[IO.FileShare]::Read)
    try { Assert-Installer ((Invoke-Setup $installer $arguments) -eq 0) 'Idle upgrade failed.' }
    finally { $assetReader.Dispose() }
    Assert-Installer ([IO.File]::ReadAllText($lockedAsset) -eq 'old UI fixture') 'Locked old UI asset was removed.'
    Assert-Installer ((Get-FileHash (Join-Path $target '录播机.exe')).Hash -eq $expectedDesktopHash) 'Upgrade retained the old desktop executable.'
    foreach ($file in $manifest.files) { Assert-Installer ((Get-FileHash -LiteralPath (Join-Path $target $file.path)).Hash.ToLowerInvariant() -eq $file.sha256) ('Upgrade retained an old application file: '+$file.path) }
    if ($previousPayloadFiles.Count -gt 0) {
        $previousUpgrade=[ordered]@{version=$previousVersion;buildRevision=$previousRevision;changedFiles=$previousPayloadFiles.Count;verifiedFiles=$manifest.files.Count}
    }

    foreach ($old in $oldOnlyDlls) {
        Assert-Installer (!(Test-Path -LiteralPath (Join-Path $target $old))) ('Verified obsolete engine DLL was left behind: '+$old)
    }
    foreach ($old in $oldOnlyAssets) {
        # Source enumeration is deliberately narrower than every hashed filename in the old release.
        $relative=$old.Substring('程序组件/live-editor/dist/'.Length)
        $viteFiles=@($vite.PSObject.Properties | ForEach-Object { $_.Value.file; $_.Value.css; $_.Value.assets })
        if ($viteFiles -contains $relative) { Assert-Installer (!(Test-Path -LiteralPath (Join-Path $target $old))) ('Old release asset remains: '+$old) }
    }
    Assert-Installer (!(Test-Path (Join-Path $assetsRoot 'qa-good-AbCd1234.js'))) 'Verified obsolete UI asset remained after upgrade.'
    Assert-Installer ([IO.File]::ReadAllText((Join-Path $assetsRoot 'qa-modified-AbCd1234.js')) -eq 'replacement user file') 'Modified old UI asset was removed.'
    Assert-Installer ([IO.File]::ReadAllText((Join-Path $assetsRoot 'qa-linked-AbCd1234.js')) -eq 'outside installation') 'Hard-linked asset was removed.'
    Assert-Installer ([IO.File]::ReadAllText((Join-Path $assetsRoot 'danmaku-style-preview-CA9CuaY9.png')) -eq 'legacy preview fixture') 'Unregistered lookalike asset was removed.'
    Wait-BackendExit
    foreach ($file in $preserved) { Assert-Installer ([IO.File]::ReadAllText((Join-Path $target $file)) -eq 'private synthetic fixture') ('Upgrade changed user data: '+$file) }
    & $node (Join-Path $PSScriptRoot 'verify-packaged-style-preview.js') (Join-Path $target '程序组件')
    Assert-Installer ($LASTEXITCODE -eq 0) 'Upgraded danmaku preview failed with legacy background assets.'
    foreach ($launch in @('upgraded','reopened')) {
        $captureArgs = @()
        if ($launch -eq 'reopened') { $captureArgs += '--capture' }
        node (Join-Path $PSScriptRoot 'verify-windows-ui.mjs') $target (Join-Path $qaRoot "ui/$launch") @captureArgs
        Assert-Installer ($LASTEXITCODE -eq 0) "Installed Windows desktop UI failed: $launch"
    }
    # Exercise the actual automatic-update helper against the isolated Inno
    # package. Hold a synthetic GUI alive to prove installation waits for exit.
    $autoRoot=Join-Path $qaRoot 'automatic-update'
    New-Item -ItemType Directory -Force $autoRoot | Out-Null
    $helperNode=Join-Path $autoRoot 'node.exe'
    Copy-Item -LiteralPath $node -Destination $helperNode
    $helperScript=Join-Path $autoRoot 'helper.mjs'
    Copy-Item -LiteralPath (Join-Path $app 'server/update-helper.js') -Destination $helperScript
    $autoPackage=Join-Path $autoRoot ("BiliLiveEditor-$Version-win-x64-setup.exe")
    Copy-Item -LiteralPath $installer -Destination $autoPackage
    $dummy=Start-Process -FilePath $helperNode -ArgumentList '-e "setInterval(()=>{},1000)"' -PassThru -WindowStyle Hidden
    $requestFile=Join-Path $autoRoot 'request.json'
    $request=@{schema=1;platform='win32';package=$autoPackage;target=$target;guiPid=$dummy.Id;backendPid=$dummy.Id;sha256=(Get-FileHash $autoPackage -Algorithm SHA256).Hash.ToLowerInvariant();version=$Version;revision=[math]::Max(1,[int](Get-Content (Join-Path $app 'package.json') -Raw | ConvertFrom-Json).buildRevision)}
    [IO.File]::WriteAllText($requestFile,($request | ConvertTo-Json),$utf8)
    $helper=Start-Process -FilePath $helperNode -ArgumentList ('"'+$helperScript+'" "'+$requestFile+'"') -PassThru -WindowStyle Hidden
    try {
        $stateFile=Join-Path $autoRoot 'status.json'
        for($i=0;$i -lt 100 -and !(Test-Path $stateFile);$i++){Start-Sleep -Milliseconds 100}
        $autoState=Get-Content $stateFile -Raw | ConvertFrom-Json
        Assert-Installer ($autoState.status -eq 'ready') ('Automatic updater was not ready: '+$autoState.error)
        Start-Sleep -Milliseconds 500
        Assert-Installer ((Get-Content $stateFile -Raw | ConvertFrom-Json).status -eq 'ready') 'Updater installed before GUI exit.'
        Stop-Process -Id $dummy.Id
        Assert-Installer ($helper.WaitForExit(120000)) 'Automatic updater timed out.'
        $autoState=Get-Content $stateFile -Raw | ConvertFrom-Json
        Assert-Installer ($autoState.status -eq 'done') ('Automatic update failed: '+$autoState.error)
        foreach($file in $preserved){Assert-Installer ([IO.File]::ReadAllText((Join-Path $target $file)) -eq 'private synthetic fixture') ('Automatic update changed user data: '+$file)}
        # The helper relaunches the installed desktop. Maintenance closes only
        # this synthetic, idle installation before the uninstall checks below.
        # A cold WebView/backend can legitimately still be recovering after
        # three seconds. Wait for the real, authenticated idle state before
        # testing maintenance; its busy refusal remains a required safeguard.
        $relaunchReady=$false
        $relaunchStatus=$null
        $idleSamples=0
        for($i=0;$i -lt 150;$i++) {
            try {
                $currentEndpoint=Read-Endpoint
                $currentStatus=Invoke-RestMethod -Uri ($currentEndpoint.origin+'/internal/desktop') -Headers @{'X-Caibo-Instance'=$currentEndpoint.token} -TimeoutSec 2
                $relaunchStatus=[ordered]@{pid=$currentEndpoint.pid;busy=$currentStatus.busy;reason=$currentStatus.reason;stopping=$currentStatus.stopping;pending=$currentStatus.pending}
                if($currentStatus.instance -eq $currentEndpoint.instance -and !$currentStatus.busy -and !$currentStatus.stopping -and !$currentStatus.pending) { $idleSamples++ } else { $idleSamples=0 }
                if($idleSamples -ge 2) { $relaunchReady=$true;break }
            } catch { $idleSamples=0 }
            Start-Sleep -Milliseconds 200
        }
        $relaunchReport=Join-Path $autoRoot 'verification.json'
        [ordered]@{stage='automatic-update-relaunch';ready=$relaunchReady;status=$relaunchStatus} | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $relaunchReport -Encoding UTF8
        Assert-Installer $relaunchReady 'Restarted app did not become idle for the maintenance test.'
        $maintenance=Start-Process -FilePath (Join-Path $target '录播机.exe') -ArgumentList ('--prepare-maintenance "'+$target+'"') -PassThru -WindowStyle Hidden
        $maintenanceExited=$maintenance.WaitForExit(35000)
        $maintenanceCode=if($maintenanceExited){$maintenance.ExitCode}else{$null}
        [ordered]@{stage='automatic-update-relaunch';ready=$true;status=$relaunchStatus;maintenanceExited=$maintenanceExited;maintenanceExitCode=$maintenanceCode} | ConvertTo-Json -Depth 5 | Set-Content -LiteralPath $relaunchReport -Encoding UTF8
        Assert-Installer ($maintenanceExited -and $maintenanceCode -eq 0) ('Restarted app did not safely close. Exit code: '+$maintenanceCode)
    } finally {
        $dummy.Refresh();if(!$dummy.HasExited){$dummy.Kill()};$dummy.Dispose()
        $helper.Refresh();if(!$helper.HasExited){$helper.Kill()};$helper.Dispose()
    }
    $markerText = [IO.File]::ReadAllText($marker)
    [IO.File]::WriteAllText($marker,($qaId + "`r`n" + $qaRoot + "`r`n"),$utf8)
    Assert-Installer ((Invoke-Setup $uninstaller $uninstallArgs) -ne 0) 'Uninstall accepted an ownership path mismatch.'
    Assert-Installer (Test-Path -LiteralPath (Join-Path $target '录播机.exe')) 'Refused uninstall removed the application.'
    [IO.File]::WriteAllText($marker,$markerText,$utf8)
    Assert-Installer ((Invoke-Setup $uninstaller $uninstallArgs) -eq 0) 'Idle uninstall failed.'
    # Inno's temporary cleanup process removes the uninstaller after its parent
    # exits. Wait for that process rather than racing it with fs.stat.
    for ($i=0;$i -lt 100 -and (Test-Path -LiteralPath $target);$i++) { Start-Sleep -Milliseconds 100 }
    foreach ($file in $preserved) { Assert-Installer (!(Test-Path -LiteralPath (Join-Path $target $file))) ('Uninstall retained user data: '+$file) }
    Assert-Installer (!(Test-Path -LiteralPath (Join-Path $data 'editor.sqlite'))) 'Uninstall retained the editing database.'
    foreach ($file in @('录播机.exe','程序组件/runtime/node/node.exe','卸载菜播·录包机.lnk','程序组件/卸载/unins000.exe')) { Assert-Installer (!(Test-Path -LiteralPath (Join-Path $target $file))) ('Uninstall retained program file: '+$file) }
    Assert-Installer (!(Test-Path -LiteralPath $registry)) 'Uninstall registration remained.'
    Assert-Installer (!(Test-Path -LiteralPath $target)) 'Uninstall left the installation directory behind.'
    Assert-Installer ([IO.File]::ReadAllText($outside) -eq 'outside installation') 'Uninstall followed a junction into unrelated files.'
    $verification=[ordered]@{result='passed';qaRoot=$qaRoot;previousUpgrade=$previousUpgrade;filesVerified=$manifest.files.Count;previousDesktopVersion=$previousDesktopVersion;previousPayloadFiles=$previousPayloadFiles;replacementDesktopVersion=(Get-Item -LiteralPath (Join-Path $Stage '录播机.exe')).VersionInfo.FileVersion;installedBytes=$installedBytes;checks=@('shared-folder-install-refused','install','root-uninstall-shortcut','Windows-uninstall-registration','installed-hashes','busy-upgrade-refused','busy-uninstall-refused','idle-safe-upgrade','obsolete-listed-ui-removed','modified-linked-locked-unlisted-ui-preserved','installed-native-ui','installed-ui-reopened','automatic-update-waits-for-gui','automatic-silent-upgrade-and-relaunch','user-data-survives-automatic-update','user-data-survives-upgrade','ownership-mismatch-refused','all-installation-files-removed','outside-junction-target-preserved','program-directory-and-registration-removed')}
    if ($previousUpgrade) { $verification.checks += 'previous-application-payload-replaced' }
    $verification | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath (Join-Path $qaRoot 'verification.json') -Encoding UTF8
    if ($ReportPath) { Copy-Item -LiteralPath (Join-Path $qaRoot 'verification.json') -Destination $ReportPath -Force }
    Get-Content (Join-Path $qaRoot 'verification.json') -Raw -Encoding UTF8
} finally {
    if ($backend) {
        $backend.Refresh()
        if (!$backend.HasExited) {
            # Only this explicitly started, synthetic test process may be stopped.
            $backend.Kill(); $backend.WaitForExit(5000) | Out-Null
        }
        $backend.Dispose()
    }
    foreach ($key in $envBefore.Keys) { [Environment]::SetEnvironmentVariable($key,$envBefore[$key]) }
}
