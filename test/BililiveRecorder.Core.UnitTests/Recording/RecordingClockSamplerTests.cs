using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.IO;
using System.IO.Pipelines;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using BililiveRecorder.Core.Api;
using BililiveRecorder.Core.Config.V3;
using BililiveRecorder.Core.Recording;
using BililiveRecorder.Core.Scripting;
using BililiveRecorder.DependencyInjection;
using BililiveRecorder.Flv;
using BililiveRecorder.Flv.Parser;
using BililiveRecorder.Flv.Pipeline;
using BililiveRecorder.Flv.Pipeline.Actions;
using Microsoft.Extensions.DependencyInjection;
using Serilog;
using Xunit;

namespace BililiveRecorder.Core.UnitTests.Recording
{
    public class RecordingClockSamplerTests
    {
        private static long Ticks(long ms) => ms * Stopwatch.Frequency / 1000;

        private static Tag Frame(RecordingClockSampler clock, int index, int input, int output, int received, int composition = 0)
        {
            var bytes = new byte[] { 0x17, 1, (byte)(composition >> 16), (byte)(composition >> 8), (byte)composition, 1 };
            using var payload = new MemoryStream(bytes, 0, bytes.Length, writable: false, publiclyVisible: true);
            var tag = new Tag { Index = index, Type = TagType.Video, Timestamp = input, Size = (uint)bytes.Length, BinaryData = payload };
            clock.Received(15 + bytes.Length, Ticks(received));
            clock.Parsed(tag);
            tag.Timestamp = output;
            // Like the real writer, dispose the payload before Written sees this tag.
            return tag;
        }

        [Fact]
        public void SamplesInsideOneGopUseReceiptTimesAndRetainBothSidesOfTimestampRepair()
        {
            var clock = new RecordingClockSampler();
            clock.Received(9, Ticks(1));
            var samples = new List<RecordingClockSample>();
            var tags = new List<Tag>();
            for (var i = 0; i <= 30; i++)
                tags.Add(Frame(clock, i, 6000 + i * 40, i * 40, 100 + i * 40, 40));
            tags.Add(Frame(clock, 31, 17240, 1240, 11340, -20));
            tags.Add(Frame(clock, 32, 17280, 1280, 11380));
            Assert.Empty(samples);
            clock.Written(new() { new PipelineDataAction(tags) }, 128, samples.Add);
            clock.EndFile(samples.Add);
            Assert.Equal(new[]
            {
                new RecordingClockSample(Ticks(100), 6040, 40, true),
                new RecordingClockSample(Ticks(1100), 7040, 1040, true),
                new RecordingClockSample(Ticks(1300), 7240, 1240, true),
                new RecordingClockSample(Ticks(11340), 17220, 1220, true),
                new RecordingClockSample(Ticks(11380), 17280, 1280, true),
            }, samples);
        }

        [Fact]
        public void SplitUsesOnlyCommittedFramesAndPreservesAlreadyParsedNextFile()
        {
            var clock = new RecordingClockSampler();
            clock.Received(9, Ticks(1));
            var samples = new List<RecordingClockSample>();
            var first = Frame(clock, 1, 500, 0, 10);
            var last = Frame(clock, 2, 750, 250, 260);
            var dropped = Frame(clock, 3, 780, 280, 290);
            var next = Frame(clock, 4, 800, 0, 310);
            clock.Written(new() { new PipelineDataAction(new[] { first, last }) }, 300, samples.Add);
            clock.Written(new() { new PipelineDataAction(new[] { dropped }) }, 0, samples.Add);
            clock.EndFile(samples.Add);
            Assert.Equal(new long[] { 500, 750 }, samples.Select(s => s.InputMs));
            samples.Clear();
            clock.Written(new() { PipelineNewFileAction.Instance, new PipelineDataAction(new[] { next }) }, 120, samples.Add);
            clock.EndFile(samples.Add);
            Assert.Equal(new RecordingClockSample(Ticks(310), 800, 0, true), Assert.Single(samples));
        }

        [Fact]
        public void CompressedNetworkBurstIsNotARealTimeAnchorAndFailingSubscriberCannotStopRecording()
        {
            var clock = new RecordingClockSampler();
            clock.Received(9, Ticks(1));
            var samples = new List<RecordingClockSample>();
            var tags = Enumerable.Range(0, 26).Select(i => Frame(clock, i, 2000 + 40 * i, 40 * i, 100 + i)).ToArray();
            clock.Written(new() { new PipelineDataAction(tags) }, 400, s =>
            {
                samples.Add(s);
                throw new IOException("subscriber failure");
            });
            clock.EndFile(samples.Add);
            Assert.Equal(2, samples.Count);
            Assert.False(samples[1].Reliable);
            Assert.Equal(Ticks(125), samples[1].ReceivedTicks);
        }

        [Fact]
        public async Task RealParserRetainsPrewarmedReceiptInsteadOfReplayingAtTakeoverAsync()
        {
            // AVC sequence header followed by two keyframes with a positive composition offset.
            using var source = new MemoryStream();
            var header = new byte[] { 70, 76, 86, 1, 1, 0, 0, 0, 9, 0, 0, 0, 0 };
            source.Write(header, 0, header.Length);
            foreach (var dts in new[] { 0, 1000, 2000 })
            {
                var packet = new byte[] { 9, 0, 0, 6, 0, (byte)(dts >> 8), (byte)dts, 0, 0, 0, 0,
                    0x17, (byte)(dts == 0 ? 0 : 1), 0, 0, 40, 1, 0, 0, 0, 17 };
                source.Write(packet, 0, packet.Length);
            }
            source.Position = 0;
            var before = Stopwatch.GetTimestamp();
            using var prefix = await FlvBackupPrefix.ReadAsync(source, CancellationToken.None);
            var after = Stopwatch.GetTimestamp();
            var clock = new RecordingClockSampler(prefix.ReadTimes);
            var pipe = new Pipe();
            using var reader = new FlvTagPipeReader(pipe.Reader, new DefaultMemoryStreamProvider(), false, false);
            reader.TagParsed += clock.Parsed;
            var bytes = source.ToArray();
            clock.Received(bytes.Length, after + Ticks(5000));
            await pipe.Writer.WriteAsync(bytes);
            await pipe.Writer.CompleteAsync();
            var samples = new List<RecordingClockSample>();
            while (await reader.ReadTagAsync(CancellationToken.None) is { } tag)
            {
                tag.BinaryData?.Dispose();
                if (tag.IsHeader()) continue;
                tag.Timestamp -= 1000;
                clock.Written(new() { new PipelineDataAction(new[] { tag }) }, 21, samples.Add);
            }
            clock.EndFile(samples.Add);
            Assert.Equal(new long[] { 40, 1040 }, samples.Select(s => s.OutputMs));
            Assert.All(samples, s =>
            {
                Assert.False(s.Reliable);
                Assert.InRange(s.ReceivedTicks, before, after);
                Assert.Equal(1000L, s.InputMs - s.OutputMs);
            });
        }

        [Fact]
        public void BoundedReadHistoryOmitsEvictedSamplesWithoutBorrowingTimeFromLaterReads()
        {
            var times = new FlvReadTimes();
            for (var i = 1; i <= 4096; ++i) times.Received(i, i * 2L, true);
            Assert.Null(times.At(1));
            Assert.Equal((8192L, true), times.At(4096)!.Value);
            Assert.Null(times.At(4097));
        }

#if NET8_0_OR_GREATER
        private sealed class FixtureTask : StandardRecordTask
        {
            public FixtureTask(IRoom room, IServiceProvider services, ILogger logger, ConfigV3 config)
                : base(room, logger, services.GetRequiredService<IProcessingPipelineBuilder>(), services.GetRequiredService<IApiClient>(),
                    services.GetRequiredService<IFlvTagReaderFactory>(), services.GetRequiredService<ITagGroupReaderFactory>(),
                    services.GetRequiredService<IFlvProcessingContextWriterFactory>(), new UserScriptRunner(config.Global)) { }

            public void Read(Stream stream) => this.StartRecordingLoop(stream);
        }

        [Fact]
        public async Task StandardTaskCapturesTheOpeningGopBeforeFileOpenSubscriptionAsync()
        {
            string? input = null;
            for (var folder = new DirectoryInfo(AppContext.BaseDirectory); folder != null; folder = folder.Parent)
            {
                var path = Path.Combine(folder.FullName, "test", "data", "flv", "TestData", "Flv", "sample.flv");
                if (File.Exists(path)) { input = path; break; }
            }
            Assert.NotNull(input);
            var dir = Directory.CreateTempSubdirectory("caibo-flv-clock-");
            try
            {
                var config = new ConfigV3 { DisableConfigSave = true };
                config.Global.WorkDirectory = dir.FullName;
                config.Global.FileNameRecordTemplate = "clock-{{ partIndex }}.flv";
                using var logger = new LoggerConfiguration().CreateLogger();
                using var services = new ServiceCollection().AddSingleton<ILogger>(logger)
                    .AddRecorderConfig(config).AddRecorder().AddFlv().BuildServiceProvider();
                var rc = new RoomConfig { RoomId = 134, AutoRecord = false };
                rc.SetParent(config.Global);
                using var room = services.GetRequiredService<IRoomFactory>().CreateRoom(rc, initDelayFactor: 7200);
                var task = new FixtureTask(room, services, logger, config);
                var samples = new List<RecordingClockSample>();
                var done = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
                long opened = 0;
                task.RecordFileOpening += (_, _) =>
                {
                    opened = Stopwatch.GetTimestamp();
                    task.ClockSample += samples.Add;
                };
                task.RecordFileClosed += (_, _) => task.ClockSample -= samples.Add;
                task.RecordSessionEnded += (_, _) => done.TrySetResult(true);
                task.Read(File.OpenRead(input!));
                await done.Task.WaitAsync(TimeSpan.FromSeconds(15));
                Assert.NotEmpty(samples);
                Assert.True(samples[0].ReceivedTicks <= opened);
                Assert.InRange(samples[0].OutputMs, 0L, 200L);
                Assert.True(samples.Last().OutputMs > 9000);
                Assert.True(samples.Zip(samples.Skip(1), (a, b) => a.ReceivedTicks <= b.ReceivedTicks).All(ordered => ordered));
            }
            finally { dir.Delete(true); }
        }
#endif
    }
}
