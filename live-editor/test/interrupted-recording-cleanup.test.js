import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {Store} from '../server/store.js';
import {Recorder} from '../server/recorder.js';
import {Ingestor,tags} from '../server/ingest.js';
import {CompactStorage} from '../server/compact-storage.js';
import {FlvRecorder} from '../server/flv-recorder.js';
import {hardCrash} from './helpers/hard-crash.js';

const moduleUrl = name => JSON.stringify(new URL('../server/' + name + '.js', import.meta.url).href);
let fixtures, sample;

test.before(async () => {
  fixtures = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'caibo-interrupted-session-')));
  sample = path.join(fixtures, 'sample.flv');
  execFileSync(process.env.FFMPEG_PATH || 'ffmpeg', ['-v','error','-f','lavfi','-i','testsrc2=size=160x90:rate=25',
    '-f','lavfi','-i','sine=frequency=440','-t','4','-c:v','libx264','-g','25','-bf','0','-preset','ultrafast','-c:a','aac',sample]);
});
test.after(async () => { if (fixtures) await fs.rm(fixtures, {recursive:true,force:true}); });

async function interrupt(t, {partial = true, indexBeforeCrash = true, emptyChat = false} = {}) {
  const dir = await fs.mkdtemp(path.join(fixtures, 'capture-'));
  const root = path.join(dir, 'data'), file = path.join(root, 'originals','134','capture.flv');
  const xml = file.replace(/\.flv$/, '.xml');
  await fs.mkdir(path.dirname(file), {recursive:true});
  await hardCrash(`
    import fs from 'node:fs/promises';
    import {Store} from ${moduleUrl('store')};
    import {Recorder} from ${moduleUrl('recorder')};
    import {Ingestor} from ${moduleUrl('ingest')};
    const store=new Store(${JSON.stringify(root)}),recorder=new Recorder(store);
    const flv=await fs.open(${JSON.stringify(file)},'wx'),chat=await fs.open(${JSON.stringify(xml)},'wx');
    const now=new Date().toISOString(),born=async handle=>Number((await handle.stat({bigint:true})).birthtimeNs/1000000n);
    const xmlHeader='<i><BililiveRecorderRecordInfo roomid="134" start_time="'+now+'"/>';
    if (${emptyChat}) await chat.writeFile(xmlHeader);
    await recorder.event({EventId:'open',EventType:'FileOpening',EventTimestamp:now,EventData:{
      RoomId:134,RelativePath:'134/capture.flv',SessionId:'crash-fixture',FileOpenTime:now,FileCreatedUnixMs:await born(flv),
      DanmakuFileCreated:true,DanmakuCreatedUnixMs:await born(chat)
    }});
    const bytes=await fs.readFile(${JSON.stringify(sample)});
    await flv.writeFile(${partial ? 'bytes.subarray(0,-6)' : 'bytes'});
    if (!${emptyChat}) await chat.writeFile(xmlHeader+'<d p="0.5,1,25,16777215">before crash</d>');
    await flv.sync();await chat.sync();
    if (${indexBeforeCrash}) await new Ingestor(store).tick();
    process.send({testEvent:'crash-now'});
    setInterval(()=>{},60000);
  `);
  const store = new Store(root);
  t.after(() => store.close());
  const source = store.get('SELECT * FROM sources WHERE path=?', file);
  const chunks = store.all('SELECT * FROM chunks WHERE source=? ORDER BY seq', source.id);
  assert.equal(chunks.length > 0, indexBeforeCrash);
  const opening = store.all('SELECT anchor,fingerprint FROM source_file_receipts WHERE source=?', source.id);
  assert.equal(opening.length, 2);
  assert.ok(opening.every(row => row.anchor && !row.fingerprint));

  const output = path.join(dir, 'exports', 'final.mp4'), newCopy = path.join(dir, 'new-library','originals','134','capture.flv');
  for (const other of [output, newCopy]) {
    await fs.mkdir(path.dirname(other), {recursive:true});
    await fs.writeFile(other, 'preserve these bytes');
  }
  store.run('INSERT INTO jobs(id,session,status,mode,file,data) VALUES(?,?,?,?,?,?)',
    'completed', source.session, 'done', 'clean', output, '{}');
  async function recoverAndDelete() {
    const recorder = new Recorder(store);
    recorder.online = true;
    recorder.api = async () => [{roomId:134,enabled:true,streaming:false,recording:false,autoRecord:false,autoRecordForThisSession:false}];
    await recorder.poll();
    assert.equal(store.session(source.session).status,'finished');
    const ingest = new Ingestor(store), compact = new CompactStorage(store,{isBusy:()=>false});
    for (let i=0; i<4; i++) await ingest.tick();
    try { await compact.tick(); } finally { await compact.close(); }
    const result = await store.deleteSession(source.session,true);
    for (const other of [output,newCopy]) assert.equal(await fs.readFile(other,'utf8'),'preserve these bytes');
    return result;
  }
  return {file,xml,store,source,chunks,recoverAndDelete};
}

const missing = file => assert.rejects(fs.access(file), {code:'ENOENT'});

for (const [platform,blockedXml] of [['douyin',false],['xiaohongshu',false],['xiaohongshu',true]]) {
  test(platform+' 录制器截尾后按独占写入凭据回收'+(blockedXml?'，未创建的同名 XML 保留':''),async t=>{
    const root=await fs.mkdtemp(path.join(fixtures,'node-writer-'));
    await hardCrash(`
      import fs from 'node:fs/promises';
      import {Store} from ${moduleUrl('store')};
      import {FlvRecorder} from ${moduleUrl('flv-recorder')};
      import {Ingestor} from ${moduleUrl('ingest')};
      const platform=${JSON.stringify(platform)},store=new Store(${JSON.stringify(root)});
      const bytes=await fs.readFile(${JSON.stringify(sample)}),open=fs.open.bind(fs);
      let chatWriter;
      fs.open=async(file,flags,...options)=>{
        if (${blockedXml} && flags==='wx+' && file.endsWith('.xml')) await fs.writeFile(file,'user XML');
        const handle=await open(file,flags,...options);
        if (flags==='wx' && file.endsWith('.flv')) {
          const sync=handle.sync.bind(handle);
          handle.sync=async()=>{
            await handle.truncate((await handle.stat()).size-6);
            await sync();
            await new Ingestor(store).tick();
            process.send({testEvent:'crash-now'});
            await new Promise(()=>{});
          };
        }
        return handle;
      };
      const metadata={webRid:'134',roomId:'456',title:'隔离样本',name:'主播',streaming:true,stream:{url:'https://fixture.invalid/media.flv'}};
      const recorder=new FlvRecorder(store,{platform,label:platform,streamUrl:url=>url,request:async()=>new Response(bytes),
        resolver:{room:async()=>metadata},chat:{start(id,details,{write}){chatWriter=write;},async stop(){
          await chatWriter?.({messages:[{id:'one',user:'观众',text:'before crash',time:0.5}],density:[]});
        },async close(){}}});
      recorder.start();await recorder.add({webRid:'134'});await recorder.room('134').active;
    `);
    const store=new Store(root);
    const [source]=store.all('SELECT * FROM sources');
    const expected=await fs.readFile(sample);
    // The shared recorder omits the final AVC end-of-sequence tag.
    const last=tags(expected.subarray(13)).items.at(-1);
    assert.equal(last.tag[12],2);
    assert.deepEqual(await fs.readFile(source.path),expected.subarray(0,13+last.offset-6));
    const xml=source.path.replace(/\.flv$/i,'.xml');
    assert.equal(!!source.xml,!blockedXml);
    const receipts=store.all('SELECT path,anchor,fingerprint FROM source_file_receipts WHERE source=?',source.id);
    assert.equal(receipts.length,blockedXml?1:2);
    assert.ok(receipts.every(r=>r.anchor && !r.fingerprint));
    if (!blockedXml) assert.match(await fs.readFile(xml,'utf8'),new RegExp('platform="'+platform+'" roomid="456" web_rid="134"'));
    const recorder=new FlvRecorder(store,{platform,label:platform,resolver:{room:async()=>({streaming:false})},chat:{async close(){}}});
    t.after(async()=>{await recorder.close();store.close();});
    recorder.start();
    const ingest=new Ingestor(store);
    for(let i=0;i<4;i++)await ingest.tick();
    assert.match(store.get('SELECT error FROM sources WHERE id=?',source.id).error,/末尾.*未写完整/);
    store.run("UPDATE sessions SET status='finished' WHERE id=? AND status='finishing'",source.session);
    await store.deleteSession(source.session,true);
    await missing(source.path);
    if (blockedXml) assert.equal(await fs.readFile(xml,'utf8'),'user XML');
    else await missing(xml);
  });
}

for (const [name,options] of [
  ['截尾 6 字节，重启前已有分片',{}],
  ['截尾 6 字节，数据已落盘但重启前未索引',{indexBeforeCrash:false}],
  ['包尾完整，但漏掉 FileClosed',{partial:false}],
  ['已写入开场 XML 头，全场没有弹幕',{emptyChat:true}],
]) test('重启清理已确认的原片和弹幕：' + name, async t => {
  const {file,xml,recoverAndDelete} = await interrupt(t, options);
  assert.equal((await recoverAndDelete()).pending,false);
  await missing(file); await missing(xml);
});

for (const [name,options] of [['截尾',{}],['完整',{partial:false}]]) {
  test('同名 FLV 和 XML 即使字节相同也不能继承开片身份：' + name, async t => {
    const {file,xml,recoverAndDelete} = await interrupt(t, options);
    const oldVideo=await fs.readFile(file),oldChat=await fs.readFile(xml);
    for(const item of [file,xml]) {
      await fs.rename(item,item+'.moved');
      await fs.copyFile(item+'.moved',item);
    }
    await recoverAndDelete();
    for(const [item,bytes] of [[file,oldVideo],[xml,oldChat]]) {
      assert.deepEqual(await fs.readFile(item),bytes);
      assert.deepEqual(await fs.readFile(item+'.moved'),bytes);
    }
  });
}

test('原 FLV 已索引的媒体包被原地改写后保留原片',async t=>{
  const {file,chunks,recoverAndDelete}=await interrupt(t);
  const raw=await fs.readFile(file);
  const first=await fs.readFile(chunks[0].path);
  const packet=tags(first).items.find(({tag}) => tag[0]===9 && tag.length>22 && tag[12]===1).tag;
  const offset=raw.indexOf(packet);
  assert.ok(offset>=13);
  raw[offset+20]^=1;
  const handle=await fs.open(file,'r+');
  try {await handle.write(raw.subarray(offset+20,offset+21),0,1,offset+20);} finally {await handle.close();}
  await recoverAndDelete();
  assert.deepEqual(await fs.readFile(file),raw);
});

test('同名 XML 换成用户笔记后，仍能清理已核实的截尾 FLV',async t=>{
  const {file,xml,recoverAndDelete}=await interrupt(t);
  const note='<i><d p="1,1,25,16777215">personal note</d></i>';
  await fs.rename(xml,xml+'.original');
  await fs.writeFile(xml,note);
  await recoverAndDelete();
  await missing(file);
  assert.equal(await fs.readFile(xml,'utf8'),note);
});

test('已登记分片被原地改写后，清理保留这份已变化的文件',async t=>{
  const {chunks,recoverAndDelete}=await interrupt(t);
  const edited=Buffer.from('user replaced the contents of a previously indexed chunk');
  await fs.writeFile(chunks[0].path,edited);
  await recoverAndDelete();
  assert.deepEqual(await fs.readFile(chunks[0].path),edited);
});

for (const kind of ['尾部追加笔记','等长修改已索引弹幕']) {
  test('强退后在原 XML 上' + kind + '，保留编辑内容并清理原片',async t=>{
    const {store,source,file,xml,recoverAndDelete}=await interrupt(t);
    const original=await fs.readFile(xml);
    assert.ok(store.get('SELECT xmlpos FROM sources WHERE id=?',source.id).xmlpos>0);
    const before=await fs.stat(xml,{bigint:true});
    let expected;
    if(kind==='尾部追加笔记'){
      const note=Buffer.from('\n我的剪辑笔记');
      await fs.appendFile(xml,note);
      expected=Buffer.concat([original,note]);
    }else{
      const offset=original.indexOf('before crash'),replacement=Buffer.from('edited notes');
      assert.ok(offset>original.indexOf('<BililiveRecorderRecordInfo'));
      assert.equal(replacement.length,Buffer.byteLength('before crash'));
      const handle=await fs.open(xml,'r+');
      try{await handle.write(replacement,0,replacement.length,offset);}finally{await handle.close();}
      expected=Buffer.from(original);
      replacement.copy(expected,offset);
    }
    assert.equal((await fs.stat(xml,{bigint:true})).ino,before.ino);
    await recoverAndDelete();
    await missing(file);
    assert.deepEqual(await fs.readFile(xml),expected);
  });
}
