using System;
using System.Threading;
using System.Threading.Tasks;

namespace BililiveRecorder.Core.Recording
{
    internal sealed record PreparedFlvBackup(BilibiliRecordingSource Source, FlvBackupPrefix Input);

    internal sealed class BilibiliBackupProbe : IDisposable
    {
        internal const uint StartAfterMs = 5000;
        private const int PreparationTimeoutMs = 5500;
        private const int HandoffWaitMs = 1000;

        private readonly object sync = new();
        private readonly CancellationTokenSource stop = new(PreparationTimeoutMs);
        private readonly Task<PreparedFlvBackup?> preparation;
        private bool claimed;
        private bool disposed;

        internal BilibiliBackupProbe(Func<CancellationToken, Task<PreparedFlvBackup?>> prepare)
        {
            this.preparation = Task.Run(() => prepare(this.stop.Token));
        }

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
            if (!this.preparation.IsCompleted)
            {
                using var waitCancellation = CancellationTokenSource.CreateLinkedTokenSource(token);
                var wait = Task.Delay(HandoffWaitMs, waitCancellation.Token);
                if (await Task.WhenAny(this.preparation, wait).ConfigureAwait(false) != this.preparation)
                {
                    token.ThrowIfCancellationRequested();
                    return null;
                }
                waitCancellation.Cancel();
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
                return result;
            }
        }

        public void Dispose()
        {
            lock (this.sync)
            {
                if (this.disposed) return;
                this.disposed = true;
            }
            this.stop.Cancel();
            _ = this.CloseUnclaimedAsync();
        }

        private async Task CloseUnclaimedAsync()
        {
            try
            {
                var result = await this.preparation.ConfigureAwait(false);
                if (!this.claimed)
                    result?.Input.Dispose();
            }
            finally
            {
                this.stop.Dispose();
            }
        }
    }
}
