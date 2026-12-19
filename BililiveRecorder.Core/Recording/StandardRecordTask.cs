using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipelines;
using System.Linq;
using System.Runtime.ExceptionServices;
using System.Text;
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
    internal class StandardRecordTask : RecordTaskBase, IRecordingClockSource
    {
        public event Action<RecordingClockSample>? ClockSample;
        private RecordingClockSampler? clock;
        private const int PrimaryCatchUpWindowMs = 2300;
        private const int HandoffReadAheadGroups = 12;
        private const long HandoffReadAheadBytes = 4 * 1024 * 1024;
        private readonly IFlvTagReaderFactory flvTagReaderFactory;
        private readonly ITagGroupReaderFactory tagGroupReaderFactory;
        private readonly IFlvProcessingContextWriterFactory writerFactory;
        private readonly ProcessingDelegate pipeline;

        private readonly WriterTargetProvider targetProvider;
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
        private Task? PendingHandoff => this.tailHandoff is { IsCompleted: false } waiting ? waiting : null;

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

            this.targetProvider = new WriterTargetProvider(this, (paths, stream) =>
            {
                this.logger.ForContext(LoggingContext.RoomId, this.room.RoomConfig.RoomId).Information("新建录制文件 {Path}", paths.fullPath);

                var e = new RecordFileOpeningEventArgs(this.room)
                {
                    SessionId = this.SessionId,
                    FullPath = paths.fullPath,
                    RelativePath = paths.relativePath,
                    FileCreatedUnixMs = RecordFileOpeningEventArgs.CreatedUnixMs(stream),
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

        protected override FlvBackupFit EvaluateBackup(BilibiliRecordingSource source, FlvSeamTimeline timeline)
        {
            lock (this.seamLock)
                return this.tailJoin != null && this.overlap != null
                    ? this.tailJoin.EvaluateBackup(source, timeline, this.overlap.GetWrittenMarks()) : FlvBackupFit.Unconfirmed;
        }

        protected override bool TryFinishForBackup(BilibiliBackupProbe? backup, long observedAt,
            RecordingProgressWatchdog.MediaPosition origin)
        {
            if (this.ct.IsCancellationRequested) return false;
            var settled = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            lock (this.seamLock)
            {
                if (this.tailJoin == null) return false;
                this.tailHandoff = settled.Task;
            }
            _ = this.FinishForBackupAsync(backup, origin, observedAt, settled);
            return true;
        }

        private async Task FinishForBackupAsync(BilibiliBackupProbe? backup, RecordingProgressWatchdog.MediaPosition origin, long observedAt,
            TaskCompletionSource<bool> settled)
        {
            bool staged = false, drain = false, primaryRecovered = false;
            try
            {
                PreparedFlvBackup? ready;
                PreparedFlvBackup? checkedBackup = null;
                while (true)
                {
                    this.ct.ThrowIfCancellationRequested();
                    ready = backup?.Ready;
                    var inputEnded = this.primaryInputEnded;
                    if (!inputEnded && this.HasInputCaughtUp(origin, minimumAdvanceMs: 400, freshnessMs: 750))
                    {
                        this.ContinueAfterBackupProbe(ready);
                        primaryRecovered = true;
                        this.logger.Information("录制主线已补发音视频，继续使用主线");
                        return;
                    }

                    if (ready != null && !ReferenceEquals(ready, checkedBackup))
                    {
                        checkedBackup = ready;
                        if (ready.Input.HasContinuedMedia &&
                            this.EvaluateBackup(ready.Source, ready.Input.Timeline) == FlvBackupFit.CoversWrittenTail) break;
                    }

                    // A live connection can deliver packets even if every probe
                    // has already failed. EOF removes that chance but preserves
                    // the remaining time for a backup that is still preparing.
                    var remaining = PrimaryCatchUpWindowMs - (Stopwatch.GetTimestamp() - observedAt) * 1000d / Stopwatch.Frequency;
                    if (remaining <= 0 || inputEnded && (ready != null || backup == null || backup.Completion.IsCompleted)) break;
                    await Task.Delay((int)Math.Min(50, remaining + 1), this.ct).ConfigureAwait(false);
                }

                this.MarkStreamRouteFailed(observedAt);
                staged = ready != null && backup != null && this.StageBackup(backup);
                if (this.ct.IsCancellationRequested) return;
                if (staged && ready!.Input.Timeline.HasBoundary)
                {
                    lock (this.seamLock) this.drainBackup = ready;
                }
                else if (!staged)
                    this.logger.Debug("录制备线未就绪，按原方式收尾");

                // With no usable backup, preserve the old groups we already have.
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
                    settled.TrySetResult(drain);
                    if (!staged) backup?.Dispose();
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

            // Room subscribes only when the first file opens. Its first GOP
            // has already passed the parser by then, so start tracking now.
            this.clock = new RecordingClockSampler((stream as FlvBackupPrefix)?.ReadTimes);
            void Parsed(Tag tag)
            {
                this.clock.Parsed(tag);
                if (trackInputProgress) this.MediaTagReceived(tag);
            }
            this.reader = this.tagGroupReaderFactory.CreateTagGroupReader(
                this.flvTagReaderFactory.CreateFlvTagReader(pipe.Reader, Parsed));

            this.writer = this.writerFactory.CreateWriter(this.targetProvider, this.MarkOutputDiskFull);
            this.writer.BeforeScriptTagWrite = this.Writer_BeforeScriptTagWrite;
            this.writer.FileClosed += (sender, e) =>
            {
                var openingEventArgs = (RecordFileOpeningEventArgs)e.State!;
                this.clock?.EndFile(this.ClockSample);
                this.targetProvider.FileClosed(openingEventArgs);
                var fileSize = e.FileSize;
                if (this.OutputDiskFull)
                {
                    // FileStream.Length can include a pending buffered write that failed during close.
                    fileSize = -1;
                    try { fileSize = new FileInfo(openingEventArgs.FullPath).Length; }
                    catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                    { this.logger.Warning(ex, "无法核对原片落盘大小"); }
                }
                this.OnRecordFileClosed(new RecordFileClosedEventArgs(this.room)
                {
                    SessionId = this.SessionId,
                    FullPath = openingEventArgs.FullPath,
                    RelativePath = openingEventArgs.RelativePath,
                    FileOpenTime = openingEventArgs.FileOpenTime,
                    DanmakuFileCreated = openingEventArgs.DanmakuFileCreated,
                    FileCloseTime = DateTimeOffset.Now,
                    Duration = e.Duration,
                    FileSize = fileSize,
                    DiagnosticLog = openingEventArgs.DiagnosticLog,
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
                        this.clock?.Received(bytesRead, Stopwatch.GetTimestamp());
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
            var deferred = new Queue<(RecordingGroup Group, long TagBytes)>();
            long deferredBytes = 0;
            Task<PipelineAction?>? pendingRead = null;
            ExceptionDispatchInfo? readFailure = null;
            var parserEnded = false;
            try
            {
                if (this.reader is null) return;
                if (this.writer is null) return;

                while (!this.ct.IsCancellationRequested)
                {
                    stage = "读取直播流";
                    var handoff = this.PendingHandoff;
                    RecordingGroup? next = null;
                    if (deferred.Count > 0)
                    {
                        lock (this.seamLock)
                        {
                            handoff = this.PendingHandoff;
                            if (handoff == null)
                            {
                                var held = deferred.Dequeue();
                                deferredBytes -= held.TagBytes;
                                next = held.Group;
                                if (!this.KeepGroupForWrite(held.Group)) continue;
                            }
                        }
                    }

                    if (next == null)
                    {
                        if (handoff != null && (parserEnded || deferred.Count >= HandoffReadAheadGroups || deferredBytes >= HandoffReadAheadBytes))
                        {
                            await handoff.ConfigureAwait(false);
                            continue;
                        }
                        if (parserEnded)
                        {
                            readFailure?.Throw();
                            if (!this.ct.IsCancellationRequested && this.sourceReachedEof &&
                                !this.stopInput.IsCancellationRequested && this.room.Streaming)
                                this.RecordingInputFailed();
                            break;
                        }

                        // Keep parsing across metadata or short GOP boundaries during
                        // handoff. There is still a single writer, with at most one
                        // pending parser read in addition to the bounded queue.
                        pendingRead ??= this.reader.ReadGroupAsync(this.ct);
                        if (handoff != null && deferred.Count > 0 &&
                            await Task.WhenAny(pendingRead, handoff).ConfigureAwait(false) == handoff)
                            continue;
                        try
                        {
                            if (await pendingRead.ConfigureAwait(false) is { } action)
                            {
                                var parsed = new RecordingGroup(action, this.reader is TagGroupReader reader && reader.NextTagIsVideoKeyframe());
                                lock (this.seamLock)
                                {
                                    if (deferred.Count == 0 && this.PendingHandoff == null)
                                    {
                                        if (!this.KeepGroupForWrite(parsed)) continue;
                                        next = parsed;
                                    }
                                    else
                                    {
                                        var bytes = GetTagBytes(parsed.Action);
                                        deferred.Enqueue((parsed, bytes));
                                        deferredBytes += bytes;
                                    }
                                }
                            }
                            else
                                parserEnded = true;
                        }
                        catch (IOException error)
                        {
                            parserEnded = true;
                            readFailure = ExceptionDispatchInfo.Capture(error);
                        }
                        finally
                        {
                            pendingRead = null;
                        }
                        if (next == null) continue;
                    }

                    var group = next.Value.Action;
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
                    if (this.OutputDiskFull) break;
                    this.clock?.Written(this.context.Actions, bytesWritten, this.ClockSample);
                    if (bytesWritten > 0 && inputMarks != null)
                        lock (this.seamLock) this.overlap!.RememberWritten(inputMarks, this.context.Actions);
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
                foreach (var pending in deferred) DiscardGroup(pending.Group.Action);
                if (pendingRead != null)
                {
                    try
                    {
                        if (await pendingRead.ConfigureAwait(false) is { } abandoned) DiscardGroup(abandoned);
                    }
                    catch (Exception error)
                    {
                        this.logger.Debug(error, "停止录制时放弃待处理的直播数据");
                    }
                }
                this.reader?.Dispose();
                this.reader = null;
                this.writer?.Dispose();
                this.writer = null;
                if (this.overlap != null) this.RememberWrittenTail(this.overlap);
                this.OnRecordSessionEnded(EventArgs.Empty);

                this.logger.Information("录制结束");
            }
        }

        private readonly record struct RecordingGroup(PipelineAction Action, bool FollowedByKeyframe);

        private static long GetTagBytes(PipelineAction action) => action switch
        {
            PipelineDataAction data => data.Tags.Sum(tag => (long)tag.Size),
            PipelineHeaderAction header => header.AllTags.Sum(tag => (long)tag.Size),
            PipelineScriptAction script => script.Tag.Size,
            PipelineEndAction end => end.Tag.Size,
            _ => 0,
        };

        private bool KeepGroupForWrite(RecordingGroup queued)
        {
            var group = queued.Action;
            if (this.ct.IsCancellationRequested)
            {
                DiscardGroup(group);
                return false;
            }
            if (group is PipelineDataAction candidate && this.overlap != null &&
                this.overlap.TrySkip(candidate, queued.FollowedByKeyframe, out var duplicated))
            {
                this.logger.Information("录制换线跳过已写入的 {Video} 帧画面和 {Audio} 个音频包", duplicated.Video, duplicated.Audio);
                DiscardGroup(group);
                return false;
            }
            if (this.tailJoin == null) return true;
            if (group is PipelineDataAction data)
            {
                var keep = this.tailJoin.Observe(data, this.drainBackup, out var tail);
                if (this.drainBackup != null)
                {
                    if (tail.Aligned)
                        this.logger.Information("录制主线已按备线限尾：保留 {Video} 帧画面、{Audio} 个音频包", tail.Video, tail.Audio);
                    else if (tail.Earlier)
                        this.logger.Information("上游编码时间确认主线尾组早于备线：保留 {Video} 帧画面、{Audio} 个音频包", tail.Video, tail.Audio);
                    else if (keep)
                        this.logger.Debug("备线切点未确认，保留收到的主线尾组并分段");
                }
                return keep;
            }
            return true;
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

        internal class WriterTargetProvider : ISpaceCheckedFlvWriterTargetProvider
        {
            private readonly StandardRecordTask task;
            private readonly Func<(string fullPath, string relativePath), FileStream, RecordFileOpeningEventArgs> OnNewFile;

            private RecordFileOpeningEventArgs? currentFile;

            public WriterTargetProvider(StandardRecordTask task, Func<(string fullPath, string relativePath), FileStream, RecordFileOpeningEventArgs> onNewFile)
            {
                this.task = task ?? throw new ArgumentNullException(nameof(task));
                this.OnNewFile = onNewFile ?? throw new ArgumentNullException(nameof(onNewFile));
            }

            public (Stream stream, object? state) CreateOutputStream()
            {
                var paths = this.task.CreateFileName();

                FileStream stream;
                try
                {
                    Directory.CreateDirectory(Path.GetDirectoryName(paths.fullPath)!);
                    // 9-byte FLV header and the initial 4-byte PreviousTagSize.
                    this.task.CheckOutputSpace(paths.fullPath, 13, opening: true);
                    stream = new FileStream(paths.fullPath, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.Read);
                }
                catch (IOException ex)
                {
                    this.task.MarkOutputDiskFull(ex);
                    throw;
                }
                try { return (stream, this.currentFile = this.OnNewFile(paths, stream)); }
                catch { stream.Dispose(); throw; }
            }

            public void CheckBeforeAppend(long bytes)
            {
                if (this.currentFile is { } file) this.task.CheckOutputSpace(file.FullPath, bytes);
            }

            public void FileClosed(RecordFileOpeningEventArgs file)
            {
                if (this.currentFile == file) this.currentFile = null;
            }

            public Stream CreateAccompanyingTextLogStream()
            {
                var path = Path.ChangeExtension(this.currentFile?.FullPath ?? this.task.CreateFileName().fullPath, "txt");

                try
                { _ = Directory.CreateDirectory(Path.GetDirectoryName(path)!); }
                catch (Exception) { }

                var receipt = new DiagnosticLogReceipt();
                DiagnosticLogStream stream;
                try { stream = new DiagnosticLogStream(path, receipt); }
                catch (IOException) when (File.Exists(path))
                {
                    this.task.logger.Warning("同名诊断文本已存在，保留现有文件。");
                    return Stream.Null;
                }
                try
                {
                    var header = Encoding.ASCII.GetBytes("Caibo-Recorder-Log: " + receipt.Token + "\n");
                    stream.Write(header, 0, header.Length);
                    receipt.FileCreatedUnixMs = RecordFileOpeningEventArgs.CreatedUnixMs(stream);
                    if (this.currentFile is not null) this.currentFile.DiagnosticLog = receipt;
                    return stream;
                }
                catch { stream.Dispose(); throw; }
            }

            private sealed class DiagnosticLogStream : FileStream
            {
                private readonly DiagnosticLogReceipt receipt;
                public DiagnosticLogStream(string path, DiagnosticLogReceipt receipt)
                    : base(path, FileMode.CreateNew, FileAccess.Write, FileShare.Read) => this.receipt = receipt;

                protected override void Dispose(bool disposing)
                {
                    try
                    {
                        if (disposing && this.CanWrite)
                        {
                            this.Flush();
                            this.receipt.FileSize = this.Position;
                        }
                    }
                    finally { base.Dispose(disposing); }
                }
            }
        }
    }
}
