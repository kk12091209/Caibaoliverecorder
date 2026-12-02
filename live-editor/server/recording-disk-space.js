import fs from 'node:fs/promises';
import path from 'node:path';

export function isOriginalDiskFull(error) {
  return error?.code === 'ENOSPC' || error?.code === 'EDQUOT';
}

export function isRecordingSpaceError(error) {
  return isOriginalDiskFull(error) || (error?.errcode & 255) === 13; // SQLITE_FULL
}

async function availableRecordingBytes(directory, checkParent = false) {
  for (;;) {
    try {
      const stat = await fs.statfs(directory, {bigint:true});
      return stat.bavail >= 0n && stat.bsize > 0n ? stat.bavail * stat.bsize : null;
    } catch (error) {
      const parent = path.dirname(directory);
      if (!checkParent || error.code !== 'ENOENT' || parent === directory) return null;
      directory = parent;
    }
  }
}

export async function hasRecordingSpace(directory) {
  // When explicitly restarting, mkdir may previously have failed.
  const available = await availableRecordingBytes(directory, true);
  return available !== null && available >= 2n * 1024n ** 3n;
}

const stopReserve = 256n * 1024n ** 2n;
const probeBytes = 8 * 1024 ** 2;

export class OriginalDiskSpaceGuard {
  constructor(directory, now) {
    this.directory = directory;
    this.now = now;
    this.nextTime = 0;
    this.nextBytes = 0;
    this.reserveAt = Infinity;
  }

  due(written, nextTagBytes) {
    return written + nextTagBytes >= this.reserveAt || written >= this.nextBytes || this.now() >= this.nextTime;
  }

  async check(written, nextTagBytes, signal) {
    const available = await availableRecordingBytes(this.directory);
    if (available !== null && available - BigInt(nextTagBytes) <= stopReserve) {
      signal.throwIfAborted();
      throw Object.assign(new Error('原片磁盘可用空间不足以继续写入并保留 256 MiB。'), {code:'RECORDING_LOW_SPACE'});
    }
    // Count bytes even within a single large input batch. Near the reserve,
    // sample sooner without issuing a filesystem call for every small tag.
    this.reserveAt = available === null ? Infinity : written + Number(available - stopReserve);
    this.nextBytes = written + probeBytes;
    this.nextTime = this.now() + 2000;
  }
}
