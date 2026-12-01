using BililiveRecorder.Core.Recording;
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
