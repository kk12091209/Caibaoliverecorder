import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter, once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import { PublicationBandwidth, MiB } from '../server/publication-bandwidth.js';

function bundledFixture(t) {
  const temporary=mkdtempSync(path.join(os.tmpdir(),'caibo-upload-'));
  t.after(()=>rmSync(temporary,{recursive:true,force:true}));
  const bundle=path.join(temporary,'sdk.cjs'),file=path.join(temporary,'fixture.mp4');
  execFileSync(process.execPath,[fileURLToPath(new URL('../scripts/build-bilibili-upload-sdk.mjs',import.meta.url)),
    bundle,path.join(temporary,'notices.txt')]);
  const sdk=createRequire(import.meta.url)(bundle);
  writeFileSync(file,Buffer.alloc(512*1024,42));
  return {...sdk,file};
}

test('bundled uploader resumes the same open part, retaining acknowledged chunks', async t => {
  const {WebVideoUploader,file}=bundledFixture(t);
  let now=0;
  const governor=new PublicationBandwidth({now:()=>now,delay:async milliseconds=>{
    now+=milliseconds;
    if(now>22_000 && governor.rate===0)governor.update({state:'idle'});
  }});
  const transfer=governor.transfer(),requests=[];
  let responseStatus=200;
  t.mock.method(https,'request',(options,respond)=>{
    const query=new URL(options.path,'https://127.0.0.1').searchParams;
    const record={number:Number(query.get('partNumber')),session:query.get('uploadId'),bytes:0,accepted:false};
    assert.equal(options.rejectUnauthorized,true);
    requests.push(record);
    const stream=new Writable({
      write(data,encoding,finished) {
        record.bytes+=data.length;
        if(requests.length===2 && record.bytes===data.length)governor.update({state:'paused',reason:'录制重连'});
        finished();
      },
      final(finished) {
        assert.equal(record.bytes,Number(options.headers['Content-Length']));
        record.accepted=responseStatus===200;
        const reply=new EventEmitter();reply.statusCode=responseStatus;reply.complete=true;
        respond(reply);
        reply.emit('end');
        finished();
      }
    });
    return stream;
  });
  const uploader=new WebVideoUploader({path:file,title:'测试'},undefined,{concurrency:1,retryTimes:0,bandwidth:transfer});
  uploader.preupload=async()=>({url:'https://127.0.0.1/upload',biz_id:9,chunk_size:256*1024,auth:'fixture'});
  uploader.getUploadInfo=async()=>({key:'/fixture.mp4',upload_id:'one-session'});
  uploader.mergeVideoApi=async()=>({OK:1});
  assert.equal((await uploader.upload()).cid,9);
  assert.deepEqual(requests.map(r=>[r.number,r.accepted,r.session]),
    [[1,true,'one-session'],[2,false,'one-session'],[2,true,'one-session']]);
  const metrics=transfer.metrics();
  assert.equal(metrics.confirmed,MiB/2);
  assert.ok(metrics.repeated>0 && metrics.repeated===requests[1].bytes);

  responseStatus=503;
  const retry=new WebVideoUploader({path:file,title:'测试'},undefined,{concurrency:1,retryTimes:0,bandwidth:governor.transfer()});
  retry.preupload=uploader.preupload;retry.getUploadInfo=uploader.getUploadInfo;retry.mergeVideoApi=uploader.mergeVideoApi;
  await assert.rejects(retry.upload(),{statusCode:503});
});

test('the bundled uploader retries an interrupted HTTP 200 response without resending earlier chunks', { timeout: 5000 }, async t => {
  const {WebVideoUploader,file}=bundledFixture(t);
  writeFileSync(file,'abcdefghij');
  const requests=[];
  let interruptions=1,merges=0;
  const server=http.createServer(async (request,response)=>{
    const query=new URL(request.url,'http://127.0.0.1').searchParams;
    const part=query.get('partNumber');
    const buffers=[];
    for await(const buffer of request)buffers.push(buffer);
    const body=Buffer.concat(buffers).toString();
    requests.push([part,query.get('uploadId'),body]);
    if(part==='2'&&interruptions>0){
      interruptions--;
      response.writeHead(200,{'Content-Length':'10'});
      response.write('a');
      response.socket.end();
      return;
    }
    response.end('accepted');
  });
  server.listen(0,'127.0.0.1');
  await once(server,'listening');
  t.after(async ()=>{
    const closed=once(server,'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  const {port}=server.address();
  t.mock.method(https,'request',(options,respond)=>{
    assert.equal(options.hostname,'127.0.0.1');
    assert.equal(Number(options.port),port);
    return http.request(options,reply=>{
      // Keep the fixture alive even if the SDK leaves the response unhandled.
      reply.on('error',()=>{});
      respond(reply);
    });
  });

  const start=()=>{
    const uploader=new WebVideoUploader({path:file},undefined,{concurrency:1,retryTimes:1,retryDelay:1});
    uploader.preupload=async()=>({url:`https://127.0.0.1:${port}/upload`,biz_id:7,chunk_size:5,auth:'fixture'});
    uploader.getUploadInfo=async()=>({key:'/fixture.mp4',upload_id:'one-session'});
    uploader.mergeVideoApi=async()=>{merges++;return {OK:1};};
    uploader.on('error',()=>{});
    t.after(()=>uploader.cancel());
    return uploader.upload();
  };
  const expected=[['1','one-session','abcde'],['2','one-session','fghij'],['2','one-session','fghij']];
  assert.equal((await start()).cid,7);
  assert.deepEqual(requests.splice(0),expected);
  assert.equal(merges,1);

  interruptions=Infinity;
  await assert.rejects(start(),{code:'ECONNRESET'});
  assert.deepEqual(requests,expected);
  assert.equal(merges,1);
});

test('numeric and decimal string chunk sizes read the same three exact ranges', async t=>{
  const {WebVideoUploader,file}=bundledFixture(t);
  writeFileSync(file,Buffer.from('abcdefghijklm'));
  for(const chunkSize of [5,'5']){
    const chunks=[];
    const uploader=new WebVideoUploader({path:file},undefined,{concurrency:1,retryTimes:0});
    uploader.preupload=async()=>({url:'https://127.0.0.1/upload',biz_id:7,chunk_size:chunkSize,auth:'fixture'});
    uploader.getUploadInfo=async()=>({key:'/fixture.mp4',upload_id:'one-session'});
    uploader.uploadChunkApi=async({start},stream,length)=>{
      const buffers=[];
      for await(const buffer of stream)buffers.push(buffer);
      chunks.push([start,length,Buffer.concat(buffers).toString('ascii')]);
    };
    uploader.mergeVideoApi=async()=>({OK:1});
    assert.equal((await uploader.upload()).cid,7);
    assert.deepEqual(chunks,[[0,5,'abcde'],[5,5,'fghij'],[10,3,'klm']]);
  }
});

test('reports sanitized upload stages and keeps explicit platform rejections', async t=>{
  const {WebVideoUploader,BiliResponseError,file}=bundledFixture(t);
  const stages=[];
  const uploader=new WebVideoUploader({path:file},undefined,{
    retryTimes:1,retryDelay:0,onUploadStage:(...args)=>stages.push(args),
  });
  const probe={OK:1,lines:[{query:'zone=local&upcdn=fixture'}]};
  const setup={endpoint:'//127.0.0.1',upos_uri:'upos://sample',biz_id:7,chunk_size:65536,auth:'private'};
  uploader.request.get=async url=>({status:200,data:url.includes('?r=probe')?probe:setup});
  uploader.request.post=async(_url,_body,config)=>({status:200,data:config.params.uploads===''?
    {key:'/encoded.mp4',upload_id:'private-session'}:{OK:1}});
  uploader.uploadChunk=async()=>true;
  assert.equal((await uploader.upload()).cid,7);
  assert.deepEqual(stages,['file','line','preupload','session','chunk','merge'].map(stage=>[stage]));

  for(const failed of ['line','preupload','session']){
    const seen=[];
    const attempt=new WebVideoUploader({path:file},undefined,{
      retryTimes:1,retryDelay:0,onUploadStage:stage=>seen.push(stage),
    });
    attempt.on('error',()=>{});
    const rejection={status:200,data:{code:-101,message:'private-details'}};
    attempt.request.get=async url=>{
      const stage=url.includes('?r=probe')?'line':'preupload';
      return stage===failed?rejection:{status:200,data:stage==='line'?probe:setup};
    };
    attempt.request.post=async()=>rejection;
    await assert.rejects(attempt.upload(),error=>error instanceof BiliResponseError&&
      error.code===-101&&!error.message.includes('private'));
    assert.equal(seen.at(-1),failed);
  }

  for(const [badSetup,badSession,lastStage] of [[{},null,'preupload'],[{chunk_size:0},null,'preupload'],
      [{chunk_size:true},null,'preupload'],[{chunk_size:'0x10'},null,'preupload'],
      [setup,{key:'/encoded.mp4'},'session']]){
    const seen=[];
    const attempt=new WebVideoUploader({path:file},undefined,{
      retryTimes:1,retryDelay:0,onUploadStage:stage=>seen.push(stage),
    });
    attempt.on('error',()=>{});
    attempt.request.get=async url=>({status:200,data:url.includes('?r=probe')?probe:
      {endpoint:setup.endpoint,upos_uri:setup.upos_uri,...badSetup}});
    attempt.request.post=async()=>({status:200,data:badSession});
    attempt.uploadChunk=()=>assert.fail('malformed setup reached the chunk queue');
    await assert.rejects(attempt.upload(),/Invalid preupload chunk size|Invalid upload session/);
    assert.equal(seen.at(-1),lastStage);
  }
});
