import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import tls from 'node:tls';
import { fileURLToPath } from 'node:url';
import { alive } from './service-runtime.js';

export const entry = fileURLToPath(new URL('./bili-capture-worker.js',import.meta.url));
export const receipt = root => path.join(root,'bili-capture.json');
export const uncertain = () => Object.assign(Error('暂时无法唯一确认独立录制进程，已暂停启动。'),{code:'RECORDER_OWNERSHIP_UNCERTAIN'});

// The editor has its own service lease. This one belongs to the independent
// writer, including while the editor is restarting. Never assume a stale PID
// or a refused TCP connection means the originals directory is free.
export function captureLease(root, create) {
  const file = path.join(root,'bili-capture.lock.sqlite');
  const stat = fs.lstatSync(file,{throwIfNoEntry:false});
  if (!stat && !create) return null;
  if (stat && (!stat.isFile() || stat.nlink!==1)) throw uncertain();
  const db = new DatabaseSync(file);
  try {
    db.exec('PRAGMA busy_timeout=0; BEGIN EXCLUSIVE;');
    return db;
  } catch(error) {
    db.close();
    if ([5,6].includes(error.errcode)) return false;
    throw uncertain();
  }
}

export function activeCapture(root) {
  const available = captureLease(root,false);
  if (available!==false) { available?.close(); return null; }
  try {
    const file = receipt(root), stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.nlink!==1 || stat.size>16384) throw uncertain();
    const owner = JSON.parse(fs.readFileSync(file,'utf8'));
    if (owner.engine==='caibo' && owner.entry===entry && owner.node===process.execPath &&
        owner.root===root && Number.isInteger(owner.port) && owner.port>0 && owner.port<=65535 &&
        /^[a-f0-9]{32}$/.test(owner.instance) && alive(owner.pid)) return owner;
  } catch { /* No trustworthy receipt yet. Retry discovery, never start another writer. */ }
  throw uncertain();
}

// TLS PSK uses the editor's random 256-bit local key. No X.509 certificate,
// Basic password in argv, unauthenticated HTTP or cookie in the receipt.
// Restrict both sides to this single PSK suite, including during reconnect.
const suite = {minVersion:'TLSv1.2',maxVersion:'TLSv1.2',ciphers:'PSK-AES256-GCM-SHA384'};
function key(secret) {
  if (!/^[a-f0-9]{64}$/.test(secret)) throw uncertain();
  return Buffer.from(secret,'hex');
}

export function listenCapture(secret, instance, connected) {
  const psk = key(secret);
  const server = tls.createServer({...suite,handshakeTimeout:3000,
    pskCallback:(_,identity)=>identity===instance ? psk : null,
  },connected);
  server.maxConnections = 8;
  return server;
}

export function connectCapture(secret, owner) {
  const psk = key(secret);
  return tls.connect({...suite,host:'127.0.0.1',port:owner.port,rejectUnauthorized:true,
    pskCallback:()=>({identity:owner.instance,psk}),
    checkServerIdentity:(host,cert)=>{
      if (host!=='127.0.0.1' || Object.keys(cert).length) return uncertain();
    },
  });
}

export function channel(socket,onMessage,closed) {
  let pending = '';
  socket.setNoDelay(true);
  socket.setEncoding('utf8');
  socket.on('error',()=>socket.destroy());
  socket.once('close',closed);
  socket.on('data',chunk=>{
    pending += chunk;
    if (pending.length>2*1024*1024) return socket.destroy();
    let end;
    while ((end=pending.indexOf('\n'))!==-1) {
      try { onMessage(JSON.parse(pending.slice(0,end))); }
      catch { socket.destroy(); return; }
      pending = pending.slice(end+1);
    }
  });
  return message=>{
    if (!socket.writable || socket.writableLength>2*1024*1024) { socket.destroy(); return false; }
    socket.write(JSON.stringify(message)+'\n');
    return true;
  };
}
