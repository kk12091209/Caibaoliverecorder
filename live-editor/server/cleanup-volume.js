import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const execute = promisify(execFile);
const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;
const validUuid = value => typeof value === 'string' && uuid.test(value) && /[1-9a-f]/i.test(value);
const windowsQuery = `
$ErrorActionPreference='Stop'
$v=@(Get-Volume -FilePath $env:CAIBO_CLEANUP_VOLUME_ROOT)
if($v.Count -ne 1){exit 1}
$p=@(Get-Partition -Volume $v[0])
if($p.Count -ne 1){exit 1}
$d=@(Get-Disk -Partition $p[0])
if($d.Count -ne 1){exit 1}
[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)
@{volume=$v[0].Path; disk=$d[0].UniqueId} | ConvertTo-Json -Compress
`;

// Physical device numbers and drive letters can change on reattachment. Only
// OS volume identifiers are persisted. A restored folder on another volume
// cannot acquire this proof by copying the application's database or files.
export async function readCleanupVolume(root, {platform = process.platform, run = execute, stat = fs.lstat, signal} = {}) {
  if (signal?.aborted || !path.isAbsolute(root) || !['darwin','win32'].includes(platform)) return null;
  try {
    const before = await stat(root, {bigint:true});
    if (!before.isDirectory()) return null;
    const options = {timeout:8000, maxBuffer:128*1024, windowsHide:true, signal};
    let identifiers;
    if (platform === 'darwin') {
      // diskutil accepts a mount point or /dev/disk node, not its data subdirectory.
      const {stdout:mounted} = await run('/bin/df', ['-P',root], options);
      const device = /^([^\s]+)\s+/m.exec(mounted.trim().split('\n')[1] ?? '')?.[1];
      if (!/^\/dev\/disk\d+(?:s\d+)*$/.test(device ?? '')) return null;
      const deviceStat = await stat(device, {bigint:true});
      if (!deviceStat.isBlockDevice() || deviceStat.rdev !== before.dev) return null;
      const {stdout} = await run('/usr/sbin/diskutil', ['info','-plist',device], options);
      const volume = /<key>VolumeUUID<\/key>\s*<string>([^<]+)<\/string>/.exec(stdout)?.[1];
      const partition = /<key>DiskUUID<\/key>\s*<string>([^<]+)<\/string>/.exec(stdout)?.[1];
      if (!validUuid(volume) || (partition !== undefined && !validUuid(partition))) return null;
      identifiers = [volume.toLowerCase(), partition?.toLowerCase() ?? ''];
    } else {
      const powershell = path.win32.join(process.env.SystemRoot || 'C:\\Windows',
        'System32','WindowsPowerShell','v1.0','powershell.exe');
      const {stdout} = await run(powershell, ['-NoProfile','-NonInteractive','-Command',windowsQuery], {
        ...options, env:{...process.env,CAIBO_CLEANUP_VOLUME_ROOT:root},
      });
      const {volume, disk} = JSON.parse(stdout.trim());
      const id = /^\\\\\?\\Volume\{([^}]+)\}\\$/i.exec(volume)?.[1];
      if (!validUuid(id) || typeof disk !== 'string' || !disk.trim() || disk.length > 1024) return null;
      identifiers = [id.toLowerCase(), disk.trim().toLowerCase()];
    }
    const after = await stat(root, {bigint:true});
    if (!after.isDirectory() || after.dev !== before.dev || after.ino !== before.ino) return null;
    return platform + ':' + createHash('sha256').update(JSON.stringify(identifiers)).digest('hex');
  } catch { return null; }
}
