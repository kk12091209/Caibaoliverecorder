using System;
using System.Threading;
using System.Threading.Tasks;

namespace BililiveRecorder.Core.Api.Danmaku
{
    // One room owns one connect/retry worker. A timer or a manual room refresh
    // must not jump the queue while that worker is backing off or connecting.
    internal sealed class DanmakuReconnectPolicy
    {
        private static readonly TimeSpan quickRetryWindow = TimeSpan.FromMinutes(1);
        private readonly object gate = new object();
        private TimeSpan? authenticatedAt;
        private TimeSpan nextQuickRetry;
        private TimeSpan nextVideoRetry;
        private bool recoveringTransport;
        private TaskCompletionSource<bool>? videoWake;
        private int failures;
        private bool running;
        private int? pendingDelay;

        // A non-null return reserves the worker and gives its delay in ms.
        internal int? Poll()
        {
            lock (this.gate)
            {
                if (this.running || this.authenticatedAt.HasValue) return null;
                this.running = true;
                return 0;
            }
        }

        internal void Authenticated(TimeSpan now)
        {
            lock (this.gate)
            {
                this.authenticatedAt = now;
                this.failures = 0;
                this.recoveringTransport = false;
                this.videoWake = null;
                // Authentication alone does not replenish the quick retry.
            }
        }

        internal int? Disconnected(TimeSpan now, uint interval, bool recording, bool interrupted)
        {
            lock (this.gate)
            {
                if (!this.authenticatedAt.HasValue) return null;
                var stable = now - this.authenticatedAt.Value > quickRetryWindow;
                this.authenticatedAt = null;
                this.recoveringTransport = recording && interrupted;
                // Preserve the existing fast reconnect after a stable session.
                // Short sessions can use it at most once per minute, only while
                // actually recording and only for an authenticated transport loss.
                var quick = stable || (recording && interrupted && now >= this.nextQuickRetry);
                if (quick) this.nextQuickRetry = now + quickRetryWindow;
                var delay = quick ? 0 : RetryDelay(interval, 0);
                if (this.running)
                {
                    // The first ping can fail after auth but before ConnectAsync
                    // returns. Its status event and exception own the same retry.
                    this.pendingDelay = delay;
                    return null;
                }
                this.running = true;
                return this.PrepareDelay(delay);
            }
        }

        internal int? FinishAttempt(bool failed, uint interval, bool transportFailure = false)
        {
            lock (this.gate)
            {
                if (this.pendingDelay.HasValue)
                {
                    var delay = this.pendingDelay;
                    this.pendingDelay = null;
                    return this.PrepareDelay(delay.Value);
                }
                if (failed && !this.authenticatedAt.HasValue)
                {
                    // Never let a later video event bypass a denial, a rate
                    // limit, or a failed initial connection.
                    this.recoveringTransport &= transportFailure;
                    var delay = RetryDelay(interval, this.failures);
                    this.failures = Math.Min(3, this.failures + 1);
                    return this.PrepareDelay(delay);
                }
                this.running = false;
                this.videoWake = null;
                return null;
            }
        }

        private int PrepareDelay(int delay)
        {
            this.videoWake = delay > 0 && this.recoveringTransport
                ? new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously) : null;
            return delay;
        }

        internal void EndRecording()
        {
            lock (this.gate)
            {
                this.recoveringTransport = false;
                this.videoWake = null;
            }
        }

        // Only release an existing delay. Never start a second worker or
        // reset the failure count if this attempt fails as well.
        internal bool VideoRecovered(TimeSpan now)
        {
            lock (this.gate)
            {
                if (now < this.nextVideoRetry || this.videoWake?.TrySetResult(true) != true) return false;
                this.nextVideoRetry = now + quickRetryWindow;
                return true;
            }
        }

        internal async Task<bool> WaitForRetryAsync(int delay, CancellationToken cancellationToken)
        {
            TaskCompletionSource<bool>? wake;
            lock (this.gate) wake = this.videoWake;
            if (wake == null)
            {
                await Task.Delay(delay, cancellationToken).ConfigureAwait(false);
                return false;
            }

            using var timer = CancellationTokenSource.CreateLinkedTokenSource(cancellationToken);
            var timeout = Task.Delay(delay, timer.Token);
            var completed = await Task.WhenAny(timeout, wake.Task).ConfigureAwait(false);
            lock (this.gate)
            {
                // A stop or broadcast change can invalidate a queued signal.
                if (ReferenceEquals(this.videoWake, wake))
                {
                    this.videoWake = null;
                    if (completed == wake.Task && !timeout.IsCompleted)
                    {
                        timer.Cancel();
                        cancellationToken.ThrowIfCancellationRequested();
                        return true;
                    }
                }
            }
            await timeout.ConfigureAwait(false);
            return false;
        }

        private static int RetryDelay(uint interval, int exponent) =>
            (int)Math.Min(60000L, Math.Max(1000L, interval) << exponent);
    }
}
