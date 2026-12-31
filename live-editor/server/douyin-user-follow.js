import {randomUUID} from 'node:crypto';
import {DouyinUserDiscovery,decimal,radioShareDetails} from './douyin-user-discovery.js';

export class DouyinUserFollow{
  constructor(store,{recorder,discovery=new DouyinUserDiscovery({resolver:recorder.resolver,request:recorder.request}),now=Date.now,pollMs=15000,exitMs=15000,lostMs=180000,maxFollowMs=4*60*60*1000}={}){
    Object.assign(this,{store,recorder,discovery,now,pollMs,exitMs,lostMs,maxFollowMs});this.targets=new Map();this.closed=false;this.paused=false;this.started=false;
    store.run('CREATE TABLE IF NOT EXISTS douyin_follow_intervals(id TEXT PRIMARY KEY,uid TEXT NOT NULL,name TEXT NOT NULL,web_rid TEXT NOT NULL,room_id TEXT NOT NULL,host TEXT NOT NULL,discovered INTEGER NOT NULL,started INTEGER,ended INTEGER,reason TEXT NOT NULL DEFAULT \'\')');
    if(!store.all('PRAGMA table_info(douyin_follow_intervals)').some(c=>c.name==='kind'))store.run("ALTER TABLE douyin_follow_intervals ADD COLUMN kind TEXT NOT NULL DEFAULT 'guest'");
    store.run('CREATE TABLE IF NOT EXISTS douyin_follow_materials(interval TEXT NOT NULL REFERENCES douyin_follow_intervals(id) ON DELETE CASCADE,session TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,PRIMARY KEY(interval,session))');
    store.run("UPDATE douyin_follow_intervals SET ended=?,reason='应用重启，重新核验' WHERE ended IS NULL",now());
    store.run('CREATE INDEX IF NOT EXISTS douyin_follow_user_time ON douyin_follow_intervals(uid,discovered DESC)');
    const savedUsers=store.setting('douyin-follow-users');
    for(const saved of Array.isArray(savedUsers)?savedUsers:[]){const uid=decimal(saved?.uid);if(!uid||this.targets.size>=64)continue;this.targets.set(uid,{uid,name:String(saved.name||'抖音用户').slice(0,100),secUid:String(saved.secUid||''),profile:String(saved.profile||''),ownWebRid:decimal(saved.ownWebRid),...radioShareDetails(saved.radioShare,uid),enabled:saved.enabled===true,generation:0,nextAt:0,state:saved.enabled?'监控中，等待开播或连麦':'已停止',failures:0});}
    recorder.followCaptured=room=>{for(const target of this.targets.values())if(target.active?.webRid===room.webRid)this.attachMaterial(target);};
  }
  get snapshot() { return this.describeTargets(true); }

  describeTargets(includeHistory = false) {
    const histories = includeHistory ? this.histories([...this.targets.keys()]) : null;
    return [...this.targets.values()].map(target => {
      const active = target.active, room = this.recorder.entries.get(active?.webRid);
      const storageFullStopped=!!room?.storageFullStopped||!!this.recorder.targetDiskStopped?.(target);
      return {
        storageFullStopped,uid:target.uid, name:target.name, profile:target.profile, ownWebRid:target.ownWebRid || '',
        enabled:target.enabled, streaming:target.enabled && target.streaming === true,
        state:room?.recoveryReason || target.state, kind:active?.kind || '', webRid:active?.webRid || '',
        host:active?.host || '', recording:!storageFullStopped && !!active && !!room?.recording,
        policyPending:!!this.recorder.policy?.blocked('douyin',target.uid) && this.continuesBroadcast(target),
        error:room?.error || '', chatError:room?.chatError || '',
        ...(histories ? {history:histories.get(target.uid) || []} : {}),
      };
    });
  }

  histories(uids) {
    const histories = new Map();
    if (!uids.length) return histories;
    // Limit each user's recent intervals before joining their linked materials.
    const rows = this.store.all(`SELECT i.*, m.session AS material
      FROM json_each(?) u JOIN douyin_follow_intervals i ON i.rowid IN (
        SELECT rowid FROM douyin_follow_intervals WHERE uid=u.value ORDER BY discovered DESC, rowid LIMIT 10
      ) LEFT JOIN douyin_follow_materials m ON m.interval=i.id
      ORDER BY i.uid, i.discovered DESC, i.rowid, m.session`, JSON.stringify(uids));
    for (const {material, ...row} of rows) {
      if (!histories.has(row.uid)) histories.set(row.uid, []);
      const items = histories.get(row.uid);
      if (items.at(-1)?.id !== row.id) items.push({...row, materials:[]});
      if (material !== null) items.at(-1).materials.push(material);
    }
    return histories;
  }
  save(){this.store.setting('douyin-follow-users',[...this.targets.values()].map(({uid,secUid,name,profile,ownWebRid,enabled,radioShare})=>({uid,secUid,name,profile,ownWebRid,enabled,...radioShareDetails(radioShare,uid)})));}
  radioShareForRoom(webRid){
    return [...this.targets.values()].find(target=>target.ownWebRid===webRid&&target.radioShare)?.radioShare ??
      this.recorder.entries.get(webRid)?.radioShare;
  }
  register(identity,{enabled=false}={}){
    if(this.closed)throw Error('录制服务已关闭。');if(!decimal(identity?.uid))throw Error('主播身份无效。');
    this.recorder.policy?.assertAllowed('douyin',identity.uid);
    const details=radioShareDetails(identity.radioShare,identity.uid);
    let target=this.targets.get(identity.uid);
    if(!target){if(this.targets.size>=64)throw Error('最多同时监控64个抖音主播。');target={...identity,radioShare:details.radioShare,enabled,generation:0,nextAt:0,state:enabled?'监控中，等待开播或连麦':'已停止',failures:0};this.targets.set(identity.uid,target);}
    else {
      const moved=identity.ownWebRid&&identity.ownWebRid!==target.ownWebRid;
      if(moved||details.radioShare&&details.radioShare.roomId!==target.radioShare?.roomId){
        target.generation++;target.abort?.abort();target.nextAt=0;
      }
      if(moved)delete target.radioShare;
      for(const key of ['name','secUid','profile','ownWebRid'])if(identity[key])target[key]=identity[key];
      Object.assign(target,details);
    }
    this.save();return target;
  }
  async add(input){
    if(this.closed)throw Error('录制服务已关闭。');
    const identity=await this.discovery.identity(input,{signal:AbortSignal.timeout(20000)});
    this.register(identity);
    return this.snapshot.find(target=>target.uid===identity.uid);
  }
  async addAnchor(input,shutdownSignal=this.recorder.shutdown.signal){
    const signal=AbortSignal.any([shutdownSignal,AbortSignal.timeout(20000)]);
    const identity=await this.discovery.monitorIdentity(input,{signal,radioShareForRoom:id=>this.radioShareForRoom(id)});
    signal.throwIfAborted();
    const target=this.register(identity,{enabled:true});if(target.enabled)void this.poll().catch(()=>{});
    return this.snapshot.find(item=>item.uid===identity.uid);
  }
  start(){if(this.closed||this.started)return;this.started=true;this.schedule();}
  schedule(){if(this.closed||this.paused||!this.started||this.timer)return;this.timer=setTimeout(async()=>{this.timer=null;try{await this.poll();}catch{this.store.diagnostics?.record('连麦跟录','监控循环暂时失败，将继续重试。',{level:'警告'});}finally{this.schedule();}},1000);this.timer.unref?.();}
  async enable(uid,enabled){
    const target=this.targets.get(uid);if(!target||this.closed)throw Error('跟随用户不存在。');if(typeof enabled!=='boolean')throw Error('请明确选择是否开启监控。');
    if(enabled)this.recorder.policy?.assertAllowed('douyin',uid);
    target.enabled=enabled;target.streaming=false;target.generation++;target.abort?.abort();target.nextAt=0;target.failures=0;target.exitSince=null;target.exitCount=0;this.save();
    if(!enabled)await this.finish(target,'用户停止');target.state=enabled?'监控中，等待开播或连麦':'已停止';
    if(enabled)void this.poll().catch(()=>{});
  }
  async remove(uid,confirmed){if(confirmed!==true)throw Error('请确认移除跟随用户。');await this.enable(uid,false);this.targets.delete(uid);this.save();}
  continuesBroadcast(target){
    const room=this.recorder.entries.get(target.active?.webRid);
    return !!room&&room.followers.get(target.uid)===target.active.roomId&&
      (room.recording||this.recorder.continuesBroadcast(room));
  }
  async removeRestricted(target){
    if(this.targets.get(target.uid)===target)await this.recorder.policy?.removeIfBlocked('douyin',target.uid,target.name,
      ()=>this.remove(target.uid,true));
  }
  attachMaterial(target){
    if(!target.active || this.recorder.targetDiskStopped?.(target))return;const room=this.recorder.entries.get(target.active.webRid);
    if(room?.session&&room.actualRoom===target.active.roomId){this.store.run('INSERT OR IGNORE INTO douyin_follow_materials(interval,session) VALUES(?,?)',target.active.id,room.session);if(room.recording)this.store.run('UPDATE douyin_follow_intervals SET started=COALESCE(started,?) WHERE id=?',this.now(),target.active.id);}
  }
  async finish(target,reason){
    const active=target.active;if(!active)return;this.attachMaterial(target);target.active=null;target.exitCount=0;target.exitSince=null;
    this.store.run('UPDATE douyin_follow_intervals SET ended=?,reason=? WHERE id=?',this.now(),reason,active.id);
    await this.recorder.releaseFollow(target.uid,active.webRid);
  }
  async check(target,verified){
    const version=target.generation,controller=new AbortController();target.abort=controller;
    const current=()=>!this.closed&&!this.paused&&target.enabled&&target.generation===version&&this.targets.get(target.uid)===target;
    try{
      const result=verified||await this.discovery.observe(target.uid,{ownWebRid:target.ownWebRid,...radioShareDetails(target.radioShare,target.uid),signal:AbortSignal.any([controller.signal,AbortSignal.timeout(20000)])});if(!current())return;
      target.failures=0;target.nextAt=this.now()+(target.active?this.pollMs:30000);this.attachMaterial(target);
      target.streaming=false;
      const ownOffline=result.ownOffline,active=target.active;
      const ownBroadcastEnded=ownOffline&&active?.kind==='self'&&ownOffline.webRid===active.webRid&&
        (ownOffline.roomId===''||ownOffline.roomId===active.roomId);
      const guestLeft=result.state==='guest-absent'&&active?.kind==='guest'&&active.webRid===result.webRid&&active.roomId===result.roomId;
      if(result.state==='guest-confirmed'||result.state==='self-live'&&result.metadata){
        const m=result.metadata,kind=result.state==='self-live'?'self':'guest';if(!decimal(m?.webRid)||!decimal(m?.roomId)||!m.streaming||(m.ownerId===target.uid)!==(kind==='self'))throw Error('invalid verified room');
        const sameBroadcast=active?.webRid===m.webRid&&active.roomId===m.roomId;
        if(this.recorder.policy?.blocked('douyin',target.uid)&&(!sameBroadcast||!this.continuesBroadcast(target))){
          await this.removeRestricted(target);return;
        }
        if(kind==='guest'&&this.recorder.policy?.blocked('douyin',m.ownerId)&&(!sameBroadcast||!this.continuesBroadcast(target))){
          if(active)await this.finish(target,'已切换到限制录制的直播间');
          if(current())target.state='当前连麦房间受录制规则限制，继续监控';
          return;
        }
        target.streaming=true;
        this.recorder.prepareTargetDisk?.(target);
        if(kind==='self'){
          const next=radioShareDetails(result.radioShare,target.uid,m.roomId).radioShare ??
            (target.ownWebRid===m.webRid?radioShareDetails(target.radioShare,target.uid,m.roomId).radioShare:undefined);
          if(target.radioShare?.roomId!==next?.roomId||target.ownWebRid!==m.webRid||target.name!==m.name){
            target.radioShare=next;target.ownWebRid=m.webRid;target.name=m.name;this.save();
          }
        }
        if(!target.active||target.active.webRid!==m.webRid||target.active.roomId!==m.roomId){
          const previous=target.active;
          // Start the verified destination before waiting for the old file to close.
          const destination=kind==='self'&&target.radioShare?{...m,...radioShareDetails(target.radioShare,m.ownerId,m.roomId)}:m;
          if(previous?.webRid===m.webRid){await this.finish(target,'直播场次变化');if(!current())return;await this.recorder.acquireFollow(target.uid,destination,current);}
          else {await this.recorder.acquireFollow(target.uid,destination,current);if(previous){await this.finish(target,'切换直播间');if(!current()){await this.recorder.releaseFollow(target.uid,m.webRid);return;}}}
          if(!current()){await this.recorder.releaseFollow(target.uid,m.webRid);return;}
          const id=randomUUID();target.active={id,webRid:m.webRid,roomId:m.roomId,host:m.name,kind,since:this.now()};
          this.store.run('INSERT INTO douyin_follow_intervals(id,uid,name,web_rid,room_id,host,discovered,kind) VALUES(?,?,?,?,?,?,?,?)',id,target.uid,target.name,m.webRid,m.roomId,m.name,this.now(),kind);
        }
        target.lastVerified=this.now();target.exitCount=0;target.exitSince=null;
        this.attachMaterial(target);
        if (!m.stream && !this.recorder.entries.get(m.webRid)?.recording) {
          target.state=kind==='self'?'本人开播，等待可录制画面':'已确认连麦，等待可录制画面';
        } else {
          target.state=kind==='self'?'本人直播中':'连麦跟录中';
        }
        target.nextAt=this.now()+this.pollMs;
      }else if(result.state==='offline-observation'||result.state==='self-live'||ownBroadcastEnded||guestLeft){
        target.exitCount=(target.exitCount||0)+1;target.exitSince??=this.now();
        const monitoring=result.state==='self-live'?'本人开播，等待可录制画面':'监控中，等待开播或连麦';
        target.state=monitoring;
        if(active){
          target.state='疑似结束，等待再次确认';
          target.nextAt=this.now()+this.pollMs;
          if(target.exitCount>=2&&this.now()-target.exitSince>=this.exitMs){
            await this.finish(target,result.state==='self-live'?'转为本人开播':active.kind==='self'?'确认直播结束':'确认退出连麦');
            if(current())target.state=monitoring;
          }
        }
      }else{
        target.exitCount=0;target.exitSince=null;
        target.state=ownOffline&&!active?'待确认：本人直播间未开播，连麦状态暂无法确认':
          '待确认：'+String(result.reason||'状态暂时不可用').slice(0,100);
      }
    }catch{
      if(!current())return;target.streaming=false;target.exitCount=0;target.exitSince=null;target.failures=Math.min(4,target.failures+1);target.nextAt=this.now()+Math.min(120000,this.pollMs*2**target.failures);target.state='待确认：查询失败，稍后重试';
    }finally{
      if(target.abort===controller)target.abort=null;
      if(current()&&target.active){
        if(target.active.kind==='guest'&&this.now()-target.active.since>=this.maxFollowMs){await this.finish(target,'达到单次跟录4小时上限');target.enabled=false;target.state='已达单次时长上限，请重新开启';this.save();}
        else if(this.now()-(target.lastVerified??target.active.since)>=this.lostMs){await this.finish(target,'状态失联保护');target.state='状态失联，已停止录像，继续监控';}
      }
    }
  }
  poll(force=false){
    if(this.closed||this.paused||!this.started)return Promise.resolve();if(this.polling)return this.polling;
    this.polling=(async()=>{
      if(this.recorder.policy?.hasRules('douyin')){
        for(const target of this.targets.values())if(!this.continuesBroadcast(target))await this.removeRestricted(target);
      }
      const targets=[...this.targets.values()].filter(target=>target.enabled&&(force||this.now()>=target.nextAt));let cursor=0;
      const work=async()=>{while(cursor<targets.length&&!this.closed&&!this.paused)await this.check(targets[cursor++]);};await Promise.all([work(),work()]);
    })().finally(()=>this.polling=null);return this.polling;
  }
  async pauseRoom(webRid){for(const target of this.targets.values())if(target.active?.webRid===webRid)await this.enable(target.uid,false);}
  async pause(){this.paused=true;clearTimeout(this.timer);this.timer=null;for(const target of this.targets.values())target.abort?.abort();await this.polling;}
  resume(){if(this.closed)return;this.paused=false;for(const target of this.targets.values())target.nextAt=0;this.schedule();}
  async close(){if(this.closed)return;this.closed=true;await this.pause();for(const target of this.targets.values())await this.finish(target,'应用退出');this.recorder.followCaptured=null;}
}
