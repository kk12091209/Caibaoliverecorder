using System;
using System.Collections.Concurrent;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Http;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using System.Timers;
using BililiveRecorder.Core.Api;
using BililiveRecorder.Core.Config;
using BililiveRecorder.Core.Event;
using BililiveRecorder.Core.Scripting;
using BililiveRecorder.Core.Templating;
using BililiveRecorder.Flv;
using Nerdbank.Streams;
using Serilog;
using Timer = System.Timers.Timer;

namespace BililiveRecorder.Core.Recording
{
    internal abstract class RecordTaskBase : IRecordTask
    {
        private const string HttpHeaderAccept = "*/*";
        private const string HttpHeaderOrigin = Api.Http.HttpApiClient.HttpHeaderOrigin;
        private const string HttpHeaderReferer = Api.Http.HttpApiClient.HttpHeaderReferer;
        private const string HttpHeaderUserAgent = Api.Http.HttpApiClient.HttpHeaderUserAgent;

        private readonly Timer statsTimer = new(2000);
        private readonly Timer watchdogTimer = new(500);
        protected readonly Random random = new Random();
        protected readonly CancellationTokenSource cts = new CancellationTokenSource();
        protected readonly CancellationToken ct;

        protected readonly IRoom room;
        protected readonly ILogger logger;
        protected readonly IApiClient apiClient;
        private readonly FileNameGenerator fileNameGenerator;
        private readonly UserScriptRunner userScriptRunner;
        private readonly RecordingRouteRecovery recovery;
        private readonly RecordingOutputSpace outputSpace = new();
        private readonly object backupLock = new();
        private BilibiliRecordingSource? activeSource;
        private BilibiliBackupProbe? backupProbe;
        private static readonly bool measureOpening = Environment.GetEnvironmentVariable("CAIBO_MEASURE_BILIBILI_OPENING") == "1";
        private int reportedFirstMedia;
        private int reportedFirstVideo;

        private int partIndex = 0;

        protected string? streamHost;
        protected string? streamHostFull;
        protected bool started = false;
        private int timeoutTriggered;
        private int timersStopped;
        protected int qn;

        private readonly object ioStatsLock = new();
        private int ioNetworkDownloadedBytes;

        protected Stopwatch ioDiskStopwatch = new();
        protected object ioDiskStatsLock = new();
        protected TimeSpan ioDiskWriteDuration;
        protected int ioDiskWrittenBytes;

        private DateTimeOffset ioStatsLastTrigger;
        protected readonly Stopwatch progressClock = new();
        protected readonly RecordingProgressWatchdog progressWatchdog = new();
        protected virtual bool TracksMediaProgress => false;
        protected bool SupportsBilibiliPrewarm => this.room is Room && this.TracksMediaProgress &&
            this.activeSource is { IsHls: false, Route.Length: > 0, CurrentQn: > 0, Requested.Codec: StreamCodec.AVC } &&
            string.IsNullOrWhiteSpace(this.room.RoomConfig.UserScript);

        private uint BackupWarmupMs => this.room.RoomConfig.HasExplicitWatchdogTimeout
            ? BilibiliBackupProbe.ConfiguredStartAfterMs : BilibiliBackupProbe.DefaultStartAfterMs;

        protected FlvPacketMark[]? GetWrittenTail() => this.recovery.GetWrittenTail();

        protected void RememberWrittenTail(FlvOverlap overlap) => this.recovery.RememberWrittenTail(this.SessionId, overlap);

        protected virtual void OnUnusedBackup(PreparedFlvBackup backup) { }
        protected virtual FlvBackupFit EvaluateBackup(BilibiliRecordingSource source, FlvSeamTimeline timeline) => FlvBackupFit.Unconfirmed;
        protected virtual bool TryFinishForBackup(BilibiliBackupProbe? backup, long observedAt, RecordingProgressWatchdog.MediaPosition origin) => false;

        protected RecordTaskBase(IRoom room, ILogger logger, IApiClient apiClient, UserScriptRunner userScriptRunner)
        {
            this.room = room ?? throw new ArgumentNullException(nameof(room));
            this.logger = (logger ?? throw new ArgumentNullException(nameof(logger))).ForContext("RecordingTaskId", this.SessionId);
            this.apiClient = apiClient ?? throw new ArgumentNullException(nameof(apiClient));
            this.userScriptRunner = userScriptRunner ?? throw new ArgumentNullException(nameof(userScriptRunner));
            this.recovery = (room as Room)?.RouteRecovery ?? new RecordingRouteRecovery();

            this.fileNameGenerator = new FileNameGenerator(room.RoomConfig, logger);
            this.ct = this.cts.Token;

            this.statsTimer.Elapsed += this.Timer_Elapsed_TriggerIOStats;
            this.watchdogTimer.Elapsed += this.CheckProgress;
        }

        public Guid SessionId { get; } = Guid.NewGuid();
        public bool OutputDiskFull { get; private set; }

        protected virtual void CheckOutputSpace(string fullPath, long upcomingBytes, bool opening = false)
        {
            try { this.outputSpace.Check(fullPath, upcomingBytes, opening); }
            catch (RecordingLowSpaceException error)
            {
                this.MarkOutputDiskFull(error);
                throw;
            }
        }

        // Call only at a primary FLV filesystem operation. A read from the
        // network or an optional diagnostic/sidecar write cannot stop a room.
        protected bool MarkOutputDiskFull(Exception error)
        {
            if (!OutputSpaceError.IsFull(error)) return false;
            if (this.OutputDiskFull) return true;
            this.OutputDiskFull = true;
            if (this.room is Room owner) owner.StopForDiskFull(this);
            return true;
        }

        public int Qn => this.qn;
        public bool HasRecordedOutput => this.progressWatchdog.HasRecordedOutput;

        #region Events

        public event EventHandler<IOStatsEventArgs>? IOStats;
        public event EventHandler<RecordingStatsEventArgs>? RecordingStats;
        public event EventHandler<RecordFileOpeningEventArgs>? RecordFileOpening;
        public event EventHandler<RecordFileClosedEventArgs>? RecordFileClosed;
        public event EventHandler? RecordSessionEnded;

        protected void OnIOStats(IOStatsEventArgs e) => IOStats?.Invoke(this, e);
        protected void OnRecordingStats(RecordingStatsEventArgs e) => RecordingStats?.Invoke(this, e);
        protected void OnRecordFileOpening(RecordFileOpeningEventArgs e) => RecordFileOpening?.Invoke(this, e);
        protected void OnRecordFileClosed(RecordFileClosedEventArgs e) => RecordFileClosed?.Invoke(this, e);
        protected void OnRecordSessionEnded(EventArgs e) => RecordSessionEnded?.Invoke(this, e);

        #endregion

        public virtual void RequestStop()
        {
            this.cts.Cancel();
            this.CancelLocalBackup();
        }

        public virtual void SplitOutput() { }

        public async virtual Task StartAsync()
        {
            if (this.started)
                throw new InvalidOperationException("Only one StartAsync call allowed per instance.");
            this.started = true;

            var token = Environment.GetEnvironmentVariable("BREC_HLS_TOKEN");
            var relay = BilibiliHlsRelay.ResolveEndpoint(Environment.GetEnvironmentVariable("BREC_HLS_ENDPOINT"),
                token, this.room.RoomConfig.WebHookUrlsV2);
            var (source, stream) = await this.OpenRecordingInputAsync(relay, token).ConfigureAwait(false);
            var codecQn = source.Requested with { Qn = source.CurrentQn };
            this.selectedRouteHost = source.Route;
            this.activeSource = source;

            this.qn = codecQn.Qn;
            this.streamHost = new Uri(source.Url).Host;
            this.streamHostFull ??= this.streamHost;
            var qnDesc = StreamQualityNumber.MapToString(codecQn.Qn);

            this.logger.Information("连接直播服务器 {Host} 录制画质 {Qn} ({QnDescription})", this.streamHost, codecQn, qnDesc);

            this.ioStatsLastTrigger = DateTimeOffset.UtcNow;
            this.progressClock.Restart();
            this.progressWatchdog.Start(0, this.TracksMediaProgress);

            this.ct.Register(state => _ = Task.Run(async () =>
            {
                try
                {
                    if (state is not WeakReference<Stream> weakRef)
                        return;

                    await Task.Delay(1000);

                    if (weakRef.TryGetTarget(out var weakStream))
                    {
#if NET6_0_OR_GREATER
                        await weakStream.DisposeAsync();
#else
                        weakStream.Dispose();
#endif
                    }
                }
                catch (Exception)
                { }
            }), state: new WeakReference<Stream>(stream), useSynchronizationContext: false);

            try
            {
                this.ct.ThrowIfCancellationRequested();
                this.statsTimer.Start();
                this.watchdogTimer.Start();
                this.StartRecordingLoop(stream);
            }
            catch
            {
                this.StopTimers();
                stream.Dispose();
                throw;
            }
        }

        protected void MarkStreamRouteFailed(long? observedAt = null)
        {
            if (!this.ct.IsCancellationRequested && this.selectedRouteHost is { Length: > 0 } host)
            {
                if (this.SupportsBilibiliPrewarm && this.activeSource?.Route == host)
                {
                    lock (this.routeStateLock)
                    {
                        if (this.activeRouteState == 2) return;
                        this.recovery.RouteHealth.Failed(this.room.RoomConfig.RoomId, host, DateTimeOffset.UtcNow, this.activeRouteState == 0);
                        Volatile.Write(ref this.activeRouteState, 2);
                    }
                }
                else this.recovery.RouteHealth.Failed(this.room.RoomConfig.RoomId, host, DateTimeOffset.UtcNow);
                this.recovery.Failed(host, this.SessionId, observedAt);
            }
        }
        private string? selectedRouteHost;
        private readonly object routeStateLock = new();
        private int activeRouteState; // 0 opening, 1 sustained recording, 2 failed
        private long stableSinceMs, lastEffectiveOutputMs = -1;

        private async Task<(BilibiliRecordingSource Source, Stream Input)> OpenRecordingInputAsync(string? relay, string? token)
        {
            using (var pending = this.recovery.TakeBackup())
            {
                if (pending != null && this.TracksMediaProgress && this.room.Streaming &&
                    string.IsNullOrWhiteSpace(this.room.RoomConfig.UserScript) &&
                    await pending.ClaimAsync(this.ct).ConfigureAwait(false) is { } prepared)
                {
                    this.logger.Information("录制备线接管：{Route}；预收 {Bytes} 字节", prepared.Source.Route, prepared.Input.BufferedBytes);
                    return (prepared.Source, prepared.Input);
                }
            }

            this.ct.ThrowIfCancellationRequested();
            var sources = await this.FetchStreamSourcesAsync(this.room.RoomConfig.RoomId, relay != null).ConfigureAwait(false);
            return await this.OpenSourcesAsync(sources, relay, token).ConfigureAwait(false);
        }

        protected void MediaWritten(int bytes, int videoTimestamp = -1, int audioTimestamp = -1)
        {
            var now = this.progressClock.ElapsedMilliseconds;
            if (!this.progressWatchdog.Written(now, bytes, videoTimestamp, audioTimestamp) || this.ct.IsCancellationRequested) return;
            if (measureOpening)
            {
                if (Interlocked.Exchange(ref this.reportedFirstMedia, 1) == 0)
                    this.logger.Information("首次有效媒体写入；录制任务 {RecordingTaskId}", this.SessionId);
                if (videoTimestamp >= 0 && Interlocked.Exchange(ref this.reportedFirstVideo, 1) == 0)
                    this.logger.Information("首次视频写入；录制任务 {RecordingTaskId}；媒体时间戳 {VideoTimestamp}", this.SessionId, videoTimestamp);
            }
            if (Volatile.Read(ref this.activeRouteState) == 0 && this.SupportsBilibiliPrewarm)
            {
                if (this.lastEffectiveOutputMs < 0 || now - this.lastEffectiveOutputMs > 8000) this.stableSinceMs = now;
                this.lastEffectiveOutputMs = now;
                if (now - this.stableSinceMs >= 12000)
                    lock (this.routeStateLock)
                        if (this.activeRouteState == 0)
                        {
                            this.recovery.RouteHealth.Sustained(this.room.RoomConfig.RoomId, this.activeSource!.Route);
                            Volatile.Write(ref this.activeRouteState, 1);
                        }
            }
            if (this.recovery.Written(this.selectedRouteHost, this.SessionId) is not { } restored) return;

            var gap = restored.WriteGapSeconds?.ToString("F3", System.Globalization.CultureInfo.InvariantCulture) ?? "未知";
            this.logger.Information("录制线路已恢复：{PreviousRoute} → {Route}；实际画质 {Quality}；故障检测至写入 {Seconds:F3} 秒；有效写入间隔 {Gap} 秒；任务 {PreviousTaskId} → {RecordingTaskId}",
                restored.Route, this.selectedRouteHost, this.qn, restored.RecoverySeconds, gap, restored.PreviousTaskId, this.SessionId);
        }

        private async Task<(BilibiliRecordingSource Source, Stream Stream)> OpenSourcesAsync(
            IReadOnlyList<BilibiliRecordingSource> sources, string? relay, string? token)
        {
            const int maxAttempts = 3;
            var attempts = Math.Min(sources.Count, maxAttempts);
            for (var index = 0; index < attempts; index++)
            {
                this.ct.ThrowIfCancellationRequested();
                var source = sources[index];
                this.selectedRouteHost = source.Route;
                try
                {
                    return (source, await this.OpenSourceAsync(source, relay, token).ConfigureAwait(false));
                }
                catch (Exception error) when (!this.ct.IsCancellationRequested)
                {
                    this.MarkStreamRouteFailed();
                    if (index + 1 >= attempts || !CanSwitchRoute(error))
                        throw;
                    var reason = error is StreamHttpException http ? $"HTTP {(int)http.StatusCode}"
                        : error is OperationCanceledException ? "连接超时" : "连接错误";
                    this.logger.Warning("录制线路切换：{Route} → {NextRoute}；原因 {Reason}；本轮尝试 {Attempt}/{Total}",
                        source.Route, sources[index + 1].Route, reason, index + 2, attempts);
                }
            }
            throw new NoMatchingQnValueException();
        }

        private static bool CanSwitchRoute(Exception error) => error is StreamHttpException http
            ? http.StatusCode == HttpStatusCode.RequestTimeout || (int)http.StatusCode >= 500 && (int)http.StatusCode <= 599
            : error is IOException or HttpRequestException or OperationCanceledException;

        private async Task<Stream> OpenSourceAsync(BilibiliRecordingSource source, string? relay, string? token)
        {
            var timeout = (int)this.room.RoomConfig.TimingStreamConnect;
            if (source.IsHls)
            {
                this.logger.Information("使用 HLS 线路录制，保留原始音视频编码");
                this.streamHostFull = new Uri(source.Url).Host;
                return await BilibiliHlsRelay.OpenAsync(relay!, token!, this.room.RoomConfig.RoomId, source.Url,
                    Math.Max(30000, timeout), this.ct).ConfigureAwait(false);
            }

            return await this.OpenDirectInputAsync(source, this.ct, logRecording: true).ConfigureAwait(false);
        }

        private async Task<Stream> OpenDirectInputAsync(BilibiliRecordingSource source, CancellationToken token, bool logRecording)
        {
            var client = this.CreateHttpClient();
            try
            {
                return await this.GetStreamAsync(client, source.Url, (int)this.room.RoomConfig.TimingStreamConnect, token, logRecording)
                    .ConfigureAwait(false);
            }
            catch (Exception error)
            {
                client.Dispose();
                if (error is StreamHttpException { RetryAfter: { } until })
                    this.recovery.RouteHealth.Defer(this.room.RoomConfig.RoomId, source.Route, DateTimeOffset.UtcNow, until);
                throw;
            }
        }

        protected abstract void StartRecordingLoop(Stream stream);

        protected void NetworkBytesReceived(int bytes)
        {
            lock (this.backupLock)
                this.progressWatchdog.Received(this.progressClock.Elapsed.TotalMilliseconds);
            Interlocked.Add(ref this.ioNetworkDownloadedBytes, bytes);
        }

        protected void MediaTagReceived(Tag tag)
        {
            if (!tag.IsData() || tag.Size <= (tag.Type == TagType.Video ? 5 : 2)) return;

            BilibiliBackupProbe? recovered;
            lock (this.backupLock)
            {
                var now = this.progressClock.Elapsed.TotalMilliseconds;
                if (!this.progressWatchdog.MediaReceived(now, tag.Type, tag.Timestamp) ||
                    this.backupProbe == null || this.progressWatchdog.MediaSilence(now) >= this.BackupWarmupMs)
                    return;

                recovered = this.backupProbe;
                this.backupProbe = null;
            }

            if (recovered.Ready is { } ready) this.OnUnusedBackup(ready);
            recovered.Dispose();
            this.logger.Debug("主线路恢复，释放备线预连");
        }

        protected RecordingProgressWatchdog.MediaPosition CaptureInputProgress() =>
            this.progressWatchdog.CaptureInputProgress();

        protected bool HasInputCaughtUp(RecordingProgressWatchdog.MediaPosition origin, int minimumAdvanceMs, int freshnessMs) =>
            this.progressWatchdog.HasInputCaughtUp(this.progressClock.Elapsed.TotalMilliseconds, origin, minimumAdvanceMs, freshnessMs);

        protected void ContinueAfterBackupProbe(PreparedFlvBackup? ready)
        {
            if (ready != null) this.OnUnusedBackup(ready);
            lock (this.backupLock) Volatile.Write(ref this.timeoutTriggered, 0);
        }

        private void CancelLocalBackup()
        {
            BilibiliBackupProbe? backup;
            lock (this.backupLock)
            {
                backup = this.backupProbe;
                this.backupProbe = null;
            }
            backup?.Dispose();
        }

        protected void StopTimers()
        {
            if (Interlocked.Exchange(ref this.timersStopped, 1) != 0) return;
            this.watchdogTimer.Dispose();
            this.statsTimer.Dispose();
        }

        private void CheckProgress(object? sender, ElapsedEventArgs e)
        {
            BilibiliBackupProbe? promote = null;
            var checkHandoff = false;
            var outputOnlyStall = false;
            RecordingProgressWatchdog.MediaPosition origin = default;
            string? stalled;
            long observedAt;
            // StopRecord holds the room gate before cancelling a backup.
            // Never acquire the room gate in the opposite order here. An
            // intervening stop is checked by the cancellation guard below.
            var mayReconnect = this.room is Room && this.room.Streaming && this.room.AutoRecordForThisSession;
            lock (this.backupLock)
            {
                if (this.ct.IsCancellationRequested || Volatile.Read(ref this.timersStopped) != 0 ||
                    Volatile.Read(ref this.timeoutTriggered) != 0) return;

                var active = this.activeSource;
                var canWarm = this.SupportsBilibiliPrewarm;
                var defaultWarmup = canWarm && !this.room.RoomConfig.HasExplicitWatchdogTimeout;
                var timeout = defaultWarmup ? 8000u : this.room.RoomConfig.TimingWatchdogTimeout;
                var now = this.progressClock.Elapsed.TotalMilliseconds;
                var silence = this.progressWatchdog.NetworkSilence(now);
                var warmupMs = this.BackupWarmupMs;
                var mediaStalled = canWarm && silence < warmupMs &&
                    this.progressWatchdog.MediaSilence(now) >= warmupMs;
                stalled = this.progressWatchdog.Check(now, timeout);
                if (stalled == null && mediaStalled && defaultWarmup &&
                    this.backupProbe?.Ready != null && this.progressWatchdog.BothInputTracksStalled(now, timeout))
                    stalled = "输入视频和音频停止推进，备线已就绪";
                if (stalled == null)
                {
                    var startAfter = defaultWarmup ? warmupMs : Math.Max(warmupMs, (double)timeout - 3000);
                    if (canWarm && (silence >= startAfter || mediaStalled) &&
                        this.HasRecordedOutput && mayReconnect)
                        this.backupProbe ??= new BilibiliBackupProbe((ct, cutoff) => this.PrepareBackupAsync(active!, ct, cutoff));
                    return;
                }

                observedAt = Stopwatch.GetTimestamp();
                outputOnlyStall = canWarm && !mediaStalled && silence < warmupMs && this.progressWatchdog.WritesStalled(now);
                Volatile.Write(ref this.timeoutTriggered, 1);
                if (silence >= Math.Max(1000, timeout) || mediaStalled)
                {
                    promote = this.backupProbe;
                    this.backupProbe = null;
                    checkHandoff = promote != null || (defaultWarmup && this.HasRecordedOutput &&
                        mayReconnect &&
                        (silence >= timeout || this.progressWatchdog.BothInputTracksStalled(now, timeout)));
                    if (checkHandoff) origin = this.CaptureInputProgress();
                }
            }

            this.logger.Warning("录制进度异常：{Reason}；{Action}；任务 {RecordingTaskId}", stalled, checkHandoff ? "核对主线恢复及可用备线" : "主动断开以重新连接", this.SessionId);
            if (checkHandoff && this.TryFinishForBackup(promote, observedAt, origin))
                return;
            if (!outputOnlyStall) this.MarkStreamRouteFailed(observedAt);
            this.StageBackup(promote);
            this.RequestStop();
        }

        protected void RecordingInputFailed()
        {
            this.MarkStreamRouteFailed();
            BilibiliBackupProbe? backup;
            lock (this.backupLock)
            {
                backup = this.backupProbe;
                this.backupProbe = null;
            }
            this.StageBackup(backup);
        }

        protected bool StageBackup(BilibiliBackupProbe? backup)
        {
            if (backup == null) return false;
            if (!this.ct.IsCancellationRequested && this.room is Room room && room.TryStageBackup(this, backup))
                return true;
            backup.Dispose();
            return false;
        }

        private async Task<PreparedFlvBackup?> PrepareBackupAsync(BilibiliRecordingSource active, CancellationToken token, long cutoff)
        {
            var roomId = this.room.RoomConfig.RoomId;
            try
            {
                token.ThrowIfCancellationRequested();
                var elapsed = Stopwatch.StartNew();
                var now = this.progressClock.Elapsed.TotalMilliseconds;
                this.logger.Information("录制备线预连：主线路 {Route}；距收包 {NetworkMs:F0} 毫秒；音视频轨道最长未推进 {MediaMs:F0} 毫秒；任务 {RecordingTaskId}",
                    active.Route, this.progressWatchdog.NetworkSilence(now), this.progressWatchdog.MediaSilence(now), this.SessionId);
                var response = await this.apiClient.GetStreamUrlAsync(roomId, active.CurrentQn, token).ConfigureAwait(false);
                token.ThrowIfCancellationRequested();
                if (response.Data?.LiveStatus != 1) return null;

                var streams = response.Data.PlayurlInfo?.Playurl?.Streams ?? Array.Empty<Api.Model.RoomPlayInfo.StreamItem>();
                var sources = BilibiliRecordingSource.Plan(streams, new[] { active.Requested with { Qn = active.CurrentQn } },
                    false, this.recovery.RouteHealth, roomId, DateTimeOffset.UtcNow, retryCoolingRoutes: true);
                var candidates = sources.Where(x => x.Route != active.Route && x.CurrentQn == active.CurrentQn).Take(2).ToArray();
                var requireAudio = this.CaptureInputProgress().Audio.Timestamp.HasValue;
                var temporaryFailures = new ConcurrentDictionary<string, byte>();

                async Task<PreparedFlvBackup?> OpenBackupAsync(BilibiliRecordingSource source, bool concurrent, CancellationToken attempt, bool retry)
                {
                    if (retry)
                    {
                        var nowUtc = DateTimeOffset.UtcNow;
                        if (this.recovery.RouteHealth.RetryAfter(roomId, source.Route, nowUtc) is { } until)
                        {
                            var wait = until - nowUtc;
                            if (wait.TotalSeconds >= (cutoff - Stopwatch.GetTimestamp()) / (double)Stopwatch.Frequency) return null;
                            await Task.Delay((int)Math.Ceiling(wait.TotalMilliseconds), attempt).ConfigureAwait(false);
                        }
                    }
                    attempt.ThrowIfCancellationRequested();
                    var lease = RecordingProbeBudget.Shared.TryAcquire(concurrent);
                    if (lease == null)
                    {
                        this.logger.Information("录制备线候选因探测已满暂缓：{Route}", source.Route);
                        return null;
                    }
                    var receivedBytes = 0;
                    Stream? input = null;
                    try
                    {
                        attempt.ThrowIfCancellationRequested();
                        this.logger.Information("开始预收录制备线：{Route}；距开始探测 {ElapsedMs} 毫秒；附加并连 {Concurrent}",
                            source.Route, elapsed.ElapsedMilliseconds, concurrent);
                        var stream = input = await this.OpenDirectInputAsync(source, attempt, logRecording: false).ConfigureAwait(false);
                        var reportedStale = false;
                        FlvBackupFit Evaluate(FlvSeamTimeline timeline)
                        {
                            var fit = this.EvaluateBackup(source, timeline);
                            if (fit == FlvBackupFit.Stale && !reportedStale)
                            {
                                reportedStale = true;
                                this.logger.Information("录制备线开头仍早于已写音视频：{Route}；继续等候新媒体", source.Route);
                            }
                            return fit;
                        }
                        FlvBackupPrefix prefix;
                        using (attempt.Register(stream.Dispose))
                            prefix = await FlvBackupPrefix.ReadAsync(stream, attempt, requireAudio, Evaluate, bytes => receivedBytes += bytes).ConfigureAwait(false);
                        attempt.ThrowIfCancellationRequested();
                        this.logger.Information("录制备线候选取得开头：{Route}；首视频 {VideoPts}，首音频 {AudioPts}；已持续推进 {Continued}；距开始探测 {ElapsedMs} 毫秒，预收 {Bytes} 字节",
                            source.Route, prefix.Timeline.FirstVideo, prefix.Timeline.FirstAudio, prefix.HasContinuedMedia, elapsed.ElapsedMilliseconds, prefix.BufferedBytes);
                        if (retry && (!prefix.HasContinuedMedia || this.EvaluateBackup(source, prefix.Timeline) == FlvBackupFit.Stale))
                        {
                            this.logger.Information("备线补试尚未确认有新音视频，留待其他线路：{Route}", source.Route);
                            prefix.Dispose();
                            input = null;
                            return null;
                        }
                        prefix.HoldBudget(lease);
                        lease = null;
                        input = null;
                        return new(source, prefix);
                    }
                    catch (Exception error) when (!attempt.IsCancellationRequested)
                    {
                        if (!retry && error is StreamHttpException { StatusCode: HttpStatusCode.ServiceUnavailable })
                            temporaryFailures.TryAdd(source.Route, 0);
                        if (CanSwitchRoute(error) || error is InvalidDataException)
                            this.recovery.RouteHealth.Failed(roomId, source.Route, DateTimeOffset.UtcNow);
                        var reason = error is StreamHttpException http ? $"HTTP {(int)http.StatusCode}" : error.GetType().Name;
                        this.logger.Warning("录制备线预连失败：{Route}；原因 {Reason}；已完成读取 {Bytes} 字节，距开始探测 {ElapsedMs} 毫秒",
                            source.Route, reason, receivedBytes, elapsed.ElapsedMilliseconds);
                        return null;
                    }
                    finally
                    {
                        try { input?.Dispose(); }
                        finally { lease?.Dispose(); }
                        if (attempt.IsCancellationRequested)
                            this.logger.Information("录制备线候选取消：{Route}；已完成读取 {Bytes} 字节", source.Route, receivedBytes);
                    }
                }

                TimeSpan? RetryDelay(BilibiliRecordingSource source)
                {
                    if (!temporaryFailures.TryRemove(source.Route, out _)) return null;
                    var nowUtc = DateTimeOffset.UtcNow;
                    var until = this.recovery.RouteHealth.RetryAfter(roomId, source.Route, nowUtc) ?? nowUtc;
                    var jitterMs = 900 + (int)(unchecked((uint)roomId * 2654435761u) % 251);
                    var delay = TimeSpan.FromMilliseconds(Math.Max(jitterMs, (until - nowUtc).TotalMilliseconds));
                    if (delay.TotalSeconds >= (cutoff - Stopwatch.GetTimestamp()) / (double)Stopwatch.Frequency) return null;
                    this.logger.Information("备线 HTTP 503，计划在 {Delay} 毫秒后补试 {Route}；任务 {RecordingTaskId}",
                        (int)Math.Ceiling(delay.TotalMilliseconds), source.Route, this.SessionId);
                    return delay;
                }
                var ready = await FlvBackupRace.PrepareAsync(candidates, OpenBackupAsync, token,
                    this.EvaluateBackup, cutoff, RetryDelay).ConfigureAwait(false);
                if (ready != null)
                    this.logger.Information("录制备线已就绪：{Route}；预收 {Bytes} 字节", ready.Source.Route, ready.Input.BufferedBytes);
                return ready;
            }
            catch (Exception error)
            {
                if (!token.IsCancellationRequested)
                    this.logger.Debug("录制备线预连跳过：{Reason}", error.GetType().Name);
            }
            return null;
        }

        private void Timer_Elapsed_TriggerIOStats(object? sender, ElapsedEventArgs e)
        {
            int networkDownloadBytes, diskWriteBytes;
            TimeSpan durationDiff, diskWriteDuration;
            DateTimeOffset startTime, endTime;


            lock (this.ioStatsLock) // 锁 timer elapsed 事件本身防止并行运行
            {
                // networks
                networkDownloadBytes = Interlocked.Exchange(ref this.ioNetworkDownloadedBytes, 0); // 锁网络统计
                endTime = DateTimeOffset.UtcNow;
                startTime = this.ioStatsLastTrigger;
                this.ioStatsLastTrigger = endTime;
                durationDiff = endTime - startTime;


                // disks
                lock (this.ioDiskStatsLock) // 锁硬盘统计
                {
                    diskWriteDuration = this.ioDiskWriteDuration;
                    diskWriteBytes = this.ioDiskWrittenBytes;
                    this.ioDiskWriteDuration = TimeSpan.Zero;
                    this.ioDiskWrittenBytes = 0;
                }
            }

            var netMbps = networkDownloadBytes * (8d / 1024d / 1024d) / durationDiff.TotalSeconds;
            var diskMBps = diskWriteBytes / (1024d * 1024d) / diskWriteDuration.TotalSeconds;

            this.OnIOStats(new IOStatsEventArgs
            {
                StreamHost = this.streamHost,
                NetworkBytesDownloaded = networkDownloadBytes,
                Duration = durationDiff,
                StartTime = startTime,
                EndTime = endTime,
                NetworkMbps = netMbps,
                DiskBytesWritten = diskWriteBytes,
                DiskWriteDuration = diskWriteDuration,
                DiskMBps = diskMBps,
            });


        }

        protected (string fullPath, string relativePath) CreateFileName()
        {
            this.partIndex++;

            var output = this.fileNameGenerator.CreateFilePath(new FileNameTemplateContext
            {
                Name = FileNameGenerator.RemoveInvalidFileName(this.room.Name, ignore_slash: false),
                Title = FileNameGenerator.RemoveInvalidFileName(this.room.Title, ignore_slash: false),
                RoomId = this.room.RoomConfig.RoomId,
                ShortId = this.room.ShortId,
                Uid = this.room.Uid,
                AreaParent = FileNameGenerator.RemoveInvalidFileName(this.room.AreaNameParent, ignore_slash: false),
                AreaChild = FileNameGenerator.RemoveInvalidFileName(this.room.AreaNameChild, ignore_slash: false),
                PartIndex = this.partIndex,
                Qn = this.qn,
                Json = this.room.RawBilibiliApiJsonData,
            });

            return (output.FullPath!, output.RelativePath);
        }

        #region Api Requests

        private HttpClient CreateHttpClient()
        {
            var handler = Api.Http.HttpClientWithBindAddress.CreateHandler(
                this.room.RoomConfig.NetworkTransportBindAddress,
                this.room.RoomConfig.NetworkTransportUseSystemProxy,
                allowAutoRedirect: false);

            var httpClient = new HttpClient(handler);
            var headers = httpClient.DefaultRequestHeaders;
            headers.Add("Accept", HttpHeaderAccept);
            headers.Add("Origin", HttpHeaderOrigin);
            headers.Add("Referer", HttpHeaderReferer);
            headers.Add("User-Agent", HttpHeaderUserAgent);
            return httpClient;
        }

        internal static readonly char[] QnParseSeparator = new[] { ',', '，', '、', ' ' };
        internal static IReadOnlyList<StreamCodecQn> ParseAllowedQn(string? allowedQn)
        {
            if (string.IsNullOrWhiteSpace(allowedQn)) return Array.Empty<StreamCodecQn>();

            var qns = allowedQn!.Split(QnParseSeparator, StringSplitOptions.RemoveEmptyEntries)
                .Select(static x =>
                {
                    if (x.Equals("avc*", StringComparison.OrdinalIgnoreCase))
                        return new StreamCodecQn { Qn = BilibiliRecordingSource.AnyCurrentQuality, Codec = StreamCodec.AVC };
                    if (int.TryParse(x, out var num) && num >= 0)
                    {
                        return new StreamCodecQn
                        {
                            Qn = num,
                            Codec = StreamCodec.AVC
                        };
                    }
                    else if (x.StartsWith("avc", StringComparison.OrdinalIgnoreCase))
                    {
                        if (int.TryParse(x[3..], out num) && num >= 0)
                        {
                            return new StreamCodecQn
                            {
                                Qn = num,
                                Codec = StreamCodec.AVC
                            };
                        }
                    }
                    else if (x.StartsWith("hevc", StringComparison.OrdinalIgnoreCase))
                    {
                        if (int.TryParse(x[4..], out num) && num >= 0)
                        {
                            return new StreamCodecQn
                            {
                                Qn = num,
                                Codec = StreamCodec.HEVC
                            };
                        }
                    }

                    // invalid
                    return new StreamCodecQn
                    {
                        Qn = -1,
                        Codec = StreamCodec.AVC
                    };
                })
                .Where(x => x.Qn >= 0 || x.Qn == BilibiliRecordingSource.AnyCurrentQuality)
                .ToList();

            return qns;
        }

        private async Task<IReadOnlyList<BilibiliRecordingSource>> FetchStreamSourcesAsync(int roomId, bool allowHls)
        {
            var qualities = ParseAllowedQn(this.room.RoomConfig.RecordingQuality);

            if (this.userScriptRunner.CallOnFetchStreamUrl(this.logger, roomId, qualities) is { } urlFromScript)
            {
                this.logger.Information("使用用户脚本返回的直播流地址");
                return new[] { new BilibiliRecordingSource(urlFromScript, string.Empty, false,
                    new StreamCodecQn { Codec = StreamCodec.AVC, Qn = -1 }, -1) };
            }

            const int defaultQn = 10000;
            async Task<IReadOnlyList<BilibiliRecordingSource>> SelectAsync(int qn)
            {
                var response = await this.apiClient.GetStreamUrlAsync(roomId, qn, this.ct).ConfigureAwait(false);
                var streams = response.Data?.PlayurlInfo?.Playurl?.Streams ?? Array.Empty<Api.Model.RoomPlayInfo.StreamItem>();
                var plan = BilibiliRecordingSource.Plan(streams, qualities, allowHls, this.recovery.RouteHealth, roomId, DateTimeOffset.UtcNow,
                    this.recovery.IsRecovering, out var retryAfter);
                if (retryAfter is { } until) throw new RecordingRoutesDeferredException(until);
                if (plan.Count > 0) return plan;

                this.logger.Warning("已开播，当前没有与录制设置兼容的直播线路；稍后重新检查。设置画质 {QnSettings}", qualities);
                throw new NoMatchingQnValueException();
            }

            var sources = await SelectAsync(defaultQn).ConfigureAwait(false);
            var selected = sources[0];
            if (selected.Requested.Qn != defaultQn && selected.CurrentQn != selected.Requested.Qn)
            {
                sources = await SelectAsync(selected.Requested.Qn).ConfigureAwait(false);
                selected = sources[0];
            }
            if (selected.CurrentQn != selected.Requested.Qn)
                this.logger.Information("平台提供画质 {CurrentQn}，请求画质 {SelectedQn}；继续录制平台实际提供的画质，不因此重启", selected.CurrentQn, selected.Requested);
            return sources;
        }

        private sealed class StreamHttpException : IOException
        {
            internal StreamHttpException(HttpStatusCode statusCode, string? reasonPhrase, DateTimeOffset? retryAfter)
                : base($"尝试下载直播流时服务器返回了 ({statusCode}){reasonPhrase}")
            {
                this.StatusCode = statusCode;
                this.RetryAfter = retryAfter;
            }

            internal DateTimeOffset? RetryAfter { get; }

            internal HttpStatusCode StatusCode { get; }
        }

        private async Task<Stream> GetStreamAsync(HttpClient client, string fullUrl, int timeout,
            CancellationToken cancellationToken, bool logRecording)
        {
            using var startup = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            startup.CancelAfter(timeout);
            var streamHostInfoBuilder = new StringBuilder();

            for (var redirects = 0; redirects <= 5; redirects++)
            {
                var allowedAddressFamily = this.room.RoomConfig.NetworkTransportAllowedAddressFamily;
                HttpRequestMessage request;
                Uri originalUri;

                if (logRecording && this.userScriptRunner.CallOnTransformStreamUrl(this.logger, fullUrl) is { } scriptResult)
                {
                    var (scriptUrl, scriptIp) = scriptResult;

                    this.logger.Debug("用户脚本重定向了直播流地址");

                    fullUrl = scriptUrl;
                    originalUri = new Uri(fullUrl);


                    if (scriptIp is not null)
                    {
                        this.logger.Debug("用户脚本指定了服务器 IP {IP}", scriptIp);

                        var uri = new Uri(fullUrl);
                        var builder = new UriBuilder(uri)
                        {
                            Host = scriptIp
                        };

                        request = new HttpRequestMessage(HttpMethod.Get, builder.Uri);
                        request.Headers.Host = uri.IsDefaultPort ? uri.Host : uri.Host + ":" + uri.Port;

                        streamHostInfoBuilder.Append(originalUri.Host);
                        streamHostInfoBuilder.Append(" [");
                        streamHostInfoBuilder.Append(scriptIp);
                        streamHostInfoBuilder.Append(']');

                        goto sendRequest;
                    }
                }
                else
                {
                    originalUri = new Uri(fullUrl);
                }

                if (allowedAddressFamily == AllowedAddressFamily.System)
                {
                    this.logger.Debug("NetworkTransportAllowedAddressFamily is System");
                    request = new HttpRequestMessage(HttpMethod.Get, originalUri);

                    streamHostInfoBuilder.Append(originalUri.Host);
                }
                else
                {
                    startup.Token.ThrowIfCancellationRequested();
#if NET8_0_OR_GREATER
                    var lookup = Dns.GetHostAddressesAsync(originalUri.DnsSafeHost, startup.Token);
#else
                    var lookup = Dns.GetHostAddressesAsync(originalUri.DnsSafeHost);
#endif
                    // Native resolution may outlive the request on some platforms.
                    // Stop waiting when this route is cancelled and observe late errors.
                    if (!lookup.IsCompleted &&
                        await Task.WhenAny(lookup, Task.Delay(Timeout.Infinite, startup.Token)).ConfigureAwait(false) != lookup)
                    {
                        _ = lookup.ContinueWith(failed => { _ = failed.Exception; }, CancellationToken.None,
                            TaskContinuationOptions.OnlyOnFaulted | TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);
                        startup.Token.ThrowIfCancellationRequested();
                    }
                    var ips = await lookup.ConfigureAwait(false);
                    startup.Token.ThrowIfCancellationRequested();

                    var filtered = ips.Where(x => allowedAddressFamily switch
                    {
                        AllowedAddressFamily.Ipv4 => x.AddressFamily == System.Net.Sockets.AddressFamily.InterNetwork,
                        AllowedAddressFamily.Ipv6 => x.AddressFamily == System.Net.Sockets.AddressFamily.InterNetworkV6,
                        AllowedAddressFamily.Any => true,
                        _ => false
                    }).ToArray();

                    if (filtered.Length == 0)
                        throw new IOException("DNS 没有返回符合要求的 IP 地址");

                    IPAddress selected;
                    lock (this.random) selected = filtered[this.random.Next(filtered.Length)];

                    this.logger.Debug("指定直播服务器地址 {DnsHost}: {SelectedIp}, Allowed: {AllowedAddressFamily}, {IPAddresses}", originalUri.DnsSafeHost, selected, allowedAddressFamily, ips);

                    streamHostInfoBuilder.Append(originalUri.Host);
                    streamHostInfoBuilder.Append(" [");
                    streamHostInfoBuilder.Append(selected);
                    streamHostInfoBuilder.Append(']');

                    var builder = new UriBuilder(originalUri)
                    {
                        Host = selected.ToString()
                    };

                    request = new HttpRequestMessage(HttpMethod.Get, builder.Uri);
                    request.Headers.Host = originalUri.IsDefaultPort ? originalUri.Host : originalUri.Host + ":" + originalUri.Port;
                }

            sendRequest:

                using var sentRequest = request;
                var resp = await client.SendAsync(sentRequest, HttpCompletionOption.ResponseHeadersRead, startup.Token)
                     .ConfigureAwait(false);

                switch (resp.StatusCode)
                {
                    case HttpStatusCode.OK:
                        {
                            if (logRecording)
                            {
                                this.logger.Information("开始接收直播流");
                                this.streamHostFull = streamHostInfoBuilder.ToString();
                            }
                            try
                            {
                                var stream = new MonitoringStream(await resp.Content.ReadAsStreamAsync().ConfigureAwait(false));
                                stream.Disposed += (_, _) => { resp.Dispose(); client.Dispose(); };
                                return stream;
                            }
                            catch { resp.Dispose(); throw; }
                        }
                    case HttpStatusCode.Moved:
                    case HttpStatusCode.Redirect:
                        {
                            using (resp)
                            {
                                fullUrl = new Uri(originalUri, resp.Headers.Location!).ToString();
                                this.logger.Debug("直播流重定向到 {Host}", new Uri(fullUrl).Authority);
                            }
                            streamHostInfoBuilder.Append('\n');
                            break;
                        }
                    default:
                        using (resp)
                        {
                            var retry = resp.Headers.RetryAfter;
                            var until = retry?.Date ?? (retry?.Delta is { } delay ? DateTimeOffset.UtcNow.Add(delay) : (DateTimeOffset?)null);
                            throw new StreamHttpException(resp.StatusCode, resp.ReasonPhrase, until);
                        }
                }
            }
            throw new IOException("直播线路跳转次数过多");
        }
        #endregion
    }

    internal sealed class RecordingRoutesDeferredException : Exception
    {
        internal RecordingRoutesDeferredException(DateTimeOffset retryAfter) => this.RetryAfter = retryAfter;
        internal DateTimeOffset RetryAfter { get; }
    }
}
