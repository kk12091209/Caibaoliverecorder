import {readFileSync, readdirSync} from 'node:fs';
import {join} from 'node:path';
import {pathToFileURL} from 'node:url';

// A publish to an existing output directory can leave DLLs that aren't in .deps.json.
export function verifyDesktopCore(directory, rid) {
  const deps=JSON.parse(readFileSync(join(directory,'BililiveRecorder.Cli.deps.json'),'utf8'));
  if(!deps.runtimeTarget.name.endsWith('/'+rid))throw new Error('录制核心目标平台不匹配');
  const files=new Set(readdirSync(directory));
  for(const file of ['BililiveRecorder.Cli'+(rid==='win-x64'?'.exe':''),'BililiveRecorder.Cli.runtimeconfig.json',
    'BililiveRecorder.Cli.dll','BililiveRecorder.Core.dll','BililiveRecorder.Flv.dll']){
    if(!files.has(file))throw new Error('录制核心缺少 '+file);
  }
  const retired=readFileSync(new URL('../installer/retired-recorder-dlls.txt',import.meta.url),'utf8').trim().split(/\r?\n/);
  const leftover=retired.find(file=>files.has(file));
  if(leftover)throw new Error('请使用空目录重新发布，检测到旧版组件 '+leftover);
  const legacy=/^(?:BililiveRecorder\.(?:Web|ToolBox)|GraphQL|Swashbuckle|Microsoft\.OpenApi|AngleSharp|NUglify|Spectre\.Console)(?:[.-]|$)/i;
  const names=[...Object.keys(deps.libraries).map(key=>key.split('/')[0]),...files];
  const unexpected=names.find(name=>legacy.test(name));
  if(unexpected)throw new Error('桌面核心混入独立 CLI 组件，请使用空目录重新发布。'+unexpected);
}

if(process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href){
  verifyDesktopCore(process.argv[2],process.argv[3]);
}
