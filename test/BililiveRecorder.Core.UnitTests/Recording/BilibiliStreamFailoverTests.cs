using System;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Sockets;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using BililiveRecorder.Core.Api;
using BililiveRecorder.Core.Api.Danmaku;
using BililiveRecorder.Core.Api.Model;
using BililiveRecorder.Core.Config;
using BililiveRecorder.Core.Config.V3;
using BililiveRecorder.Core.Event;
using BililiveRecorder.Core.Recording;
using BililiveRecorder.DependencyInjection;
using Microsoft.Extensions.DependencyInjection;
using Serilog;
using Serilog.Core;
using Serilog.Events;
using Xunit;
using Xunit.Abstractions;

namespace BililiveRecorder.Core.UnitTests.Recording
{
    public class BilibiliStreamFailoverTests
    {
        private readonly ITestOutputHelper output;

        public BilibiliStreamFailoverTests(ITestOutputHelper output) => this.output = output;

        [Fact]
        public async Task WaitingBeforeCloseCanBeCancelledAndDoesNotClaimTheBackupAsync()
        {
            var preparation = new TaskCompletionSource<PreparedFlvBackup?>(TaskCreationOptions.RunContinuationsAsynchronously);
            using var probe = new BilibiliBackupProbe(_ => preparation.Task);
            using var input = await FlvBackupPrefix.ReadAsync(new MemoryStream(ReadPublicFlvFixture()), CancellationToken.None);
            var source = new BilibiliRecordingSource("http://127.0.0.1/live.flv", "http_stream/flv:127.0.0.1",
                false, new StreamCodecQn { Codec = StreamCodec.AVC, Qn = 10000 }, 10000);
            try
            {
                using var stop = new CancellationTokenSource();
                var abandoned = probe.WaitForReadyAsync(stop.Token);
                stop.Cancel();
                await Assert.ThrowsAnyAsync<OperationCanceledException>(() => abandoned);

                var ready = new PreparedFlvBackup(source, input);
                preparation.SetResult(ready);
                Assert.Same(ready, await probe.WaitForReadyAsync(CancellationToken.None));
                Assert.Same(ready, await probe.ClaimAsync(CancellationToken.None));
                Assert.Null(await probe.ClaimAsync(CancellationToken.None));
            }
            finally
            {
                preparation.TrySetResult(null);
            }
        }

        [Fact]
        public async Task PrewarmedPrefixReplaysOriginalBytesAndRejectsOversizedFlvTagsAsync()
        {
            var original = ReadPublicFlvFixture();
            using var ready = await FlvBackupPrefix.ReadAsync(new MemoryStream(original), CancellationToken.None);
            Assert.InRange(ready.BufferedBytes, 1, FlvBackupPrefix.MaxBytes);
            using var replayed = new MemoryStream();
            await ready.CopyToAsync(replayed);
            Assert.Equal(original, replayed.ToArray());

            // Valid FLV file header followed by a tag larger than the entire buffer.
            var tooLarge = new byte[] { 70, 76, 86, 1, 5, 0, 0, 0, 9, 0, 0, 0, 0,
                9, 0x40, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0 };
            using var invalid = new MemoryStream(tooLarge);
            await Assert.ThrowsAsync<InvalidDataException>(() => FlvBackupPrefix.ReadAsync(invalid, CancellationToken.None));
            Assert.Equal(tooLarge.Length, invalid.Position);
        }

        [Theory]
        [InlineData(false)]
        [InlineData(true)]
        public async Task RepeatedLiveStallsAnd503SwitchWithinTheCurrentAttemptAndCloseEveryFlvAsync(bool prewarm)
        {
            var fixture = ReadPublicFlvFixture();
            var directory = Path.Combine(Path.GetTempPath(), "caibo-bili-failover-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(directory);
            await using var primary = new LocalStream(fixture);
            await using var unavailable = new LocalStream(null);
            await using var backup = new LocalStream(fixture);
            await using var unavailableAgain = new LocalStream(null);
            await using var secondBackup = new LocalStream(fixture);
            using var api = new FixtureApi(primary, unavailable, backup, unavailableAgain, secondBackup);
            var config = new ConfigV3 { DisableConfigSave = true };
            config.Global.WorkDirectory = directory;
            config.Global.RecordDanmaku = false;
            config.Global.SaveStreamCover = false;
            config.Global.RecordingQuality = "avc10000,avc*";
            config.Global.TimingStreamRetry = 6000;
            // A short explicit timeout exercises the cold same-round path.
            // The default leaves room for the prewarm path and tests adoption.
            if (!prewarm) config.Global.TimingWatchdogTimeout = 5000;
            var sink = new EventLog();
            using var logger = new LoggerConfiguration().WriteTo.Sink(sink).CreateLogger();
            using var services = new ServiceCollection()
                .AddSingleton<ILogger>(logger)
                .AddRecorderConfig(config)
                .AddRecorder()
                .AddFlv()
                .AddSingleton<IApiClient>(api)
                .AddScoped<IDanmakuClient>(_ => new IdleDanmaku())
                .BuildServiceProvider();
            var recorder = services.GetRequiredService<IRecorder>();
            var roomId = BitConverter.ToInt32(Guid.NewGuid().ToByteArray(), 0) & int.MaxValue;
            var room = recorder.AddRoom(Math.Max(1, roomId), true);
            var opened = new ConcurrentQueue<RecordFileOpeningEventArgs>();
            var closed = new ConcurrentQueue<RecordFileClosedEventArgs>();
            room.RecordFileOpening += (_, args) => opened.Enqueue(args);
            room.RecordFileClosed += (_, args) => closed.Enqueue(args);
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(48));
            try
            {
                await UntilAsync(() => sink.Restored.Count == 2 && closed.Count >= 2 && opened.Count >= 3, deadline.Token);
                room.StopRecord();
                await UntilAsync(() => closed.Count == 3 && !room.Recording, deadline.Token);

                Assert.Equal(3, api.StreamFetches);
                Assert.All(new[] { primary, unavailable, backup, unavailableAgain, secondBackup }, origin => Assert.Equal(1, origin.Requests));
                var switches = prewarm ? sink.WarmFailures.ToArray() : sink.Switches.ToArray();
                var recoveries = sink.Restored.ToArray();
                Assert.Equal(2, switches.Length);
                Assert.Equal(prewarm ? 2 : 0, sink.Adopted.Count);
                Assert.Equal(2, sink.Events.Count(entry => entry.RenderMessage().Contains("未收到直播数据")));
                Assert.Equal(3, opened.Select(file => file.FullPath).Distinct().Count());
                var closedFiles = closed.ToArray();
                for (var index = 0; index < switches.Length; index++)
                {
                    Assert.Equal("HTTP 503", Property(switches[index], "Reason"));
                    var failed = index == 0 ? unavailable : unavailableAgain;
                    var target = index == 0 ? backup : secondBackup;
                    Assert.EndsWith(new Uri(failed.Origin).Authority, Property(switches[index], "Route"));
                    var used = prewarm ? sink.Adopted.ToArray()[index] : switches[index];
                    Assert.EndsWith(new Uri(target.Origin).Authority, Property(used, prewarm ? "Route" : "NextRoute"));
                    if (prewarm)
                    {
                        Assert.InRange((int)((ScalarValue)used.Properties["Bytes"]).Value!, 1, FlvBackupPrefix.MaxBytes);
                        Assert.True(used.Timestamp >= closedFiles[index].FileCloseTime);
                    }
                    Assert.EndsWith(new Uri(target.Origin).Authority, Property(recoveries[index], "Route"));
                    Assert.True(closedFiles[index].FileCloseTime <= opened.ToArray()[index + 1].FileOpenTime);
                    var firstWriteSeconds = (recoveries[index].Timestamp - switches[index].Timestamp).TotalSeconds;
                    Assert.InRange(firstWriteSeconds, 0, 5.5);
                    this.output.WriteLine("Cycle {0}: 503 to first effective write {1:F3}s; {2}",
                        index + 1, firstWriteSeconds, recoveries[index].RenderMessage());
                }
                foreach (var file in closedFiles)
                {
                    var bytes = File.ReadAllBytes(file.FullPath);
                    Assert.Equal(file.FileSize, bytes.LongLength);
                    Assert.True(file.Duration > 0);
                    Assert.Equal("FLV", Encoding.ASCII.GetString(bytes, 0, 3));
                    Assert.True(CountVideoTags(bytes) > 10);
                    this.output.WriteLine("Finalized FLV: {0:F3}s, {1} bytes, {2} video tags",
                        file.Duration, bytes.Length, CountVideoTags(bytes));
                }
            }
            finally
            {
                room.StopRecord();
                using var closing = new CancellationTokenSource(TimeSpan.FromSeconds(3));
                try { await UntilAsync(() => !room.Recording, closing.Token); }
                catch (OperationCanceledException) { }
                room.Dispose();
                Directory.Delete(directory, recursive: true);
            }
        }

        private static string Property(LogEvent entry, string key) => (string)((ScalarValue)entry.Properties[key]).Value!;

        private static async Task UntilAsync(Func<bool> predicate, CancellationToken ct)
        {
            while (!predicate())
                await Task.Delay(20, ct);
        }

        private static byte[] ReadPublicFlvFixture()
        {
            for (var directory = new DirectoryInfo(AppContext.BaseDirectory); directory != null; directory = directory.Parent)
            {
                var path = Path.Combine(directory.FullName, "test", "data", "flv", "TestData", "Flv", "sample.flv");
                if (File.Exists(path)) return File.ReadAllBytes(path);
            }
            throw new FileNotFoundException("Restore the repository's test/data submodule before testing.");
        }

        private static int CountVideoTags(byte[] data)
        {
            var count = 0;
            for (var tag = 13; tag < data.Length;)
            {
                Assert.True(data.Length - tag >= 15, "An incomplete FLV tag was written.");
                var size = (data[tag + 1] << 16) | (data[tag + 2] << 8) | data[tag + 3];
                if (data[tag] == 9) count++;
                var end = tag + 11 + size;
                Assert.True(end + 4 <= data.Length);
                var previous = (data[end] << 24) | (data[end + 1] << 16) | (data[end + 2] << 8) | data[end + 3];
                Assert.Equal(11 + size, previous);
                tag = end + 4;
            }
            return count;
        }

        private sealed class EventLog : ILogEventSink
        {
            internal ConcurrentQueue<LogEvent> Events { get; } = new();
            internal ConcurrentQueue<LogEvent> Switches { get; } = new();
            internal ConcurrentQueue<LogEvent> WarmFailures { get; } = new();
            internal ConcurrentQueue<LogEvent> Adopted { get; } = new();
            internal ConcurrentQueue<LogEvent> Restored { get; } = new();

            public void Emit(LogEvent entry)
            {
                this.Events.Enqueue(entry);
                if (entry.MessageTemplate.Text.StartsWith("录制线路切换", StringComparison.Ordinal)) this.Switches.Enqueue(entry);
                if (entry.MessageTemplate.Text.StartsWith("录制备线预连失败", StringComparison.Ordinal)) this.WarmFailures.Enqueue(entry);
                if (entry.MessageTemplate.Text.StartsWith("录制备线接管", StringComparison.Ordinal)) this.Adopted.Enqueue(entry);
                if (entry.MessageTemplate.Text.StartsWith("录制线路已恢复", StringComparison.Ordinal)) this.Restored.Enqueue(entry);
            }
        }

        private sealed class FixtureApi : IApiClient
        {
            private readonly RoomPlayInfo streams;
            private int streamFetches;

            internal FixtureApi(params LocalStream[] upstreams)
            {
                this.streams = new RoomPlayInfo
                {
                    LiveStatus = 1,
                    PlayurlInfo = new RoomPlayInfo.PlayurlInfoClass
                    {
                        Playurl = new RoomPlayInfo.PlayurlClass
                        {
                            Streams = new[]
                            {
                                new RoomPlayInfo.StreamItem
                                {
                                    ProtocolName = "http_stream",
                                    Formats = new[]
                                    {
                                        new RoomPlayInfo.FormatItem
                                        {
                                            FormatName = "flv",
                                            Codecs = new[]
                                            {
                                                new RoomPlayInfo.CodecItem
                                                {
                                                    CodecName = "avc", BaseUrl = "/live.flv", CurrentQn = 10000,
                                                    UrlInfos = upstreams.Select(site => new RoomPlayInfo.UrlInfoItem { Host = site.Origin }).ToArray(),
                                                },
                                            },
                                        },
                                    },
                                },
                            },
                        },
                    },
                };
            }

            internal int StreamFetches => Volatile.Read(ref this.streamFetches);
            public Task<BilibiliApiResponse<RoomPlayInfo>> GetStreamUrlAsync(int roomid, int qn)
            {
                Interlocked.Increment(ref this.streamFetches);
                return Task.FromResult(new BilibiliApiResponse<RoomPlayInfo> { Code = 0, Data = this.streams });
            }
            public Task<BilibiliApiResponse<RoomInfo>> GetRoomInfoAsync(int roomid) =>
                Task.FromResult(new BilibiliApiResponse<RoomInfo>
                {
                    Code = 0,
                    Data = new RoomInfo
                    {
                        Room = new RoomInfo.InnerRoomInfo { RoomId = roomid, Uid = 123, LiveStatus = 1, Title = "isolated failover" },
                        User = new RoomInfo.UserInfo { BaseInfo = new RoomInfo.UserBaseInfo { Name = "isolated" } },
                    },
                });
            public void Dispose() { }
        }

        private sealed class IdleDanmaku : IDanmakuClient
        {
            public bool Connected => false;
            public event EventHandler<StatusChangedEventArgs>? StatusChanged { add { } remove { } }
            public event EventHandler<DanmakuReceivedEventArgs>? DanmakuReceived { add { } remove { } }
            public Func<string, string?>? BeforeHandshake { get; set; }
            public Task ConnectAsync(int roomid, DanmakuTransportMode mode, string? bind, AllowedAddressFamily family, CancellationToken ct) => Task.CompletedTask;
            public Task DisconnectAsync() => Task.CompletedTask;
            public void Dispose() { }
        }

        private sealed class LocalStream : IAsyncDisposable
        {
            private readonly TcpListener listener = new(IPAddress.Loopback, 0);
            private readonly CancellationTokenSource stop = new();
            private int requests;

            internal LocalStream(byte[]? video)
            {
                this.listener.Start();
                this.Origin = "http://127.0.0.1:" + ((IPEndPoint)this.listener.LocalEndpoint).Port;
                this.Serving = this.ServeAsync(video);
            }

            internal string Origin { get; }
            internal int Requests => Volatile.Read(ref this.requests);
            private Task Serving { get; }

            private async Task ServeAsync(byte[]? video)
            {
                try
                {
                    using var socket = await this.listener.AcceptTcpClientAsync();
                    using var cancellation = this.stop.Token.Register(socket.Dispose);
                    using var network = socket.GetStream();
                    using var reader = new StreamReader(network);
                    string? line;
                    do { line = await reader.ReadLineAsync(); } while (!string.IsNullOrEmpty(line));
                    Interlocked.Increment(ref this.requests);
                    var header = Encoding.ASCII.GetBytes(video == null
                        ? "HTTP/1.1 503 Service Temporarily Unavailable\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        : "HTTP/1.1 200 OK\r\nContent-Type: video/x-flv\r\nConnection: close\r\n\r\n");
                    await network.WriteAsync(header, 0, header.Length, this.stop.Token);
                    if (video == null) return;
                    await network.WriteAsync(video, 0, video.Length, this.stop.Token);
                    // The socket remains open after the last bytes just as it
                    // did during the logged outage. The production watchdog
                    // detects the loss of incoming data.
                    await Task.Delay(Timeout.Infinite, this.stop.Token);
                }
                catch (Exception) when (this.stop.IsCancellationRequested) { }
            }

            public async ValueTask DisposeAsync()
            {
                this.stop.Cancel();
                this.listener.Stop();
                await this.Serving;
                this.stop.Dispose();
            }
        }
    }
}
