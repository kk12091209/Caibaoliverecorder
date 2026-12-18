using System;
using System.Collections.Generic;
using System.ComponentModel;
using System.IO;
using System.Net.Http;
using System.Runtime.CompilerServices;
using System.Text.RegularExpressions;
using System.Threading;
using System.Threading.Tasks;
using BililiveRecorder.Core.Api;
using BililiveRecorder.Core.Config;
using BililiveRecorder.Core.Config.V3;
using BililiveRecorder.Core.Danmaku;
using BililiveRecorder.Core.Event;
using BililiveRecorder.Core.Recording;
using BililiveRecorder.Core.Scripting;
using BililiveRecorder.Core.Templating;
using Microsoft.Extensions.DependencyInjection;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Polly;
using Serilog;
using Serilog.Events;
using Timer = System.Timers.Timer;

namespace BililiveRecorder.Core
{
    internal class Room : IRoom, IRecordingRecoveryRoom
    {
        private readonly string? diskPermitRoot = Environment.GetEnvironmentVariable("CAIBO_RECORDING_LATCH_DIR");
        private RecordingDiskPermit diskPermit;
        private int? verifiedPermitRoomId;
        private bool diskStopPersisted;
        private Guid? diskFullSessionId;

        private readonly object recordStartLock = new object();
        private readonly SemaphoreSlim recordRetryDelaySemaphoreSlim = new SemaphoreSlim(1, 1);
        private readonly Timer timer;
        private Task<bool>? pendingRoomInfo;
        private long liveSignalVersion;
        private static readonly bool measureOpening = Environment.GetEnvironmentVariable("CAIBO_MEASURE_BILIBILI_OPENING") == "1";

        private readonly IServiceScope scope;
        private readonly ILogger loggerWithoutContext;
        private readonly IDanmakuClient danmakuClient;
        private readonly IApiClient apiClient;
        private readonly IBasicDanmakuWriter basicDanmakuWriter;
        private readonly IRecordTaskFactory recordTaskFactory;
        private readonly UserScriptRunner userScriptRunner;
        private readonly CancellationTokenSource cts;
        private readonly CancellationToken ct;

        private ILogger logger;
        private volatile bool disposedValue;

        private int shortId;
        private string name = string.Empty;
        private long uid;
        private string title = string.Empty;
        private string areaNameParent = string.Empty;
        private string areaNameChild = string.Empty;
        private bool danmakuConnected;
        private bool streaming;
        private bool autoRecordForThisSession = true;
        private bool nextRecordShouldUseRawMode = false;

        private IRecordTask? recordTask;
        // All file transitions are serialized with the video-task owner. A bridged
        // file remains open for chat but has no active media clock subscription.
        private RecordFileOpeningEventArgs? danmakuFile;
        private IRecordingClockSource? clockSource;
        private Action<RecordingClockSample>? clockObserver;
        private Guid? recoveryStopTask;
        private Guid? retiredChatTask;
        private bool bridgingChat;
        private string? liveTime;
        private string? recordingLiveTime;
        private string? lastRecordedLiveTime;
        internal RecordingRouteRecovery RouteRecovery { get; } = new();

        internal bool TryStageBackup(IRecordTask recording, BilibiliBackupProbe backup)
        {
            lock (this.recordStartLock)
            {
                if (this.disposedValue || !this.Streaming || !this.AutoRecordForThisSession ||
                    !ReferenceEquals(this.recordTask, recording) || this.recordingLiveTime != this.liveTime)
                    return false;
                this.RouteRecovery.StageBackup(backup);
                return true;
            }
        }
        private readonly Api.Danmaku.DanmakuReconnectPolicy danmakuRetry = new();
        private readonly System.Diagnostics.Stopwatch danmakuClock = System.Diagnostics.Stopwatch.StartNew();
        private readonly ManualResetEventSlim danmakuConnectHoldOff = new();

        private static readonly HttpClient coverDownloadHttpClient = new HttpClient();

        static Room()
        {
            coverDownloadHttpClient.Timeout = TimeSpan.FromSeconds(10);
            coverDownloadHttpClient.DefaultRequestHeaders.UserAgent.Clear();
        }

        public Room(IServiceScope scope, RoomConfig roomConfig, int initDelayFactor, ILogger logger, IDanmakuClient danmakuClient, IApiClient apiClient, IBasicDanmakuWriter basicDanmakuWriter, IRecordTaskFactory recordTaskFactory, UserScriptRunner userScriptRunner)
        {
            this.scope = scope ?? throw new ArgumentNullException(nameof(scope));
            this.RoomConfig = roomConfig ?? throw new ArgumentNullException(nameof(roomConfig));
            this.loggerWithoutContext = logger?.ForContext<Room>() ?? throw new ArgumentNullException(nameof(logger));
            this.logger = this.loggerWithoutContext.ForContext(LoggingContext.RoomId, this.RoomConfig.RoomId);
            this.danmakuClient = danmakuClient ?? throw new ArgumentNullException(nameof(danmakuClient));
            this.apiClient = apiClient ?? throw new ArgumentNullException(nameof(apiClient));
            this.basicDanmakuWriter = basicDanmakuWriter ?? throw new ArgumentNullException(nameof(basicDanmakuWriter));
            this.recordTaskFactory = recordTaskFactory ?? throw new ArgumentNullException(nameof(recordTaskFactory));
            this.userScriptRunner = userScriptRunner ?? throw new ArgumentNullException(nameof(userScriptRunner));

            this.diskPermit = new RecordingDiskPermit(this.diskPermitRoot, roomConfig.RoomId);
            try
            {
                if (this.diskPermit.IsStopped()) this.diskFullSessionId = Guid.NewGuid();
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
            {
                this.logger.Warning(ex, "暂时无法读取原片录制许可，将在开始前重新核实。");
            }

            this.timer = new Timer(this.RoomConfig.TimingCheckInterval * 1000d);
            this.cts = new CancellationTokenSource();
            this.ct = this.cts.Token;

            this.PropertyChanged += this.Room_PropertyChanged;
            this.RoomConfig.PropertyChanged += this.RoomConfig_PropertyChanged;

            this.timer.Elapsed += this.Timer_Elapsed;

            this.danmakuClient.StatusChanged += this.DanmakuClient_StatusChanged;
            this.danmakuClient.DanmakuReceived += this.DanmakuClient_DanmakuReceived;
            this.danmakuClient.BeforeHandshake = this.DanmakuClient_BeforeHandshake;

            _ = this.StartMonitoringAsync(initDelayFactor);
        }

        private async Task StartMonitoringAsync(int initDelayFactor)
        {
            try
            {
                await Task.Delay(1500 + (initDelayFactor * 500), this.ct).ConfigureAwait(false);
            }
            catch (OperationCanceledException) when (this.ct.IsCancellationRequested)
            {
                return;
            }
            lock (this.recordStartLock)
            {
                if (this.disposedValue) return;
                this.timer.Start();
            }
            await this.RefreshRoomInfoAsync().ConfigureAwait(false);
        }

        public int ShortId { get => this.shortId; private set => this.SetField(ref this.shortId, value); }
        public string Name { get => this.name; private set => this.SetField(ref this.name, value); }
        public long Uid { get => this.uid; private set => this.SetField(ref this.uid, value); }
        public string Title { get => this.title; private set => this.SetField(ref this.title, value); }
        public string AreaNameParent { get => this.areaNameParent; private set => this.SetField(ref this.areaNameParent, value); }
        public string AreaNameChild { get => this.areaNameChild; private set => this.SetField(ref this.areaNameChild, value); }

        public JObject? RawBilibiliApiJsonData { get; private set; }

        public bool Streaming { get => this.streaming; private set => this.SetField(ref this.streaming, value); }
        public Guid? RecordingTaskId => this.recordTask?.SessionId;

        public bool AutoRecordForThisSession { get => this.DiskFullSessionId is null && this.autoRecordForThisSession; private set => this.SetField(ref this.autoRecordForThisSession, value); }

        public bool DanmakuConnected { get => this.danmakuConnected; private set => this.SetField(ref this.danmakuConnected, value); }

        public Guid? DiskFullSessionId { get { lock (this.recordStartLock) return this.diskFullSessionId; } }
        public string? RecordingStopReason => this.DiskFullSessionId.HasValue ? "disk_full" : null;

        private void SetDiskFullSession(Guid? id)
        {
            if (this.diskFullSessionId == id) return;
            if (id.HasValue) this.EndDanmaku(retireTask: true);
            this.diskFullSessionId = id;
            this.OnPropertyChanged(nameof(this.DiskFullSessionId));
            this.OnPropertyChanged(nameof(this.RecordingStopReason));
            this.OnPropertyChanged(nameof(this.AutoRecordForThisSession));
        }

        internal void StopForDiskFull(IRecordTask task)
        {
            lock (this.recordStartLock)
            {
                if (!ReferenceEquals(this.recordTask, task)) return;
                this.lastRecordedLiveTime = null;
                if (!this.diskStopPersisted)
                {
                    try
                    {
                        this.diskPermit.Stop();
                        this.diskStopPersisted = true;
                    }
                    catch (Exception ex) when (ex is IOException or UnauthorizedAccessException)
                    {
                        this.logger.Error(ex, "原片存储空间不足，已停止录制。暂时无法保存跨重启停止状态。");
                    }
                }
                this.SetDiskFullSession(task.SessionId);
            }
        }

        public void ResumeAfterDiskFull(Guid sessionId)
        {
            lock (this.recordStartLock)
            {
                if (this.disposedValue || this.recordTask != null || this.diskFullSessionId != sessionId) return;
                this.diskPermit.Clear();
                this.diskStopPersisted = false;
                this.SetDiskFullSession(null);
                this.StartRecord();
            }
        }

        public bool Recording => this.recordTask != null;
        public bool RecordingHasOutput => this.recordTask?.HasRecordedOutput == true;
        public bool RecordingPolicyContinuation => this.Streaming && this.liveTime != null &&
            this.liveTime == this.lastRecordedLiveTime;

        public RoomConfig RoomConfig { get; }
        public RoomStats Stats { get; } = new RoomStats();

        public Guid ObjectId { get; } = Guid.NewGuid();

        public event EventHandler<RecordSessionStartedEventArgs>? RecordSessionStarted;
        public event EventHandler<RecordSessionEndedEventArgs>? RecordSessionEnded;
        public event EventHandler<RecordFileOpeningEventArgs>? RecordFileOpening;
        public event EventHandler<RecordFileClosedEventArgs>? RecordFileClosed;
        public event EventHandler<IOStatsEventArgs>? IOStats;
        public event EventHandler<RecordingStatsEventArgs>? RecordingStats;
        public event PropertyChangedEventHandler? PropertyChanged;

        public void SplitOutput()
        {
            if (this.disposedValue)
                return;

            lock (this.recordStartLock)
            {
                this.recordTask?.SplitOutput();
            }
        }

        public void StartRecord()
        {
            if (this.disposedValue)
                return;

            lock (this.recordStartLock)
            {
                if (this.diskFullSessionId.HasValue) return;
                this.AutoRecordForThisSession = true;

                _ = Task.Run(() =>
                {
                    try
                    {
                        // 手动触发录制，启动录制前再刷新一次房间信息
                        this.CreateAndStartNewRecordTask(skipFetchRoomInfo: false);
                    }
                    catch (Exception ex)
                    {
                        this.logger.Write(ex is ExecutionRejectedException ? LogEventLevel.Verbose : LogEventLevel.Warning, ex, "尝试开始录制时出错");
                    }
                });
            }
        }

        public void StopRecord() => this.StopRecord(null);

        public void StopRecord(Guid? expectedTaskId) => this.StopRecord(expectedTaskId, recovery: false);

        public void StopForRecordingRecovery(Guid expectedTaskId) => this.StopRecord(expectedTaskId, recovery: true);

        private void StopRecord(Guid? expectedTaskId, bool recovery)
        {
            if (this.disposedValue)
                return;

            lock (this.recordStartLock)
            {
                // A delayed recovery request must not stop a replacement task or disarm an idle room.
                var task = this.recordTask;
                if (expectedTaskId.HasValue && task?.SessionId != expectedTaskId)
                    return;

                if (recovery && (this.AutoRecordForThisSession || this.recoveryStopTask == expectedTaskId))
                    this.recoveryStopTask = expectedTaskId;
                else
                    this.EndDanmaku(retireTask: true);
                this.AutoRecordForThisSession = false;
                this.lastRecordedLiveTime = null;
                this.RouteRecovery.Reset();
                task?.RequestStop();
            }
        }

        public async Task RefreshRoomInfoAsync()
        {
            if (this.disposedValue)
                return;

            try
            {
                await this.FetchRoomInfoAsync().ConfigureAwait(false);

                this.StartDamakuConnection();
            }
            catch (Exception ex)
            {
                this.logger.Write(ex is ExecutionRejectedException ? LogEventLevel.Verbose : LogEventLevel.Warning, ex, "刷新房间信息时出错");
            }
        }

        public async Task<bool> ProbeAutomaticRecordingAsync()
        {
            if (this.disposedValue || !this.RoomConfig.AutoRecord || this.RecordingHasOutput)
                return true;
            try
            {
                if (!await this.FetchRoomInfoAsync().ConfigureAwait(false))
                    return false;
                this.StartDamakuConnection();
                lock (this.recordStartLock)
                {
                    if (this.RoomConfig.AutoRecord && this.AutoRecordForThisSession)
                        this.CreateAndStartNewRecordTask(skipFetchRoomInfo: true);
                }
                return true;
            }
            catch (Exception ex)
            {
                this.logger.Debug(ex, "自动录制补查暂未完成");
                return false;
            }
        }

        #region Recording

        private Task<bool> FetchRoomInfoAsync()
        {
            lock (this.recordStartLock)
            {
                if (this.disposedValue) return Task.FromResult(false);
                if (this.pendingRoomInfo is { IsCompleted: false }) return this.pendingRoomInfo;
                return this.pendingRoomInfo = this.FetchRoomInfoCoreAsync(this.liveSignalVersion);
            }
        }

        private async Task<bool> FetchRoomInfoCoreAsync(long signalAtRequest)
        {
            var room = (await this.apiClient.GetRoomInfoAsync(this.RoomConfig.RoomId).ConfigureAwait(false)).Data;
            if (room == null) return false;
            lock (this.recordStartLock)
            {
                // A room-info response in flight must not undo a newer LIVE or
                // PREPARING push. The next probe can obtain a fresh snapshot.
                if (this.disposedValue || signalAtRequest != this.liveSignalVersion && (room.Room.LiveStatus == 1) != this.Streaming) return false;
                this.logger.Debug("拉取房间信息成功: {@room}", room);

                this.BindDiskPermit(room.Room.RoomId, room.Room.ShortId);
                this.RoomConfig.RoomId = room.Room.RoomId;
                this.ShortId = room.Room.ShortId;
                this.Uid = room.Room.Uid;
                this.Title = room.Room.Title;
                this.AreaNameParent = room.Room.ParentAreaName;
                this.AreaNameChild = room.Room.AreaName;
                var liveStart = room.RawBilibiliApiJsonData?["room_info"]?["live_time"]?.ToString();
                var previousLiveTime = this.liveTime;
                this.liveTime = room.Room.LiveStatus == 1 && !string.IsNullOrEmpty(liveStart) && liveStart != "0"
                    ? liveStart : null;
                if (room.Room.LiveStatus != 1 || previousLiveTime != null && this.liveTime != null && previousLiveTime != this.liveTime)
                {
                    this.RouteRecovery.Reset();
                    this.EndDanmaku(retireTask: true);
                }
                if (this.lastRecordedLiveTime != this.liveTime)
                    this.lastRecordedLiveTime = null;
                this.Name = room.User.BaseInfo.Name;
                this.RawBilibiliApiJsonData = room.RawBilibiliApiJsonData;
                this.danmakuConnectHoldOff.Set();
                this.SetStreaming(room.Room.LiveStatus == 1, fromRoomInfo: true);
                return true;
            }
        }

        // Called under recordStartLock from the push and room-info paths.
        private void SetStreaming(bool streaming, bool fromRoomInfo)
        {
            if (this.Streaming == streaming) return;
            this.Streaming = streaming;
            if (!streaming)
            {
                this.EndDanmaku(retireTask: true);
                this.AutoRecordForThisSession = true;
                return;
            }
            if (!this.RoomConfig.AutoRecord || !this.AutoRecordForThisSession) return;
            if (measureOpening)
                this.logger.Information("检测到开播；来源 {Source}；平台开播时间 {LiveTime}",
                    fromRoomInfo ? "查房" : "LIVE", this.liveTime ?? "未知");
            this.CreateAndStartNewRecordTask(skipFetchRoomInfo: fromRoomInfo);
        }

        // Bilibili can resolve a short room number to its permanent id. Only the
        // permanent id may receive a new recording permit.
        private void BindDiskPermit(int roomId, int shortId)
        {
            lock (this.recordStartLock)
            {
                if (this.verifiedPermitRoomId == roomId) return;
                var canonical = new RecordingDiskPermit(this.diskPermitRoot, roomId);
                if (shortId > 0 && shortId != roomId)
                {
                    var alias = new RecordingDiskPermit(this.diskPermitRoot, shortId);
                    if (alias.IsStopped())
                    {
                        if (canonical.Prepare()) canonical.Stop();
                        alias.Clear();
                    }
                }
                var stopped = canonical.IsStopped();
                this.diskPermit = canonical;
                this.verifiedPermitRoomId = roomId;
                if (stopped && !this.diskFullSessionId.HasValue)
                    this.SetDiskFullSession(Guid.NewGuid());
            }
        }

        public void MarkNextRecordShouldUseRawMode()
        {
            this.nextRecordShouldUseRawMode = true;
        }

        private static readonly TimeSpan TitleRegexMatchTimeout = TimeSpan.FromSeconds(0.5);

        /// <exception cref="ArgumentException" />
        /// <exception cref="RegexMatchTimeoutException" />
        private bool DoesTitleAllowRecord()
        {
            // 按新行分割的正则表达式
            var patterns = this.RoomConfig.TitleFilterPatterns?.Split(new[] { '\r', '\n' }, StringSplitOptions.RemoveEmptyEntries);

            if (patterns is null || patterns.Length == 0)
                return true;

            foreach (var pattern in patterns)
            {
                if (Regex.IsMatch(input: this.Title, pattern: pattern, options: RegexOptions.None, matchTimeout: TitleRegexMatchTimeout))
                    return false;
            }

            return true;
        }

        ///
        private void CreateAndStartNewRecordTask(bool skipFetchRoomInfo = false)
        {
            lock (this.recordStartLock)
            {
                if (this.disposedValue)
                    return;

                if (!this.Streaming)
                    return;

                if (this.recordTask != null || this.diskFullSessionId.HasValue)
                    return;

                try
                {
                    if (!this.DoesTitleAllowRecord())
                    {
                        this.EndDanmaku();
                        this.logger.Information("标题匹配到跳过录制设置中的规则，不录制");
                        return;
                    }
                }
                catch (Exception ex)
                {
                    this.logger.Warning(ex, "检查标题是否匹配跳过录制正则表达式时出错");
                }

                var task = this.recordTaskFactory.CreateRecordTask(this, this.nextRecordShouldUseRawMode ? RecordMode.RawData : null);
                this.nextRecordShouldUseRawMode = false;

                task.IOStats += this.RecordTask_IOStats;
                task.RecordingStats += this.RecordTask_RecordingStats;
                task.RecordFileOpening += this.RecordTask_RecordFileOpening;
                task.RecordFileClosed += this.RecordTask_RecordFileClosed;
                task.RecordSessionEnded += this.RecordTask_RecordSessionEnded;
                this.recordTask = task;
                this.Stats.Reset();
                this.OnPropertyChanged(nameof(this.Recording));

                _ = Task.Run(async () =>
                {
                    try
                    {
                        if (!skipFetchRoomInfo || this.verifiedPermitRoomId == null || RecordingPolicy.FilePath != null && this.Uid <= 0)
                        {
                            if (!await this.FetchRoomInfoAsync() && !await this.FetchRoomInfoAsync())
                                throw new IOException("尚未获得最新直播间状态。");
                        }

                        if (!RecordingPolicy.Allows(this.Uid, this.RecordingPolicyContinuation))
                        {
                            lock (this.recordStartLock)
                            {
                                if (!ReferenceEquals(this.recordTask, task)) return;
                                this.EndDanmaku();
                                this.recordTask = null;
                            }
                            this.OnPropertyChanged(nameof(this.Recording));
                            return;
                        }
                        lock (this.recordStartLock)
                        {
                            if (this.verifiedPermitRoomId == null)
                                throw new IOException("尚未核实录制房间，稍后重试。");
                            if (this.diskFullSessionId.HasValue || !this.diskPermit.Prepare())
                            {
                                this.SetDiskFullSession(this.diskFullSessionId ?? Guid.NewGuid());
                                this.recordTask = null;
                                this.OnPropertyChanged(nameof(this.Recording));
                                return;
                            }
                            this.recordingLiveTime = this.liveTime;
                        }
                        if (measureOpening) this.logger.Information("开始请求直播流；录制任务 {RecordingTaskId}", task.SessionId);
                        await task.StartAsync();
                    }
                    catch (RecordingRoutesDeferredException deferred)
                    {
                        this.recordTask = null;
                        this.OnPropertyChanged(nameof(this.Recording));
                        this.logger.Information("当前直播线路均要求稍后重试，最早可用时间 {RetryAfter}", deferred.RetryAfter);
                        _ = this.RestartAfterRecordTaskFailedAsync(RestartRecordingReason.GenericRetry, deferred.RetryAfter);
                        return;
                    }
                    catch (NoMatchingQnValueException)
                    {
                        this.recordTask = null;
                        this.OnPropertyChanged(nameof(this.Recording));

                        // 无匹配的画质，重试录制之前等待更长时间
                        _ = Task.Run(() => this.RestartAfterRecordTaskFailedAsync(RestartRecordingReason.NoMatchingQnValue));

                        return;
                    }
                    catch (Exception ex)
                    {
                        this.logger.Write(ex is ExecutionRejectedException ? LogEventLevel.Verbose : LogEventLevel.Warning, ex, "启动录制出错");

                        // StartRecordingLoop can fail before a file-opening event exists.
                        if (task.OutputDiskFull)
                        {
                            this.RecordTask_RecordSessionEnded(task, EventArgs.Empty);
                            return;
                        }
                        this.recordTask = null;
                        this.OnPropertyChanged(nameof(this.Recording));

                        if (ex is BilibiliApiResponseCodeNotZeroException notzero && notzero.Code == 19002005)
                        {
                            // 房间已加密
                            this.logger.Warning("房间已加密，无密码获取不到直播流，本次不再自动重试启动录制。");
                            return;
                        }
                        else
                        {
                            // 请求直播流出错时的重试逻辑
                            _ = Task.Run(() => this.RestartAfterRecordTaskFailedAsync(RestartRecordingReason.GenericRetry));
                            return;
                        }
                    }

                    RecordSessionStarted?.Invoke(this, new RecordSessionStartedEventArgs(this)
                    {
                        SessionId = this.recordTask.SessionId,
                        Qn = this.recordTask.Qn,
                        QnDescription = StreamQualityNumber.MapToString(this.recordTask.Qn),
                    });
                });
            }
        }

        ///
        private async Task RestartAfterRecordTaskFailedAsync(RestartRecordingReason restartRecordingReason, DateTimeOffset? routeRetryAfter = null)
        {
            if (this.disposedValue)
                return;
            if (!this.Streaming || !this.AutoRecordForThisSession)
                return;

            try
            {
                if (!await this.recordRetryDelaySemaphoreSlim.WaitAsync(0).ConfigureAwait(false))
                    return;

                try
                {
                    uint delay;
                    if (routeRetryAfter is { } until)
                    {
                        // Fetch a fresh signed source list at expiry, or at the normal interval if the
                        // service may advertise a different available route before then.
                        var untilMs = Math.Max(0, Math.Ceiling((until - DateTimeOffset.UtcNow).TotalMilliseconds));
                        delay = (uint)Math.Min(untilMs, Math.Max(1000u, this.RoomConfig.TimingStreamRetry));
                    }
                    else
                    {
                        delay = restartRecordingReason switch
                        {
                            RestartRecordingReason.GenericRetry => this.RoomConfig.HasExplicitStreamRetry ? this.RoomConfig.TimingStreamRetry :
                                this.RouteRecovery.NextRetryDelay(this.RoomConfig.TimingStreamRetry, this.RoomConfig.RoomId),
                            RestartRecordingReason.NoMatchingQnValue => this.RoomConfig.TimingStreamRetryNoQn * 1000,
                            _ => throw new InvalidOperationException()
                        };
                    }
                    await Task.Delay((int)Math.Min(delay, int.MaxValue), this.ct).ConfigureAwait(false);
                }
                catch (TaskCanceledException)
                {
                    // 房间已经被删除
                    return;
                }
                finally
                {
                    _ = this.recordRetryDelaySemaphoreSlim.Release();
                }

                // 如果状态是非直播中，跳过重试尝试。当状态切换到直播中时会开始新的录制任务。
                if (!this.Streaming || !this.AutoRecordForThisSession)
                    return;

                // 启动录制时更新房间信息
                if (this.Streaming && this.AutoRecordForThisSession)
                    this.CreateAndStartNewRecordTask(skipFetchRoomInfo: false);
            }
            catch (Exception ex)
            {
                this.logger.Write(ex is ExecutionRejectedException ? LogEventLevel.Verbose : LogEventLevel.Warning, ex, "重试开始录制时出错");
                _ = Task.Run(() => this.RestartAfterRecordTaskFailedAsync(restartRecordingReason));
            }
        }

        private int? OnDanmakuDisconnected(bool transportInterrupted)
        {
            // During video recovery only the still-open, unexpired journal
            // qualifies. Explicit stops close it under the same room lock.
            lock (this.recordStartLock)
            {
                var recording = !this.disposedValue && this.Streaming && this.RoomConfig.RecordDanmaku &&
                    ((this.Recording && this.AutoRecordForThisSession) ||
                     this.basicDanmakuWriter is IClockedDanmakuWriter { Bridging: true });
                return this.danmakuRetry.Disconnected(this.danmakuClock.Elapsed, this.RoomConfig.TimingDanmakuRetry,
                    recording, transportInterrupted);
            }
        }

        private void StartDamakuConnection(Api.Danmaku.StatusChangedEventArgs? disconnected = null)
        {
            if (this.disposedValue) return;
            var delay = disconnected is null
                ? this.danmakuRetry.Poll()
                : this.OnDanmakuDisconnected(disconnected.TransportInterrupted);
            if (!delay.HasValue) return;
            _ = Task.Run(async () =>
            {
                while (delay.HasValue && !this.disposedValue && !this.ct.IsCancellationRequested)
                {
                    var failed = false;
                    var transportFailure = false;
                    try
                    {
                        if (delay.Value > 0 && await this.danmakuRetry.WaitForRetryAsync(delay.Value, this.ct).ConfigureAwait(false))
                            this.logger.Information("[DanmakuLifecycle] room={RoomId} event=video-recovered-retry", this.RoomConfig.RoomId);
                        // Wait for the first room-info response so the handshake has the streamer UID.
                        if (this.danmakuConnectHoldOff.Wait(TimeSpan.FromSeconds(2), this.ct))
                            await this.danmakuClient.ConnectAsync(this.RoomConfig.RoomId, this.RoomConfig.DanmakuTransport, this.RoomConfig.NetworkTransportBindAddress, this.RoomConfig.NetworkTransportAllowedAddressFamily, this.ct).ConfigureAwait(false);
                        else
                            this.logger.Debug("暂无房间信息，不连接弹幕服务器");
                    }
                    catch (OperationCanceledException) when (this.ct.IsCancellationRequested) { return; }
                    catch (Exception ex)
                    {
                        if (this.disposedValue || this.ct.IsCancellationRequested) return;
                        failed = true;
                        transportFailure = Api.Danmaku.DanmakuClient.IsTransportFailure(ex);
                        this.logger.Write(ex is ExecutionRejectedException ? LogEventLevel.Verbose : LogEventLevel.Warning, ex, "连接弹幕服务器时出错");
                    }
                    delay = this.danmakuRetry.FinishAttempt(failed, this.RoomConfig.TimingDanmakuRetry, transportFailure);
                }
            });
        }

        #endregion

        #region Event Handlers

        ///
        private void RecordTask_IOStats(object? sender, IOStatsEventArgs e)
        {
            this.logger.Verbose("IO stats: {@stats}", e);

            this.Stats.StreamHost = e.StreamHost;
            this.Stats.StartTime = e.StartTime;
            this.Stats.EndTime = e.EndTime;
            this.Stats.Duration = e.Duration;
            this.Stats.NetworkBytesDownloaded = e.NetworkBytesDownloaded;
            this.Stats.NetworkMbps = e.NetworkMbps;
            this.Stats.DiskWriteDuration = e.DiskWriteDuration;
            this.Stats.DiskBytesWritten = e.DiskBytesWritten;
            this.Stats.DiskMBps = e.DiskMBps;

            IOStats?.Invoke(this, e);
        }

        ///
        private void RecordTask_RecordingStats(object? sender, RecordingStatsEventArgs e)
        {
            this.logger.Verbose("Recording stats: {@stats}", e);

            this.Stats.SessionDuration = TimeSpan.FromMilliseconds(e.SessionDuration);
            this.Stats.TotalInputBytes = e.TotalInputBytes;
            this.Stats.TotalOutputBytes = e.TotalOutputBytes;
            this.Stats.CurrentFileSize = e.CurrentFileSize;
            this.Stats.SessionMaxTimestamp = TimeSpan.FromMilliseconds(e.SessionMaxTimestamp);
            this.Stats.FileMaxTimestamp = TimeSpan.FromMilliseconds(e.FileMaxTimestamp);
            this.Stats.AddedDuration = e.AddedDuration;
            this.Stats.PassedTime = e.PassedTime;
            this.Stats.DurationRatio = e.DurationRatio;

            this.Stats.InputVideoBytes = e.InputVideoBytes;
            this.Stats.InputAudioBytes = e.InputAudioBytes;

            this.Stats.OutputVideoFrames = e.OutputVideoFrames;
            this.Stats.OutputAudioFrames = e.OutputAudioFrames;
            this.Stats.OutputVideoBytes = e.OutputVideoBytes;
            this.Stats.OutputAudioBytes = e.OutputAudioBytes;

            this.Stats.TotalInputVideoBytes = e.TotalInputVideoBytes;
            this.Stats.TotalInputAudioBytes = e.TotalInputAudioBytes;

            this.Stats.TotalOutputVideoFrames = e.TotalOutputVideoFrames;
            this.Stats.TotalOutputAudioFrames = e.TotalOutputAudioFrames;
            this.Stats.TotalOutputVideoBytes = e.TotalOutputVideoBytes;
            this.Stats.TotalOutputAudioBytes = e.TotalOutputAudioBytes;

            RecordingStats?.Invoke(this, e);
        }

        private void DetachMediaClock()
        {
            if (this.clockSource != null) this.clockSource.ClockSample -= this.clockObserver;
            this.clockObserver = null;
            this.clockSource = null;
        }

        // Called with recordStartLock held. Explicit stops and broadcast changes
        // must also close a writer left alive between two recording tasks.
        private void EndDanmaku(bool retireTask = false)
        {
            this.danmakuRetry.EndRecording();
            this.recoveryStopTask = null;
            if (this.danmakuFile == null) return;
            if (retireTask) this.retiredChatTask = this.danmakuFile.SessionId;
            this.bridgingChat = false;
            this.DetachMediaClock();
            this.danmakuFile = null;
            this.basicDanmakuWriter.Disable();
        }

        private void FinishDanmakuFile(IRecordTask task)
        {
            if (this.danmakuFile?.SessionId != task.SessionId) return;
            if (this.basicDanmakuWriter is IClockedDanmakuWriter writer && task is IRecordingClockSource &&
                !this.disposedValue && this.Streaming && this.RoomConfig.RecordDanmaku &&
                !task.OutputDiskFull && this.diskFullSessionId == null &&
                (this.AutoRecordForThisSession || this.recoveryStopTask == task.SessionId))
            {
                // FileClosed normally precedes SessionEnded. Do not renew the
                // bridge deadline on the second callback.
                if (this.bridgingChat) return;
                this.DetachMediaClock();
                this.bridgingChat = true;
                writer.Bridge();
            }
            else this.EndDanmaku();
        }

        private void RecordTask_RecordFileClosed(object? sender, RecordFileClosedEventArgs e)
        {
            lock (this.recordStartLock)
            {
                if (sender is IRecordTask task && ReferenceEquals(this.recordTask, task) &&
                    this.danmakuFile?.FullPath == e.FullPath)
                    this.FinishDanmakuFile(task);
            }

            RecordFileClosed?.Invoke(this, e);
        }

        ///
        private void RecordTask_RecordFileOpening(object? sender, RecordFileOpeningEventArgs e)
        {
            lock (this.recordStartLock)
            {
                if (sender is not IRecordTask task || !ReferenceEquals(this.recordTask, task)) return;
                if (!this.disposedValue && this.RoomConfig.RecordDanmaku && this.Streaming && this.AutoRecordForThisSession &&
                    this.retiredChatTask != task.SessionId)
                {
                    this.DetachMediaClock();
                    var clock = task as IRecordingClockSource;
                    var writer = this.basicDanmakuWriter as IClockedDanmakuWriter;
                    // A new file on the same task is a split, not proof of
                    // network recovery. Never use a retired or expired bridge.
                    var resumingVideo = this.bridgingChat && this.danmakuFile?.SessionId != task.SessionId &&
                        writer?.Bridging == true;
                    this.bridgingChat = false;
                    var xmlPath = Path.ChangeExtension(e.FullPath, "xml");
                    if (clock != null) writer?.StartClock();
                    (e.DanmakuFileCreated, e.DanmakuCreatedUnixMs) = this.basicDanmakuWriter.EnableWithPath(xmlPath, this);
                    this.danmakuFile = e.DanmakuFileCreated ? e : null;
                    if (e.DanmakuFileCreated && clock != null && writer != null)
                    {
                        this.clockSource = clock;
                        this.clockObserver = sample =>
                        {
                            // A slow room transition may cost a sample but
                            // must not block an otherwise healthy video writer.
                            if (!Monitor.TryEnter(this.recordStartLock)) return;
                            try
                            {
                                if (!ReferenceEquals(this.danmakuFile, e) || !ReferenceEquals(this.clockSource, clock) ||
                                    !ReferenceEquals(this.recordTask, task)) return;
                                writer.Observe(sample);
                                // Clock samples are published only after the
                                // writer commits video. Skip buffered prefixes.
                                if (!resumingVideo || !sample.Reliable) return;
                                resumingVideo = false;
                                if (!this.disposedValue && this.Streaming && this.AutoRecordForThisSession &&
                                    this.RoomConfig.RecordDanmaku && this.recordingLiveTime == this.liveTime &&
                                    !task.OutputDiskFull && this.diskFullSessionId == null)
                                    this.danmakuRetry.VideoRecovered(this.danmakuClock.Elapsed);
                            }
                            finally { Monitor.Exit(this.recordStartLock); }
                        };
                        clock.ClockSample += this.clockObserver;
                    }
                }
                else this.EndDanmaku();
            }

            if (this.RoomConfig.SaveStreamCover)
            {
                _ = Task.Run(() => this.SaveStreamCoverAsync(e.FullPath));
            }

            RecordFileOpening?.Invoke(this, e);
        }

        private async Task SaveStreamCoverAsync(string flvFullPath)
        {
            const int MAX_ATTEMPT = 3;
            var attempt = 0;
        retry:
            try
            {
                var coverUrl = this.RawBilibiliApiJsonData?["room_info"]?["cover"]?.ToObject<string>();

                if (string.IsNullOrWhiteSpace(coverUrl))
                {
                    this.logger.Information("没有直播间封面信息");
                    return;
                }

                var targetPath = Path.ChangeExtension(flvFullPath, "cover" + Path.GetExtension(coverUrl));

                if (File.Exists(targetPath)) return;
                using var stream = await coverDownloadHttpClient.GetStreamAsync(coverUrl).ConfigureAwait(false);
                if (!await WriteStreamCoverAsync(targetPath, stream).ConfigureAwait(false)) return;

                this.logger.Debug("直播间封面已成功从 {CoverUrl} 保存到 {FilePath}", coverUrl, targetPath);
            }
            catch (Exception ex)
            {
                if (attempt++ < MAX_ATTEMPT)
                {
                    this.logger.Debug(ex, "保存直播间封面时出错, 次数 {Attempt}", attempt);
                    goto retry;
                }

                this.logger.Warning(ex, "保存直播间封面时出错");
            }
        }

        internal static async Task<bool> WriteStreamCoverAsync(string targetPath, Stream source)
        {
            var pendingPath = Path.Combine(Path.GetDirectoryName(targetPath)!, Path.GetRandomFileName());
            var pending = new FileStream(pendingPath, FileMode.CreateNew, FileAccess.Write, FileShare.None);
            var published = false;
            try
            {
                using (pending)
                    await source.CopyToAsync(pending).ConfigureAwait(false);
                try { File.Move(pendingPath, targetPath); }
                catch (IOException) when (File.Exists(targetPath)) { return false; }
                published = true;
                return true;
            }
            finally
            {
                if (!published) File.Delete(pendingPath);
            }
        }

        ///
        private void RecordTask_RecordSessionEnded(object? sender, EventArgs e)
        {
            if (sender is not IRecordTask task) return;
            var id = task.SessionId;
            lock (this.recordStartLock)
            {
                if (!ReferenceEquals(this.recordTask, task)) return;
                if (task.OutputDiskFull)
                {
                    this.StopForDiskFull(task);
                    this.RouteRecovery.Reset();
                }
                if (this.AutoRecordForThisSession && this.Streaming && this.recordTask?.HasRecordedOutput == true &&
                    this.recordingLiveTime != null && this.recordingLiveTime == this.liveTime)
                    this.lastRecordedLiveTime = this.recordingLiveTime;
                this.FinishDanmakuFile(task);
                this.recordTask = null;
                if (!task.OutputDiskFull) _ = Task.Run(async () =>
                {
                    await Task.Yield();

                    // 录制结束退出后的重试逻辑
                    // 比 RestartAfterRecordTaskFailedAsync 少了等待时间

                    // 如果状态是非直播中，跳过重试尝试。当状态切换到直播中时会开始新的录制任务。
                    if (!this.Streaming || !this.AutoRecordForThisSession)
                        return;

                    try
                    {
                        // 开始录制前刷新房间信息
                        if (this.Streaming && this.AutoRecordForThisSession)
                            this.CreateAndStartNewRecordTask(skipFetchRoomInfo: false);
                    }
                    catch (Exception ex)
                    {
                        this.logger.Write(LogEventLevel.Warning, ex, "重试开始录制时出错");
                        _ = Task.Run(() => this.RestartAfterRecordTaskFailedAsync(RestartRecordingReason.GenericRetry));
                    }
                });
            }

            this.OnPropertyChanged(nameof(this.Recording));
            this.Stats.Reset();

            RecordSessionEnded?.Invoke(this, new RecordSessionEndedEventArgs(this)
            {
                SessionId = id,
                StopReason = task.OutputDiskFull ? "disk_full" : null,
            });
        }

        private string? DanmakuClient_BeforeHandshake(string json)
        {
            var danmakuAuthenticateWithStreamerUid = this.RoomConfig.DanmakuAuthenticateWithStreamerUid;
            if (danmakuAuthenticateWithStreamerUid)
            {
                var obj = JObject.Parse(json);
                obj["uid"] = this.Uid;
                obj.Remove("key");
                obj.Remove("buvid");
                json = obj.ToString(Formatting.None);
            }

            var scriptUpdatedJson = this.userScriptRunner.CallOnDanmakuHandshake(this.logger, this, json);

            if (scriptUpdatedJson is not null)
                return scriptUpdatedJson;
            else if (danmakuAuthenticateWithStreamerUid)
                return json;
            else
                return null;
        }

        private void DanmakuClient_DanmakuReceived(object? sender, Api.Danmaku.DanmakuReceivedEventArgs e)
        {
            var d = e.Danmaku;

            switch (d.MsgType)
            {
                case Api.Danmaku.DanmakuMsgType.LiveStart:
                    this.logger.Debug("推送直播开始");
                    lock (this.recordStartLock)
                    {
                        if (this.disposedValue) break;
                        this.liveSignalVersion++;
                        this.SetStreaming(true, fromRoomInfo: false);
                    }
                    break;
                case Api.Danmaku.DanmakuMsgType.LiveEnd:
                    this.logger.Debug("推送直播结束");
                    lock (this.recordStartLock)
                    {
                        if (this.disposedValue) break;
                        this.liveSignalVersion++;
                        this.liveTime = null;
                        this.lastRecordedLiveTime = null;
                        this.RouteRecovery.Reset();
                        this.SetStreaming(false, fromRoomInfo: false);
                    }
                    break;
                case Api.Danmaku.DanmakuMsgType.RoomChange:
                    this.logger.Debug("推送房间信息变更, {Title}, {AreaNameParent}, {AreaNameChild}", d.Title, d.ParentAreaName, d.AreaName);
                    this.Title = d.Title ?? this.Title;
                    this.AreaNameParent = d.ParentAreaName ?? this.AreaNameParent;
                    this.AreaNameChild = d.AreaName ?? this.AreaNameChild;
                    break;
                case Api.Danmaku.DanmakuMsgType.RoomLock:
                    this.logger.Information("直播间被封禁");
                    break;
                case Api.Danmaku.DanmakuMsgType.CutOff:
                    this.logger.Information("直播被管理员切断");
                    break;
                default:
                    break;
            }

            _ = this.basicDanmakuWriter.WriteAsync(d);
        }

        private void DanmakuClient_StatusChanged(object? sender, Api.Danmaku.StatusChangedEventArgs e)
        {
            this.DanmakuConnected = e.Connected;
            if (e.Connected)
            {
                this.danmakuRetry.Authenticated(this.danmakuClock.Elapsed);
                this.logger.Information("弹幕服务器已连接");
            }
            else
            {
                this.logger.Information("与弹幕服务器的连接被断开");

                this.StartDamakuConnection(e);
            }
        }

        private void Timer_Elapsed(object? sender, System.Timers.ElapsedEventArgs e)
        {
            if (this.disposedValue) return;
            this.StartDamakuConnection();

            // 如果开启了自动录制 或者 还没有获取过第一次房间信息
            if (this.RoomConfig.AutoRecord || !this.danmakuConnectHoldOff.IsSet)
            {
                _ = Task.Run(async () =>
                {
                    try
                    {
                        // 定时主动检查不需要错误重试
                        if (!await this.FetchRoomInfoAsync().ConfigureAwait(false)) return;

                        // 刚更新了房间信息不需要再获取一次
                        if (this.Streaming && this.AutoRecordForThisSession && this.RoomConfig.AutoRecord)
                            this.CreateAndStartNewRecordTask(skipFetchRoomInfo: true);
                    }
                    catch (Exception) { }
                });
            }
        }


        private void Room_PropertyChanged(object? sender, PropertyChangedEventArgs e)
        {
            switch (e.PropertyName)
            {
                case nameof(this.Title):
                    if (this.RoomConfig.CuttingByTitle)
                    {
                        this.SplitOutput();
                    }
                    break;
                default:
                    break;
            }
        }

        private void RoomConfig_PropertyChanged(object? sender, PropertyChangedEventArgs e)
        {
            switch (e.PropertyName)
            {
                case nameof(this.RoomConfig.RoomId):
                    lock (this.recordStartLock)
                        if (this.danmakuFile?.RoomId != this.RoomConfig.RoomId) this.EndDanmaku(retireTask: true);
                    this.logger = this.loggerWithoutContext.ForContext(LoggingContext.RoomId, this.RoomConfig.RoomId);
                    break;
                case nameof(this.RoomConfig.RecordDanmaku):
                    if (!this.RoomConfig.RecordDanmaku)
                        lock (this.recordStartLock) this.EndDanmaku();
                    break;
                case nameof(this.RoomConfig.TimingCheckInterval):
                    lock (this.recordStartLock)
                    {
                        if (!this.disposedValue) this.timer.Interval = this.RoomConfig.TimingCheckInterval * 1000d;
                    }
                    break;
                case nameof(this.RoomConfig.AutoRecord):
                    if (!this.RoomConfig.AutoRecord)
                    {
                        lock (this.recordStartLock)
                        {
                            this.danmakuRetry.EndRecording();
                            if (this.bridgingChat) this.EndDanmaku();
                        }
                    }
                    else
                    {
                        this.AutoRecordForThisSession = true;

                        // 启动录制时更新一次房间信息
                        if (this.Streaming && this.AutoRecordForThisSession)
                            this.CreateAndStartNewRecordTask(skipFetchRoomInfo: false);
                    }
                    break;
                default:
                    break;
            }
        }

        #endregion

        #region PropertyChanged

        protected void SetField<T>(ref T location, T value, [CallerMemberName] string? propertyName = null)
        {
            if (EqualityComparer<T>.Default.Equals(location, value))
                return;

            location = value;

            if (propertyName != null)
                this.OnPropertyChanged(propertyName);
        }

        protected void OnPropertyChanged(string propertyName) =>
            PropertyChanged?.Invoke(this, new PropertyChangedEventArgs(propertyName: propertyName));

        #endregion

        #region Dispose

        protected virtual void Dispose(bool disposing)
        {
            lock (this.recordStartLock)
            {
                if (this.disposedValue) return;
                this.disposedValue = true;
                if (disposing) this.EndDanmaku();
            }
            if (!disposing) return;
            this.PropertyChanged -= this.Room_PropertyChanged;
            this.RoomConfig.PropertyChanged -= this.RoomConfig_PropertyChanged;
            this.timer.Elapsed -= this.Timer_Elapsed;
            this.timer.Dispose();
            this.cts.Cancel();
            this.cts.Dispose();
            this.recordTask?.RequestStop();
            this.RouteRecovery.Reset();
            this.scope.Dispose();
        }

        // override finalizer only if 'Dispose(bool disposing)' has code to free unmanaged resources
        // ~Room()
        // {
        //     // Do not change this code. Put cleanup code in 'Dispose(bool disposing)' method
        //     Dispose(disposing: false);
        // }

        public void Dispose()
        {
            // Do not change this code. Put cleanup code in 'Dispose(bool disposing)' method
            this.Dispose(disposing: true);
            GC.SuppressFinalize(this);
        }

        #endregion
    }
}
