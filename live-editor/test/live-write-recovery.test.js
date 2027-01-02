import test from 'node:test';
import assert from 'node:assert/strict';
import { LivePreparationPolicy } from '../server/live-preparation-policy.js';

const GiB=1024**3;
const write=(writeLatencyMs=787,indexWriteLatencyMs=5)=>({recordingWriteHealthy:false,writeLatencyMs,indexWriteLatencyMs});

function recording({mac=true,software=false,cores=10,adaptive=true,external=false}={}){
  let time=1_000_000,seconds=1200;
  const resource={source:mac?'macos-native':'windows-native',supported:true,acPower:true,lowPowerMode:false,
    thermal:mac?(software?'nominal':'fair'):undefined,cores,cpuUsage:.14,totalMemoryBytes:(cores<=4?8:16)*GiB,
    availableMemoryBytes:5*GiB};
  const policy=new LivePreparationPolicy({now:()=>time,adaptive,resources:async()=>({
    sampledAt:Math.floor(time/10000)*10000,...resource})});
  const id='one';
  async function tick(changes={},ms=1000){
    time+=ms;seconds+=ms/1000;
    return policy.evaluate({recordingIdentity:id,recordingCount:1,writerSource:'source',generation:31,
      recordingState:'healthy',recordingHealthy:true,recordingWriteHealthy:true,writerCheckedAt:time,
      writerAdvancedAt:external?undefined:time-200,outputAdvancedAt:time-200,sourceReady:true,sourceSeconds:seconds,
      indexPending:false,ingestLagMs:0,loopDelayMs:21,writeLatencyMs:1,indexWriteLatencyMs:8,
      hardwareAvailable:!software,softwareAvailable:software,foreground:false,...changes});
  }
  async function advance(n,change={}){
    let result;for(let i=0;i<n;i++)result=await tick(change);
    return result;
  }
  const start=()=>policy.start(id);
  function finish(token,overrides={}){
    assert.ok(policy.finish(token,{outcome:'success',completedSeconds:token.blockSeconds,pendingSeconds:240,...overrides}));
  }
  async function block(n=16){
    const token=start();assert.ok(token);
    for(let i=0;i<n;i++)assert.ok(!(await tick()).urgent);
    finish(token);return token;
  }
  async function warmup(){
    await advance(32);
    await block(8);
    await advance(32);
  }
  async function trip(first=write(552,605)){
    await warmup();
    for(const sample of [first,{...write(568,6),loopDelayMs:379},write()]){
      const decision=await tick(sample);
      assert.equal(decision.urgent,true);
      if(state().failures===1)await advance(88);
      else if(state().failures===2)await advance(159);
    }
    assert.ok(state().disabled);
  }
  const state=()=>policy.state(id);
  return {policy,resource,now:()=>time,seconds:()=>seconds,state,advance,tick,start,block,finish,trip,warmup};
}

for(const profile of [{},{mac:false},{software:true},{software:true,mac:false,cores:4},{software:true,mac:false,cores:6}]){
  test('mid-recording I/O recovery only promotes a real paced block '+JSON.stringify(profile),async()=>{
    const f=recording(profile);await f.trip();
    assert.equal((await f.advance(299)).allowed,false);
    assert.equal((await f.advance(60)).allowed,false);
    const grant=await f.tick();
    assert.equal(grant.allowed,true);
    assert.equal(grant.budgetMs,18000);assert.equal(grant.catchUp,undefined);
    assert.equal(grant.tailSeconds,90);
    assert.equal(grant.pace.readRate,profile.cores===4 ? .75 : profile.cores===6?1:2);
    assert.equal(grant.blockSeconds,profile.cores?12:30);
    const token=f.start();assert.ok(token.writeTrial);assert.equal(f.start(),null);
    assert.ok(f.state().disabled);
    for(let i=0;i<16;i++)assert.equal((await f.tick()).reason,'already-processing');
    f.finish(token);assert.ok(token.recovered);assert.equal(f.state().failures,2);
    assert.equal(f.state().disabled,false);
    assert.equal((await f.advance(35)).allowed,false,'the cost of the trial is fully repaid');
    const next=await f.advance(4);assert.ok(next.allowed);assert.equal(next.pace.readRate,grant.pace.readRate);
    assert.ok(!next.catchUp);
    const stopped=await f.tick(write());assert.equal(stopped.reason,'disabled-for-recording');
    assert.equal((await f.advance(500)).allowed,false);
  });
}

test('a single slow write still stops immediately and needs sixty plus thirty seconds',async()=>{
  const f=recording();await f.warmup();
  const token=f.start();assert.ok(token);
  const d=await f.tick(write());
  assert.equal(d.reason,'recording-write-pressure');assert.ok(d.urgent);
  f.finish(token,{outcome:'interrupted'});
  assert.equal((await f.advance(89)).allowed,false);
  assert.ok((await f.tick()).allowed);
});

test('no write trial with mixed hard faults, long stalls, source changes or absent clocks',async()=>{
  for(const change of [{recordingHealthy:false},{loopDelayMs:700},{ingestLagMs:20000},
    write(1510),write(5,1700),{...write(),loopDelayMs:600},{...write(),writerCheckedAt:1},
    {...write(),writerAdvancedAt:1},{...write(),generation:32},{...write(),writerSource:'replaced'},
    {...write(),indexPending:true},{...write(),ingestLagMs:100},{...write(),writeLatencyMs:NaN}]){
    const f=recording();await f.trip(change);
    assert.equal((await f.advance(480)).allowed,false,JSON.stringify(change));assert.equal(f.start(),null);
  }
  for(const config of [{external:true},{adaptive:false}]){
    const f=recording(config);await f.trip();
    assert.equal((await f.advance(480)).allowed,false);
  }
  for(const change of [{writerSource:'other'},{generation:32},write(2600),{recordingHealthy:false}]){
    const f=recording();await f.trip();await f.advance(10);await f.tick(change);
    assert.equal((await f.advance(500)).allowed,false);
  }
});

test('no clock jumps, missing samples or stale telemetry can prove a healthy minute',async()=>{
  for(const reason of ['clock','stale','writer','index','pending','app','multiple','inactive','write','cpu','power','idle','time','heat','memory']){
    const f=recording();await f.trip();await f.advance(347);
    const saved={...f.resource};
    Object.assign(f.resource,({power:{lowPowerMode:true},heat:{thermal:'serious'},memory:{availableMemoryBytes:1*GiB},
      idle:{supported:false},cpu:{cpuUsage:.67},stale:{sampledAt:f.now()-20000}})[reason]);
    const sample=({index:{sourceSeconds:f.seconds()-1},pending:{indexPending:true},app:{foreground:true},
      writer:{writerAdvancedAt:0},multiple:{recordingCount:2},inactive:{sourceReady:false},write:{writeLatencyMs:233}})[reason]||{};
    const pulse=await f.tick(sample,reason==='clock'?360000:reason==='time'?-100:1000);
    assert.equal(pulse.allowed,false,reason);
    Object.assign(f.resource,saved);delete f.resource.sampledAt;
    for(let n=0;n<14;n++)assert.equal((await f.tick()).allowed,false,reason);
    assert.equal(f.start(),null);
  }
});

test('expired grants and cache probes never lift the write protection',async()=>{
  for(const reason of ['write','loop','index','generation','foreground','battery','room','late','short','hit','timeout','cold','missing','cancel']){
    const f=recording();await f.trip();await f.advance(360);
    const trial=f.start();assert.ok(trial?.writeTrial,reason);
    if(reason==='cold')f.resource.sampledAt=f.now();
    if(reason!=='missing')await f.advance(11);
    if(reason==='battery')f.resource.acPower=false;
    const change=({write:{writeLatencyMs:160},loop:{loopDelayMs:176},index:{indexWriteLatencyMs:310},
      generation:{generation:32},foreground:{foreground:true},room:{recordingCount:2},battery:{}})[reason];
    if(change)assert.ok((await f.tick(change)).urgent,reason);
    if(reason==='late')await f.tick({},3000);
    f.finish(trial,{outcome:reason==='cancel'?'interrupted':'success',elapsedMs:reason==='timeout'?21000:16000,
      completedSeconds:reason==='hit'?0:reason==='short'?12:30});
    f.resource.acPower=true;delete f.resource.sampledAt;
    assert.ok(!trial.recovered,reason);assert.ok(f.state().disabled,reason);
    assert.equal((await f.advance(420)).allowed,false,reason);
  }
});

// Run at 30 s per full cache unit, including work and rest. All timestamps
// here are media seconds. A foreground hold itself never authorizes encoding.
test('the original 45:36 sequence can retire a strike across a measured, healthy preview',async()=>{
  for(const mode of ['live','stale','unseen','index','other','lag']){
    const f=recording();await f.warmup();
    await f.tick(write(552,605));
    await f.advance(88);
    await f.tick({...write(568),loopDelayMs:379});
    let accumulated=0;
    for(let n=1;n<=826;n++){
      const preview=n>=391&&n<398;
      const bad=n===395?({stale:{writerAdvancedAt:0},unseen:{writerCheckedAt:undefined},
        index:{indexPending:true},other:{generation:32},lag:{ingestLagMs:4}})[mode]:null;
      const d=await f.tick({foreground:preview,...bad});
      if(preview){assert.ok(!d.allowed);assert.equal(f.start(),null);}
      if(n>=398&&n<457)assert.ok(!d.catchUp,mode+' '+n);
      if(d.allowed&&n%30===0&&n!==390&&n<815){
        await f.block(7);accumulated+=30;n+=7;
      }
    }
    assert.ok(accumulated>=300);
    const result=await f.tick(write());
    assert.equal(result.incident.write,787);
    assert.equal(result.incident.active,false);
    assert.equal(f.state().failures,mode==='live'?2:3,mode);
    assert.equal(f.state().disabled,mode!=='live');
    if(mode==='live')assert.ok((await f.advance(150)).allowed);
  }
});

test('one continuous write incident cannot be counted three times or become a safe transient stall',async()=>{
  const f=recording();await f.warmup();
  const first=await f.tick(write());assert.equal(first.incident.failures,1);
  for(let n=0;n<5;n++){
    const d=await f.tick(write());assert.equal(d.incident,undefined);
    assert.equal(f.state().failures,1);
  }
  await f.advance(99);await f.tick(write());
  await f.advance(160);await f.tick(write());
  assert.equal((await f.advance(610)).allowed,false);
});

test('a new CPU sample and a quiet final interval are required even after the full minute',async()=>{
  const f=recording();await f.trip();
  await f.advance(357);await f.tick({indexWriteLatencyMs:171});
  assert.equal((await f.advance(11)).allowed,false);
  assert.ok((await f.advance(5)).allowed);
  const idle=recording();await idle.trip();
  await idle.advance(310);
  for(let n=0;n<70;n++)await idle.tick({sourceSeconds:idle.seconds()-n});
  assert.equal(idle.start(),null);
});

test('newly sealed, measured hardware blocks earn budget only while the queue needs it',async()=>{
  for(const scenario of ['deep','medium','fast','small','older','spike','no-render','high-cpu','blocked','external','gapped','stale','cleared']){
    const f=recording({cores:scenario==='small'?4:10,external:scenario==='external'});
    const pending=scenario==='medium'||scenario==='fast'?150:360;
    await f.advance(35);
    async function unit(seconds,rest,n){
      const token=f.start();assert.ok(token,scenario);
      assert.equal(token.shortened,false);
      for(let i=1;i<=seconds;i++){
        const change=n===2&&i===4?({spike:{writeLatencyMs:105},blocked:{indexPending:true},stale:{writerAdvancedAt:f.now()-1100}})[scenario]:null;
        const d=await f.tick(change||{});
        assert.ok(!d.urgent,scenario);
      }
      f.finish(token,{pendingSeconds:n===3&&scenario==='cleared'?30:pending,
        completedSeconds:n===2&&scenario==='no-render'?0:token.blockSeconds});
      return f.advance(rest);
    }
    await unit(8,22,0);
    const fast=await unit(8,22,1);
    assert.ok(fast.catchUp);
    await unit(7,scenario==='gapped'?50:scenario==='fast'?13:23,2);
    if(scenario==='older')f.resource.thermal='nominal';
    if(scenario==='high-cpu')f.resource.cpuUsage=.31;
    const next=await unit(7,23,3);
    if(scenario==='deep'||scenario==='medium'){
      assert.equal(next.budgetMs,scenario==='deep'?26000:24000);
      assert.equal(next.pace.readRate,6);
      const token=f.start();assert.ok(token.shortened);
      assert.equal(f.start(),null);
      assert.ok((await f.tick({writerAdvancedAt:0})).urgent);
      f.finish(token,{outcome:'interrupted'});
      assert.ok(f.state().feedback.shortRestStopped);
    }else{
      assert.ok(next.budgetMs<= (scenario==='older'?24000:22000),scenario);
      const token=f.start();assert.ok(!token?.shortened,scenario);
    }
  }
});

// 28:00, 28:24, 28:30, 29:08. The original backend observed these even
// with no background worker. No new cooldown can shorten an earlier one.
test('repeated *idle* I/O during a deep hold moves the deadline, never creates more attempts',async()=>{
  const f=recording();await f.trip();
  for(const [delta,w,i] of [[24,1455,1483],[6,458,615],[38,1526,1543],[299,552,605]]){
    await f.advance(delta-1);const decision=await f.tick(write(w,i));
    assert.equal(decision.allowed,false);assert.ok(decision.urgent);assert.equal(f.start(),null);
    assert.equal(f.state().failures,3);
    assert.equal(f.state().cooldownUntil,f.now()+300000);
  }
  assert.equal((await f.advance(359)).allowed,false);
  assert.ok((await f.tick()).allowed);
  const token=f.start();assert.ok(token.writeTrial);
  await f.advance(10);assert.ok((await f.tick(write())).urgent);
  f.finish(token,{outcome:'interrupted'});assert.equal((await f.advance(900)).allowed,false);
});

test('index-only pressure cannot qualify on the output-only compatibility transport',async()=>{
  for(const external of [true,false]){
    const f=recording({external});await f.warmup();
    for(let n=0;n<3;n++){
      if(n>0)await f.advance(156);
      const d=await f.tick(write(3,700));assert.ok(d.urgent);
    }
    const d=await f.advance(360);assert.equal(d.allowed,!external);
  }
});

function receipt(f,extra={}){
  // A positive observation from both writers, after each promise settled.
  return {ioSettledAt:f.now()+800,...extra};
}

test('completed writes at rest still pay the pause and need measured proof before retiring only their own charge',async()=>{
  for(const mode of ['clean','legacy','fresh','frozen','gap','foreground','busy','repeated','inflight','no-commit','changed','hot','software','active','recent','severe']){
    const f=recording({software:mode==='software'});await f.warmup();
    let active;
    if(mode==='active')active=f.start();
    if(mode==='recent')await f.block(7);
    const spike=write(mode==='severe'?1110:787);
    const options=mode==='legacy'||mode==='inflight'?spike:receipt(f,spike);
    const start=await f.tick(options);
    assert.equal(start.urgent,true,mode);assert.equal(start.allowed,false);
    if(active)f.finish(active,{outcome:'interrupted'});
    assert.equal(f.state().failures,1,mode);
    let verified=0;
    for(let i=1;i<=88;i++){
      if(mode==='busy')f.resource.cpuUsage=i===8?.42:.14;
      if(mode==='hot')f.resource.thermal=i===3?'serious':'fair';
      const bad=i===5?({fresh:{writerCheckedAt:f.now()-2000},frozen:{writerAdvancedAt:0},
        foreground:{foreground:true},repeated:write(805),changed:{writerSource:'new'}})[mode]:null;
      const d=await f.tick(mode==='no-commit'?{}:receipt(f,bad),mode==='gap'&&i===5?2700:1000);
      if(d.verifiedIdle)verified++;
      if(mode==='clean')assert.equal(d.allowed,false,'the normal wait is still owed');
    }
    assert.equal(verified,mode==='clean'?1:0,mode);
    if(mode==='clean'){
      assert.equal(f.state().failures,0);assert.equal(f.state().feedback.transientFailures,0);
      assert.equal((await f.tick()).allowed,false);
      assert.equal((await f.tick()).allowed,true);
    }else assert.ok(f.state().failures>=1,mode);
  }
});

test('isolated completed syncs in a slow hardware trial must be followed by new healthy commits',async()=>{
  for(const kind of ['observed','still-writing','unconfirmed','repeated','same-clock','same-index','raw','deadline','software','budget']){
    const f=recording({software:kind==='software'});await f.trip();await f.advance(360);
    const trial=f.start();assert.ok(trial?.writeTrial);
    let interrupted=false;
    for(let i=1;i<=16;i++){
      const extra={};
      if(kind==='observed'&&[5,7,11].includes(i))extra.indexWriteLatencyMs=({5:324,7:351,11:153})[i];
      if(kind==='budget'&&[3,6,9].includes(i))extra.indexWriteLatencyMs=360;
      if(!['budget','observed'].includes(kind)&&(kind==='unconfirmed'?i===16:i===5)){
        extra.indexWriteLatencyMs=kind==='deadline'?420:324;
        if(kind==='raw')extra.writeLatencyMs=125;
        if(kind==='same-index')extra.sourceSeconds=f.seconds();
        if(kind==='still-writing')extra.ioSettledAt=undefined;
      }
      if(kind==='repeated'&&i===6)extra.indexWriteLatencyMs=173;
      if(kind==='same-clock'&&i===6)extra.ioSettledAt=f.now()-100;
      const decision=await f.tick(receipt(f,extra));
      if(decision.urgent){interrupted=true;break;}
    }
    f.finish(trial,{outcome:interrupted?'interrupted':'success'});
    assert.equal(!!trial.recovered,kind==='observed',kind);
    assert.equal(f.state().disabled,kind!=='observed',kind);
    if(kind==='observed'){
      assert.equal(f.state().failures,2);
      await f.advance(39);
      const next=f.start();assert.ok(next);assert.ok(!next.catchUp);
      const failure=await f.tick(receipt(f,write()));assert.ok(failure.urgent);
      f.finish(next,{outcome:'interrupted'});
    }
    assert.equal((await f.advance(800)).allowed,false,kind);
  }
});

test('index-only syncs never start the low rate job until a new quiet interval and CPU reading',async()=>{
  const f=recording();await f.trip();await f.advance(350);
  const d=await f.tick(receipt(f,{indexWriteLatencyMs:324}));
  assert.equal(d.allowed,false);
  assert.equal((await f.advance(12)).allowed,false);
  assert.equal((await f.advance(2)).allowed,true);
});

test('a confirmed third idle sample cannot erase prior debt, shorten an earlier cooldown or admit work early',async()=>{
  for(const confirmed of [true,false]){
    const f=recording();await f.warmup();
    await f.tick(write(510));await f.advance(90);
    await f.tick(write(540));const rest=f.state().cooldownUntil;
    await f.advance(10);
    await f.tick(receipt(f,write(787)));
    assert.equal(f.state().failures,3);
    assert.equal(f.state().disabled,true);
    for(let i=0;i<32;i++){
      const answer=await f.tick(receipt(f,!confirmed&&i===7?{indexPending:true}:{}));
      assert.ok(!answer.allowed);assert.equal(f.start(),null);
    }
    if(!confirmed){
      assert.equal(f.state().disabled,true);
      assert.equal(f.state().failures,3);continue;
    }
    assert.equal(f.state().failures,2);assert.equal(f.state().feedback.transientFailures,2);
    assert.equal(f.state().cooldownUntil,rest);
    while(f.now()<rest+29000)assert.equal((await f.tick()).allowed,false);
    assert.ok((await f.tick()).allowed);
  }
});

test('a protected writer with an unsuccessful trial cannot rearm on any later settled receipt',async()=>{
  const f=recording();await f.trip();await f.advance(360);
  const trial=f.start();
  assert.ok(trial.writeTrial);
  await f.tick(receipt(f,{indexWriteLatencyMs:324}));
  assert.ok((await f.tick(receipt(f,{indexWriteLatencyMs:320}))).urgent);
  f.finish(trial,{outcome:'interrupted'});
  await f.advance(75);
  await f.tick(receipt(f,write()));
  for(let i=0;i<700;i++)assert.equal((await f.tick(receipt(f))).allowed,false);
  assert.ok(f.state().disabled);assert.equal(f.start(),null);
});

test('an isolated 255 ms loop and 270 ms index delay inside a paid hold needs a separate completed writer receipt',async()=>{
  for(const mode of ['healthy','expired','index','repeated','stale','same','gap','source','legacy','missing','previous','active','outside','software']){
    const f=recording({software:mode==='software'});await f.warmup();
    let token;
    if(!['outside','active'].includes(mode)){
      await f.tick(write(583,767));await f.advance(45);
    }
    if(mode==='active')token=f.start();
    const hold=f.state().cooldownUntil;
    const delay={loopDelayMs:254.8,indexWriteLatencyMs:270,writeLatencyMs:.06};
    const first=await f.tick(mode==='legacy'?delay:receipt(f,delay));
    assert.ok(!first.allowed);assert.equal(f.start(),null);
    if(['active','outside','legacy','software'].includes(mode)){
      assert.ok(first.urgent,mode);
      if(token)f.finish(token,{outcome:'interrupted'});
      continue;
    }
    assert.equal(first.urgent,false,mode);
    const override=({index:{indexWriteLatencyMs:170},repeated:{loopDelayMs:251},stale:{ioSettledAt:f.now()-2000},
      same:{sourceSeconds:f.seconds()},gap:{indexPending:true},source:{writerSource:'other'},
      missing:{ioSettledAt:undefined},previous:{writerAdvancedAt:f.now()}})[mode];
    const next=await f.tick(receipt(f,{indexWriteLatencyMs:58,...override}),mode==='expired'?3100:1000);
    if(mode==='healthy'){
      assert.equal(next.reason,'recovery-cooldown');
      assert.equal(f.state().failures,1);assert.equal(f.state().cooldownUntil,hold);
      while(f.now()<hold+29000)assert.ok(!(await f.tick()).allowed);
      assert.ok((await f.tick()).allowed);
    }else{
      assert.ok(next.urgent,mode);
      assert.equal(f.state().failures,2,mode);
      assert.ok(f.state().cooldownUntil>hold);
    }
  }
});

test('only separated independently confirmed stalls may share one slower write trial after two fresh minutes',async()=>{
  for(const mode of ['safe','reverse','overlap','no-ack','combined','incomplete','late','on-trial','stale-final',
                    'software','replaced','lost-progress','long','long-stale','long-index','too-long']){
    const f=recording({software:mode==='software'});await f.warmup();
    // Foreground preview precludes the separate 15-second idle forgiveness.
    const event={loopDelayMs:mode==='too-long'?2050:mode.startsWith('long')?1100:620,foreground:true,
      ...(mode==='long-index'?{indexWriteLatencyMs:118}:{})};
    const index={...write(16,745),foreground:true};
    const fresh=extra=>f.tick(receipt(f,extra));
    await fresh(mode==='reverse'?event:mode==='combined'?{...index,loopDelayMs:335}:index);
    if(mode==='overlap')await fresh(event);
    if(mode==='late')await f.tick({},6100);
    for(let i=0;i<100;i++)await (mode==='incomplete'?f.tick():fresh());
    if(mode==='long-stale')event.ioSettledAt=f.now()+250;
    await (mode==='no-ack'?f.tick(event):fresh(mode==='reverse'?index:event));
    for(let i=0;i<165;i++)await fresh();
    await fresh(index);
    if(mode==='replaced')await fresh({writerSource:'reconnected'});
    assert.equal(f.state().disabled,true,mode);
    for(let i=1;i<420;i++){
      const permit=await (mode==='lost-progress'&&i>350&&i<383?f.tick():fresh());
      assert.ok(!permit.allowed,mode+' at '+i);
    }
    const offer=await (mode==='stale-final'?f.tick():fresh());
    if(['safe','reverse','on-trial','long'].includes(mode)){
      assert.ok(offer.allowed,mode);
      const trial=f.start();assert.ok(trial.writeTrial);assert.ok(!trial.loopTrial);
      assert.equal(offer.pace.readRate,2);
      for(let i=0;i<16;i++)await fresh(mode==='on-trial'?{foreground:true}:{});
      f.finish(trial,{outcome:mode==='on-trial'?'interrupted':'success'});
      assert.equal(!!trial.recovered,mode!=='on-trial');
      if(mode==='on-trial'){
        assert.equal(trial.retryMs,undefined);
        for(let i=0;i<700;i++)assert.ok(!(await fresh()).allowed);
      }
    }else assert.ok(!offer.allowed,mode);
  }
});
