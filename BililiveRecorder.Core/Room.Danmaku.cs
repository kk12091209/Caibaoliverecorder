using System;
using System.IO;
using System.Threading;
using System.Threading.Tasks;
using BililiveRecorder.Core.Danmaku;
using BililiveRecorder.Core.Event;
using BililiveRecorder.Core.Recording;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;
using Polly;
using Serilog.Events;

namespace BililiveRecorder.Core
{
    internal partial class Room
    {
        // All file transitions are serialized with the video-task owner. A bridged
        // file remains open for chat but has no active media clock subscription.
        private RecordFileOpeningEventArgs? danmakuFile;
        private IRecordingClockSource? clockSource;
        private Action<RecordingClockSample>? clockObserver;
        private Guid? recoveryStopTask;
        private Guid? retiredChatTask;
        private bool bridgingChat;

        private bool ChatEnabled => !this.disposedValue && this.Streaming && this.RoomConfig.RecordDanmaku;

        // Caller owns recordStartLock and has checked that task is still current.
        private void OpenDanmakuFile(IRecordTask task, RecordFileOpeningEventArgs file)
        {
            if (!this.ChatEnabled || !this.AutoRecordForThisSession || this.retiredChatTask == task.SessionId)
            {
                this.EndDanmaku();
                return;
            }

            this.DetachMediaClock();
            var clock = task as IRecordingClockSource;
            var writer = this.basicDanmakuWriter as IClockedDanmakuWriter;
            // A split within one task is not a recovered connection.
            var resumingVideo = this.bridgingChat && this.danmakuFile?.SessionId != task.SessionId &&
                writer?.Bridging == true;
            this.bridgingChat = false;
            var path = Path.ChangeExtension(file.FullPath, "xml");
            if (clock != null) writer?.StartClock();
            (file.DanmakuFileCreated, file.DanmakuCreatedUnixMs) = this.basicDanmakuWriter.EnableWithPath(path, this);
            this.danmakuFile = file.DanmakuFileCreated ? file : null;
            if (file.DanmakuFileCreated && clock != null && writer != null)
                this.AttachMediaClock(task, file, clock, writer, resumingVideo);
        }

        private void AttachMediaClock(IRecordTask task, RecordFileOpeningEventArgs file,
            IRecordingClockSource clock, IClockedDanmakuWriter writer, bool resumingVideo)
        {
            void Observe(RecordingClockSample sample)
            {
                // Never block the video writer or forward a late sample from the prior file.
                if (!Monitor.TryEnter(this.recordStartLock)) return;
                try
                {
                    if (!ReferenceEquals(this.danmakuFile, file) || !ReferenceEquals(this.clockSource, clock) ||
                        !ReferenceEquals(this.recordTask, task)) return;
                    writer.Observe(sample);
                    if (!resumingVideo || !sample.Reliable) return;
                    resumingVideo = false;
                    if (this.ChatEnabled && this.AutoRecordForThisSession && this.recordingLiveTime == this.liveTime &&
                        !task.OutputDiskFull && this.diskFullSessionId == null)
                        this.danmakuRetry.VideoRecovered(this.danmakuClock.Elapsed);
                }
                finally { Monitor.Exit(this.recordStartLock); }
            }

            this.clockSource = clock;
            this.clockObserver = Observe;
            clock.ClockSample += this.clockObserver;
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
                this.ChatEnabled &&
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

        private int? OnDanmakuDisconnected(bool transportInterrupted)
        {
            // During video recovery only the still-open, unexpired journal
            // qualifies. Explicit stops close it under the same room lock.
            lock (this.recordStartLock)
            {
                var recording = this.ChatEnabled &&
                    ((this.Recording && this.AutoRecordForThisSession) ||
                     this.basicDanmakuWriter is IClockedDanmakuWriter { Bridging: true });
                return this.danmakuRetry.Disconnected(this.danmakuClock.Elapsed, this.RoomConfig.TimingDanmakuRetry,
                    recording, transportInterrupted);
            }
        }

        private void StartDanmakuConnection(Api.Danmaku.StatusChangedEventArgs? disconnected = null)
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

                this.StartDanmakuConnection(e);
            }
        }
    }
}
