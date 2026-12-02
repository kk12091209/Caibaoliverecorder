import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {Store} from '../server/store.js';
import {DouyinRecorder} from '../server/douyin-recorder.js';
import {XiaohongshuPlatform} from '../server/xiaohongshu-platform.js';
import {FLV_HEADER,Ingestor} from '../server/ingest.js';
import {flvTag} from './helpers/source-stream-fixture.js';

test('弹幕失败后两平台仍完整写入并同步原片，原片自身写盘异常仍报告失败',async t=>{
  const media=Buffer.concat([FLV_HEADER,flvTag(9,0,24,{header:true}),flvTag(9,0,24,{key:true}),flvTag(9,1000,24,{key:true})]);
  for (const [platform,fault] of [['douyin','xml-open'],['xiaohongshu','xml-footer'],['douyin','xml-sync'],['xiaohongshu','xml-read'],['xiaohongshu','video-sync']]) {
    await t.test(platform+' '+fault,async t=>{
      const root=await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(),'caibo-xml-failure-')));
      const store=new Store(root);
      let syncs=0,chatOpened=0,chatWriter,xmlReads=0,denyXmlRead=true;
      const diskError=()=>Object.assign(new Error('isolated media I/O fault'),{code:'EIO'});
      const open=fs.open.bind(fs);
      t.mock.method(fs,'open',async(file,flags,...opts)=>{
        const xml=file.endsWith('.xml');
        if (xml && flags==='r' && fault==='xml-read') {
          xmlReads++;
          if (denyXmlRead) throw Object.assign(new Error('isolated read denial'),{code:'EACCES'});
        }
        if (xml && flags==='wx+' && fault==='xml-open') await fs.writeFile(file,'<i><d p="0">user XML</d></i>');
        const handle=await open(file,flags,...opts);
        if (xml && flags==='wx+' && fault==='xml-sync') handle.sync=async()=>{throw diskError();};
        if (xml && flags==='wx+' && fault==='xml-footer') {
          const write=handle.write.bind(handle);
          handle.write=async(bytes,...args)=>{
            if (bytes.toString()==='</i>\n') throw diskError();
            return write(bytes,...args);
          };
        }
        if (file.endsWith('.flv') && flags==='wx') {
          const sync=handle.sync.bind(handle);
          handle.sync=async()=>{syncs++;if (fault==='video-sync') throw diskError();await sync();};
        }
        return handle;
      });
      const roomInfo={webRid:'123',roomId:'456',name:'隔离样本',streaming:true,stream:{url:'https://unit.invalid/record.flv'}};
      const options={chat:{start(_id,_details,{write}){chatOpened++;chatWriter=write;},async stop(){
          await chatWriter?.({messages:[{id:'message',text:'重试后读取',time:0.5,user:'测试'}],density:[]});
          chatWriter=null;
        },async close(){}},streamUrl:value=>value,
        resolver:{async room(){return roomInfo;}},request:async()=>new Response(media)};
      const recorder=platform==='douyin'?new DouyinRecorder(store,options):
        new XiaohongshuPlatform(store,{xiaohongshu:{...options,session:{}}}).core;
      t.after(async()=>{await recorder.close();store.close();await fs.rm(root,{recursive:true,force:true});});
      recorder.start();
      await recorder.add({webRid:'123'});
      const room=recorder.room('123');
      await room.active;
      const [source]=store.sources(room.session);
      assert.deepEqual(await fs.readFile(source.path),media);
      assert.equal(syncs,1);
      assert.equal(chatOpened,fault==='xml-open'?0:1);
      if (fault==='video-sync') {
        assert.match(source.error,/media I\/O/);
        assert.equal(room.blocked,true);
        assert.equal(source.closed,2);
      } else {
        assert.equal(source.error,'');
        assert.notEqual(room.blocked,true);
        assert.equal(source.closed,1);
        if (fault==='xml-read') {
          let now=100;
          const ingest=new Ingestor(store,{now:()=>now,xmlRetryMs:1000});
          await ingest.tick();await ingest.tick();
          assert.equal(xmlReads,1);
          assert.equal(store.sources(room.session)[0].closed,2);
          assert.equal(store.sources(room.session)[0].error,'');
          assert.equal(store.session(room.session).error,'');
          assert.equal(store.messages(room.session).length,0);
          denyXmlRead=false;now+=1001;await ingest.tick();
          assert.equal(xmlReads,2);
          assert.equal(store.messages(room.session)[0].text,'重试后读取');
        } else assert.match(room.chatError,/弹幕文件.*失败/);
        if (fault==='xml-open') {
          assert.equal(source.xml,'');
          const ingest=new Ingestor(store);
          await ingest.tick();
          assert.equal(store.messages(room.session).length,0);
          assert.equal(await fs.readFile(source.path.replace(/\.flv$/,'.xml'),'utf8'),'<i><d p="0">user XML</d></i>');
        }
      }
    });
  }
});
