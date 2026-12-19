import test from 'node:test';
import assert from 'node:assert/strict';
import { formatVideoTime, formatFrameTime, frameTimePosition, formatClipDuration, latestPreviewPosition } from '../src/video-time.js';
import { previewFrameAt, stepPreviewPosition } from '../shared/preview-position.js';

test('逐帧累加的浮点误差不影响整秒显示', () => {
  for (const fps of [30, 24]) {
    let position = 0;
    for (let frame = 0; frame < fps; frame++) position += 1 / fps;
    assert.ok(position < 1 && position > .999999);
    assert.equal(formatVideoTime(position), '00:00:01');
  }
});

test('时间显示四舍五入到秒，片段时长依据精确起止点', () => {
  assert.equal(formatVideoTime(.4), '00:00:00');
  assert.equal(formatVideoTime(.5), '00:00:01');
  assert.equal(formatVideoTime(7.4), '00:00:07');
  assert.equal(formatVideoTime(12.6), '00:00:13');
  assert.equal(formatClipDuration(12.6-7.4), '00:00:05');
  assert.equal(formatVideoTime(59.5), '00:01:00');
  assert.equal(formatVideoTime(3599.5), '01:00:00');
  assert.equal(formatVideoTime(360000.4), '100:00:00');
  for (const value of [-1, undefined, NaN, Infinity, 'invalid']) assert.equal(formatVideoTime(value), '00:00:00');
});

test('断流前精确终点只回退预览一帧，连续边界照常显示下一段',()=>{
  const first={start:0,duration:60,metadata:{fps:25}},next={start:120,duration:60};
  assert.deepEqual(previewFrameAt([first,next],60),{source:first,time:59.96});
  const continuous={...next,start:60};
  assert.deepEqual(previewFrameAt([first,continuous],60),{source:continuous,time:60});
  assert.equal(previewFrameAt([first,next],30).time,30);
  assert.deepEqual(previewFrameAt([first,next],90),{source:undefined,time:90});
  assert.equal(previewFrameAt([{start:0,duration:.01}],.01).time,0);
  assert.equal(previewFrameAt([first,next],180).time,180-1/30);
});

test('步进跨越混合帧率连接点时用上一段的最后一帧',()=>{
  const a={id:'a',start:0,duration:10,metadata:{fps:25}},b={id:'b',start:10,duration:1.6,metadata:{fps:60}};
  assert.equal(stepPreviewPosition([a,b],10,-1/60),9.96);
  assert.equal(previewFrameAt([a,b],10.033333).source,b);
  assert.equal(previewFrameAt([a,b],11.6).time,11.6-1/60);
});


test('剪辑时间码在非整数帧率与高帧率下仍区分相邻帧并可往返',()=>{
  for(const rate of [24,25,30000/1001,60000/1001,120,240]){
    const labels=new Set();
    for(let frame=0;frame<rate*3;frame++){
      const time=3600+frame/rate,label=formatFrameTime(time,rate);
      assert.ok(!labels.has(label),`${rate} fps repeats ${label}`);labels.add(label);
      const [h,m,s,f]=label.split(':').map(Number);
      assert.ok(Math.abs(frameTimePosition(h*3600+m*60+s,f,rate)-time)<=.5/rate+1e-8,label);
    }
  }
  assert.ok(Number.isNaN(frameTimePosition(12,25,25)));
});

test('选段时长只显示到秒，区分零和不足一秒',()=>{
  assert.equal(formatClipDuration(0),'00:00:00');
  assert.equal(formatClipDuration(1/60),'< 00:00:01');
  assert.equal(formatClipDuration(.999),'< 00:00:01');
  assert.equal(formatClipDuration(1),'00:00:01');
  assert.equal(formatClipDuration(1.4-.4),'00:00:01');
  assert.equal(formatClipDuration(61.6),'00:01:02');
});

test('回到最新使用最后已索引的来源，保留一帧内的解码余量',()=>{
  const sources=[{start:15,duration:4.1,metadata:{fps:25}},{start:0,duration:5},{start:21,duration:0}];
  assert.ok(Math.abs(latestPreviewPosition(sources,25)-19.06)<1e-8);
  assert.ok(Math.abs(latestPreviewPosition(sources,18)-17.96)<1e-8);
  assert.equal(latestPreviewPosition([],25),null);
});
