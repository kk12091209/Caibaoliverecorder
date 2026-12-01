using System;
using System.IO;
using System.Linq;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using BililiveRecorder.Core.Api;
using BililiveRecorder.Core.Recording;
using BililiveRecorder.Flv;
using BililiveRecorder.Flv.Pipeline.Actions;
using Xunit;
using static BililiveRecorder.Core.Recording.FlvTailJoin;

namespace BililiveRecorder.Core.UnitTests.Recording
{
    public class FlvTailJoinTests
    {
        private static readonly FlvPacketMark[] Main =
        {
            new(true, 1, 8000),
            new(false, 2, 8010),
            new(false, 3, 8031),
        };

        [Fact]
        public void SameCodecPacketsAlignVideoAndAudioToOneOffset()
        {
            var alternate = new FlvPacketMark[]
            {
                new(true, 1, 18000),
                new(false, 2, 18010),
                new(false, 3, 18031),
            };

            Assert.Equal(ClockMatch.Confirmed, MatchClock(Main, alternate, out var offset));
            Assert.Equal(-10000L, offset);
        }

        [Fact]
        public void ConflictingAudioClockCannotReuseAFormerAlignment()
        {
            var alternate = new FlvPacketMark[]
            {
                new(true, 1, 18000),
                new(false, 2, 18210),
                new(false, 3, 18231),
            };

            Assert.Equal(ClockMatch.Conflict, MatchClock(Main, alternate, out _));
        }

        [Fact]
        public void RepeatedOrUnmatchedPayloadsDoNotProveAnAlignment()
        {
            var alternate = new FlvPacketMark[]
            {
                new(true, 8, 8000),
                new(false, 2, 8010),
                new(false, 2, 8031),
                new(false, 3, 8052),
            };

            Assert.Equal(ClockMatch.Insufficient, MatchClock(Main, alternate, out _));
        }

        [Theory]
        [InlineData(18080, 18070, nameof(FlvBackupFit.Stale))]
        [InlineData(18112, 18080, nameof(FlvBackupFit.Unconfirmed))]
        [InlineData(18105, 18101, nameof(FlvBackupFit.Unconfirmed))]
        [InlineData(18112, 18110, nameof(FlvBackupFit.CoversWrittenTail))]
        public async Task BackupPrefixMustReachBothWrittenTracksAsync(int endVideo, int endAudio, string expectedFit)
        {
            var tags = new[]
            {
                MediaTag(TagType.Video, 8000, 1, keyframe: true),
                MediaTag(TagType.Audio, 8010, 2),
                MediaTag(TagType.Audio, 8031, 3),
                MediaTag(TagType.Audio, 8090, 4),
                MediaTag(TagType.Video, 8110, 5),
            };
            try
            {
                var data = new PipelineDataAction(tags);
                var join = new FlvTailJoin();
                Assert.True(join.Observe(data, null, out _));
                var overlap = new FlvOverlap(null);
                overlap.RememberWritten(overlap.ReadInput(data), new[] { data });
                var written = overlap.GetWrittenMarks();

                using var source = new MemoryStream();
                var flvHeader = new byte[] { 70, 76, 86, 1, 5, 0, 0, 0, 9, 0, 0, 0, 0 };
                source.Write(flvHeader, 0, flvHeader.Length);
                WriteTag(source, TagType.Video, 0, new byte[] { 0x17, 0, 0, 0, 0, 1 });
                WriteTag(source, TagType.Video, 18000, VideoBytes(1, keyframe: true));
                WriteTag(source, TagType.Audio, 18010, AudioBytes(2));
                WriteTag(source, TagType.Audio, 18031, AudioBytes(3));
                WriteTag(source, TagType.Audio, endAudio, AudioBytes(6));
                WriteTag(source, TagType.Video, endVideo, VideoBytes(7, keyframe: true));
                source.Position = 0;

                using var input = await FlvBackupPrefix.ReadAsync(source, CancellationToken.None);
                var route = new BilibiliRecordingSource("http://127.0.0.1/live.flv", "http_stream/flv:127.0.0.1",
                    false, new StreamCodecQn { Codec = StreamCodec.AVC, Qn = 10000 }, 10000);
                Assert.Equal(expectedFit, join.EvaluateBackup(route, input.Timeline, written).ToString());
            }
            finally
            {
                foreach (var tag in tags) tag.BinaryData?.Dispose();
            }
        }

        [Theory]
        [InlineData("normal", 15000, true)]
        [InlineData("long-prefix", 15000, true)]
        [InlineData("long-prefix-reset", 15000, false)]
        [InlineData("normal", 11900, false)]          // Backup keyframe earlier than the old tail.
        [InlineData("normal", 12110, false)]          // Inside the old GOP.
        [InlineData("normal", 12550, false)]          // Within the processing-clock margin.
        [InlineData("missing", 15000, false)]
        [InlineData("truncated", 15000, false)]
        [InlineData("wrong-hop", 15000, false)]
        [InlineData("missing-after-enc", 15000, false)]
        [InlineData("fake-idr", 15000, false)]
        [InlineData("backwards-after-enc", 15000, false)]
        [InlineData("wrong-host", 15000, false)]
        [InlineData("nonzero-buffer", 15000, false)]
        [InlineData("clock-reset", 15000, false)]
        [InlineData("clock-drift", 15000, false)]
        [InlineData("audio-conflict", 15000, false)]
        public async Task UnmatchedTailNeedsSeparatedCoherentEncoderClocksAsync(string scenario, int backupStartMs, bool shouldKeep)
        {
            const long epoch = 1796097935614;
            var join = new FlvTailJoin();
            var previous = new[]
            {
                KeyTag(9000, epoch + 9000), MediaTag(TagType.Video, 11967, 40),
                MediaTag(TagType.Audio, 11979, 41),
            };
            var tail = new[]
            {
                KeyTag(12000, epoch + 12000),
                MediaTag(TagType.Audio, 12000, 42), MediaTag(TagType.Video, 12033, 43),
                MediaTag(TagType.Audio, 12021, 44), MediaTag(TagType.Audio, 12042, 45),
                MediaTag(TagType.Video, 12066, 46), MediaTag(TagType.Audio, 12063, 47),
            };
            try
            {
                Assert.True(join.Observe(new PipelineDataAction(previous), null, out _));
                using var stream = new MemoryStream();
                stream.Write(new byte[] { 70, 76, 86, 1, 5, 0, 0, 0, 9, 0, 0, 0, 0 }, 0, 13);
                WriteTag(stream, TagType.Video, 0, new byte[] { 0x17, 0, 0, 0, 0, 1 });
                WriteTag(stream, TagType.Video, 0, KeyBytes(epoch + backupStartMs, scenario));
                WriteTag(stream, TagType.Audio, 0, AudioBytes(scenario == "audio-conflict" ? (byte)42 : (byte)10));
                WriteTag(stream, TagType.Audio, 21, AudioBytes(scenario == "audio-conflict" ? (byte)47 : (byte)11));
                var delta = scenario == "clock-reset" ? -3000 : scenario == "clock-drift" ? 4600 : 3000;
                WriteTag(stream, TagType.Video, 3000, KeyBytes(epoch + backupStartMs + delta, scenario));
                stream.Position = 0;
                using var backup = await FlvBackupPrefix.ReadAsync(stream, CancellationToken.None);
                if (scenario.StartsWith("long-prefix", StringComparison.Ordinal))
                {
                    var third = KeyBytes(epoch + backupStartMs + (scenario == "long-prefix" ? 6000 : 1000), scenario);
                    backup.Timeline.Observe(TagType.Video, third, 0, third.Length, 6000);
                }
                var route = new BilibiliRecordingSource("http://localhost/video", "route", false, default, 10000);
                var group = new PipelineDataAction(tail);
                Assert.Equal(shouldKeep, join.Observe(group, new(route, backup), out var kept));
                Assert.Equal(shouldKeep, kept.Earlier);
                Assert.False(kept.Aligned);
                if (shouldKeep)
                {
                    Assert.Equal(3, kept.Video);
                    Assert.Equal(4, kept.Audio);
                    Assert.Equal(tail, group.Tags);
                }
            }
            finally
            {
                foreach (var tag in previous.Concat(tail)) tag.BinaryData?.Dispose();
            }
        }

        private static Tag KeyTag(int dts, long clock)
        {
            var bytes = KeyBytes(clock, "normal");
            return new Tag { Type = TagType.Video, Timestamp = dts, Size = (uint)bytes.Length,
                BinaryData = new MemoryStream(bytes, 0, bytes.Length, false, true) };
        }

        private static byte[] KeyBytes(long clock, string scenario)
        {
            if (scenario == "missing") return VideoBytes(7, true);
            var host = scenario == "wrong-host" ? "other" : "encoder1";
            var desc = scenario == "wrong-hop" ? "after-enc" : "before-dec";
            var buffer = scenario == "nonzero-buffer" ? 10 : 0;
            string Hop(string stage, long time) => $"{{\"curr_ms\":{time},\"buffer_ms\":{buffer},\"host\":\"{host}\",\"cluster\":\"edge\",\"author\":\"transcoder\",\"author_ver\":\"5\",\"desc\":\"{stage}\"}}";
            var encoded = scenario == "backwards-after-enc" ? clock - 10 : clock + 150;
            var hops = scenario == "missing-after-enc" ? Hop(desc, clock) : Hop(desc, clock) + "," + Hop("after-enc", encoded);
            var json = "[" + hops + "]";
            var payload = Encoding.ASCII.GetBytes("BVCLIVESTREAMHOP" + json);
            using var bytes = new MemoryStream();
            var nalLength = payload.Length + 4 + payload.Length / 255;
            var start = new byte[] { 0x17, 1, 0, 0, 0, 0, 0, (byte)(nalLength >> 8), (byte)nalLength, 6, 5 };
            bytes.Write(start, 0, start.Length);
            for (var i = 0; i < payload.Length / 255; i++) bytes.WriteByte(255);
            bytes.WriteByte((byte)(payload.Length % 255));
            bytes.Write(payload, 0, payload.Length);
            if (scenario != "truncated") bytes.WriteByte(128);
            var slice = new byte[] { 0, 0, 0, 2, scenario == "fake-idr" ? (byte)0x41 : (byte)0x65, 1 };
            bytes.Write(slice, 0, slice.Length);
            return bytes.ToArray();
        }

        private static byte[] VideoBytes(byte payload, bool keyframe) =>
            new byte[] { keyframe ? (byte)0x17 : (byte)0x27, 1, 0, 0, 0, payload };

        private static byte[] AudioBytes(byte payload) => new byte[] { 0xaf, 1, payload };

        private static Tag MediaTag(TagType type, int timestamp, byte payload, bool keyframe = false)
        {
            var bytes = type == TagType.Video ? VideoBytes(payload, keyframe) : AudioBytes(payload);
            return new Tag { Type = type, Timestamp = timestamp, Size = (uint)bytes.Length,
                BinaryData = new MemoryStream(bytes, 0, bytes.Length, writable: false, publiclyVisible: true) };
        }

        private static void WriteTag(Stream stream, TagType type, int timestamp, byte[] payload)
        {
            var header = new byte[] { (byte)type, 0, (byte)(payload.Length >> 8), (byte)payload.Length, (byte)(timestamp >> 16), (byte)(timestamp >> 8),
                (byte)timestamp, 0, 0, 0, 0 };
            var size = header.Length + payload.Length;
            var previousTagSize = new byte[] { 0, 0, (byte)(size >> 8), (byte)size };
            stream.Write(header, 0, header.Length);
            stream.Write(payload, 0, payload.Length);
            stream.Write(previousTagSize, 0, previousTagSize.Length);
        }
    }
}
