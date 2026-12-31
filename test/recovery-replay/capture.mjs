// Offline harness only. Production code has no configurable API/media host.
import { createServer } from 'node:http';
import { BiliCaptureApi, captureRoutes } from '../../live-editor/server/bili-capture-api.js';
import { CaptureRoom } from '../../live-editor/server/bili-capture-room.js';
import { openFlv } from '../../live-editor/server/recording-input.js';
import path from 'node:path';

const [originals, id, base, control] = process.argv.slice(2);
const loopback = raw => /^http:\/\/127\.0\.0\.1:\d+(?:\/live\.flv)?$/.test(raw) ? raw : '';
if (!loopback(base) || control && !loopback(control) || path.basename(originals)!=='originals' || path.basename(path.dirname(originals))!=='outputs')
  throw Error('Expected loopback fixtures');

class ReplayApi extends BiliCaptureApi {
  async query(method,_args,signal) {
    const response = await fetch(base+'/'+method,{signal,redirect:'error'});
    return response.json();
  }
  async routes(_id,signal) {
    const play = await this.query('getRoomPlayInfo',{},signal);
    return captureRoutes(play.data,loopback);
  }
  open(_id,route,signal) {
    return openFlv(route.url,{request:fetch,streamRedirect:loopback},{},signal);
  }
}

let posts = Promise.resolve();
const room = new CaptureRoom({roomId:Number(id)},{
  api:new ReplayApi(),root:path.dirname(originals),chat:null,
  event:(EventType,EventData)=>{
    posts = posts.then(()=>fetch(base+'/events',{method:'POST',redirect:'error',signal:AbortSignal.timeout(2500),
      body:JSON.stringify({EventType,EventData})})).then(r=>r.text());
  },
  notice:(_id,message)=>console.log(message),
});
room.auto = true;
let server;
if (control) {
  const expected = 'Basic '+Buffer.from(process.env.BREC_HTTP_BASIC_USER+':'+process.env.BREC_HTTP_BASIC_PASS).toString('base64');
  server = createServer(async (req,res)=>{
    if (req.headers.authorization!==expected || req.method!=='POST' || req.url!=='/api/room/'+id+'/stop')
      return res.writeHead(403).end();
    await room.stop();
    res.writeHead(200).end();
  });
  await new Promise(resolve=>server.listen(Number(new URL(control).port),'127.0.0.1',resolve));
}
const finish = Promise.withResolvers();
process.once('SIGINT',finish.resolve);
process.once('SIGTERM',finish.resolve);
const keep = setInterval(()=>{},60000);
await room.start();
await finish.promise;
clearInterval(keep);
server?.close();
await room.close();
await posts;
