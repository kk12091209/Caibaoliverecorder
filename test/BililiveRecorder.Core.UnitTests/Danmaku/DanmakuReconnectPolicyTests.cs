using System;
using System.Threading;
using System.Threading.Tasks;
using BililiveRecorder.Core.Api.Danmaku;
using Xunit;

namespace BililiveRecorder.Core.UnitTests.Danmaku
{
    public class DanmakuReconnectPolicyTests
    {
        private const uint Interval = 9000;

        private static void Authenticate(DanmakuReconnectPolicy policy, double second)
        {
            policy.Authenticated(TimeSpan.FromSeconds(second));
            Assert.Null(policy.FinishAttempt(false, Interval));
            Assert.Null(policy.Poll());
        }

        [Fact]
        public void ShortRecordingConnectionCanRetryOncePerMinuteEvenAfterReauthentication()
        {
            var policy = new DanmakuReconnectPolicy();
            Assert.Equal(0, policy.Poll());
            Authenticate(policy, 0);
            Assert.Equal(0, policy.Disconnected(TimeSpan.FromSeconds(3), Interval, recording: true, interrupted: true));
            Authenticate(policy, 4);
            Assert.Equal(9000, policy.Disconnected(TimeSpan.FromSeconds(5), Interval, true, true));
            Assert.Null(policy.Poll());
            Authenticate(policy, 14);
            Assert.Equal(0, policy.Disconnected(TimeSpan.FromSeconds(63), Interval, true, true));
        }

        [Theory]
        [InlineData(false, true, 3, 9000)]   // Waiting for the next stream.
        [InlineData(true, false, 3, 9000)]   // Credentials changed or intentional close.
        [InlineData(false, true, 61, 0)]     // Existing stable-session behavior.
        [InlineData(true, true, 61, 0)]
        public void ShortRetryIsOnlyForRecordingTransportFailures(bool recording, bool interrupted, int age, int expected)
        {
            var policy = new DanmakuReconnectPolicy();
            Assert.Equal(0, policy.Poll());
            Authenticate(policy, 0);
            Assert.Equal(expected, policy.Disconnected(TimeSpan.FromSeconds(age), Interval, recording, interrupted));
            Assert.Null(policy.Disconnected(TimeSpan.FromSeconds(age), Interval, recording, interrupted));
            Assert.Null(policy.Poll());
        }

        [Fact]
        public void FailedConnectionBacksOffEvenWhenTheRoomIsPolledConcurrently()
        {
            var policy = new DanmakuReconnectPolicy();
            var workers = 0;
            Parallel.For(0, 64, _ => { if (policy.Poll().HasValue) Interlocked.Increment(ref workers); });
            Assert.Equal(1, workers);
            foreach (var expected in new[] { 9000, 18000, 36000, 60000, 60000 })
            {
                Assert.Equal(expected, policy.FinishAttempt(true, Interval));
                Assert.Null(policy.Poll());
            }
            Authenticate(policy, 200);
            Assert.Equal(0, policy.Disconnected(TimeSpan.FromSeconds(205), Interval, true, true));
            Assert.Equal(9000, policy.FinishAttempt(true, Interval));
        }

        [Theory]
        [InlineData(true)]
        [InlineData(false)]
        public void DisconnectBeforeConnectReturnsSchedulesExactlyOneRetry(bool connectThrew)
        {
            var policy = new DanmakuReconnectPolicy();
            Assert.Equal(0, policy.Poll());
            policy.Authenticated(TimeSpan.Zero);
            Assert.Null(policy.Disconnected(TimeSpan.FromMilliseconds(5), Interval, true, true));
            Assert.Null(policy.Poll());
            Assert.Equal(0, policy.FinishAttempt(connectThrew, Interval));
            Assert.Null(policy.Poll());
            Authenticate(policy, 1);
            Assert.Equal(9000, policy.Disconnected(TimeSpan.FromSeconds(2), Interval, true, true));
        }

        [Fact]
        public async Task VideoRecoveryReleasesExactlyOneTransportDelayWithoutResettingBackoff()
        {
            var policy = new DanmakuReconnectPolicy();
            Assert.Equal(0, policy.Poll());
            Authenticate(policy, 0);
            Assert.Equal(0, policy.Disconnected(TimeSpan.FromSeconds(27), Interval, true, true));
            Assert.False(policy.VideoRecovered(TimeSpan.FromSeconds(27))); // Already connecting.
            Assert.Equal(9000, policy.FinishAttempt(true, Interval, transportFailure: true));
            Assert.Equal(18000, policy.FinishAttempt(true, Interval, transportFailure: true));
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(3));
            var waiting = policy.WaitForRetryAsync(18000, deadline.Token);
            var wakes = 0;
            Parallel.For(0, 64, _ =>
            {
                if (policy.VideoRecovered(TimeSpan.FromSeconds(40))) Interlocked.Increment(ref wakes);
                Assert.Null(policy.Poll());
            });
            Assert.True(await waiting);
            Assert.Equal(1, wakes);
            Assert.Equal(36000, policy.FinishAttempt(true, Interval, transportFailure: true));
            Assert.False(policy.VideoRecovered(TimeSpan.FromSeconds(41)));
            Authenticate(policy, 42);
            Assert.Equal(9000, policy.Disconnected(TimeSpan.FromSeconds(43), Interval, true, true));
            Assert.False(policy.VideoRecovered(TimeSpan.FromSeconds(44))); // Re-auth does not replenish it.
            Assert.True(policy.VideoRecovered(TimeSpan.FromSeconds(100)));
            Assert.True(await policy.WaitForRetryAsync(9000, deadline.Token)); // Signal before worker awaits.
        }

        [Theory]
        [InlineData("initial")]
        [InlineData("denied")]
        [InlineData("stopped")]
        [InlineData("idle")]
        [InlineData("explicit")]
        public void VideoNeverReleasesAnUnrelatedDelay(string reason)
        {
            var policy = new DanmakuReconnectPolicy();
            Assert.Equal(0, policy.Poll());
            if (reason != "initial")
            {
                Authenticate(policy, 0);
                policy.Disconnected(TimeSpan.FromSeconds(2), Interval, reason != "idle", reason != "explicit");
            }
            Assert.Equal(9000, policy.FinishAttempt(true, Interval, transportFailure: reason != "denied"));
            if (reason == "stopped") policy.EndRecording();
            Assert.False(policy.VideoRecovered(TimeSpan.FromSeconds(3)));
            Assert.Equal(18000, policy.FinishAttempt(true, Interval, transportFailure: true));
            Assert.False(policy.VideoRecovered(TimeSpan.FromSeconds(63)));
        }

        [Fact]
        public async Task StoppingInvalidatesAQueuedSignalAndCancellationStillStopsTheWorker()
        {
            var policy = new DanmakuReconnectPolicy();
            Assert.Equal(0, policy.Poll());
            Authenticate(policy, 0);
            Assert.Equal(0, policy.Disconnected(TimeSpan.FromSeconds(2), Interval, true, true));
            Assert.Equal(9000, policy.FinishAttempt(true, Interval, transportFailure: true));
            Assert.True(policy.VideoRecovered(TimeSpan.FromSeconds(4)));
            policy.EndRecording();
            using var stop = new CancellationTokenSource();
            var waiting = policy.WaitForRetryAsync(9000, stop.Token);
            Assert.False(waiting.IsCompleted);
            stop.Cancel();
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => waiting);
        }

        [Fact]
        public void FiltersRepeatedSignalsIndependentlyForEachRoomAndBoundsDelay()
        {
            var first = new DanmakuReconnectPolicy();
            var second = new DanmakuReconnectPolicy();
            Assert.Equal(0, first.Poll());
            Assert.Equal(0, second.Poll());
            Assert.Equal(1000, first.FinishAttempt(true, 0));
            Assert.Equal(60000, second.FinishAttempt(true, uint.MaxValue));
            Authenticate(first, 1);
            Authenticate(second, 60);
            Assert.Equal(0, first.Disconnected(TimeSpan.FromSeconds(2), Interval, true, true));
            Assert.Equal(0, second.Disconnected(TimeSpan.FromSeconds(61), Interval, true, true));
        }
    }
}
