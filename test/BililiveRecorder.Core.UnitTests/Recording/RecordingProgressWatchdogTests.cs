using BililiveRecorder.Core.Recording;
using BililiveRecorder.Flv;
using Xunit;

namespace BililiveRecorder.Core.UnitTests.Recording
{
    public class RecordingProgressWatchdogTests
    {
        private static RecordingProgressWatchdog Create(bool media = true)
        {
            var guard = new RecordingProgressWatchdog(); guard.Start(0, media); return guard;
        }

        private static string? CheckAfterRead(RecordingProgressWatchdog guard, double now)
        {
            guard.Received(now);
            return guard.Check(now, 10000);
        }

        [Fact]
        public void ActualReadTimeStartsTheGracePeriodWithoutQuantizingToStatsTicks()
        {
            var guard = Create();
            guard.Received(350);
            Assert.Null(guard.Check(7350, 8000));
            guard.Received(7350);
            Assert.Null(guard.Check(15349, 8000));
            Assert.Contains("未收到直播数据", guard.Check(15350, 8000));
        }

        [Fact]
        public void TotalNetworkLossTimesOutButBriefJitterRecovers()
        {
            var guard = Create();
            Assert.Null(guard.Check(8000, 10000));
            guard.Written(9000, 1000, 9000, 9000);
            Assert.Null(CheckAfterRead(guard, 9000));
            Assert.Contains("未收到直播数据", guard.Check(19000, 10000));
        }

        [Fact]
        public void TrickleCannotHideMissingDiskWrites()
        {
            var guard = Create();
            for (var now = 2000; now < 20000; now += 2000) Assert.Null(CheckAfterRead(guard, now));
            Assert.Contains("文件停止写入", CheckAfterRead(guard, 20000));
        }

        [Fact]
        public void RepeatedMediaTimestampsCannotHideFrozenVideo()
        {
            var guard = Create(); guard.Written(0, 100, 0, 0);
            for (var now = 2000; now <= 16000; now += 2000)
            {
                guard.Written(now, 100, 0, now);
                var reason = CheckAfterRead(guard, now);
                if (now < 15000) Assert.Null(reason); else Assert.Contains("视频时间停止", reason);
            }
        }

        [Fact]
        public void MetadataAndRepeatedTimestampsDoNotMaskAnInputMediaStall()
        {
            var guard = Create();
            guard.MediaReceived(0, TagType.Video, 100);
            guard.MediaReceived(0, TagType.Audio, 100);
            guard.Received(5000);
            Assert.False(guard.MediaReceived(5000, TagType.Script, 5000));
            Assert.False(guard.MediaReceived(5000, TagType.Video, 100));
            Assert.Equal(0, guard.NetworkSilence(5000));
            Assert.Equal(5000, guard.MediaSilence(5000));

            Assert.True(guard.MediaReceived(5100, TagType.Video, 133));
            Assert.Equal(5100, guard.MediaSilence(5100));
            Assert.True(guard.MediaReceived(5100, TagType.Audio, 122));
            Assert.Equal(0, guard.MediaSilence(5100));
            Assert.True(guard.BothInputTracksStalled(13100, 8000));
            guard.MediaReceived(13100, TagType.Audio, 144);
            Assert.False(guard.BothInputTracksStalled(13100, 8000));
        }

        [Fact]
        public void CatchUpRequiresFreshContinuousProgressOnBothPreviouslySeenTracks()
        {
            var guard = Create();
            guard.MediaReceived(0, TagType.Video, 100);
            guard.MediaReceived(0, TagType.Audio, 100);
            var origin = guard.CaptureInputProgress();

            guard.Received(9100);
            guard.MediaReceived(9100, TagType.Video, 500);
            Assert.False(guard.HasInputCaughtUp(9100, origin, 400, 500));
            guard.MediaReceived(9100, TagType.Audio, 500);
            Assert.True(guard.HasInputCaughtUp(9100, origin, 400, 500));
            Assert.False(guard.HasInputCaughtUp(9601, origin, 400, 500));

            guard.Received(9800);
            guard.MediaReceived(9800, TagType.Video, 1500);
            guard.MediaReceived(9800, TagType.Video, 1533);
            guard.MediaReceived(9800, TagType.Audio, 900);
            Assert.False(guard.HasInputCaughtUp(9800, origin, 400, 500));
        }

        [Fact]
        public void CatchUpSupportsAudioOnlyAndStopsAfterInputEnds()
        {
            var guard = Create();
            guard.MediaReceived(0, TagType.Audio, 100);
            var origin = guard.CaptureInputProgress();
            guard.Received(9500);
            guard.MediaReceived(9500, TagType.Audio, 500);
            Assert.True(guard.HasInputCaughtUp(9500, origin, 400, 500));
            guard.InputEnded();
            Assert.False(guard.HasInputCaughtUp(9500, origin, 400, 500));
            Assert.Equal(0, guard.MediaSilence(9500));
        }

        [Fact]
        public void SparseVideoDoesNotLookFrozenButDoesNotProveContinuousCatchUp()
        {
            var guard = Create();
            guard.Received(0);
            guard.MediaReceived(0, TagType.Video, 0);
            var origin = guard.CaptureInputProgress();
            for (var now = 1000; now <= 8000; now += 1000)
                Assert.True(guard.MediaReceived(now, TagType.Video, now));
            guard.Received(8000);
            Assert.Equal(200, guard.MediaSilence(8200));
            Assert.False(guard.HasInputCaughtUp(8200, origin, 400, 750));
        }

        [Fact]
        public void MissingAudioIsDetectedIndependentlyOfVideo()
        {
            var guard = Create(); guard.Written(0, 100, 0, 0);
            guard.Written(16000, 100, 16000);
            Assert.Contains("音频时间停止", CheckAfterRead(guard, 16000));
        }

        [Fact]
        public void HeadersAloneAreNotEffectiveMedia()
        {
            var guard = Create(); guard.Written(20000, 100);
            Assert.False(guard.HasRecordedOutput);
            Assert.Contains("尚未写入有效音视频", CheckAfterRead(guard, 20000));
        }

        [Theory]
        [InlineData(0, -1)]
        [InlineData(-1, 0)]
        public void FirstCompletedMediaWriteConfirmsOutputUntilNextTask(int video, int audio)
        {
            var guard = Create();
            guard.Written(1, 0, video, audio);
            Assert.False(guard.HasRecordedOutput);
            guard.Written(2, 100, video, audio);
            Assert.True(guard.HasRecordedOutput);
            guard.NewFile();
            Assert.True(guard.HasRecordedOutput);
            guard.Start(0, true);
            Assert.False(guard.HasRecordedOutput);
        }

        [Theory]
        [InlineData(true)]
        [InlineData(false)]
        public void HealthyAndAudioOnlyStreamsRemainHealthyAcrossFileSplits(bool video)
        {
            var guard = Create();
            for (var now = 0; now <= 2400000; now += 2000)
            {
                if (now % 60000 == 0) guard.NewFile();
                guard.Written(now, 100, video ? now % 60000 : -1, now % 60000);
                Assert.Null(CheckAfterRead(guard, now));
            }
        }

        [Fact]
        public void EofDrainsBufferedFramesButStillDetectsAStuckWriter()
        {
            var guard = Create(); guard.InputEnded();
            for (var now = 0; now <= 20000; now += 2000)
            {
                guard.Written(now, 100, now, now);
                Assert.Null(guard.Check(now, 10000));
            }
            Assert.Contains("文件停止写入", guard.Check(35000, 10000));
        }

        [Fact]
        public void RawModeChecksActualWritesWithoutRequiringParsedFrames()
        {
            var guard = Create(false);
            Assert.False(guard.HasRecordedOutput);
            guard.Written(30000, 100);
            Assert.True(guard.HasRecordedOutput);
            Assert.Null(CheckAfterRead(guard, 30000));
            Assert.Contains("文件停止写入", CheckAfterRead(guard, 45000));
        }
    }
}
