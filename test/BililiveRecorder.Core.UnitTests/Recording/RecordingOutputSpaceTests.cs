using System;
using System.Diagnostics;
using System.IO;
using BililiveRecorder.Core.Recording;
using Xunit;

namespace BililiveRecorder.Core.UnitTests.Recording
{
    public class RecordingOutputSpaceTests
    {
        private const long MiB = 1024 * 1024;

        [Theory]
        [InlineData(0, 0)]
        [InlineData(256 * MiB - 1, 0)]
        [InlineData(256 * MiB, 0)]
        [InlineData(256 * MiB + 13, 13)]
        [InlineData(257 * MiB, 2 * MiB)]
        public void OpeningProtectsTheReserveIncludingTheUpcomingWrite(long available, long write)
        {
            var guard = new RecordingOutputSpace(_ => available, () => 0);
            Assert.Throws<RecordingLowSpaceException>(() => guard.Check("first", write, opening: true));
        }

        [Fact]
        public void EachNewPartAndEachReopenChecksTheExactOutputPath()
        {
            string? path = null;
            var guard = new RecordingOutputSpace(p => { path = p; return 256 * MiB + 14; }, () => 0);
            guard.Check("first", 13, opening: true);
            Assert.Equal("first", path);
            guard.Check("second", 13);
            Assert.Equal("second", path);
            Assert.Throws<RecordingLowSpaceException>(() => guard.Check("second", 14, opening: true));
        }

        [Fact]
        public void SamplesAfterTwoSecondsOrEightMiBIncludingTheCurrentWrite()
        {
            var requests = 0;
            long ticks = 17;
            var guard = new RecordingOutputSpace(_ => { requests++; return 300 * MiB; }, () => ticks);
            guard.Check("a", 13, opening: true);
            ticks += 2 * Stopwatch.Frequency - 1;
            for (var i = 0; i < 254; i++) guard.Check("a", 32 * 1024);
            guard.Check("a", 64 * 1024 - 14);
            Assert.Equal(1, requests);
            guard.Check("a", 1);
            Assert.Equal(2, requests);
            ticks += 2 * Stopwatch.Frequency;
            guard.Check("a", 0);
            Assert.Equal(3, requests);
        }

        [Fact]
        public void NearReserveResamplesBeforeTheNextTagAndSeesReleasedSpace()
        {
            var requests = 0;
            var free = 257 * MiB;
            var guard = new RecordingOutputSpace(_ => { requests++; return free; }, () => 0);
            guard.Check("a", 0, opening: true);
            guard.Check("a", MiB - 1);
            Assert.Equal(1, requests);
            free = 256 * MiB + 8;
            guard.Check("a", 1);
            Assert.Equal(2, requests);
            free = 270 * MiB;
            guard.Check("a", 1024);
            Assert.Equal(3, requests);
            for (var i = 0; i < 63; i++) guard.Check("a", 1024);
            Assert.Equal(3, requests);

            free = 256 * MiB + 8;
            guard.Check("a", 0, opening: true);
            Assert.Throws<RecordingLowSpaceException>(() => guard.Check("a", 1024));
        }

        [Fact]
        public void UnknownCapacityContinuesWritingAndIsSampledAgain()
        {
            var requests = 0;
            var guard = new RecordingOutputSpace(_ => ++requests == 1 ? null : 250 * MiB, () => 0);
            guard.Check("a", 0, opening: true);
            guard.Check("a", 8 * MiB - 1);
            Assert.Equal(1, requests);
            Assert.Throws<RecordingLowSpaceException>(() => guard.Check("a", 1));
        }

        [Fact]
        public void MissingDirectoryCannotBorrowSpaceFromAnExistingAncestor()
        {
            var file = Path.Combine(Path.GetTempPath(), Guid.NewGuid().ToString("N"), "out.flv");
            Assert.Null(RecordingOutputSpace.ReadAvailableBytes(file));
            Assert.Null(RecordingOutputSpace.ReadAvailableBytes(Path.Combine("relative", "out.flv")));
            Assert.NotNull(RecordingOutputSpace.ReadAvailableBytes(Path.Combine(Path.GetTempPath(), "fixture.flv")));
        }
    }
}
