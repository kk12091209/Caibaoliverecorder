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

const cleanupReasons = {
  offline:'等待原盘接回原位置', readonly:'原盘只读，等待恢复可写',
  busy:'文件正在使用，等待解除占用', unavailable:'文件暂时不可访问',
  unverified:'等待核实原盘身份', invalid:'原清理记录无法核实，文件已保留',
};

function deferredCleanupSummary(store) {
  const groups = new Map();
  let count = 0;
  // Read one representative receipt per group, even for a long recording with many chunks.
  const rows = store.all(`WITH reasons AS (
    SELECT session,reason,COUNT(*) AS count,MIN(path) AS sample FROM deferred_cleanup GROUP BY session,reason
  ) SELECT r.session,r.reason,r.count,
      CASE WHEN json_valid(d.receipt) THEN json_extract(d.receipt,'$.title') END AS title,
      CASE WHEN json_valid(d.receipt) THEN json_extract(d.receipt,'$.created') END AS created
    FROM reasons r JOIN deferred_cleanup d ON d.session=r.session AND d.path=r.sample
    ORDER BY r.session,r.reason`);
  for (const row of rows) {
    let group = groups.get(row.session);
    if (!group) {
      group = {session:row.session,title:typeof row.title==='string' && row.title || '已删除素材',
        created:typeof row.created==='string' ? row.created : '',count:0,reason:''};
      groups.set(row.session,group);
    }
    group.count += row.count;
    count += row.count;
    const reason = cleanupReasons[row.reason] || cleanupReasons.unverified;
    group.reason += (group.reason ? '；' : '') + reason + '（' + row.count + '）';
  }
  return {count,groups:[...groups.values()]};
}

// These sections depend on persisted rows and the core's room-name fallback.
// Monitor local commits and commits made by other SQLite connections.
export function workbenchLibrary(store, recorder) {
  let previous, deferred;
  return () => {
    const {changes, external} = store.get('SELECT total_changes() AS changes, data_version AS external FROM pragma_data_version');
    const names = JSON.stringify(recorder.bilibili.rooms.map(room => [room.roomId,room.name]));
    if (previous && previous.changes === changes && previous.external === external && previous.names === names) {
      return previous.value;
    }
    if (!deferred || deferred.version !== store.deferredCleanupVersion || deferred.external !== external) {
      deferred = {version:store.deferredCleanupVersion,external,value:deferredCleanupSummary(store)};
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
      pendingCleanup:store.pendingCleanup(), retainedCleanup:store.retainedCleanup(),deferredCleanup:deferred.value,
    };
    previous = {changes,external,names,value};
    return value;
  };
}

export function workbenchSnapshot({store,recorder,diagnostics,updates,preparation,deletingSessions,root,settingsSnapshot,cleanupBusyReason,
  credentialWarnings,library=workbenchLibrary(store,recorder),summary=false}) {
  const following = recorder.douyin.following.describeTargets(!summary);
  const anchors = recorder.anchorsFor(following);
  const materials = library();
  return {
    credentialWarnings, recovery:{...store.recovery,isolatedRecords:store.recoveryCount},
    diagnostics:{error:diagnostics.lastError}, updates:updates.snapshot(), ...materials,
    deferredCleanup:{...materials.deferredCleanup,busyReason:materials.deferredCleanup.count ? cleanupBusyReason() : ''},
    materialListVersion:store.materialListVersion, rooms:recorder.rooms,
    anchors:summary ? anchors.map(({history,...anchor}) => anchor) : anchors,
    ...(summary ? {} : {following}), recorder:recorder.statusSnapshot(), preparation:preparation.snapshot(),
    deletions:deletingSessions.snapshot(), dataPath:root, ...settingsSnapshot(),
  };
}

export function jobSummaries(store,rows){return rows.map(job=>{const {data,seq,...entry}=job,details=store.jobDetails(job);return {...entry,...(details.autoPost?{autoPostExport:true}:{}),scope:details.scope||'clips',clipIndex:details.clipIndex,clipCount:details.clipCount,danmaku_file:exportedJobFile(job,'danmaku')||'',canRetrySave:details.canRetrySave===true,canRetryExport:['failed','interrupted','save_failed'].includes(job.status)&&!details.recoveryInvalid,hasProcessingRecovery:!!details.processingRecovery,savedExportSteps:details.processingRecovery?.completedSteps||0,hasRetainedFiles:!!(details.processingRecovery||details.pendingPublication),automaticRetries:details.automaticRetries||0,resumedExportSteps:details.resumedExportSteps||0,exportDirectory:details.outputRoot||''};});}
