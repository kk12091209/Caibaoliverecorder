import { GiB, measuredLoad, minimumLiveMemory, smallLiveDevice, within } from './live-system-resources.js';

// live_auto=1 is temporary during capture. Value 2 is a one-time handoff
// of that exact job to the existing idle queue. It never creates an export.
// Keep manual targets, selection edits and publication-only jobs separate.
export class LiveIdleCompletion {
  constructor(owner){
    this.owner=owner;
    this.requested=new Set();
    owner.store.db.exec('CREATE INDEX IF NOT EXISTS preparation_handoff_ids ON preparation_jobs(session) WHERE live_auto=2');
  }
  remember(sessions,enabled){
    this.requested=new Set(enabled?sessions.filter(s=>s.status==='recording'||this.requested.has(s.id)).map(s=>s.id):[]);
  }
  accepts(id){
    const {enabled,liveEnabled,liveFullWhenEmpty,media}=this.owner;
    return enabled&&liveEnabled&&liveFullWhenEmpty&&!media.hasPublicationTarget?.(id);
  }
  retain(row){
    const {store,reconciliation}=this.owner,id=row.session;
    if(!this.accepts(id)||row.scope!=='full'||['ready','exported'].includes(row.status))return false;
    const source=store.session(id);
    if(!source||source.error||!['finishing','finished'].includes(source.status))return false;
    if(row.live_auto===2){
      const revision=store.get('SELECT revision FROM edits WHERE session=?',id)?.revision??0;
      if(revision===row.selection_revision)return true;
      if(store.edit(id).ranges.some(range=>range.selected!==false))return false;
      store.run('UPDATE preparation_jobs SET selection_revision=? WHERE session=? AND live_auto=2',revision,id);
      return true;
    }
    // Don't scan old recordings on upgrade or promote a paused, failed or
    // manually selected job. Saved selections survive even a crash between
    // the edit transaction and the notification to the scheduler.
    if(!this.requested.has(id)||row.paused||row.status==='error'||row.reason==='live-error')return false;
    const edit=store.edit(id);
    if(edit.ranges.some(range=>range.selected!==false))return false;
    // Preserve the generation, the known prefix and disk/capacity backoff.
    // Only a growing-file watermark becomes obsolete at finalization.
    store.run(`UPDATE preparation_jobs SET live_auto=2,selection_revision=?,
      next_retry=CASE WHEN live_next_source_seconds IS NOT NULL THEN 0 ELSE next_retry END,
      live_next_source_seconds=NULL,total_seconds=MAX(total_seconds,?)
      WHERE session=? AND live_auto=1`,edit.revision,source.duration,id);
    reconciliation.mark(id);
    return true;
  }
  busy(id){
    const {media}=this.owner;
    return !this.accepts(id)||media.isRecording?.()||media.hasForegroundWork?.({includeInteractive:true});
  }
  async hold(id,active=false){
    if(this.busy(id))return 'foreground';
    const owner=this.owner;
    let r;
    try{r=await owner.livePolicy.resources();}catch{return 'resources-unavailable';}
    if(!r?.supported||!within(owner.now()-r.sampledAt,15000)||!measuredLoad(r)||smallLiveDevice(r))
      return 'resources-unavailable';
    if(r.acPower!==true||r.lowPowerMode!==false)return 'power-saving';
    if(r.source==='macos-native'&&!['nominal','fair'].includes(r.thermal))return 'thermal-pressure';
    if(!(r.availableMemoryBytes>=Math.max(3*GiB,minimumLiveMemory(r.totalMemoryBytes,r.source==='windows-native'))))
      return 'memory-pressure';
    if(r.cpuUsage>(active ? .88 : .4))return 'cpu-busy';
    if(this.busy(id))return 'foreground';
    return '';
  }
}
