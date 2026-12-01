using System;
using System.Threading;

namespace BililiveRecorder.Core.Recording
{
    // Counts only prewarmed streams. A room's active recording and cold reconnection
    // never need to wait for another room to give up a speculative connection.
    internal sealed class RecordingProbeBudget
    {
        internal static RecordingProbeBudget Shared { get; } = new();
        private const int TotalLimit = 8;
        private const int SpeculativeLimit = 2;
        private readonly object sync = new();
        private int total;
        private int speculativeCount;

        internal IDisposable? TryAcquire(bool speculative)
        {
            lock (this.sync)
            {
                if (this.total >= TotalLimit || (speculative && this.speculativeCount >= SpeculativeLimit))
                    return null;
                this.total++;
                if (speculative) this.speculativeCount++;
                return new Lease(this, speculative);
            }
        }

        private sealed class Lease : IDisposable
        {
            private RecordingProbeBudget? owner;
            private readonly bool speculative;

            internal Lease(RecordingProbeBudget owner, bool speculative)
            {
                this.owner = owner;
                this.speculative = speculative;
            }

            public void Dispose()
            {
                var budget = Interlocked.Exchange(ref this.owner, null);
                if (budget == null) return;
                lock (budget.sync)
                {
                    budget.total--;
                    if (this.speculative) budget.speculativeCount--;
                }
            }
        }
    }
}
