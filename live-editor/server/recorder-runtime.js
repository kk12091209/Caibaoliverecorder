import packageInfo from '../package.json' with {type:'json'};

export const desktopEngine = packageInfo.recorderRuntime?.engine;
if (desktopEngine!=='caibo') throw Error('独立录制组件信息无效。');

// This fixed name identifies an already-running writer during migration.
// Never take a process name or an executable path from editable metadata.
export const recorderHost = 'BililiveRecorder.Cli';
export function recorderExecutable(platform = process.platform) {
  return recorderHost + (platform === 'win32' ? '.exe' : '');
}
