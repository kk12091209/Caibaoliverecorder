import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { brotliCompressSync, deflateSync } from 'node:zlib';
import { BiliCaptureApi, captureRoutes } from '../server/bili-capture-api.js';
import { CaptureMessages } from '../server/bili-capture-messages.js';
import { chatPacket, decodeBiliPackets, watchBiliChat } from '../server/bili-capture-chat.js';
import { ChatIntake } from '../server/chat-intake.js';

const sample = {cmd:'DANMU_MSG:4:0:2',info:[[0,1,25,16777215,1700000013000],'口令',['123','昵称']]};
const route = (origin,codec='avc',quality=250,hls=false)=>({
  protocol_name:hls?'http_hls':'http_stream',format:[{format_name:hls?'ts':'flv',codec:[
    {codec_name:codec,current_qn:quality,base_url:hls?'/main.m3u8':'/main.flv',url_info:[{host:origin,extra:'?signed=1'}]},
  ]}],
});
const advertised = (...stream)=>({live_status:1,playurl_info:{playurl:{stream}}});
const host='https://stream.bilivideo.com';
const image = id=>'/fixtures/'+id.repeat(32)+'.png';

test('quality policy uses actual AVC quality, rejects private/downgraded origins and has a separate HLS fallback',()=>{
  const good=route(host);
  const play = advertised(route(host,'avc',10000,true),good,good,route('https://live.bilivideo.cn','avc',10000),
    route('http://127.0.0.1'),route('http://stream.bilivideo.com'),route('https://user:pwd@live.bilivideo.cn'),
    route('https://stream.bilivideo.com.example.org'),route('https://live.bilivideo.cn','hevc'));
  const routes = captureRoutes(play);
  assert.deepEqual(routes.map(r=>[r.hls,r.quality]),[[false,10000],[false,250],[true,10000]]);
  assert.deepEqual(captureRoutes({...play,encrypted:true,pwd_verified:false}),[]);
  assert.deepEqual(captureRoutes({...play,live_status:0}),[]);
});

test('API credentials stay on the fixed API origins, a user change refreshes nav and never reaches media redirects',async()=>{
  const seen=[];
  const api = new BiliCaptureApi({request:async(raw,options)=>{
    const url = new URL(raw);
    const {headers} = options;
    seen.push({url,headers});
    assert.equal(options.redirect,url.origin===host?'manual':'error');
    if (url.origin===host) return new Response('',{status:302,headers:{location:'https://127.0.0.1/denied'}});
    if (url.pathname.endsWith('/nav')) return Response.json({code:0,data:{isLogin:true,mid:3000000000,
      wbi_img:{img_url:image('a'),sub_url:image('b')}}});
    assert.match(url.searchParams.get('w_rid'),/^[0-9a-f]{32}$/);
    assert.equal(url.searchParams.get('web_location'),'444.8');
    assert.equal(url.origin,'https://api.live.bilibili.com');
    if (url.pathname.endsWith('/getInfoByRoom'))
      return new Response('{"code":0,"data":{"room_info":{"uid":9999999999999999999,"room_id":1010,"short_id":7,"live_status":1}}}');
    if (url.pathname.endsWith('/getRoomPlayInfo')) return Response.json({code:0,data:advertised(route(host))});
    if (url.pathname.endsWith('/getDanmuInfo')) return Response.json({code:0,data:{token:'fixture',host_list:[
      {host:'localhost',wss_port:443},{host:'a.bilibili.com.example.org',wss_port:443},{host:'live.chat.bilibili.com',wss_port:443}]}});
    assert.fail('unknown endpoint');
  }});
  api.setCookie('buvid3=part; SESSDATA=fixture');
  const signal = AbortSignal.timeout(4000);
  const room = await api.room(7,signal);
  assert.equal(room.uid,'9999999999999999999');
  assert.equal(room.roomId,1010);
  await assert.rejects(api.room(8,signal));
  const chat = await api.chat(1010,signal);
  assert.deepEqual(chat.servers,['wss://live.chat.bilibili.com:443/sub']);
  assert.equal(chat.auth.uid,3000000000);
  assert.equal(chat.auth.buvid,'part');
  const [input] = await api.routes(1010,signal);
  await assert.rejects(api.open(1010,input,signal),/跳转/);
  assert.equal(seen.at(-1).headers.Cookie,undefined);
  assert.equal(seen.filter(e=>e.url.origin===host).length,1);
  assert(seen.every(e=>e.url.hostname!=='127.0.0.1'));
  api.setCookie('');
  await api.room(7,signal);
  assert.equal(seen.filter(e=>e.url.pathname.endsWith('/nav')).length,2);
  assert(!seen.at(-1).headers.Cookie.includes('fixture'));
  assert.throws(()=>api.setCookie('x\r\ninvalid'));
});

test('compressed chat, concatenated packets and malformed length boundaries are independent of the media parser',async()=>{
  const first = chatPacket(5,JSON.stringify(sample));
  const second = chatPacket(5,JSON.stringify({cmd:'PREPARING'}));
  const deflated = chatPacket(5,deflateSync(Buffer.concat([first,second])));
  deflated.writeUInt16BE(2,6);
  const compressed = chatPacket(5,brotliCompressSync(deflated));
  compressed.writeUInt16BE(3,6);
  const calls = [], signal = AbortSignal.timeout(5000);
  await decodeBiliPackets(compressed,(action,msg)=>calls.push([action,msg.cmd]),signal);
  assert.deepEqual(calls,[[5,sample.cmd],[5,'PREPARING']]);
  const bad = Buffer.from(first);
  bad.writeUInt32BE(0);
  for (const item of [bad,compressed.subarray(0,-1),Buffer.alloc(8)])
    await assert.rejects(decodeBiliPackets(item,()=>assert.fail(),signal));
});

test('an activity only classifies exact phrases inside its own room, ID and server time',()=>{
  const parser = new CaptureMessages(100);
  const start = {cmd:'ANCHOR_LOT_START',data:{room_id:100,id:7,current_time:1700000010,time:10,danmu:'口令'}};
  parser.parse({...start,data:{...start.data,room_id:999}},0);
  assert(!parser.parse(sample,1)[0].lottery);
  parser.parse(start,10);
  assert.equal(parser.parse(sample,11)[0].lottery,'anchor:7');
  assert(!parser.parse({...sample,info:[sample.info[0],'口令!',sample.info[2]]},12)[0].lottery);
  parser.parse({cmd:'ANCHOR_LOT_END',data:{id:7}},15);
  parser.parse(start,17);
  assert(!parser.parse(sample,18)[0].lottery);
  assert.deepEqual(parser.parse({...sample,room_id:12}),[]);
});

test('gift batches, guards, paid comments and retractions retain the fields consumed by the existing index',()=>{
  const parser = new CaptureMessages(42);
  const attrs = (cmd,data)=>parser.parse({cmd,data})[0].attributes;
  const gift = attrs('SEND_GIFT',{uid:'123',uname:'A',giftId:42,giftName:'gift',num:2,price:150,coin_type:'gold',total_coin:300,tid:'t'});
  assert.deepEqual([gift.eventid,gift.giftcount,gift.unit_coin,gift.total_coin],['t:42',2,'150','300']);
  const pb = Buffer.from([8,12,18,1,65,82,11,8,42,18,1,66,24,3,40,10,56,30,88,1]);
  const v2=attrs('SEND_GIFT_V2',{pb:pb.toString('base64')});
  assert.deepEqual([v2.uid,v2.user,v2.giftname,v2.giftcount,v2.total_coin],['12','A','B',3,'30']);
  pb[pb.length-1]=0;
  assert.deepEqual(parser.parse({cmd:'SEND_GIFT_V2',data:{pb:pb.toString('base64')}}),[]);
  assert.equal(attrs('GUARD_BUY',{uid:12,username:'B',num:1,guard_level:2,price:1000}).total_coin,'1000');
  assert.equal(attrs('SUPER_CHAT_MESSAGE',{user_info:{uname:'B'},id:8,message:'text',price:20}).scid,'8');
  assert.equal(attrs('SUPER_CHAT_MESSAGE_DELETE',{ids:[8]}).scid,'8');
});

test('clocked reception may use four seconds of burst credit, regular intake is unchanged',()=>{
  for (const burstSeconds of [1,4]) {
    let now=0;
    const intake = new ChatIntake({now:()=>now,burstSeconds});
    intake.start('one');
    for (let i=0;i<250;i++) intake.add('one',{id:String(i),time:0,text:'ok'});
    now=1000;
    const batch=intake.take('one');
    assert.equal(batch.messages.length,50*burstSeconds);
    batch.release();
    for (let i=0;i<80;i++) intake.add('one',{id:'two'+i,time:1,text:'ok'});
    const more=intake.take('one',{force:true});
    assert.equal(more.messages.length,50);
    more.release();
    intake.drop('one');
    assert.equal(intake.bytes,0);
  }
});

test('rejected auth, missing auth and missing heartbeats all refresh the socket token, independent of incoming comments', {timeout:8000},async()=>{
  const controller = new AbortController(), comments=[], logs=[];
  let joins = 0, lookups = 0, timers = 0;
  const api = {chat:async()=>({servers:['fixture'],auth:{key:'test-only-'+(++lookups)}})};
  const openSocket = async(_raw,{signal,onMessage,onClose})=>{
    const n = ++joins;
    signal.addEventListener('abort',onClose,{once:true});
    let timer;
    return {
      send(bytes) {
        const op = bytes.readUInt32BE(8);
        if (op===7) {
          assert.equal(JSON.parse(bytes.subarray(16)).key,'test-only-'+n);
          if (n!==2) onMessage(chatPacket(8,JSON.stringify({code:n===1?-101:0})));
        } else if (op===2) {
          if (n>=4) onMessage(chatPacket(3,Buffer.alloc(4)));
          if (!timer) {
            timers++;
            timer = setInterval(()=>onMessage(chatPacket(5,JSON.stringify({...sample,info:[sample.info[0],'round-'+n,sample.info[2]]}))),10);
          }
        }
      },
      close() { if (timer) {clearInterval(timer);timers--;} onClose(); },
    };
  };
  const task = watchBiliChat({api,id:1,signal:controller.signal,openSocket,retryMs:10,authMs:120,beatMs:25,timeoutMs:150,
    report:message=>logs.push(message),write:message=>comments.push(message.text)});
  try {
    const start = performance.now();
    while (!comments.includes('round-4') && performance.now()-start<4000) await delay(15);
    assert(comments.includes('round-3'));
    assert(comments.includes('round-4'));
    assert.equal(joins,4);
    assert.equal(lookups,4);
    assert(!logs.join('').includes('test-only'));
  } finally { controller.abort(); await task; }
  assert.equal(timers,0);
});

test('cancelling one room while nav is pending leaves other rooms alive, shutdown cancels in-flight identity checks',async()=>{
  let requests=0, release, navSignal;
  const api=new BiliCaptureApi({request:async (raw,{signal})=>{
    if (raw.includes('/nav')) {
      requests++;
      navSignal=signal;
      await new Promise((resolve,reject)=>{
        release=resolve;
        signal.addEventListener('abort',()=>reject(signal.reason),{once:true});
      });
      return Response.json({data:{wbi_img:{img_url:image('c'),sub_url:image('d')}}});
    }
    return Response.json({code:0,data:{room_info:{room_id:12,uid:222,live_status:0}}});
  }});
  const a=new AbortController(),b=new AbortController();
  const one=api.room(11,a.signal);
  const two=api.room(12,b.signal);
  a.abort();
  await assert.rejects(one,{name:'AbortError'});
  assert(!navSignal.aborted);
  assert.equal(requests,1);
  release();
  assert.equal((await two).uid,'222');
  api.setCookie('SESSDATA=another-account');
  const three=api.room(12,b.signal);
  api.close();
  await assert.rejects(three,{name:'AbortError'});
  assert(navSignal.aborted);
  assert.equal(requests,2);
});
