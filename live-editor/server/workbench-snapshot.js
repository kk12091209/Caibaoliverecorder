import { savedWorkbenchTheme } from '../shared/workbench-theme.js';
import { exportedJobFile } from './output-names.js';
import { directories } from './directories.js';
import { chatRate } from './chat-rules.js';
import { savedGiftStyle } from '../shared/gifts.js';
import { savedDanmakuStyle } from '../shared/danmaku-style.js';
import { savedRecordingStyle } from '../shared/recording-style.js';
import { savedHighlightStyle } from '../shared/highlight-style.js';
import { savedTimestampStyle, savedTimestampPosition } from '../shared/timestamp-style.js';

export function workbenchSettings(store,media,closeAction,previewTimestamp){return {
  workbenchTheme:savedWorkbenchTheme(store),paths:directories(store),closeAction:closeAction(),previewTimestamp:previewTimestamp(),
  previewTimestampStyle:savedTimestampStyle(store),previewTimestampPosition:savedTimestampPosition(store),
  recordingStyle:savedRecordingStyle(store),giftStyle:savedGiftStyle(store),danmakuPerSecond:chatRate(store),
  danmakuStyle:savedDanmakuStyle(store),highlightStyle:savedHighlightStyle(store),danmakuFont:media.fonts.snapshot()
};}

// These sections depend on persisted rows and the core's room-name fallback.
// Monitor local commits and commits made by other SQLite connections.
export function workbenchLibrary(store, recorder) {
  let previous;
  return () => {
    const {changes, external} = store.get('SELECT total_changes() AS changes, data_version AS external FROM pragma_data_version');
    const names = JSON.stringify(recorder.bilibili.rooms.map(room => [room.roomId,room.name]));
    if (previous && previous.changes === changes && previous.external === external && previous.names === names) {
      return previous.value;
    }
    const value = {
      sessions:recorder.materialOrigins(store.sessions()),
      jobs:jobSummaries(store,store.all(`WITH visible AS (
        SELECT jobs.*,jobs.rowid AS seq FROM jobs LEFT JOIN sessions ON sessions.id=jobs.session
        WHERE jobs.session IS NULL OR sessions.deleted_at=''
      ), history AS (
        SELECT * FROM visible WHERE status IN ('done','cancelled','canceled') ORDER BY created DESC,seq ASC LIMIT 100
      ) SELECT * FROM visible WHERE status NOT IN ('done','cancelled','canceled') UNION ALL SELECT * FROM history
        ORDER BY created DESC,seq ASC`)),
      pendingCleanup:store.pendingCleanup(), retainedCleanup:store.retainedCleanup(),
    };
    previous = {changes,external,names,value};
    return value;
  };
}

export function workbenchSnapshot({store,recorder,diagnostics,updates,preparation,deletingSessions,root,settingsSnapshot,
  credentialWarnings,library=workbenchLibrary(store,recorder),summary=false}) {
  const following = recorder.douyin.following.describeTargets(!summary);
  const anchors = recorder.anchorsFor(following);
  return {
    credentialWarnings, recovery:{...store.recovery,isolatedRecords:store.recoveryCount},
    diagnostics:{error:diagnostics.lastError}, updates:updates.snapshot(), ...library(),
    materialListVersion:store.materialListVersion, rooms:recorder.rooms,
    anchors:summary ? anchors.map(({history,...anchor}) => anchor) : anchors,
    ...(summary ? {} : {following}), recorder:recorder.statusSnapshot(), preparation:preparation.snapshot(),
    deletions:deletingSessions.snapshot(), dataPath:root, ...settingsSnapshot(),
  };
}

export function jobSummaries(store,rows){return rows.map(job=>{const {data,seq,...entry}=job,details=store.jobDetails(job);return {...entry,...(details.autoPost?{autoPostExport:true}:{}),scope:details.scope||'clips',clipIndex:details.clipIndex,clipCount:details.clipCount,danmaku_file:exportedJobFile(job,'danmaku')||'',canRetrySave:details.canRetrySave===true,canRetryExport:['failed','interrupted','save_failed'].includes(job.status)&&!details.recoveryInvalid,hasProcessingRecovery:!!details.processingRecovery,savedExportSteps:details.processingRecovery?.completedSteps||0,hasRetainedFiles:!!(details.processingRecovery||details.pendingPublication),automaticRetries:details.automaticRetries||0,resumedExportSteps:details.resumedExportSteps||0,exportDirectory:details.outputRoot||''};});}
