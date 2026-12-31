import {cacheMissLabel} from '../shared/ui-copy.js';
import {exportedJobFile} from './output-names.js';

export const exportJobListColumns = 'jobs.id,jobs.session,jobs.created,jobs.status,jobs.progress,jobs.file,jobs.error,jobs.mode,jobs.rowid AS seq';
export const exportJobListIndex = 'export_job_list_fields';

// Keep the list payload in a separate table. Even a valid legacy job can
// contain megabytes of media events. Materialize its small view once when the
// job changes or when opening a database written by an older version.
function detailsFrom(id, data) {
  return `SELECT CASE
    WHEN json_type(document)<>'object' OR document IS NULL THEN NULL
    WHEN json_type(document,'$.id') IS NOT NULL
      AND (json_type(document,'$.id')<>'text' OR json_extract(document,'$.id')<>${id}) THEN NULL
    ELSE json_object(
      'scope', document -> '$.scope',
      'clipIndex', document -> '$.clipIndex',
      'clipCount', document -> '$.clipCount',
      'output', json_object('danmakuFile', document -> '$.output.danmakuFile'),
      'autoPost', document -> '$.autoPost' NOT IN ('false','0','""','null'),
      'canRetrySave', document -> '$.canRetrySave' = 'true',
      'recoveryInvalid', document -> '$.recoveryInvalid' NOT IN ('false','0','""','null'),
      'hasProcessingRecovery', document -> '$.processingRecovery' NOT IN ('false','0','""','null'),
      'savedExportSteps', document -> '$.processingRecovery.completedSteps',
      'hasPendingPublication', document -> '$.pendingPublication' NOT IN ('false','0','""','null'),
      'automaticRetries', document -> '$.automaticRetries',
      'resumedExportSteps', document -> '$.resumedExportSteps',
      'timing', CASE WHEN json_type(document,'$.performance.elapsedMs') IN ('integer','real')
        THEN json_array(json_extract(document,'$.performance.elapsedMs'),
          json_extract(document,'$.performance.cacheRatio'),json_extract(document,'$.cleanStreamCopy'),
          CASE WHEN json_extract(document,'$.performance.patchCount')>0 THEN json_extract(document,'$.renderedVideoSeconds') END,
          json_extract(document,'$.performance.assistedSeconds'),
          CASE json_extract(document,'$.performance.clean') WHEN '直接封装' THEN 'copy' WHEN '重编码' THEN 'encode'
            WHEN '局部重编码' THEN 'partial' WHEN '无' THEN 'none' END,
          CASE json_extract(document,'$.performance.audio') WHEN '直接复用' THEN 'copy'
            WHEN '处理音轨' THEN 'encode' WHEN '无' THEN 'none' END,
          json_extract(document,'$.performance.cleanRenderedSeconds'),
          json_extract(document,'$.performance.durationSeconds'),
          substr(json_extract(document,'$.performance.speedClass'),1,96),
          CASE
            WHEN json_extract(document,'$.performance.cleanWindowMiss')=1 THEN '局部拼接校验未通过'
            WHEN json_extract(document,'$.streamCopyFallback')=1 THEN '原片复制未通过校验'
            WHEN json_extract(document,'$.performance.cleanReason') LIKE '%像素宽高比%' THEN '需要调整像素宽高比'
            WHEN json_extract(document,'$.performance.cleanReason') LIKE '%编码头%' THEN '编码参数发生变化'
            WHEN json_extract(document,'$.performance.cleanReason') LIKE '%连麦标注%' THEN '需要绘制连麦标注'
            WHEN json_extract(document,'$.performance.cleanReason') LIKE '%摄像头%' THEN '需要调整摄像头布局'
            WHEN json_extract(document,'$.performance.cleanReason') LIKE '%关键帧%' THEN '首帧与关键帧未对齐'
          END,
          substr(json_extract(document,'$.performance.cacheMiss'),1,24)) END,
      'outputRoot', document -> '$.outputRoot'
    ) END FROM (
      WITH parsed AS MATERIALIZED (
        SELECT CASE
          WHEN ${data} IS NULL OR ${data}='' THEN jsonb('{}')
          WHEN json_valid(${data}) THEN jsonb(${data})
        END AS document
      ) SELECT document FROM parsed
    )`;
}

export function installExportJobSummaries(db) {
  // Upgrade the two projections, without walking the large historical job
  // payloads again. Old summaries remain valid and gain timing on their next write.
  const legacy=db.prepare(`SELECT 1 FROM sqlite_master WHERE type='trigger'
    AND name IN ('export_job_summary_insert','export_job_summary_update')
    AND instr(sql,'$.performance.cacheMiss')=0 LIMIT 1`).get();
  if(legacy)db.exec('DROP TRIGGER IF EXISTS export_job_summary_insert; DROP TRIGGER IF EXISTS export_job_summary_update;');
  // A covering index also avoids reading overflow pages of the large data
  // column just to reach small fields near the end of the original row.
  db.exec(`CREATE INDEX IF NOT EXISTS ${exportJobListIndex}
    ON jobs(session,status,created,id,progress,file,error,mode);
  CREATE TABLE IF NOT EXISTS export_job_summaries(
    job TEXT PRIMARY KEY REFERENCES jobs(id) ON DELETE CASCADE, details TEXT
  );
  CREATE TRIGGER IF NOT EXISTS export_job_summary_insert AFTER INSERT ON jobs BEGIN
    INSERT INTO export_job_summaries(job,details) VALUES(NEW.id,(${detailsFrom('NEW.id','NEW.data')}))
      ON CONFLICT(job) DO UPDATE SET details=excluded.details WHERE details IS NOT excluded.details;
  END;
  CREATE TRIGGER IF NOT EXISTS export_job_summary_update AFTER UPDATE OF data ON jobs BEGIN
    INSERT INTO export_job_summaries(job,details) VALUES(NEW.id,(${detailsFrom('NEW.id','NEW.data')}))
      ON CONFLICT(job) DO UPDATE SET details=excluded.details WHERE details IS NOT excluded.details;
  END;
  CREATE TRIGGER IF NOT EXISTS export_job_summary_delete AFTER DELETE ON jobs BEGIN
    DELETE FROM export_job_summaries WHERE job=OLD.id;
  END;
  INSERT INTO export_job_summaries(job,details)
    SELECT jobs.id, (${detailsFrom('jobs.id','jobs.data')}) FROM jobs
    WHERE NOT EXISTS (SELECT 1 FROM export_job_summaries WHERE job=jobs.id);`);
}

export function jobSummaries(store, rows) {
  return rows.map(({seq,details:summary,...job}) => {
    let data = summary;
    if (data === null || data === undefined) {
      // Rebuild a missing projection if an external connection removed it.
      // A null summary from a corrupt row uses existing store recovery.
      const saved = store.get(`INSERT INTO export_job_summaries(job,details)
        SELECT jobs.id, (${detailsFrom('jobs.id','jobs.data')}) FROM jobs WHERE jobs.id=?
        ON CONFLICT(job) DO UPDATE SET details=export_job_summaries.details RETURNING details`, job.id);
      data = saved?.details;
      if (data === null) {
        store.jobDetails(store.get('SELECT * FROM jobs WHERE id=?',job.id));
        data = store.get('SELECT details FROM export_job_summaries WHERE job=?',job.id)?.details;
        Object.assign(job,store.get('SELECT '+exportJobListColumns+' FROM jobs WHERE id=?',job.id));
        delete job.seq;
      }
    }
    const details = data ? JSON.parse(data) : {};
    const {scope,clipIndex,clipCount,canRetrySave,recoveryInvalid,hasProcessingRecovery,hasPendingPublication,timing}=details;
    const completed=job.status==='done'&&Array.isArray(timing)&&Number.isFinite(timing[0])&&timing[0]>=0;
    return {
      ...job,...(completed?{timing:{elapsedMs:timing[0],cacheRatio:Number.isFinite(timing[1])?timing[1]:null,cleanCopy:timing[2]===1,
        ...(timing[1]===0&&cacheMissLabel(timing[11])?{cacheMiss:timing[11]}:{}),
        ...(Number.isFinite(timing[3])&&timing[3]>0?{renderedSeconds:timing[3]}:{}),
        ...(['encode','partial','copy','none'].includes(timing[5])?{video:timing[5]}:{}),
        ...(['encode','copy','none'].includes(timing[6])?{audio:timing[6]}:{}),
        ...(timing[5]==='encode'&&timing[10]?{cleanCause:timing[10]}:{}),
        ...(timing[5]==='partial'&&Number.isFinite(timing[7])&&timing[7]>0?{cleanSeconds:timing[7]}:{}),
        ...(Number.isFinite(timing[4])&&timing[4]>0?{assistedSeconds:timing[4]}:{})}}:{}),
      ...(details.autoPost ? {autoPostExport:true} : {}), scope:scope||'clips', clipIndex:clipIndex??undefined,
      clipCount:clipCount??undefined, danmaku_file:exportedJobFile({...job,data:details},'danmaku')||'',
      canRetrySave:canRetrySave===1, canRetryExport:['failed','interrupted','save_failed'].includes(job.status)&&!recoveryInvalid,
      hasProcessingRecovery:!!hasProcessingRecovery, savedExportSteps:details.savedExportSteps||0,
      hasRetainedFiles:!!(hasProcessingRecovery||hasPendingPublication), automaticRetries:details.automaticRetries||0,
      resumedExportSteps:details.resumedExportSteps||0, exportDirectory:details.outputRoot||'',
    };
  });
}
