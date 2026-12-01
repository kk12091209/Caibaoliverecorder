using System;
using System.Diagnostics;
using System.Threading;
using System.Threading.Tasks;

namespace BililiveRecorder.Core.Recording
{
    internal sealed record PreparedFlvBackup(BilibiliRecordingSource Source, FlvBackupPrefix Input, bool FromEarlyRetry = false);

    internal sealed class BilibiliBackupProbe : IDisposable
    {
        internal const uint DefaultStartAfterMs = 4000;
        internal const uint ConfiguredStartAfterMs = 5000;
        private const int PreparationTimeoutMs = 5500;

        private readonly object sync = new();
        private readonly CancellationTokenSource stop = new(PreparationTimeoutMs);
        private readonly Task deadline;
        private readonly Task<PreparedFlvBackup?> preparation;
        private bool claimed;
        private bool disposed;

        internal BilibiliBackupProbe(Func<CancellationToken, Task<PreparedFlvBackup?>> prepare) : this((token, _) => prepare(token)) { }

        internal BilibiliBackupProbe(Func<CancellationToken, long, Task<PreparedFlvBackup?>> prepare)
        {
            // All claimants share the original preparation budget, even if an HTTP read ignores cancellation.
            this.deadline = Task.Delay(PreparationTimeoutMs, this.stop.Token);
            var cutoff = Stopwatch.GetTimestamp() + PreparationTimeoutMs * Stopwatch.Frequency / 1000;
            this.preparation = Task.Run(() => prepare(this.stop.Token, cutoff));
        }

        internal Task<PreparedFlvBackup?> Completion => this.preparation;

        internal PreparedFlvBackup? Ready
        {
            get
            {
                lock (this.sync)
                    return !this.disposed && !this.claimed && this.preparation.Status == TaskStatus.RanToCompletion
                        ? this.preparation.Result : null;
            }
        }

        internal async Task<PreparedFlvBackup?> WaitForReadyAsync(CancellationToken token)
        {
            token.ThrowIfCancellationRequested();
            lock (this.sync)
                if (this.disposed || this.claimed) return null;
            if (!this.preparation.IsCompleted)
            {
                if (this.deadline.IsCompleted) return null;
                var cancelled = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
                using var registration = token.Register(() => cancelled.TrySetResult(true));
                await Task.WhenAny(this.preparation, this.deadline, cancelled.Task).ConfigureAwait(false);
                token.ThrowIfCancellationRequested();
                if (!this.preparation.IsCompleted) return null;
            }

            token.ThrowIfCancellationRequested();
            var result = await this.preparation.ConfigureAwait(false);
            lock (this.sync)
                return this.disposed || this.claimed ? null : result;
        }

        internal async Task<PreparedFlvBackup?> ClaimAsync(CancellationToken token)
        {
            var result = await this.WaitForReadyAsync(token).ConfigureAwait(false);
            lock (this.sync)
            {
                if (this.disposed || this.claimed) return null;
                this.claimed = result != null;
            }
            result?.Input.ReleaseBudget();
            return result;
        }

        public void Dispose()
        {
            bool closeInput;
            lock (this.sync)
            {
                if (this.disposed) return;
                this.disposed = true;
                closeInput = !this.claimed;
            }
#if NET8_0_OR_GREATER
            // Set the token immediately without invoking HTTP cancellation callbacks on the media reader.
            var cancelled = this.stop.CancelAsync();
#else
            var cancelled = Task.Run(this.stop.Cancel);
#endif
            _ = Task.Run(() => this.CloseUnclaimedAsync(cancelled, closeInput));
        }

        private async Task CloseUnclaimedAsync(Task cancelled, bool closeInput)
        {
            try
            {
                try { await cancelled.ConfigureAwait(false); }
                catch (AggregateException error) { Serilog.Log.Debug(error, "取消录制备线预连时出错"); }
                var result = await this.preparation.ConfigureAwait(false);
                if (closeInput)
                    result?.Input.Dispose();
            }
            catch (OperationCanceledException) when (this.stop.IsCancellationRequested) { }
            catch (Exception error) { Serilog.Log.Debug(error, "释放录制备线时出错"); }
            finally
            {
                this.stop.Dispose();
            }
        }
    }
}
