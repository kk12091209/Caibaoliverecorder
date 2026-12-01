using System.IO;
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
        [InlineData(18080, 18070, false)]
        [InlineData(18112, 18080, false)]
        [InlineData(18105, 18101, false)]
        [InlineData(18112, 18110, true)]
        public async Task BackupPrefixMustReachBothWrittenTracksAsync(int endVideo, int endAudio, bool covers)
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
                Assert.Equal(covers, join.BackupCoversWrittenTail(new(route, input), written));
            }
            finally
            {
                foreach (var tag in tags) tag.BinaryData?.Dispose();
            }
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
            var header = new byte[] { (byte)type, 0, 0, (byte)payload.Length, (byte)(timestamp >> 16), (byte)(timestamp >> 8),
                (byte)timestamp, 0, 0, 0, 0 };
            var previousTagSize = new byte[] { 0, 0, 0, (byte)(header.Length + payload.Length) };
            stream.Write(header, 0, header.Length);
            stream.Write(payload, 0, payload.Length);
            stream.Write(previousTagSize, 0, previousTagSize.Length);
        }
    }
}
