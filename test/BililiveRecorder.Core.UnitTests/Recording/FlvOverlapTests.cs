using System.IO;
using BililiveRecorder.Core.Recording;
using BililiveRecorder.Flv;
using BililiveRecorder.Flv.Pipeline.Actions;
using Xunit;

namespace BililiveRecorder.Core.UnitTests.Recording
{
    public class FlvOverlapTests
    {
        [Theory]
        [InlineData(true, false, true)]
        [InlineData(true, true, false)]
        [InlineData(false, false, false)]
        public void RemovesOnlyFullyWrittenGroupsWithADecodableSuccessor(bool nextIsKeyframe, bool newFrame, bool shouldSkip)
        {
            var old = new FlvOverlap(null);
            var written = Group(10000, changeVideo: false);
            old.RememberWritten(old.ReadInput(written), new[] { written });

            var resumed = new FlvOverlap(old.GetWrittenMarks());
            Assert.Equal(shouldSkip, resumed.TrySkip(Group(0, newFrame), nextIsKeyframe, out var skipped));
            if (shouldSkip) Assert.Equal((2, 2), skipped);
        }

        [Fact]
        public void KeepsTheGroupIfAnEstablishedClockOffsetChanges()
        {
            var old = new FlvOverlap(null);
            var written = Group(10000, changeVideo: false);
            old.RememberWritten(old.ReadInput(written), new[] { written });

            var resumed = new FlvOverlap(old.GetWrittenMarks());
            Assert.True(resumed.TrySkip(Group(0, false), true, out _));
            Assert.False(resumed.TrySkip(Group(500, false), true, out _));
        }

        private static PipelineDataAction Group(int at, bool changeVideo) => new(new[]
        {
            Packet(TagType.Video, at, 0x17, 1, 0, 0, 0, 11),
            Packet(TagType.Audio, at + 10, 0xaf, 1, 21),
            Packet(TagType.Audio, at + 31, 0xaf, 1, 22),
            Packet(TagType.Video, at + 33, 0x27, 1, 0, 0, 0, changeVideo ? (byte)13 : (byte)12)
        });

        private static Tag Packet(TagType type, int timestamp, params byte[] payload) => new()
        {
            Type = type,
            Timestamp = timestamp,
            BinaryData = new MemoryStream(payload, 0, payload.Length, false, true)
        };
    }
}
