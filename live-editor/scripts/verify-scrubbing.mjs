import fs from 'node:fs/promises';
import path from 'node:path';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {pathToFileURL} from 'node:url';

// Run only in a newly extracted QA package, before the desktop opens it.
// Populate the real store and exercise the real WebView2 /preview route.
export async function seedScrubFixture({app, data, ffmpeg, output}) {
  const { Store } = await import(pathToFileURL(path.join(app,'server/store.js')));
  const { Ingestor } = await import(pathToFileURL(path.join(app,'server/ingest.js')));
  await fs.mkdir(data,{recursive:true});
  assert.deepEqual(await fs.readdir(data), [], 'scrub QA requires a fresh empty profile');
  const file=path.join(output,'scrub-test.flv');
  await promisify(execFile)(ffmpeg,['-v','error','-f','lavfi','-i','testsrc2=size=640x360:rate=25:duration=10',
    '-c:v','libx264','-preset','ultrafast','-g','50','-bf','2','-pix_fmt','yuv420p','-an','-n',file],{windowsHide:true});
  const store=new Store(data);
  try{
    const session=store.createSession({title:'拖动验收素材',status:'finished'});
    store.addSource(session.id,file,0,session.created,true);
    const ingest=new Ingestor(store);
    for(let i=0;i<10;i++)await ingest.tick();
    assert.ok(store.session(session.id).duration>9);
  }finally{store.close();}
}

export async function verifyScrubbing(page, output) {
  await page.locator('.session-select').filter({hasText:'拖动验收素材'}).first().click();
  const slider=page.locator('.timeline-scrubber[aria-disabled="false"]');
  await slider.waitFor({timeout:10000});
  await slider.scrollIntoViewIfNeeded();
  const b=await slider.boundingBox();
  const move=f=>page.mouse.move(b.x+f*b.width,b.y+b.height/2);
  const fingerprints=[];
  await move(.1);
  await page.mouse.down();
  try{
    for(const position of [.1,.49,.84]){
      await move(position);
      // Read pixels instead of treating a moving slider or a successful GET as a picture.
      const result=await page.waitForFunction(previous=>{
        const canvas=document.querySelector('canvas.preview-scrub-frame');
        if(!canvas?.offsetWidth||canvas.width<32)return false;
        const thumb=document.createElement('canvas');
        thumb.width=16;thumb.height=10;
        const context=thumb.getContext('2d');
        context.drawImage(canvas,0,0,16,10);
        let hash=0;
        for(const n of context.getImageData(0,0,16,10).data)hash=(hash*31+n)|0;
        return !previous.includes(hash)&&{hash};
      },fingerprints,{timeout:5000});
      fingerprints.push((await result.jsonValue()).hash);
      await result.dispose();
    }
    await page.screenshot({path:path.join(output,'drag-before-release.png')});
  }finally{await page.mouse.up();}
  await page.locator('canvas.preview-scrub-frame').waitFor({state:'hidden',timeout:10000});
  await page.waitForFunction(()=>document.querySelector('.video-stage video')?.readyState>=2,null,{timeout:10000});
  assert.ok(Number(await slider.getAttribute('aria-valuenow'))>8);
  assert.ok(await page.locator('.video-stage video').evaluate(v=>v.paused));
  return fingerprints.length;
}
