#if NET8_0_OR_GREATER
using System;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net.Sockets;
using System.Threading;
using System.Threading.Tasks;
using System.Xml.Linq;
using BililiveRecorder.Core.Api;
using BililiveRecorder.Core.Api.Danmaku;
using BililiveRecorder.Core.Api.Model;
using BililiveRecorder.Core.Config;
using BililiveRecorder.Core.Config.V3;
using BililiveRecorder.Core.Event;
using BililiveRecorder.Core.Recording;
using BililiveRecorder.DependencyInjection;
using Microsoft.Extensions.DependencyInjection;
using Newtonsoft.Json.Linq;
using Serilog;
using Xunit;

namespace BililiveRecorder.Core.UnitTests.Recording
{
    // Real Room and BasicDanmakuWriter. Only the two platform inputs are synthetic.
    public sealed class RecordingChatHandoffTests
    {
        [Theory]
        [InlineData("route")]
        [InlineData("watchdog")]
        [InlineData("stop")]
        [InlineData("broadcast")]
        [InlineData("denied")]
        public async Task OnlyReliableVideoFromTheResumedTaskCanWakeChatAsync(string cause)
        {
            using var f = new Fixture();
            var connected = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            var outage = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            var retry = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            var attempts = 0;
            f.Connect = () =>
            {
                switch (Interlocked.Increment(ref attempts))
                {
                    case 1:
                        f.Status(StatusChangedEventArgs.True);
                        connected.SetResult(true);
                        break;
                    case 2:
                        outage.SetResult(true);
                        if (cause == "denied") throw new IOException("authentication-rejected");
                        throw new SocketException((int)SocketError.ConnectionRefused);
                    default:
                        f.Status(StatusChangedEventArgs.True);
                        retry.TrySetResult(true);
                        break;
                }
            };
            var first = await f.StartAsync();
            await connected.Task.WaitAsync(TimeSpan.FromSeconds(3));
            first.Open("first");
            first.Tick();
            f.Status(StatusChangedEventArgs.Interrupted);
            await outage.Task.WaitAsync(TimeSpan.FromSeconds(3));

            // Normal splits, clocks from the previous file and cached video
            // must leave the 9s backoff intact.
            first.Close("first");
            first.Open("split");
            first.Tick();
            var stale = first.Subscriber!;
            if (cause == "watchdog") ((IRecordingRecoveryRoom)f.Room).StopForRecordingRecovery(first.SessionId);
            first.Close("split");
            var ready = f.NextStartAsync();
            first.End();
            if (cause == "watchdog") f.Room.StartRecord();
            var resumed = await ready;
            resumed.Open("resumed");
            var current = resumed.Subscriber!;
            stale(new RecordingClockSample(Stopwatch.GetTimestamp(), 11000, 100, true));
            current(new RecordingClockSample(Stopwatch.GetTimestamp(), 12000, 200, false));
            await Assert.ThrowsAsync<TimeoutException>(() => retry.Task.WaitAsync(TimeSpan.FromMilliseconds(100)));
            if (cause == "stop") f.Room.StopRecord();
            if (cause == "broadcast") { f.Broadcast++; await f.Room.RefreshRoomInfoAsync(); }
            current(new RecordingClockSample(Stopwatch.GetTimestamp(), 12500, 700, true));
            resumed.Tick();
            if (cause is "route" or "watchdog")
                await retry.Task.WaitAsync(TimeSpan.FromSeconds(3));
            else
                await Assert.ThrowsAsync<TimeoutException>(() => retry.Task.WaitAsync(TimeSpan.FromMilliseconds(100)));
            Assert.Equal(cause is "route" or "watchdog" ? 3 : 2, Volatile.Read(ref attempts));
            f.Room.StopRecord();
            resumed.Close("resumed");
            resumed.End();
        }

        [Fact]
        public async Task ClockAndChatFlushWithoutRequiringAnySubsequentTrafficAsync()
        {
            using var f = new Fixture();
            var video = await f.StartAsync();
            video.Open("quiet");
            video.Tick();
            await f.WaitForXmlAsync("quiet", "<cbclock ");
            f.Comment("single-message");
            await f.WaitForXmlAsync("quiet", "single-message");
            video.Close("quiet");
            f.Comment("gap-after-quiet");
            await f.WaitForXmlAsync("quiet", "gap-after-quiet");
            video.Open("resumed");
            f.Comment("first-message");
            await f.WaitForXmlAsync("resumed", "first-message");
            f.Room.StopRecord(video.SessionId);
            video.Close("resumed");
            video.End();
            Assert.Single(f.Xml("quiet").Elements("cbclock"));
            Assert.Equal(new[] { "single-message", "gap-after-quiet" },
                f.Xml("quiet").Elements("d").Select(d => d.Value));
            Assert.Equal("first-message", Assert.Single(f.Xml("resumed").Elements("d")).Value);
        }

        [Theory]
        [InlineData("split")]
        [InlineData("route")]
        [InlineData("watchdog")]
        public async Task OnlyTheCurrentFileReceivesClockSamplesAndTheGapIsJournaledOnceAsync(string cause)
        {
            using var f = new Fixture();
            var first = await f.StartAsync();
            first.Open("first");
            var stale = first.Subscriber;
            Assert.NotNull(stale);
            first.Tick();
            f.Comment("before");
            var recovery = (IRecordingRecoveryRoom)f.Room;
            recovery.StopForRecordingRecovery(Guid.NewGuid());
            Assert.False(first.StopRequested);
            if (cause == "watchdog")
            {
                recovery.StopForRecordingRecovery(first.SessionId);
                Assert.True(first.StopRequested);
            }
            first.Close("first");
            Assert.Null(first.Subscriber);
            var next = first;
            if (cause != "split")
            {
                var ready = f.NextStartAsync();
                first.End();
                if (cause == "watchdog")
                {
                    Assert.False(f.Room.AutoRecordForThisSession);
                    f.Room.StartRecord();
                }
                next = await ready;
            }
            f.Comment("between");
            next.Open("next");
            stale!(new RecordingClockSample(Stopwatch.GetTimestamp(), 1000, 9999, true));
            first.Close("first");
            if (first != next) first.End();
            next.Tick();
            f.Comment("after");
            f.Room.StopRecord(next.SessionId);
            Assert.Null(next.Subscriber);
            f.Comment("after-stop");
            next.Close("next");
            next.End();

            var a = f.Xml("first");
            var b = f.Xml("next");
            Assert.Equal(new[] { "before", "between" }, a.Elements("d").Select(d => d.Value).ToArray());
            Assert.Equal("gap", (string?)a.Elements("d").Last().Attribute("cb"));
            Assert.Equal("after", Assert.Single(b.Elements("d")).Value);
            Assert.Equal("1", (string?)b.Element("BililiveRecorderRecordInfo")?.Attribute("cbclock"));
            Assert.Single(a.Elements("cbclock"));
            Assert.Equal("0.500", (string?)Assert.Single(b.Elements("cbclock")).Attribute("output"));
        }

        [Theory]
        [InlineData("stop")]
        [InlineData("disable")]
        [InlineData("unmonitor")]
        [InlineData("offline")]
        [InlineData("broadcast")]
        [InlineData("dispose")]
        public async Task StopsCloseThePreviousFileEvenBetweenRecoveryTasksAsync(string reason)
        {
            using var f = new Fixture();
            var video = await f.StartAsync();
            video.Open("first");
            ((IRecordingRecoveryRoom)f.Room).StopForRecordingRecovery(video.SessionId);
            video.Close("first");
            video.End();
            f.Comment("received-during-gap");
            switch (reason)
            {
                case "stop": f.Room.StopRecord(); break;
                case "disable": f.Room.RoomConfig.RecordDanmaku = false; break;
                case "unmonitor": f.Room.RoomConfig.AutoRecord = false; break;
                case "offline": f.Live = false; await f.Room.RefreshRoomInfoAsync(); break;
                case "broadcast": f.Broadcast++; await f.Room.RefreshRoomInfoAsync(); break;
                case "dispose": f.Room.Dispose(); break;
            }
            if (reason != "dispose") f.Comment("retired");
            Assert.Equal("received-during-gap", Assert.Single(f.Xml("first").Elements("d")).Value);
        }

        private sealed class Video : IRecordTask, IRecordingClockSource
        {
            private readonly IRoom room;
            internal Video(IRoom room) => this.room = room;
            public Guid SessionId { get; } = Guid.NewGuid();
            public int Qn => 10000;
            public bool HasRecordedOutput => true;
            public bool OutputDiskFull => false;
            public event EventHandler<IOStatsEventArgs>? IOStats { add { } remove { } }
            public event EventHandler<RecordingStatsEventArgs>? RecordingStats { add { } remove { } }
            public event EventHandler<RecordFileOpeningEventArgs>? RecordFileOpening;
            public event EventHandler<RecordFileClosedEventArgs>? RecordFileClosed;
            public event EventHandler? RecordSessionEnded;
            public event Action<RecordingClockSample>? ClockSample;
            internal Action<RecordingClockSample>? Subscriber => this.ClockSample;
            internal bool StopRequested { get; private set; }
            public void SplitOutput() { }
            public Task StartAsync() => Task.CompletedTask;
            public void RequestStop() => this.StopRequested = true;
            private string FileName(string name) => Path.Combine(this.room.RoomConfig.WorkDirectory!, name + ".flv");
            internal void Open(string name) => this.RecordFileOpening?.Invoke(this, new RecordFileOpeningEventArgs(this.room)
                { FullPath = this.FileName(name), SessionId = this.SessionId, FileOpenTime = DateTimeOffset.Now });
            internal void Close(string name) => this.RecordFileClosed?.Invoke(this, new RecordFileClosedEventArgs(this.room)
                { FullPath = this.FileName(name), SessionId = this.SessionId });
            internal void End() => this.RecordSessionEnded?.Invoke(this, EventArgs.Empty);
            internal void Tick() => this.ClockSample?.Invoke(new RecordingClockSample(Stopwatch.GetTimestamp(), 5500, 500, true));
        }

        private sealed class Fixture : IRecordTaskFactory, IDanmakuClient, IApiClient
        {
            private readonly DirectoryInfo directory = Directory.CreateTempSubdirectory("caibo-clock-");
            private readonly ServiceProvider services;
            private readonly Serilog.Core.Logger logger = new LoggerConfiguration().CreateLogger();
            private Video? video;
            internal IRoom Room { get; }
            internal bool Live = true;
            internal int Broadcast = 100;
            internal Fixture()
            {
                var config = new ConfigV3 { DisableConfigSave = true };
                config.Global.WorkDirectory = this.directory.FullName;
                var rc = new RoomConfig { RoomId = 42, AutoRecord = true, RecordDanmaku = true, SaveStreamCover = false };
                rc.SetParent(config.Global);
                this.services = new ServiceCollection().AddSingleton<ILogger>(this.logger)
                    .AddRecorderConfig(config).AddRecorder().AddSingleton<IApiClient>(this)
                    .AddSingleton<IDanmakuClient>(this).AddSingleton<IRecordTaskFactory>(this).BuildServiceProvider();
                this.Room = this.services.GetRequiredService<IRoomFactory>().CreateRoom(rc, 7200);
            }
            internal async Task WaitForXmlAsync(string name, string value)
            {
                var path = Path.Combine(this.directory.FullName, name + ".xml");
                using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(8));
                while (true)
                {
                    using (var input = File.Open(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite))
                    using (var reader = new StreamReader(input))
                        if ((await reader.ReadToEndAsync()).Contains(value, StringComparison.Ordinal)) return;
                    await Task.Delay(25, timeout.Token);
                }
            }
            internal XElement Xml(string name) => XDocument.Load(Path.Combine(this.directory.FullName, name + ".xml")).Root!;
            internal async Task<Video> StartAsync()
            {
                var ready = this.NextStartAsync();
                await this.Room.RefreshRoomInfoAsync();
                return await ready;
            }
            internal Task<Video> NextStartAsync()
            {
                var next = new TaskCompletionSource<Video>(TaskCreationOptions.RunContinuationsAsynchronously);
                void Started(object? _, RecordSessionStartedEventArgs args)
                {
                    this.Room.RecordSessionStarted -= Started;
                    next.TrySetResult(this.video!);
                }
                this.Room.RecordSessionStarted += Started;
                return next.Task.WaitAsync(TimeSpan.FromSeconds(10));
            }
            public IRecordTask CreateRecordTask(IRoom room, RecordMode? recordModeOverride = null) => this.video = new Video(room);
            public bool Connected => true;
            public event EventHandler<StatusChangedEventArgs>? StatusChanged;
            internal void Status(StatusChangedEventArgs status) => this.StatusChanged?.Invoke(this, status);
            internal Action? Connect;
            public event EventHandler<DanmakuReceivedEventArgs>? DanmakuReceived;
            public Func<string, string?>? BeforeHandshake { get; set; }
            public Task ConnectAsync(int roomid, DanmakuTransportMode mode, string? bind, AllowedAddressFamily family, CancellationToken ct)
            {
                this.Connect?.Invoke();
                return Task.CompletedTask;
            }
            public Task DisconnectAsync() => Task.CompletedTask;
            internal void Comment(string text)
            {
                var raw = new JObject { ["cmd"] = "DANMU_MSG", ["info"] = new JArray(
                    new JArray(0, 1, 25, 16777215, 1800000001000L, 0, 0, "", 0, 1), text, new JArray(123, "fixture", 0, 0),
                    new JArray(), new JArray(), new JArray(), new JArray(), 0) };
                this.DanmakuReceived?.Invoke(this, new DanmakuReceivedEventArgs(new DanmakuModel(raw.ToString())));
            }
            public Task<BilibiliApiResponse<RoomPlayInfo>> GetStreamUrlAsync(int roomid, int qn, CancellationToken cancellationToken = default)
                => throw new NotSupportedException();
            public Task<BilibiliApiResponse<RoomInfo>> GetRoomInfoAsync(int roomid) =>
                Task.FromResult(new BilibiliApiResponse<RoomInfo> { Code = 0, Data = new RoomInfo
                {
                    Room = new RoomInfo.InnerRoomInfo { RoomId = roomid, Uid = 123, LiveStatus = this.Live ? 1 : 0 },
                    User = new RoomInfo.UserInfo { BaseInfo = new RoomInfo.UserBaseInfo { Name = "fixture" } },
                    RawBilibiliApiJsonData = new JObject { ["room_info"] = new JObject { ["live_time"] = this.Broadcast } },
                } });
            public void Dispose()
            {
                this.Room.Dispose();
                this.services.Dispose();
                this.logger.Dispose();
                this.directory.Delete(true);
            }
        }
    }
}
#endif
