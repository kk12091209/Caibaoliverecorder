using BililiveRecorder.Core.Recording;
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
    }
}
