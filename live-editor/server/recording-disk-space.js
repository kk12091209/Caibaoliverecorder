import fs from 'node:fs/promises';
import path from 'node:path';

export function isRecordingSpaceError(error) {
  return error?.code === 'ENOSPC' || error?.code === 'EDQUOT' || (error?.errcode & 255) === 13; // SQLITE_FULL
}

export async function hasRecordingSpace(directory) {
  // mkdir itself may have run out of space before the room directory existed.
  for (;;) {
    try {
      const stat = await fs.statfs(directory, {bigint:true});
      return stat.bavail * stat.bsize >= 2n * 1024n ** 3n;
    } catch (error) {
      const parent = path.dirname(directory);
      if (error.code !== 'ENOENT' || parent === directory) return false;
      directory = parent;
    }
  }
}
