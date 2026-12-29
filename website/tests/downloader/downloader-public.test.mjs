import test from 'node:test';
import assert from 'node:assert/strict';
import { Readable, Writable } from 'node:stream';
import { createDownloaderApi } from '../../server/downloader/api.mjs';
import { DownloadAccess } from '../../server/downloader/http/access.mjs';

class Response extends Writable {
  constructor(){super();this.headers={};this.statusCode=200;this.chunks=[];this.headersSent=false;}
  _write(chunk,_encoding,callback){this.chunks.push(chunk);callback();}
  setHeader(key,value){this.headers[key.toLowerCase()]=value;}
  writeHead(status,headers){this.statusCode=status;for(const[key,value]of Object.entries(headers))this.setHeader(key,value);this.headersSent=true;return this;}
  flushHeaders(){this.headersSent=true;}
  value(){return JSON.parse(Buffer.concat(this.chunks).toString());}
}
async function call(api,path,{method='GET',headers={},body,base='/api/downloader'}={}){
  const req=Readable.from(body===undefined?[]:[Buffer.from(JSON.stringify(body))]);req.url=base+'/'+path;req.method=method;req.headers={host:'caibao.media',...headers};req.socket={remoteAddress:'203.0.113.4'};
  const res=new Response();res.on('error',()=>{});await api.handler(req,res,()=>assert.fail('API route should be handled'));return {status:res.statusCode,headers:res.headers,error:res.errored,body:res.headers['content-type']?.includes('application/json')?res.value():Buffer.concat(res.chunks)};
}
const resolver={async resolve(){return {platform:'douyin',kind:'images',id:'123',title:'测试图片',author:'作者',url:'https://www.douyin.com/note/123',cover:'',avatar:'',assets:[{index:1,type:'image',title:'图片 1',width:100,height:100,urls:[],thumbnail:'https://p11-sign.douyinpic.com/fixture.webp'}]};}};
test('a separate online XHS route retains file ranges and independent visitor ownership',async()=>{
  const base='/api/downloader-xhs',bytes=Buffer.from('original-xhs-image');
  const api=createDownloaderApi({resolver,apiBase:base,cookieName:'__Host-caibao-download-xhs',publicOrigins:['https://caibao.media'],jobOptions:{images:{download:async(_urls,{onProgress})=>{onProgress(bytes.length,bytes.length);return {data:bytes,extension:'jpg',type:'image/jpeg'};}}}});
  const old=createDownloaderApi({resolver,publicOrigins:['https://caibao.media']});
  try{
    const previous=await call(old,'config'),current=await call(api,'config',{base});
    const owner={cookie:current.headers['set-cookie'].split(';')[0],'x-downloader-token':current.body.token};
    assert.match(current.headers['set-cookie'],/^__Host-caibao-download-xhs=/);
    assert.equal((await call(api,'resolve',{base,method:'POST',headers:{cookie:previous.headers['set-cookie'].split(';')[0],'x-downloader-token':previous.body.token},body:{text:'x'}})).status,401);
    const session=(await call(api,'resolve',{base,method:'POST',headers:owner,body:{text:'x'}})).body;
    assert.ok(session.assets[0].thumbnail.startsWith(base+'/media/'));
    const created=(await call(api,'jobs',{base,method:'POST',headers:owner,body:{sessionId:session.sessionId,indices:[1]}})).body;
    assert.ok(created.downloadUrl.startsWith(base+'/jobs/'));
    await api.idle();
    const state=(await call(api,`jobs/${created.id}`,{base,headers:owner})).body;
    assert.ok(state.files[0].url.startsWith(base+'/jobs/'));
    const file=await call(api,`jobs/${created.id}/download`,{base,headers:{...owner,range:'bytes=2-6'}});
    assert.equal(file.status,206);assert.deepEqual(file.body,bytes.subarray(2,7));
    let forwarded=false;
    const req=Readable.from([]);req.url='/api/downloader-xhs-evil/config';
    await api.handler(req,new Response(),()=>{forwarded=true;});assert.equal(forwarded,true);
  }finally{await api.close();await old.close();}
  assert.throws(()=>createDownloaderApi({apiBase:'/api/../private'}));
});
test('ready album files retain owner authorization during processing and service drain',async()=>{
  let release;const blocked=new Promise(resolve=>{release=resolve;});
  const multiple={resolve:async()=>{const result=await resolver.resolve();result.assets=[1,2].map(index=>({...result.assets[0],index,urls:[String(index)]}));return result;}};
  const images={download:async(urls,{onProgress})=>{if(urls[0]==='2')await blocked;onProgress(3,3);return {data:Buffer.from('jpg'),extension:'jpg',type:'image/jpeg'};}};
  const api=createDownloaderApi({resolver:multiple,publicOrigins:['https://caibao.media'],jobOptions:{images}});
  try {
    const a=await call(api,'config'),b=await call(api,'config');
    const owner={cookie:a.headers['set-cookie'].split(';')[0],'x-downloader-token':a.body.token,origin:'https://caibao.media'},other={cookie:b.headers['set-cookie'].split(';')[0]};
    const resolved=await call(api,'resolve',{method:'POST',headers:owner,body:{text:'test'}});
    const body={sessionId:resolved.body.sessionId,indices:[1,2],delivery:'album'};
    const created=await call(api,'jobs',{method:'POST',headers:owner,body});let state;
    for(let n=0;n<100;n++){state=(await call(api,`jobs/${created.body.id}`,{headers:owner})).body;if(state.files.length)break;await new Promise(r=>setTimeout(r,5));}
    assert.equal(state.status,'running');assert.equal(state.files.length,1);
    const file=state.files[0].url.replace('/api/downloader/','');
    assert.equal((await call(api,file,{headers:other})).status,404);
    api.beginDrain();assert.equal((await call(api,'health')).status,503);
    assert.equal((await call(api,'jobs',{method:'POST',headers:owner,body})).status,503);
    const download=await call(api,file,{headers:owner});assert.equal(download.status,200);assert.equal(download.body.toString(),'jpg');
    release();await api.idle();assert.equal((await call(api,`jobs/${created.body.id}`,{headers:owner})).body.status,'done');
  } finally {release();await api.close();}
});
test('public download API scopes works, jobs, media and cancellation to the visitor cookie',async()=>{
  const api=createDownloaderApi({resolver,publicOrigins:['https://caibao.media']});
  try{
    const a=await call(api,'config'),b=await call(api,'config');
    assert.equal(a.status,200);assert.notEqual(a.body.token,b.body.token);
    assert.match(a.headers['set-cookie'],/Secure; HttpOnly; SameSite=Strict/);
    const ownerA={cookie:a.headers['set-cookie'].split(';')[0],'x-downloader-token':a.body.token,origin:'https://caibao.media'};
    const ownerB={cookie:b.headers['set-cookie'].split(';')[0],'x-downloader-token':b.body.token,origin:'https://caibao.media'};
    assert.equal((await call(api,'resolve',{method:'POST',headers:{'x-downloader-token':a.body.token},body:{text:'x'}})).status,401);
    assert.equal((await call(api,'resolve',{method:'POST',headers:{...ownerA,'x-downloader-token':b.body.token},body:{text:'x'}})).status,403);
    const result=await call(api,'resolve',{method:'POST',headers:ownerA,body:{text:'x'}});assert.equal(result.status,200);
    assert.equal((await call(api,`media/${result.body.sessionId}/1`,{headers:ownerB})).status,404);
    assert.equal((await call(api,'jobs',{method:'POST',headers:ownerB,body:{sessionId:result.body.sessionId,indices:[1]}})).status,400);
    const job=await call(api,'jobs',{method:'POST',headers:ownerA,body:{sessionId:result.body.sessionId,indices:[1]}});assert.equal(job.status,201);
    assert.equal((await call(api,`jobs/${job.body.id}`,{headers:ownerB})).status,404);
    assert.equal((await call(api,`jobs/${job.body.id}/cancel`,{method:'POST',headers:ownerB,body:{}})).status,404);
    assert.equal((await call(api,`jobs/${job.body.id}`,{headers:ownerA})).status,200);
  }finally{await api.close();}
});
test('public API rejects a different host or origin and supports internal health checks',async()=>{
  const api=createDownloaderApi({resolver,publicOrigins:['https://caibao.media']});
  try{
    assert.equal((await call(api,'config',{headers:{host:'evil.example'}})).status,403);
    assert.equal((await call(api,'config',{headers:{origin:'https://evil.example'}})).status,403);
    assert.equal((await call(api,'health',{headers:{host:'127.0.0.1:8790'}})).status,200);
    assert.equal((await call(api,'config',{headers:{host:'127.0.0.1:8790'}})).status,403);
  }finally{await api.close();}
});
test('public visit expiry and request rate limits are enforced without affecting local mode',()=>{
  let now=1000;const access=new DownloadAccess({publicOrigins:['https://caibao.media'],now:()=>now});
  const req={method:'GET',headers:{host:'caibao.media'},socket:{remoteAddress:'203.0.113.4'}},res=new Response();
  const visitor=access.authorize(req,res,{config:true});access.consume(visitor,'test',1,1000);assert.throws(()=>access.consume(visitor,'test',1,1000),error=>error.status===429);
  now+=1001;assert.doesNotThrow(()=>access.consume(visitor,'test',1,1000));
  req.headers.cookie=res.headers['set-cookie'].split(';')[0];now+=7200001;assert.throws(()=>access.authorize(req,res),error=>error.status===401);
  const local=new DownloadAccess();assert.doesNotThrow(()=>local.authorize({method:'GET',headers:{host:'127.0.0.1:17970'}},res,{config:true}));
  assert.throws(()=>new DownloadAccess({publicOrigins:['http://caibao.media']}));
});

test('parallel release sessions keep independent secure cookies without overwriting the old visitor',()=>{
  const old=new DownloadAccess({publicOrigins:['https://caibao.media']}),next=new DownloadAccess({publicOrigins:['https://caibao.media'],cookieName:'__Host-caibao-download-parts'});
  const request={method:'GET',headers:{host:'caibao.media'},socket:{remoteAddress:'203.0.113.4'}},a=new Response(),b=new Response();
  const previous=old.authorize(request,a,{config:true}),current=next.authorize(request,b,{config:true});
  assert.match(a.headers['set-cookie'],/^__Host-caibao-download=/);
  assert.match(b.headers['set-cookie'],/^__Host-caibao-download-parts=.*Secure; HttpOnly; SameSite=Strict$/);
  request.headers.cookie=[a.headers['set-cookie'].split(';')[0],b.headers['set-cookie'].split(';')[0]].join('; ');
  assert.equal(old.authorize(request,new Response()).id,previous.id);
  assert.equal(next.authorize(request,new Response()).id,current.id);
  assert.throws(()=>new DownloadAccess({cookieName:'other; Path=/'}));
});

test('native browser download waits for preparation, supports ranges and HEAD, and authorizes the owner before waiting',async()=>{
  let release;const gate=new Promise(resolve=>{release=resolve;}),bytes=Buffer.from('native-browser-jpg-bytes');
  const images={download:async(_urls,{onProgress})=>{await gate;onProgress(bytes.length,bytes.length);return {data:bytes,extension:'jpg',type:'image/jpeg',width:100,height:100};}};
  const api=createDownloaderApi({resolver,publicOrigins:['https://caibao.media'],jobOptions:{images,fileServer:true}});
  try{
    const a=await call(api,'config'),b=await call(api,'config');
    const owner={cookie:a.headers['set-cookie'].split(';')[0],'x-downloader-token':a.body.token,origin:'https://caibao.media'},other={cookie:b.headers['set-cookie'].split(';')[0]};
    const result=await call(api,'resolve',{method:'POST',headers:owner,body:{text:'x'}});
    const created=await call(api,'jobs',{method:'POST',headers:owner,body:{sessionId:result.body.sessionId,indices:[1]}}),native=created.body.downloadUrl.replace('/api/downloader/','');
    assert.match(native,/\/download$/);assert.equal((await call(api,native,{headers:other})).status,404);
    let delivered=false;const download=call(api,native,{headers:owner}).then(value=>{delivered=true;return value;});
    await new Promise(resolve=>setTimeout(resolve,10));assert.equal(delivered,false);release();
    const file=await download;assert.equal(file.status,200);assert.deepEqual(file.body,bytes);assert.match(file.headers['content-disposition'],/^attachment;.*filename\*=UTF-8''/);assert.equal(file.headers['content-type'],'image/jpeg');
    const head=await call(api,native,{method:'HEAD',headers:owner});assert.equal(head.status,200);assert.equal(head.body.length,0);assert.equal(head.headers['content-length'],bytes.length);
    const range=await call(api,native,{headers:{...owner,range:'bytes=3-7'}});assert.equal(range.status,206);assert.deepEqual(range.body,bytes.subarray(3,8));
    assert.equal((await call(api,native,{headers:{...owner,range:'bytes=1000-'}})).status,416);
    const authorize=uri=>call(api,'authorize-file',{headers:{...owner,'x-forwarded-uri':uri,'x-forwarded-method':'GET','x-caibao-file':'/etc/passwd'}});
    const auth=await authorize(created.body.downloadUrl);assert.equal(auth.status,204);assert.match(auth.headers['x-caibao-file'],/^\/caibao-downloader-[\w-]+\/[a-f0-9]{36}\/1.jpg$/);assert.equal(auth.headers['x-caibao-type'],'image/jpeg');
    assert.equal((await call(api,'authorize-file',{headers:{...other,'x-forwarded-uri':created.body.downloadUrl,'x-forwarded-method':'HEAD'}})).status,404);
    assert.equal((await authorize('/api/downloader/jobs/../../etc/passwd')).status,404);
    const done=await call(api,`jobs/${created.body.id}`,{headers:owner});
    const inline=await authorize(done.body.files[0].previewUrl);assert.match(inline.headers['x-caibao-disposition'],/^inline;/);
  }finally{release();await api.close();}
});

test('native browser download returns a preparation error instead of hanging when conversion fails',async()=>{
  const api=createDownloaderApi({resolver,publicOrigins:['https://caibao.media'],jobOptions:{images:{download:async()=>{throw new Error('图片已失效');}}}});
  try{
    const a=await call(api,'config'),owner={cookie:a.headers['set-cookie'].split(';')[0],'x-downloader-token':a.body.token};
    const result=await call(api,'resolve',{method:'POST',headers:owner,body:{text:'x'}}),created=await call(api,'jobs',{method:'POST',headers:owner,body:{sessionId:result.body.sessionId,indices:[1]}});
    const response=await call(api,created.body.downloadUrl.replace('/api/downloader/',''),{headers:owner});assert.equal(response.status,409);assert.equal(response.body.error,'图片已失效');
  }finally{await api.close();}
});

test('stream downloads check visitor ownership before waiting and propagate source failure',async()=>{
  let release;const gate=new Promise(resolve=>{release=resolve;});
  const videoResolver={resolve:async()=>({platform:'bilibili',kind:'video',id:'BVtest',url:'https://www.bilibili.com/',title:'视频',assets:[{index:1,type:'video'}]}),bilibiliStreams:async()=>{await gate;throw new Error('视频源不可用');}};
  const api=createDownloaderApi({resolver:videoResolver,publicOrigins:['https://caibao.media']});
  try{
    const a=await call(api,'config'),b=await call(api,'config'),owner={cookie:a.headers['set-cookie'].split(';')[0],'x-downloader-token':a.body.token},other={cookie:b.headers['set-cookie'].split(';')[0]};
    const session=await call(api,'resolve',{method:'POST',headers:owner,body:{text:'x'}});
    const job=await call(api,'jobs',{method:'POST',headers:owner,body:{sessionId:session.body.sessionId,indices:[1],delivery:'stream'}}),url=job.body.downloadUrl.replace('/api/downloader/','');
    assert.match(url,/\/stream$/);assert.equal((await call(api,url,{headers:other})).status,404);assert.equal((await call(api,url)).status,401);
    const waiting=call(api,url,{headers:owner});release();const failed=await waiting;assert.equal(failed.status,200);assert.match(failed.error.message,/视频源不可用/);assert.equal(failed.body.length,0);
  }finally{release();await api.close();}
});

test('album image jobs keep individual JPG files and do not package them into ZIP',async()=>{
  const pictureResolver={resolve:async()=>{const value=await resolver.resolve();return {...value,assets:[...value.assets,{...value.assets[0],index:2}]};}};
  const api=createDownloaderApi({resolver:pictureResolver,publicOrigins:['https://caibao.media'],jobOptions:{images:{download:async(_urls,{onProgress})=>{const data=Buffer.from('jpg');onProgress(data.length,data.length);return {data,extension:'jpg',type:'image/jpeg',width:10,height:10};}}}});
  try{
    const a=await call(api,'config'),owner={cookie:a.headers['set-cookie'].split(';')[0],'x-downloader-token':a.body.token};
    const session=await call(api,'resolve',{method:'POST',headers:owner,body:{text:'x'}}),job=await call(api,'jobs',{method:'POST',headers:owner,body:{sessionId:session.body.sessionId,indices:[1,2],delivery:'album'}});
    assert.equal(job.body.downloadUrl, '')
    await api.idle()
    assert.equal((await call(api, `jobs/${job.body.id}/download`, { headers: owner })).status, 400)
    const done=await call(api,`jobs/${job.body.id}`,{headers:owner});assert.equal(done.body.status,'done');assert.equal(done.body.archive,null);assert.equal(done.body.files.length,2);assert.ok(done.body.files.every(file=>file.type==='image/jpeg'&&file.name.endsWith('.jpg')));
  }finally{await api.close();}
});

test('Douyin music is signalled without exposing signed audio URLs on any public media response', async () => {
  const music = 'https://p3.douyinpic.com/private-music.mp3?signature=secret'
  const api = createDownloaderApi({
    resolver: { resolve: async () => ({ ...await resolver.resolve(), douyinMusicUrls: [music] }) },
    publicOrigins: ['https://caibao.media'],
  })
  try {
    const config = await call(api, 'config')
    const headers = { cookie: config.headers['set-cookie'].split(';')[0], 'x-downloader-token': config.body.token }
    const body = { text: 'sample', requestId: 'a'.repeat(36) }
    const resolve = await call(api, 'resolve', { method: 'POST', headers, body })
    const start = await call(api, 'start', { method: 'POST', headers, body })
    const session = await call(api, 'sessions/' + resolve.body.sessionId, { headers })
    for (const response of [resolve, start, session]) {
      assert.equal(response.status, 200)
      assert.equal((response.body.media || response.body).hasDouyinMusic, true)
      assert.doesNotMatch(JSON.stringify(response.body), /douyinMusicUrls|private-music|signature=secret/)
    }
  } finally {
    await api.close()
  }
})

test('live gallery responses expose the full photo for preview while keeping motion sources on the server',async()=>{
  const photo='https://p11-sign.douyinpic.com/original.jpg',thumbnail='https://p11-sign.douyinpic.com/thumbnail.jpg';
  const api=createDownloaderApi({resolver:{resolve:async()=>({...await resolver.resolve(),assets:[{index:1,type:'livePhoto',title:'实况 1',width:2160,height:2880,motionWidth:720,motionHeight:960,duration:2.83,thumbnail,photoUrls:[photo],urls:['https://v26-web.douyinvod.com/motion.mp4']}]})}});
  try{
    const config=await call(api,'config',{headers:{host:'127.0.0.1:17970'}});
    const result=await call(api,'resolve',{method:'POST',headers:{host:'127.0.0.1:17970','x-downloader-token':config.body.token},body:{text:'sample'}});
    assert.equal(result.status,200);const asset=result.body.assets[0];
    assert.equal(asset.type,'livePhoto');assert.equal(asset.duration,2.83);assert.equal(asset.directPreview,photo);assert.equal(asset.directThumbnail,thumbnail);
    assert.equal(asset.photoUrls,undefined);assert.equal(asset.urls,undefined);assert.match(asset.preview,/size=full$/);
  }finally{await api.close();}
});

test('gallery previews, selection recovery, partial files and targeted retry stay with the same visitor', async t => {
  const attempts = []
  const gallery = {
    async resolve(text, { deferGallery }) {
      const result = await resolver.resolve()
      result.assets = [1, 2].map(index => ({
        ...result.assets[0], index, urls: ['source-' + index],
        ...(deferGallery ? { motionStatus: 'unknown', issue: '待确认' } : {}),
      }))
      if (deferGallery) result.canHydrate = true
      return result
    },
  }
  const images = {
    async download([source], { imageFormat, onProgress }) {
      attempts.push([source, imageFormat])
      if (source === 'source-2' && attempts.filter(([key]) => key === source).length === 1)
        throw new Error('临时失败')
      const data = Buffer.from('GIF89a')
      onProgress(data.length, data.length)
      return { data, extension: 'gif', type: 'image/gif', animated: true }
    },
  }
  const api = createDownloaderApi({
    resolver: gallery, publicOrigins: ['https://caibao.media'], jobOptions: { images, logFailure() {} },
  })
  t.after(() => api.close())
  async function visitor() {
    const config = await call(api, 'config')
    const headers = { cookie: config.headers['set-cookie'].split(';')[0], 'x-downloader-token': config.body.token }
    return (path, body) => call(api, path, { method: body ? 'POST' : 'GET', headers, body })
  }
  const owner = await visitor(), stranger = await visitor()
  const request = { requestId: 'd'.repeat(36), text: 'test', deferGallery: true }
  const start = (await owner('start', request)).body
  assert.equal(start.state, 'selection')
  assert.equal(start.media.canHydrate, true)
  assert.equal(start.media.assets[0].motionStatus, 'unknown')
  assert.equal((await owner('start', { ...request, deferGallery: false })).status, 409)
  const sessionPath = 'sessions/' + start.media.sessionId
  assert.equal((await stranger(sessionPath)).status, 404)
  assert.deepEqual((await owner(sessionPath)).body, start.media)
  const pending = { sessionId: start.media.sessionId, indices: [1] }
  assert.equal((await owner('jobs', pending)).status, 400)
  assert.equal((await owner('jobs', { ...pending, acceptStill: 'false' })).status, 400)
  const full = (await owner('resolve', { text: 'test' })).body
  assert.equal(full.assets[0].motionStatus, undefined)
  const created = await owner('jobs', { sessionId: full.sessionId, indices: [1, 2], imageFormat: 'gif', delivery: 'stream' })
  assert.equal(created.status, 201)
  await api.idle()
  const path = 'jobs/' + created.body.id
  const state = (await owner(path)).body
  assert.equal(state.status, 'failed')
  assert.deepEqual(state.failedIndices, [2])
  assert.equal(state.downloadUrl, '')
  assert.equal((await owner(path + '/download')).status, 409)
  const file = state.files[0].url.replace('/api/downloader/', '')
  assert.equal((await stranger(file)).status, 404)
  const saved = await owner(file)
  assert.equal(saved.status, 200)
  assert.equal(saved.headers['content-type'], 'image/gif')
  assert.match(saved.headers['content-disposition'], /download\.gif/)
  assert.equal((await stranger(path + '/retry', {})).status, 404)
  const retry = await owner(path + '/retry', {})
  assert.equal(retry.status, 201)
  await api.idle()
  const completed = 'jobs/' + retry.body.id
  assert.equal((await owner(completed)).body.status, 'done')
  assert.equal((await owner(completed + '/retry', {})).status, 409)
  assert.deepEqual(attempts.sort(), [['source-1', 'gif'], ['source-2', 'gif'], ['source-2', 'gif']])
})
