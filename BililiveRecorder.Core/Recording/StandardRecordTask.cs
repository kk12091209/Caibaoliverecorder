using System;
using System.Collections.Generic;
using System.IO;
using System.IO.Pipelines;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using BililiveRecorder.Core.Api;
using BililiveRecorder.Core.Config;
using BililiveRecorder.Core.Event;
using BililiveRecorder.Core.ProcessingRules;
using BililiveRecorder.Core.Scripting;
using BililiveRecorder.Core.Templating;
using BililiveRecorder.Flv;
using BililiveRecorder.Flv.Amf;
using BililiveRecorder.Flv.Grouping;
using BililiveRecorder.Flv.Parser;
using BililiveRecorder.Flv.Pipeline;
using BililiveRecorder.Flv.Pipeline.Actions;
using Microsoft.Extensions.DependencyInjection;
using Serilog;

namespace BililiveRecorder.Core.Recording
{
    internal class StandardRecordTask : RecordTaskBase
    {
        private const int PrimaryCatchUpWindowMs = 2300;
        private readonly IFlvTagReaderFactory flvTagReaderFactory;
        private readonly ITagGroupReaderFactory tagGroupReaderFactory;
        private readonly IFlvProcessingContextWriterFactory writerFactory;
        private readonly ProcessingDelegate pipeline;

        private readonly IFlvWriterTargetProvider targetProvider;
        private readonly StatsRule statsRule;
        private readonly SplitRule splitFileRule;

        private readonly FlvProcessingContext context = new FlvProcessingContext();
        private readonly IDictionary<object, object?> session = new Dictionary<object, object?>();

        private RecordingStatsEventArgs? pendingStats;
        protected override bool TracksMediaProgress => true;
        private ITagGroupReader? reader;
        private IFlvProcessingContextWriter? writer;
        private readonly CancellationTokenSource stopInput = new();
        private readonly object seamLock = new();
        private FlvTailJoin? tailJoin;
        private FlvOverlap? overlap;
        private PreparedFlvBackup? drainBackup;
        private volatile Task? tailHandoff;
        private volatile bool primaryInputEnded;

        public StandardRecordTask(IRoom room,
                          ILogger logger,
                          IProcessingPipelineBuilder builder,
                          IApiClient apiClient,
                          IFlvTagReaderFactory flvTagReaderFactory,
                          ITagGroupReaderFactory tagGroupReaderFactory,
                          IFlvProcessingContextWriterFactory writerFactory,
                          UserScriptRunner userScriptRunner)
            : base(room: room,
                   logger: logger?.ForContext<StandardRecordTask>().ForContext(LoggingContext.RoomId, room.RoomConfig.RoomId)!,
                   apiClient: apiClient,
                   userScriptRunner: userScriptRunner)
        {
            this.flvTagReaderFactory = flvTagReaderFactory ?? throw new ArgumentNullException(nameof(flvTagReaderFactory));
            this.tagGroupReaderFactory = tagGroupReaderFactory ?? throw new ArgumentNullException(nameof(tagGroupReaderFactory));
            this.writerFactory = writerFactory ?? throw new ArgumentNullException(nameof(writerFactory));
            if (builder is null)
                throw new ArgumentNullException(nameof(builder));

            this.statsRule = new StatsRule();
            this.splitFileRule = new SplitRule();

            this.statsRule.StatsUpdated += this.StatsRule_StatsUpdated;

            this.pipeline = builder
                .ConfigureServices(services => services.AddSingleton(new ProcessingPipelineSettings
                {
                    SplitOnScriptTag = room.RoomConfig.FlvProcessorSplitOnScriptTag,
                    DisableSplitOnH264AnnexB = room.RoomConfig.FlvProcessorDisableSplitOnH264AnnexB,
                }))
                .AddRule(this.statsRule)
                .AddRule(this.splitFileRule)
                .AddDefaultRules()
                .AddRemoveFillerDataRule()
                .Build();

            this.targetProvider = new WriterTargetProvider(this, paths =>
            {
                this.logger.ForContext(LoggingContext.RoomId, this.room.RoomConfig.RoomId).Information("新建录制文件 {Path}", paths.fullPath);

                var e = new RecordFileOpeningEventArgs(this.room)
                {
                    SessionId = this.SessionId,
                    FullPath = paths.fullPath,
                    RelativePath = paths.relativePath,
                    FileOpenTime = DateTimeOffset.Now,
                    Qn = this.qn,
                    QnDescription = StreamQualityNumber.MapToString(this.qn),
                };
                this.progressWatchdog.NewFile();
                this.OnRecordFileOpening(e);
                return e;
            });
        }

        public override void SplitOutput() => this.splitFileRule.SetSplitBeforeFlag();

        private volatile bool sourceReachedEof;

        protected override void OnUnusedBackup(PreparedFlvBackup backup)
        {
            lock (this.seamLock) this.tailJoin?.Remember(backup);
        }

        protected override bool TryFinishForBackup(BilibiliBackupProbe backup, long observedAt)
        {
            if (this.ct.IsCancellationRequested) return false;
            var settled = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            var origin = this.CaptureInputProgress();
            lock (this.seamLock)
            {
                if (this.tailJoin == null) return false;
                this.tailHandoff = settled.Task;
            }
            _ = this.FinishForBackupAsync(backup, origin, observedAt, settled);
            return true;
        }

        private async Task FinishForBackupAsync(BilibiliBackupProbe backup, RecordingProgressWatchdog.MediaPosition origin, long observedAt,
            TaskCompletionSource<bool> settled)
        {
            bool staged = false, drain = false, primaryRecovered = false;
            try
            {
                var deadline = this.progressClock.Elapsed.TotalMilliseconds + PrimaryCatchUpWindowMs;
                var ready = await backup.WaitForReadyAsync(this.ct).ConfigureAwait(false);
                bool backupCoversTail;
                lock (this.seamLock)
                    backupCoversTail = ready != null && this.tailJoin!.BackupCoversWrittenTail(ready);
                while (!backupCoversTail && !this.primaryInputEnded)
                {
                    // The backup has buffered a decodable start. Keep one writer
                    // and give the old connection a short chance to fill the seam.
                    this.ct.ThrowIfCancellationRequested();
                    if (this.HasInputCaughtUp(origin, minimumAdvanceMs: 400, freshnessMs: 750))
                    {
                        this.ContinueAfterBackupProbe(ready);
                        primaryRecovered = true;
                        this.logger.Information("录制主线已补发音视频，继续使用主线");
                        return;
                    }

                    var remaining = deadline - this.progressClock.Elapsed.TotalMilliseconds;
                    if (ready == null || remaining <= 0) break;
                    await Task.Delay((int)Math.Min(50, remaining + 1), this.ct).ConfigureAwait(false);
                }

                this.MarkStreamRouteFailed(observedAt);
                if (ready == null)
                {
                    this.logger.Debug("录制备线未就绪，按原方式收尾");
                    return;
                }

                staged = this.StageBackup(backup);
                if (!staged || !ready.Input.Timeline.HasBoundary || this.ct.IsCancellationRequested) return;
                lock (this.seamLock) this.drainBackup = ready;
                this.cts.CancelAfter(1500);
                this.stopInput.Cancel();
                drain = true;
            }
            catch (OperationCanceledException) when (this.ct.IsCancellationRequested) { }
            catch (Exception error)
            {
                this.logger.Warning(error, "等候录制备线时出错，按原方式收尾");
            }
            finally
            {
                try
                {
                    if (!drain && !primaryRecovered) this.RequestStop();
                }
                finally
                {
                    try
                    {
                        if (!staged) backup.Dispose();
                    }
                    finally
                    {
                        settled.TrySetResult(drain);
                    }
                }
            }
        }

        protected override void StartRecordingLoop(Stream stream)
        {
            var pipe = new Pipe(new PipeOptions(useSynchronizationContext: false));
            var trackInputProgress = this.SupportsBilibiliPrewarm;
            if (trackInputProgress)
            {
                this.tailJoin = new FlvTailJoin();
                this.overlap = new FlvOverlap(this.GetWrittenTail());
            }

            this.reader = this.tagGroupReaderFactory.CreateTagGroupReader(
                this.flvTagReaderFactory.CreateFlvTagReader(pipe.Reader, trackInputProgress ? this.MediaTagReceived : null));

            this.writer = this.writerFactory.CreateWriter(this.targetProvider);
            this.writer.BeforeScriptTagWrite = this.Writer_BeforeScriptTagWrite;
            this.writer.FileClosed += (sender, e) =>
            {
                var openingEventArgs = (RecordFileOpeningEventArgs)e.State!;
                this.OnRecordFileClosed(new RecordFileClosedEventArgs(this.room)
                {
                    SessionId = this.SessionId,
                    FullPath = openingEventArgs.FullPath,
                    RelativePath = openingEventArgs.RelativePath,
                    FileOpenTime = openingEventArgs.FileOpenTime,
                    FileCloseTime = DateTimeOffset.Now,
                    Duration = e.Duration,
                    FileSize = e.FileSize,
                });
            };

            _ = Task.Run(async () => await this.FillPipeAsync(stream, pipe.Writer).ConfigureAwait(false));

            _ = Task.Run(this.RecordingLoopAsync);
        }

        private async Task FillPipeAsync(Stream stream, PipeWriter writer)
        {
            const int minimumBufferSize = 1024;

            Exception? exception = null;
            using var input = CancellationTokenSource.CreateLinkedTokenSource(this.ct, this.stopInput.Token);
            try
            {
                while (!input.IsCancellationRequested)
                {
                    var memory = writer.GetMemory(minimumBufferSize);
                    try
                    {
                        var bytesRead = await stream.ReadAsync(memory, input.Token).ConfigureAwait(false);
                        if (bytesRead == 0)
                        {
                            this.sourceReachedEof = true;
                            break;
                        }
                        writer.Advance(bytesRead);
                        this.NetworkBytesReceived(bytesRead);
                    }
                    catch (Exception ex)
                    {
                        exception = ex;
                        break;
                    }

                    var result = await writer.FlushAsync(input.Token).ConfigureAwait(false);
                    if (result.IsCompleted || result.IsCanceled)
                        break;
                }
            }
            catch (OperationCanceledException) when (input.IsCancellationRequested) { }
            finally
            {
                // Drain already received frames after EOF without treating the
                // closed input as another network stall. Output stays guarded.
                this.progressWatchdog.InputEnded();
                this.primaryInputEnded = true;
                try
                {
#if NET6_0_OR_GREATER
                    await stream.DisposeAsync().ConfigureAwait(false);
#else
                    stream.Dispose();
#endif
                }
                finally
                {
                    if (this.tailHandoff is { } handoff) await handoff.ConfigureAwait(false);
                    await writer.CompleteAsync(this.stopInput.IsCancellationRequested ? null : exception).ConfigureAwait(false);
                }
            }
        }

        private async Task RecordingLoopAsync()
        {
            var stage = "读取直播流";
            try
            {
                if (this.reader is null) return;
                if (this.writer is null) return;

                while (!this.ct.IsCancellationRequested)
                {
                    stage = "读取直播流";
                    var group = await this.reader.ReadGroupAsync(this.ct).ConfigureAwait(false);

                    if (group is null)
                    {
                        if (this.tailHandoff is { } handoff) await handoff.ConfigureAwait(false);
                        if (!this.ct.IsCancellationRequested && this.sourceReachedEof &&
                            !this.stopInput.IsCancellationRequested && this.room.Streaming)
                            this.RecordingInputFailed();
                        break;
                    }

                    if (group is PipelineDataAction candidate && this.overlap != null &&
                        this.overlap.TrySkip(candidate, this.reader is TagGroupReader groups && groups.NextTagIsVideoKeyframe(), out var duplicated))
                    {
                        this.logger.Information("录制换线跳过已写入的 {Video} 帧画面和 {Audio} 个音频包", duplicated.Video, duplicated.Audio);
                        DiscardGroup(group);
                        continue;
                    }

                    if (!await this.KeepGroupAsync(group).ConfigureAwait(false)) continue;
                    var inputMarks = group is PipelineDataAction input ? this.overlap?.ReadInput(input) : null;
                    this.context.Reset(group, this.session);

                    this.pendingStats = null;
                    this.pipeline(this.context);

                    if (this.context.Comments.Count > 0)
                        this.logger.Debug("修复逻辑输出 {@Comments}", this.context.Comments);

                    var videoTimestamp = -1;
                    var audioTimestamp = -1;
                    foreach (var action in this.context.Actions)
                    {
                        if (action is PipelineNewFileAction) videoTimestamp = audioTimestamp = -1;
                        if (action is PipelineDataAction data) foreach (var tag in data.Tags)
                        {
                            if ((tag.Flag & TagFlag.Header) != 0) continue;
                            if (tag.Type == TagType.Video) videoTimestamp = Math.Max(videoTimestamp, tag.Timestamp);
                            if (tag.Type == TagType.Audio) audioTimestamp = Math.Max(audioTimestamp, tag.Timestamp);
                        }
                    }
                    stage = "写入录制文件";
                    this.ioDiskStopwatch.Restart();
                    var bytesWritten = await this.writer.WriteAsync(this.context).ConfigureAwait(false);
                    this.ioDiskStopwatch.Stop();
                    if (bytesWritten > 0 && inputMarks != null)
                        this.overlap!.RememberWritten(inputMarks, this.context.Actions);
                    var stats = this.pendingStats;
                    this.MediaWritten(bytesWritten, videoTimestamp, audioTimestamp);
                    if (stats is not null) this.OnRecordingStats(stats);

                    lock (this.ioDiskStatsLock)
                    {
                        this.ioDiskWriteDuration += this.ioDiskStopwatch.Elapsed;
                        this.ioDiskWrittenBytes += bytesWritten;
                    }
                    this.ioDiskStopwatch.Reset();

                    if (this.context.Actions.FirstOrDefault(x => x is PipelineDisconnectAction) is PipelineDisconnectAction disconnectAction)
                    {
                        this.logger.Information("修复系统断开录制：{Reason}", disconnectAction.Reason);
                        break;
                    }
                }
            }
            catch (UnsupportedCodecException ex)
            {
                // 直播流不是 H.264
                this.logger.Warning(ex, "不支持此直播流的视频编码格式（只支持 H.264），下次录制会尝试使用原始模式录制");
                this.room.MarkNextRecordShouldUseRawMode();
            }
            catch (OperationCanceledException ex)
            {
                this.logger.Debug(ex, "录制被取消");
            }
            catch (IOException ex)
            {
                if (stage == "读取直播流" && !this.ct.IsCancellationRequested) this.RecordingInputFailed();
                this.logger.Warning(ex, "录制时发生IO错误；阶段 {Stage}；系统错误码 {ErrorCode}；保留已写入文件", stage, ex.HResult);
            }
            catch (Exception ex)
            {
                this.logger.Warning(ex, "录制时发生了错误");
            }
            finally
            {
                this.RequestStop();
                this.StopTimers();
                this.reader?.Dispose();
                this.reader = null;
                this.writer?.Dispose();
                this.writer = null;
                if (this.overlap != null) this.RememberWrittenTail(this.overlap);
                this.OnRecordSessionEnded(EventArgs.Empty);

                this.logger.Information("录制结束");
            }
        }

        private async Task<bool> KeepGroupAsync(PipelineAction group)
        {
            while (true)
            {
                Task? handoff;
                lock (this.seamLock)
                {
                    if (this.ct.IsCancellationRequested)
                    {
                        DiscardGroup(group);
                        return false;
                    }
                    handoff = this.tailHandoff;
                    if (handoff == null || handoff.IsCompleted) return this.KeepGroup(group);
                }
                // Parsed media can prove the primary recovered. Wait before
                // writing this group so a partial burst cannot overlap the backup.
                await handoff.ConfigureAwait(false);
            }
        }

        private bool KeepGroup(PipelineAction group)
        {
            if (this.tailJoin == null) return true;
            if (group is PipelineDataAction data)
            {
                var keep = this.tailJoin.Observe(data, this.drainBackup, out var tail);
                if (this.drainBackup != null)
                {
                    if (tail.Aligned)
                        this.logger.Information("录制主线已按备线限尾：保留 {Video} 帧画面、{Audio} 个音频包", tail.Video, tail.Audio);
                    else
                        this.logger.Debug("录制主线保留既有收尾：无法确认备线与主线的时间轴一致");
                }
                return keep;
            }
            if (this.drainBackup == null) return true;
            DiscardGroup(group);
            return false;
        }

        private static void DiscardGroup(PipelineAction group)
        {
            switch (group)
            {
                case PipelineDataAction data:
                    foreach (var tag in data.Tags) tag.BinaryData?.Dispose();
                    break;
                case PipelineHeaderAction header:
                    foreach (var tag in header.AllTags) tag.BinaryData?.Dispose();
                    break;
                case PipelineScriptAction script:
                    script.Tag.BinaryData?.Dispose();
                    break;
                case PipelineEndAction end:
                    end.Tag.BinaryData?.Dispose();
                    break;
            }
        }

        private void Writer_BeforeScriptTagWrite(ScriptTagBody scriptTagBody)
        {
            if (!this.room.RoomConfig.FlvWriteMetadata)
                return;

            if (scriptTagBody.Values.Count == 2 && scriptTagBody.Values[1] is ScriptDataEcmaArray value)
            {
                var now = DateTimeOffset.Now;
                value["Title"] = (ScriptDataString)this.room.Title;
                value["Artist"] = (ScriptDataString)$"{this.room.Name} ({this.room.RoomConfig.RoomId})";
                value["Comment"] = (ScriptDataString)
                    ($"mikufans直播间 {this.room.RoomConfig.RoomId} 的直播录像\n" +
                    $"主播名: {this.room.Name}\n" +
                    $"直播标题: {this.room.Title}\n" +
                    $"直播分区: {this.room.AreaNameParent}·{this.room.AreaNameChild}\n" +
                    $"录制时间: {now:O}\n" +
                    $"直播服务器:\n" +
                    $"{this.streamHostFull}\n" +
                    $"\n" +
                    $"使用 mikufans录播姬 录制 https://rec.danmuji.org\n" +
                    $"录播姬版本: {GitVersionInformation.FullSemVer}");
                value["BililiveRecorder"] = new ScriptDataEcmaArray
                {
                    ["RecordedBy"] = (ScriptDataString)"BililiveRecorder mikufans录播姬",
                    ["RecordedFrom"] = (ScriptDataString)(this.streamHost ?? string.Empty),
                    ["StreamServers"] = (ScriptDataString)(this.streamHostFull ?? string.Empty),
                    ["RecorderVersion"] = (ScriptDataString)GitVersionInformation.InformationalVersion,
                    ["StartTime"] = (ScriptDataDate)now,
                    ["RoomId"] = (ScriptDataString)this.room.RoomConfig.RoomId.ToString(),
                    ["ShortId"] = (ScriptDataString)this.room.ShortId.ToString(),
                    ["Name"] = (ScriptDataString)this.room.Name,
                    ["StreamTitle"] = (ScriptDataString)this.room.Title,
                    ["AreaNameParent"] = (ScriptDataString)this.room.AreaNameParent,
                    ["AreaNameChild"] = (ScriptDataString)this.room.AreaNameChild,
                };
            }
        }

        private void StatsRule_StatsUpdated(object? sender, RecordingStatsEventArgs e)
        {
            switch (this.room.RoomConfig.CuttingMode)
            {
                case CuttingMode.ByTime:
                    if (e.FileMaxTimestamp > this.room.RoomConfig.CuttingNumber * 60u * 1000u)
                        this.splitFileRule.SetSplitBeforeFlag();
                    break;
                case CuttingMode.BySize:
                    if ((e.CurrentFileSize + (e.OutputVideoBytes * 1.1) + e.OutputAudioBytes) / (1024d * 1024d) > this.room.RoomConfig.CuttingNumber)
                        this.splitFileRule.SetSplitBeforeFlag();
                    break;
            }

            this.pendingStats = e;
        }

        internal class WriterTargetProvider : IFlvWriterTargetProvider
        {
            private readonly StandardRecordTask task;
            private readonly Func<(string fullPath, string relativePath), object> OnNewFile;

            private string last_path = string.Empty;

            public WriterTargetProvider(StandardRecordTask task, Func<(string fullPath, string relativePath), object> onNewFile)
            {
                this.task = task ?? throw new ArgumentNullException(nameof(task));
                this.OnNewFile = onNewFile ?? throw new ArgumentNullException(nameof(onNewFile));
            }

            public (Stream stream, object? state) CreateOutputStream()
            {
                var paths = this.task.CreateFileName();

                try
                { _ = Directory.CreateDirectory(Path.GetDirectoryName(paths.fullPath)!); }
                catch (Exception) { }

                this.last_path = paths.fullPath;
                var state = this.OnNewFile(paths);

                var stream = new FileStream(paths.fullPath, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.Read);
                return (stream, state);
            }

            public Stream CreateAccompanyingTextLogStream()
            {
                var path = string.IsNullOrWhiteSpace(this.last_path)
                    ? Path.ChangeExtension(this.task.CreateFileName().fullPath, "txt")
                    : Path.ChangeExtension(this.last_path, "txt");

                try
                { _ = Directory.CreateDirectory(Path.GetDirectoryName(path)!); }
                catch (Exception) { }

                var stream = new FileStream(path, FileMode.Append, FileAccess.Write, FileShare.Read);
                return stream;
            }
        }
    }
}
