import {giftIconKey} from './official-gifts.js';

// A row is both a durable download job and a pin on the URL-addressed PNG.
// due=NULL means complete. The temporary catalog cache is evicted separately.
const retryDelays=[30000,120000,600000,3600000,21600000,86400000];
const migration='gift-icon-backfill-v1';
export class GiftIconArchive{
  constructor(icons){
    this.icons=icons;
    this.store=icons.store;
    this.wake(1000);
  }
  close(){
    this.closed=true;
    clearTimeout(this.timer);
    clearTimeout(this.migrationTimer);
  }
  enqueue(icon,lookupId=''){
    if(!icon&&!lookupId)return;
    const key=icon?giftIconKey(icon):`bilibili:${lookupId}`;
    const {changes}=this.store.run('INSERT OR IGNORE INTO gift_icon_jobs(key,icon,lookup_id,due) VALUES(?,?,?,0)',key,icon,lookupId);
    if(changes)this.wake(50);
  }
  wake(delay){
    if(this.closed||this.running||this.timer&&this.next<=Date.now()+delay)return;
    clearTimeout(this.timer);
    this.next=Date.now()+delay;
    this.timer=setTimeout(()=>{this.timer=null;void this.run();},delay);
    this.timer.unref();
  }
  async run(){
    if(this.running||this.closed)return;
    this.running=true;
    let delay=30000;
    try{
      const job=this.store.get('SELECT * FROM gift_icon_jobs WHERE due IS NOT NULL ORDER BY due,key LIMIT 1');
      if(!job){delay=null;return;}
      if(job.due>Date.now()){delay=Math.min(job.due-Date.now(),86400000);return;}
      if(this.icons.pending.size){delay=500;return;}
      delay=250;
      if(job.lookup_id){
        const gift={platform:'bilibili',type:'gift',giftId:job.lookup_id};
        if(!this.icons.resolve(gift))await this.icons.refresh(true);
        if(this.closed)return;
        const url=this.icons.resolve(gift);
        if(url){
          this.store.transaction(()=>{
            this.enqueue(url);
            this.store.run(`UPDATE gift_sources SET icon=?,key=? WHERE platform='bilibili'
              AND type='gift' AND gift_id=? AND icon=''`,url,giftIconKey(url),job.lookup_id);
            this.store.run('DELETE FROM gift_icon_jobs WHERE key=?',job.key);
          });
          return;
        }
      }else{
        const png=await this.icons.get(job.key);
        if(this.closed)return;
        if(png){
          this.store.run('UPDATE gift_icon_jobs SET due=NULL WHERE key=?',job.key);
          return;
        }
      }
      const retry=retryDelays[Math.min(job.attempts,retryDelays.length-1)];
      this.store.run('UPDATE gift_icon_jobs SET due=?,attempts=attempts+1 WHERE key=?',Date.now()+retry,job.key);
    }catch{
      // A busy/full disk must not take down the recorder or spin the queue.
      delay=30000;
    }finally{
      this.running=false;
      if(delay!==null)this.wake(delay);
    }
  }
  // Upgrade pre-archive libraries a few rows at a time. Never rewrite an
  // event, open a media file or parse a user's original XML again.
  backfill(){
    if(this.closed)return;
    try{
      const cursor=this.store.setting(migration)??0;
      if(cursor==='done')return;
      const batch=this.store.all(`SELECT rowid,platform,type,gift_id AS giftId,name,icon
        FROM gift_events WHERE rowid>? ORDER BY rowid LIMIT 64`,cursor);
      this.store.transaction(()=>{
        for(const g of batch)if(g.type!=='sc')this.icons.observe(g,true);
        this.store.setting(migration,batch.length<64?'done':batch.at(-1).rowid);
      });
      if(batch.length===64)this.migrationTimer=setTimeout(()=>this.backfill(),100).unref();
    }catch{/* Resume from the last committed batch next launch. */}
  }
}
