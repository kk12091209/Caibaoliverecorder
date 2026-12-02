import fs from 'node:fs';
import path from 'node:path';
import {randomUUID} from 'node:crypto';

// Prepare the permission before opening the original. Revoking it only unlinks
// a file, so a full volume does not need to allocate a SQLite/WAL page to stop.
// The Bilibili core uses the same layout when CAIBO_RECORDING_LATCH_DIR is set.
export function recordingDiskLatch(root) {
  const directory = path.join(root, 'recording-permissions');

  function roomDirectory(platform, roomId, create) {
    const valid = platform === 'xiaohongshu-user'
      ? /^[a-f\d]{24}$/.test(String(roomId))
      : ['bilibili', 'douyin', 'xiaohongshu', 'douyin-user'].includes(platform) && /^\d{1,20}$/.test(String(roomId));
    if (!valid) {
      throw new Error('录制房间编号无效。');
    }
    const group = path.join(directory, platform);
    const room = path.join(group, String(roomId));
    let created = false;
    for (const dir of [directory, group, room]) {
      let stat = fs.lstatSync(dir, {throwIfNoEntry: false});
      if (!stat) {
        if (!create) return null;
        try {
          fs.mkdirSync(dir, {mode: 0o700});
          if (dir === room) created = true;
        } catch (error) {
          if (error.code !== 'EEXIST') throw error;
        }
        stat = fs.lstatSync(dir);
      }
      if (!stat.isDirectory()) throw new Error('无法核对录制权限目录。');
    }
    return {permit: path.join(room, 'permit'), created};
  }

  function hasPermit(permit) {
    const stat = fs.lstatSync(permit, {throwIfNoEntry: false});
    if (stat && (!stat.isFile() || stat.size !== 1)) throw new Error('无法核对录制权限文件。');
    return !!stat;
  }

  function grant(permit) {
    // A failed write or flush must leave a stopped room stopped. Only publish
    // the completed one-byte permit, in the same directory as its destination.
    const staged = path.join(path.dirname(permit), '.resume-' + randomUUID());
    const fd = fs.openSync(staged, 'wx', 0o600);
    try {
      try {
        fs.writeFileSync(fd, Buffer.from([1]));
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
      fs.renameSync(staged, permit);
    } catch (error) {
      fs.rmSync(staged, {force: true});
      throw error;
    }
  }

  return {
    directory,
    isStopped(platform, id) {
      const entry = roomDirectory(platform, id, false);
      return !!entry && !hasPermit(entry.permit);
    },
    prepare(platform, id) {
      const {permit, created} = roomDirectory(platform, id, true);
      if (created) grant(permit);
      return hasPermit(permit);
    },
    stop(platform, id) {
      const entry = roomDirectory(platform, id, true);
      if (hasPermit(entry.permit)) fs.unlinkSync(entry.permit);
    },
    clear(platform, id) {
      const entry = roomDirectory(platform, id, true);
      if (!hasPermit(entry.permit)) grant(entry.permit);
    },
  };
}
