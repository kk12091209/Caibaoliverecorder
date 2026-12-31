import {checkedFile, fingerprint} from './storage-files.js';
import fs from 'node:fs/promises';
import { isOriginalDiskFull } from './recording-disk-space.js';

export const xmlText=value=>String(value??'').replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g,'').replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&apos;');
export async function writeAll(file, bytes, position = null) {
  if (!Buffer.isBuffer(bytes)) bytes = Buffer.from(bytes);
  let written = 0;
  while (written < bytes.length) {
    let result;
    try {result=await file.write(bytes, written, bytes.length - written, position === null ? null : position + written);}
    catch(error){if(written || isOriginalDiskFull(error))error.partialWriteBytes=written;throw error;}
    if (!result.bytesWritten) throw new Error('录像写入失败。');
    written += result.bytesWritten;
  }
}

// Windows append-only handles cannot truncate. Create a new file exclusively
// and append at explicit offsets so retries still work after a rollback.
export const openChatXml = file => fs.open(file, 'wx+');
export async function appendChatXml(file,bytes){
  const offset=(await file.stat()).size;
  try{await writeAll(file,bytes,offset);}
  catch(error){
    try{await file.truncate(offset);}
    catch{throw Object.assign(new Error('弹幕文件无法恢复写入位置。'),{code:'CHAT_XML_ROLLBACK_FAILED'});}
    throw error;
  }
}

export async function removeUnregisteredFile(root, file, handle, initialBytes) {
  if (!handle) return;
  const opened=await handle.stat({bigint:true});
  if (!opened.isFile() || opened.nlink!==1n) return;
  if (opened.size!==0n) {
    if (!initialBytes || opened.size!==BigInt(initialBytes.length)) return;
    const actual=Buffer.alloc(initialBytes.length);
    const {bytesRead}=await handle.read(actual,0,actual.length,0);
    if (bytesRead!==actual.length || !actual.equals(initialBytes)) return;
  }
  const atPath=await checkedFile(root,file,{missing:true});
  if (atPath?.nlink===1n && fingerprint(atPath)===fingerprint(opened)) await fs.unlink(file);
}
