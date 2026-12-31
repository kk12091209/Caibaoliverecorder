import { savedWorkbenchTheme } from '../shared/workbench-theme.js';
import {exportJobListColumns,exportJobListIndex,jobSummaries} from './export-job-summary.js';
import { directories } from './directories.js';
import { chatRate } from './chat-rules.js';
import { savedAppearance } from './gift-appearance.js';
import { savedGiftStyle } from '../shared/gifts.js';
import { savedDanmakuStyle } from '../shared/danmaku-style.js';
import { savedRecordingStyle } from '../shared/recording-style.js';
import { savedHighlightStyle } from '../shared/highlight-style.js';
import { savedTimestampStyle, savedTimestampPosition } from '../shared/timestamp-style.js';

export function workbenchSettings(store,media,closeAction,previewTimestamp){return {
  previewHeight:store.setting('preview-height')??null,customNickname:store.setting('custom-nickname')||'',
  workbenchTheme:savedWorkbenchTheme(store),paths:directories(store),closeAction:closeAction(),previewTimestamp:previewTimestamp(),
  previewTimestampStyle:savedTimestampStyle(store),previewTimestampPosition:savedTimestampPosition(store),
  recordingStyle:savedRecordingStyle(store),giftStyle:savedGiftStyle(store),giftAppearance:savedAppearance(store),danmakuPerSecond:chatRate(store),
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
    const roomNames = recorder.roomNames;
    const names = JSON.stringify([...(roomNames ?? [])]);
    if (previous && previous.changes === changes && previous.external === external && previous.names === names) {
      return previous.value;
    }
    if (!deferred || deferred.version !== store.deferredCleanupVersion || deferred.external !== external) {
      deferred = {version:store.deferredCleanupVersion,external,value:deferredCleanupSummary(store)};
    }
    const value = {
      sessions:recorder.materialOrigins(store.sessions(),roomNames),
      jobs:jobSummaries(store,store.all(`WITH visible AS (
        SELECT ${exportJobListColumns},summary.details FROM jobs INDEXED BY ${exportJobListIndex}
        LEFT JOIN sessions ON sessions.id=jobs.session
        LEFT JOIN export_job_summaries summary ON summary.job=jobs.id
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

export function workbenchSnapshot({store,recorder,media,diagnostics,updates,preparation,deletingSessions,root,settingsSnapshot,cleanupBusyReason,
  credentialWarnings,library=workbenchLibrary(store,recorder),summary=false}) {
  const following = recorder.douyin.describeFollowing?.(!summary) ?? [];
  const anchors = recorder.anchorsFor(following);
  const materials = library();
  // Include transient stage progress without rewriting job snapshots or
  // mutating the cached library on every encoder frame.
  const jobs=media?.exportOperations?.size?materials.jobs.map(job=>{
    const op=media.exportOperations.get(job.id);
    if(job.status!=='running'||!op?.renderPhase||op.route==='regular-v1')return job;
    return {...job,phase:op.renderPhase,...(op.renderPhase==='纯净版编码'&&Number.isFinite(op.cleanPercent)?
      {cleanPercent:op.cleanPercent}:{})};
  }):materials.jobs;
  return {
    credentialWarnings, recovery:{...store.recovery,isolatedRecords:store.recoveryCount},
    diagnostics:{error:diagnostics.lastError}, updates:updates.snapshot(), ...materials,jobs,
    deferredCleanup:{...materials.deferredCleanup,busyReason:materials.deferredCleanup.count ? cleanupBusyReason() : ''},
    materialListVersion:store.materialListVersion, rooms:recorder.rooms,
    anchors:summary ? anchors.map(({history,...anchor}) => anchor) : anchors,
    ...(summary ? {} : {following}), recorder:recorder.statusSnapshot(), preparation:preparation.snapshot(),
    deletions:deletingSessions.snapshot(), dataPath:root, ...settingsSnapshot(),
  };
}
