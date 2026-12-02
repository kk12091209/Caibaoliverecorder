import fs from 'node:fs/promises';
import path from 'node:path';
import {sealWrittenRecordingFiles} from '../../server/recording-file-receipts.js';
import {fingerprint} from '../../server/storage-files.js';

// Write through exclusive handles, like a recorder. A read of an existing
// pathname cannot establish that the recorder created a user's file.
export async function writeRecordedSource(store, session, file, {video='fixture', xml, seal=true}={}) {
  await fs.mkdir(path.dirname(file),{recursive:true});
  const source=store.addSource(session.id,file,0,session.created);
  const handle=await fs.open(file,'wx');
  let chat;
  try {
    await handle.writeFile(video);
    if(xml!==undefined) {
      chat=await fs.open(source.xml,'wx+');
      await chat.writeFile(xml);
    }
    if(seal) {
      await handle.sync();
      await chat?.sync();
      await sealWrittenRecordingFiles(store,source,[handle,chat??null]);
    }
  } finally {
    await chat?.close();
    await handle.close();
  }
  store.run('UPDATE sources SET closed=2 WHERE id=?',source.id);
  return source;
}

export async function writeRecordedChunk(store,source,seq,file,data='fixture') {
  await fs.mkdir(path.dirname(file),{recursive:true});
  await fs.writeFile(file,data,{flag:'wx'});
  store.run('INSERT INTO chunks VALUES(?,?,?,?,?,?)',source.id,seq,seq,seq+1,file,Buffer.byteLength(data));
  store.run('INSERT INTO chunk_identities VALUES(?,?,?,?,?,?)',source.id,seq,'fixture',
    fingerprint(await fs.stat(file,{bigint:true})),'{}','keys');
  return file;
}
