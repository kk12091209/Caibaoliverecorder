using System;
using System.Collections.Concurrent;
using System.Diagnostics;
using System.Globalization;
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

        private static ServiceProvider CreateLocalRecordingServices(string directory, ILogger logger, IApiClient api)
        {
            var config = new ConfigV3 { DisableConfigSave = true };
            config.Global.WorkDirectory = directory;
            config.Global.RecordDanmaku = false;
            config.Global.SaveStreamCover = false;
            return new ServiceCollection().AddSingleton<ILogger>(logger)
                .AddRecorderConfig(config).AddRecorder().AddFlv().AddSingleton<IApiClient>(api)
                .AddScoped<IDanmakuClient>(_ => new IdleDanmaku()).BuildServiceProvider();
        }

        [Fact]
        public async Task ConditionalStopOnlyAffectsTheExpectedRecordingAsync()
        {
            var directory = Directory.CreateDirectory(Path.Combine(Path.GetTempPath(), "caibo-stop-" + Guid.NewGuid().ToString("N")));
            await using var upstream = new LocalStream(ReadPublicFlvFixture());
            using var api = new FixtureApi(upstream);
            using var logger = new LoggerConfiguration().CreateLogger();
            using var services = CreateLocalRecordingServices(directory.FullName, logger, api);
            using var recorder = services.GetRequiredService<IRecorder>();
            var idle = recorder.AddRoom(12301, false);
            var live = recorder.AddRoom(12302, true);
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
            try
            {
                var stale = Guid.NewGuid();
                idle.StopRecord(stale);
                Assert.True(idle.AutoRecordForThisSession);
                idle.StopRecord();
                Assert.False(idle.AutoRecordForThisSession);

                await UntilAsync(() => live.RecordingHasOutput, timeout.Token);
                var current = Assert.IsType<Guid>(live.RecordingTaskId);
                live.StopRecord(stale);
                Assert.True(live.AutoRecordForThisSession);
                Assert.Equal(current, live.RecordingTaskId);
                live.StopRecord(current);
                Assert.False(live.AutoRecordForThisSession);
                await UntilAsync(() => !live.Recording, timeout.Token);
            }
            finally
            {
                recorder.RemoveRoom(idle);
                recorder.RemoveRoom(live);
                directory.Delete(recursive: true);
            }
        }

        [Fact]
        public async Task RemovingRoomsReleasesTheirTimersAndClosesAnActiveRecordingAsync()
        {
            var directory = Path.Combine(Path.GetTempPath(), "caibo-remove-room-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(directory);
            await using var upstream = new LocalStream(ReadPublicFlvFixture());
            using var api = new FixtureApi(upstream);
            using var logger = new LoggerConfiguration().CreateLogger();
            using var services = CreateLocalRecordingServices(directory, logger, api);
            using var recorder = services.GetRequiredService<IRecorder>();
            var early = recorder.AddRoom(12301, false);
            var live = recorder.AddRoom(12302, true);
            // Observing the actual timer catches orphan callbacks even when the disposed room ignores them.
            var timerField = typeof(Room).GetField("timer", System.Reflection.BindingFlags.NonPublic | System.Reflection.BindingFlags.Instance)!;
            var earlyTimer = (System.Timers.Timer)timerField.GetValue(early)!;
            var liveTimer = (System.Timers.Timer)timerField.GetValue(live)!;
            earlyTimer.Interval = liveTimer.Interval = 25;
            int earlyTicks = 0, liveTicks = 0;
            earlyTimer.Elapsed += (_, __) => Interlocked.Increment(ref earlyTicks);
            liveTimer.Elapsed += (_, __) => Interlocked.Increment(ref liveTicks);
            var closed = new ConcurrentQueue<RecordFileClosedEventArgs>();
            live.RecordFileClosed += (_, e) => closed.Enqueue(e);
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
            try
            {
                recorder.RemoveRoom(early);
                await UntilAsync(() => live.RecordingHasOutput && Volatile.Read(ref liveTicks) > 0, timeout.Token);
                Assert.Equal(0, Volatile.Read(ref earlyTicks));
                Assert.False(earlyTimer.Enabled);
                recorder.RemoveRoom(live);
                await UntilAsync(() => !live.Recording && !closed.IsEmpty, timeout.Token);
                var ticks = Volatile.Read(ref liveTicks);
                await Task.Delay(125, timeout.Token);
                Assert.False(liveTimer.Enabled);
                Assert.Equal(ticks, Volatile.Read(ref liveTicks));
                Assert.Equal(0, Volatile.Read(ref earlyTicks));
                var recording = Assert.Single(closed);
                using var file = new FileStream(recording.FullPath, FileMode.Open, FileAccess.Read, FileShare.None);
                Assert.True(file.Length > 13);
            }
            finally
            {
                recorder.RemoveRoom(live);
                Directory.Delete(directory, recursive: true);
            }
        }

        private static BilibiliRecordingSource BackupCandidate(string route) => new("http://" + route + "/live.flv", route,
            false, new StreamCodecQn { Codec = StreamCodec.AVC, Qn = 10000 }, 10000);

        [Theory]
        [InlineData(true)]
        [InlineData(false)]
        public async Task QuickBackupResponseAvoidsTheStaggerAsync(bool firstSucceeds)
        {
            var b = BackupCandidate("b.example");
            var c = BackupCandidate("c.example");
            using var prefix = await FlvBackupPrefix.ReadAsync(new MemoryStream(ReadPublicFlvFixture()), CancellationToken.None);
            var calls = new ConcurrentQueue<string>();
            var race = FlvBackupRace.PrepareAsync(new[] { b, c }, (source, _) =>
            {
                calls.Enqueue(source.Route);
                return Task.FromResult<PreparedFlvBackup?>(source == b && !firstSucceeds ? null : new(source, prefix));
            }, CancellationToken.None);
            // Both a ready B and an immediate B failure should complete without waiting for the hedge timer.
            Assert.True(race.IsCompleted);
            Assert.Equal(firstSucceeds ? b : c, (await race)!.Source);
            Assert.Equal(firstSucceeds ? new[] { b.Route } : new[] { b.Route, c.Route }, calls.ToArray());
        }

        [Theory]
        [InlineData(true)]
        [InlineData(false)]
        public async Task SlowBackupKeepsCompetingAndLateUnusedPrefixIsReleasedAsync(bool cSucceeds)
        {
            var b = BackupCandidate("b.example");
            var c = BackupCandidate("c.example");
            var bytes = ReadPublicFlvFixture();
            var stopped = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            var cStarted = new TaskCompletionSource<TimeSpan>(TaskCreationOptions.RunContinuationsAsynchronously);
            var bResult = new TaskCompletionSource<PreparedFlvBackup?>(TaskCreationOptions.RunContinuationsAsynchronously);
            using var slowStream = new ObservedMemoryStream(bytes);
            using var slowPrefix = await FlvBackupPrefix.ReadAsync(slowStream, CancellationToken.None);
            using var fastPrefix = await FlvBackupPrefix.ReadAsync(new MemoryStream(bytes), CancellationToken.None);
            using var deadline = new CancellationTokenSource(10000);
            var elapsed = Stopwatch.StartNew();
            async Task<PreparedFlvBackup?> OpenAsync(BilibiliRecordingSource source, CancellationToken attempt)
            {
                if (source == b)
                {
                    using var registration = attempt.Register(() => stopped.TrySetResult(true));
                    return await bResult.Task;
                }
                cStarted.TrySetResult(elapsed.Elapsed);
                return cSucceeds ? new(c, fastPrefix) : null;
            }

            var race = FlvBackupRace.PrepareAsync(new[] { b, c }, OpenAsync, deadline.Token);
            var timeout = Task.Delay(Timeout.Infinite, deadline.Token);
            try
            {
                Assert.False(cStarted.Task.IsCompleted);
                Assert.Same(cStarted.Task, await Task.WhenAny(cStarted.Task, timeout));
                Assert.True((await cStarted.Task).TotalMilliseconds >= FlvBackupRace.StaggerMs - 50);
                if (!cSucceeds)
                {
                    Assert.False(stopped.Task.IsCompleted);
                    bResult.SetResult(new(b, slowPrefix));
                    Assert.Same(slowPrefix, (await race)!.Input);
                    Assert.True(slowStream.CanRead);
                    return;
                }

                Assert.Same(fastPrefix, (await race)!.Input);
                Assert.Same(stopped.Task, await Task.WhenAny(stopped.Task, timeout));
                bResult.SetResult(new(b, slowPrefix));
                Assert.Same(slowStream.Closed.Task, await Task.WhenAny(slowStream.Closed.Task, timeout));
                deadline.Cancel();
                Assert.True(fastPrefix.CanRead);
                Assert.Equal((int)'F', fastPrefix.ReadByte());
            }
            finally
            {
                bResult.TrySetResult(null);
            }
        }

        [Fact]
        public async Task PrimaryRecoveryAbandonsBothProbesAndReleasesLateResponsesAsync()
        {
            var b = BackupCandidate("b.example");
            var c = BackupCandidate("c.example");
            var started = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            var bResult = new TaskCompletionSource<PreparedFlvBackup?>(TaskCreationOptions.RunContinuationsAsynchronously);
            var cResult = new TaskCompletionSource<PreparedFlvBackup?>(TaskCreationOptions.RunContinuationsAsynchronously);
            using var stream = new ObservedMemoryStream(ReadPublicFlvFixture());
            using var prefix = await FlvBackupPrefix.ReadAsync(stream, CancellationToken.None);
            using var stop = new CancellationTokenSource();
            using var limit = new CancellationTokenSource(10000);
            var timeout = Task.Delay(Timeout.Infinite, limit.Token);
            var race = FlvBackupRace.PrepareAsync(new[] { b, c }, (source, _) =>
            {
                if (source == b) return bResult.Task;
                started.TrySetResult(true);
                return cResult.Task;
            }, stop.Token);
            try
            {
                Assert.Same(started.Task, await Task.WhenAny(started.Task, timeout));
                stop.Cancel();
                Assert.Same(race, await Task.WhenAny(race, timeout));
                Assert.Null(await race);
                cResult.SetResult(new(c, prefix));
                // Cleaning up the ready C must not wait for an unresponsive B.
                Assert.Same(stream.Closed.Task, await Task.WhenAny(stream.Closed.Task, timeout));
            }
            finally
            {
                bResult.TrySetResult(null);
                cResult.TrySetResult(null);
            }
        }

        [Theory]
        [InlineData(true)]
        [InlineData(false)]
        public async Task PrimaryMediaReaderDoesNotWaitForAbandonedProbeDisposalAsync(bool blockStreamClose)
        {
            var entered = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            using var release = new ManualResetEventSlim();
            void Block()
            {
                entered.TrySetResult(true);
                release.Wait(TimeSpan.FromSeconds(15));
            }
            using var source = new ObservedMemoryStream(ReadPublicFlvFixture(), blockStreamClose ? Block : null);
            using var prefix = await FlvBackupPrefix.ReadAsync(source, CancellationToken.None);
            var main = BackupCandidate("main.example");
            var attempt = CancellationToken.None;
            using var probe = new BilibiliBackupProbe(token =>
            {
                attempt = token;
                return Task.FromResult<PreparedFlvBackup?>(new(main, prefix));
            });
            Assert.NotNull(await probe.WaitForReadyAsync(CancellationToken.None));
            using var callback = !blockStreamClose ? attempt.Register(Block) : default;
            var disposed = Task.Run(probe.Dispose);
            try
            {
                Assert.Same(entered.Task, await Task.WhenAny(entered.Task, Task.Delay(5000)));
                Assert.Same(disposed, await Task.WhenAny(disposed, Task.Delay(3000)));
                Assert.Null(await probe.ClaimAsync(CancellationToken.None));
            }
            finally
            {
                release.Set();
                await disposed;
                Assert.Same(source.Closed.Task, await Task.WhenAny(source.Closed.Task, Task.Delay(5000)));
            }
        }

        private sealed class ObservedMemoryStream : MemoryStream
        {
            internal readonly TaskCompletionSource<bool> Closed = new(TaskCreationOptions.RunContinuationsAsynchronously);
            private readonly Action? onClosing;
            internal ObservedMemoryStream(byte[] data, Action? onClosing = null) : base(data) => this.onClosing = onClosing;
            protected override void Dispose(bool disposing)
            {
                if (disposing && !this.Closed.Task.IsCompleted) this.onClosing?.Invoke();
                base.Dispose(disposing);
                if (disposing) this.Closed.TrySetResult(true);
            }
        }

        [Fact]
        public async Task EofClaimCanUseAReadyPrefixAfterTheFirstSecondAsync()
        {
            using var prefix = await FlvBackupPrefix.ReadAsync(new MemoryStream(ReadPublicFlvFixture()), CancellationToken.None);
            var ready = new PreparedFlvBackup(BackupCandidate("c.example"), prefix);
            var preparing = new TaskCompletionSource<PreparedFlvBackup?>(TaskCreationOptions.RunContinuationsAsynchronously);
            using var probe = new BilibiliBackupProbe(_ => preparing.Task);
            var claim = probe.ClaimAsync(CancellationToken.None);
            await Task.Delay(1250);
            preparing.SetResult(ready);
            Assert.Same(ready, await claim);
            Assert.Null(await probe.ClaimAsync(CancellationToken.None));
        }

        [Fact]
        public async Task LateEofClaimUsesOnlyRemainingBudgetAndCanStillTakeAnAlreadyReadyPrefixAsync()
        {
            using var prefix = await FlvBackupPrefix.ReadAsync(new MemoryStream(ReadPublicFlvFixture()), CancellationToken.None);
            var ready = new PreparedFlvBackup(BackupCandidate("c.example"), prefix);
            var preparing = new TaskCompletionSource<PreparedFlvBackup?>(TaskCreationOptions.RunContinuationsAsynchronously);
            var expired = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            using var readyProbe = new BilibiliBackupProbe(_ => Task.FromResult<PreparedFlvBackup?>(ready));
            using var stuckProbe = new BilibiliBackupProbe(async token =>
            {
                using var registration = token.Register(() => expired.TrySetResult(true));
                return await preparing.Task;
            });
            try
            {
                await Task.Delay(5250);
                var claim = stuckProbe.ClaimAsync(CancellationToken.None);
                Assert.Same(expired.Task, await Task.WhenAny(expired.Task, Task.Delay(2500)));
                Assert.Same(claim, await Task.WhenAny(claim, Task.Delay(400)));
                Assert.Null(await claim);
                Assert.True(stuckProbe.ClaimAsync(CancellationToken.None).IsCompleted);
                Assert.Same(ready, await readyProbe.ClaimAsync(CancellationToken.None));
            }
            finally
            {
                preparing.TrySetResult(null);
            }
        }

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
        public async Task PrimaryResumesBehindMetadataWhenNoBackupIsReadyAsync(bool hasUnavailableBackups)
        {
            var fixture = ReadPublicFlvFixture();
            var (initial, delayed) = SplitAtMediaWithMetadata(fixture, 9400);
            var resume = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            await using var primary = new LocalStream(initial, async (network, token) =>
            {
                using var cancellation = token.Register(() => resume.TrySetCanceled());
                await resume.Task.ConfigureAwait(false);
                await network.WriteAsync(delayed, 0, delayed.Length, token).ConfigureAwait(false);
            });
            await using var backup = new LocalStream(null);
            await using var third = new LocalStream(null);
            using var api = hasUnavailableBackups ? new FixtureApi(primary, backup, third) : new FixtureApi(primary);
            var directory = Path.Combine(Path.GetTempPath(), "caibo-bili-catchup-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(directory);
            var config = new ConfigV3 { DisableConfigSave = true };
            config.Global.WorkDirectory = directory;
            config.Global.RecordDanmaku = false;
            config.Global.SaveStreamCover = false;
            config.Global.RecordingQuality = "avc10000,avc*";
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
            using var recorder = services.GetRequiredService<IRecorder>();
            var roomId = BitConverter.ToInt32(Guid.NewGuid().ToByteArray(), 0) & int.MaxValue;
            var room = recorder.AddRoom(Math.Max(1, roomId), true);
            var closed = new ConcurrentQueue<RecordFileClosedEventArgs>();
            var fileMaxTimestamp = 0;
            room.RecordFileClosed += (_, args) => closed.Enqueue(args);
            room.RecordingStats += (_, args) =>
            {
                if (args.FileMaxTimestamp > Volatile.Read(ref fileMaxTimestamp))
                    Volatile.Write(ref fileMaxTimestamp, args.FileMaxTimestamp);
            };
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(24));
            try
            {
                await UntilAsync(() => sink.Events.Any(entry => entry.MessageTemplate.Text.StartsWith("录制进度异常", StringComparison.Ordinal)),
                    deadline.Token);
                resume.SetResult(true);
                await UntilAsync(() => Volatile.Read(ref fileMaxTimestamp) > 10000, deadline.Token);
                room.StopRecord();
                await UntilAsync(() => !room.Recording && closed.Count >= 1, deadline.Token);

                var recording = Assert.Single(closed);
                Assert.Equal(CountMediaTags(fixture), CountMediaTags(File.ReadAllBytes(recording.FullPath)));
                Assert.Contains(sink.Events, entry => entry.MessageTemplate.Text.StartsWith("录制主线已补发音视频", StringComparison.Ordinal));
                Assert.Empty(sink.Adopted);
                Assert.Equal(1, primary.Requests);
                Assert.Equal(hasUnavailableBackups ? 2 : 0, backup.Requests);
                Assert.Equal(hasUnavailableBackups ? 2 : 0, third.Requests);
            }
            finally
            {
                room.StopRecord();
                using var closing = new CancellationTokenSource(TimeSpan.FromSeconds(3));
                try { await UntilAsync(() => !room.Recording, closing.Token); }
                catch (OperationCanceledException) { }
                recorder.RemoveRoom(room);
                Directory.Delete(directory, recursive: true);
            }
        }

        private const string Transient = "503 Service Unavailable";
        private const string Deferred = "503 Service Unavailable\r\nRetry-After: 30";
        private const string DeferredTwoSeconds = "503 Service Unavailable\r\nRetry-After: 2";

        [Theory]
        [InlineData(Transient, Transient, "none", 2, 2)]
        [InlineData(Transient, Transient, "C", 2, 2)]
        // A null status leaves a successful HTTP connection open with only the FLV file header.
        [InlineData(null, Transient, "C", 1, 2)]
        [InlineData(Transient, null, "B", 2, 1)]
        [InlineData(Transient, Deferred, "B", 2, 1)]
        [InlineData(Deferred, Transient, "C", 1, 2)]
        [InlineData(DeferredTwoSeconds, Deferred, "B", 2, 1)]
        [InlineData(DeferredTwoSeconds, Transient, "C", 1, 2)]
        [InlineData(Deferred, Deferred, "none", 1, 1)]
        [InlineData("403 Forbidden", Transient, "none", 1, 2)]
        [InlineData(Transient, Deferred, "cached B", 2, 1)]
        [InlineData(Transient, Transient, "stop", 1, 1)]
        public async Task OnlyEligibleBackupsGetOneRetryInsideTheSameProbeAsync(string? bStatus, string? cStatus,
            string outcome, int bRequests, int cRequests)
        {
            var fixture = ReadPublicFlvFixture();
            var (initial, delayed) = SplitAtMediaWithMetadata(fixture, 4000);
            async Task ContinueMediaAsync(NetworkStream stream, CancellationToken token)
            {
                // Give the probe two distinct network reads with advancing audio and video.
                await Task.Delay(150, token);
                await stream.WriteAsync(delayed, 0, delayed.Length, token);
            }

            var directory = Directory.CreateDirectory(Path.Combine(Path.GetTempPath(), "caibo-warm-retry-" + Guid.NewGuid().ToString("N")));
            await using var primary = new LocalStream(fixture);
            var header = fixture.Take(13).ToArray();
            await using var preferred = bStatus == null ? new LocalStream(header) : new LocalStream(
                outcome == "B" ? initial : outcome == "cached B" ? fixture : null, outcome == "B" ? ContinueMediaAsync : null, bStatus);
            await using var other = cStatus == null ? new LocalStream(header) : new LocalStream(
                outcome == "C" ? initial : null, outcome == "C" ? ContinueMediaAsync : null, cStatus);
            using var api = new FixtureApi(primary, preferred, other);
            var config = new ConfigV3 { DisableConfigSave = true };
            config.Global.WorkDirectory = directory.FullName;
            config.Global.RecordDanmaku = false;
            config.Global.SaveStreamCover = false;
            var sink = new EventLog();
            using var logger = new LoggerConfiguration().WriteTo.Sink(sink).CreateLogger();
            using var services = new ServiceCollection().AddSingleton<ILogger>(logger)
                .AddRecorderConfig(config).AddRecorder().AddFlv().AddSingleton<IApiClient>(api)
                .AddScoped<IDanmakuClient>(_ => new IdleDanmaku()).BuildServiceProvider();
            using var recorder = services.GetRequiredService<IRecorder>();
            var room = recorder.AddRoom(12303, true);
            using var timeout = new CancellationTokenSource(TimeSpan.FromSeconds(15));
            try
            {
                if (bStatus == null || cStatus == null)
                {
                    // The header-only peer stays open. The other route must deliver media before the cold request.
                    await UntilAsync(() => api.StreamFetches > 2 || sink.Events.Any(e =>
                        e.MessageTemplate.Text.StartsWith("录制备线已就绪", StringComparison.Ordinal)), timeout.Token);
                    Assert.Equal(1, primary.Requests);
                }
                else
                {
                    await UntilAsync(() => sink.WarmFailures.Count >= 2, timeout.Token);
                    if (outcome == "stop") room.StopRecord();
                    // Observe both attempts within the warm probe budget, before a cold reconnect.
                    await Task.Delay(2800, timeout.Token);
                }
                Assert.Equal(bRequests, preferred.Requests);
                Assert.Equal(cRequests, other.Requests);
                if (bStatus == DeferredTwoSeconds)
                {
                    var bRequestTimes = preferred.RequestTimes.ToArray();
                    if (outcome == "B")
                    {
                        // The later request must respect B's explicit deadline, yet fit inside this probe.
                        Assert.InRange((bRequestTimes[1] - bRequestTimes[0]) / (double)Stopwatch.Frequency, 2.0, 3.0);
                    }
                    else
                    {
                        var cRequest = other.RequestTimes.Last();
                        Assert.True((cRequest - bRequestTimes[0]) / (double)Stopwatch.Frequency < 2.0);
                    }
                }
                Assert.Equal(2, api.StreamFetches);
                var ready = sink.Events.Where(e => e.MessageTemplate.Text.StartsWith("录制备线已就绪", StringComparison.Ordinal));
                if (outcome is "B" or "C")
                {
                    var winner = Assert.Single(ready);
                    Assert.EndsWith(new Uri(outcome == "B" ? preferred.Origin : other.Origin).Authority, Property(winner, "Route"));
                    Assert.Equal(sink.WarmFailures.First().Properties["RecordingTaskId"], winner.Properties["RecordingTaskId"]);
                }
                else
                {
                    Assert.Empty(ready);
                }
            }
            finally
            {
                recorder.RemoveRoom(room);
                await UntilAsync(() => !room.Recording, timeout.Token);
                directory.Delete(recursive: true);
            }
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
                var prepared = sink.Events.Where(e => e.MessageTemplate.Text.StartsWith("录制备线已就绪", StringComparison.Ordinal)).ToArray();
                Assert.Equal(prewarm ? 2 : 0, prepared.Length);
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
                    if (prewarm)
                    {
                        // An early probe can see a 503 while the original connection still has time to catch up.
                        // Bound preparation, handoff and the actual output gap independently.
                        Assert.EndsWith(new Uri(target.Origin).Authority, Property(prepared[index], "Route"));
                        var preparationSeconds = (prepared[index].Timestamp - switches[index].Timestamp).TotalSeconds;
                        var handoffSeconds = (double)((ScalarValue)recoveries[index].Properties["Seconds"]).Value!;
                        var writeGapSeconds = double.Parse(Property(recoveries[index], "Gap"), CultureInfo.InvariantCulture);
                        this.output.WriteLine("Cycle {0}: 503 to ready {1:F3}s, stall to write {2:F3}s, write gap {3:F3}s",
                            index + 1, preparationSeconds, handoffSeconds, writeGapSeconds);
                        Assert.InRange(preparationSeconds, 0, 1.5);
                        Assert.InRange(handoffSeconds, 0, 3.5);
                        Assert.InRange(writeGapSeconds, 0, 11.5);
                    }
                    else
                    {
                        Assert.InRange(firstWriteSeconds, 0, 5.5);
                    }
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

        private static (byte[] Initial, byte[] Delayed) SplitAtMediaWithMetadata(byte[] fixture, int splitTimestamp)
        {
            byte[]? metadata = null;
            for (var offset = 13; offset + 15 <= fixture.Length;)
            {
                var type = fixture[offset];
                var payload = (fixture[offset + 1] << 16) | (fixture[offset + 2] << 8) | fixture[offset + 3];
                var length = 15 + payload;
                if (type == 18 && metadata == null)
                    metadata = fixture.Skip(offset).Take(length).ToArray();
                var timestamp = (fixture[offset + 7] << 24) | (fixture[offset + 4] << 16) |
                    (fixture[offset + 5] << 8) | fixture[offset + 6];
                if (type is 8 or 9 && timestamp >= splitTimestamp && metadata != null)
                    return (fixture.Take(offset).ToArray(), metadata.Concat(fixture.Skip(offset)).Concat(metadata).ToArray());
                offset += length;
            }
            throw new InvalidDataException("FLV sample has no metadata followed by enough media.");
        }

        private static (int Video, int Audio) CountMediaTags(byte[] data)
        {
            int video = 0, audio = 0;
            for (var offset = 13; offset + 15 <= data.Length;)
            {
                var payload = (data[offset + 1] << 16) | (data[offset + 2] << 8) | data[offset + 3];
                if (payload > 2 && data[offset + 12] == 1)
                {
                    if (data[offset] == 8) audio++;
                    if (data[offset] == 9) video++;
                }
                offset += 15 + payload;
            }
            return (video, audio);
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
            public Task<BilibiliApiResponse<RoomPlayInfo>> GetStreamUrlAsync(int roomid, int qn, CancellationToken cancellationToken = default)
            {
                cancellationToken.ThrowIfCancellationRequested();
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

            internal LocalStream(byte[]? video, Func<NetworkStream, CancellationToken, Task>? afterInitialVideo = null,
                string? firstFailure = null)
            {
                this.listener.Start();
                this.Origin = "http://127.0.0.1:" + ((IPEndPoint)this.listener.LocalEndpoint).Port;
                this.Serving = this.ServeAsync(video, afterInitialVideo, firstFailure);
            }

            internal string Origin { get; }
            internal ConcurrentQueue<long> RequestTimes { get; } = new();
            internal int Requests => this.RequestTimes.Count;
            private Task Serving { get; }

            private async Task ServeAsync(byte[]? video, Func<NetworkStream, CancellationToken, Task>? afterInitialVideo, string? firstFailure)
            {
                try
                {
                    if (firstFailure != null) await ServeConnectionAsync(null, firstFailure);
                    // Keep accepting failures so excess retry attempts are visible to the test.
                    do { await ServeConnectionAsync(video, "503 Service Temporarily Unavailable"); }
                    while (video == null && !this.stop.IsCancellationRequested);
                }
                catch (Exception) when (this.stop.IsCancellationRequested) { }

                async Task ServeConnectionAsync(byte[]? content, string failure)
                {
                    using var socket = await this.listener.AcceptTcpClientAsync();
                    using var cancellation = this.stop.Token.Register(socket.Dispose);
                    using var network = socket.GetStream();
                    using var reader = new StreamReader(network);
                    string? line;
                    do { line = await reader.ReadLineAsync(); } while (!string.IsNullOrEmpty(line));
                    this.RequestTimes.Enqueue(Stopwatch.GetTimestamp());
                    var header = Encoding.ASCII.GetBytes(content == null
                        ? $"HTTP/1.1 {failure}\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        : "HTTP/1.1 200 OK\r\nContent-Type: video/x-flv\r\nConnection: close\r\n\r\n");
                    await network.WriteAsync(header, 0, header.Length, this.stop.Token);
                    if (content == null) return;
                    await network.WriteAsync(content, 0, content.Length, this.stop.Token);
                    if (afterInitialVideo != null) await afterInitialVideo(network, this.stop.Token);
                    // The socket remains open after the last bytes just as it
                    // did during the logged outage. The production watchdog
                    // detects the loss of incoming data.
                    await Task.Delay(Timeout.Infinite, this.stop.Token);
                }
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
