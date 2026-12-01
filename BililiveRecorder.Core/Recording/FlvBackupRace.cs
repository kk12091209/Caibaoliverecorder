using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;

namespace BililiveRecorder.Core.Recording
{
    internal static class FlvBackupRace
    {
        internal const int StaggerMs = 800;

        internal static async Task<PreparedFlvBackup?> PrepareAsync(IReadOnlyList<BilibiliRecordingSource> candidates,
            Func<BilibiliRecordingSource, CancellationToken, Task<PreparedFlvBackup?>> prepare, CancellationToken token)
        {
            if (candidates.Count == 0 || token.IsCancellationRequested) return null;
            // Primary input recovery cancels the probe from its network read loop. Let that
            // callback signal the race without synchronously closing two network responses.
            var stop = new CancellationTokenSource();
            var cancelled = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            using var registration = token.Register(() => cancelled.TrySetResult(true));
            var pending = new List<Task<PreparedFlvBackup?>>(2);
            try
            {
                var stagger = candidates.Count > 1 ? Task.Delay(StaggerMs, stop.Token) : null;
                pending.Add(prepare(candidates[0], stop.Token));
                while (pending.Count > 0)
                {
                    var waits = new List<Task>(pending) { cancelled.Task };
                    if (stagger != null) waits.Add(stagger);
                    var completed = await Task.WhenAny(waits).ConfigureAwait(false);
                    if (token.IsCancellationRequested) return null;
                    if (completed != stagger)
                    {
                        var attempt = (Task<PreparedFlvBackup?>)completed;
                        var ready = await attempt.ConfigureAwait(false);
                        pending.Remove(attempt);
                        if (ready != null) return ready;
                    }

                    // An explicit failure starts C immediately. A slow B keeps competing with C.
                    if (stagger != null)
                    {
                        stagger = null;
                        pending.Add(prepare(candidates[1], stop.Token));
                    }
                }
                return null;
            }
            finally
            {
                // Disposing a slow HTTP response may block. Never hold the winner's handoff for it.
                if (pending.Count > 0)
                    _ = Task.Run(() => ReleaseAsync(stop, pending));
                else
                {
                    stop.Cancel();
                    stop.Dispose();
                }
            }
        }

        private static async Task ReleaseAsync(CancellationTokenSource stop, List<Task<PreparedFlvBackup?>> pending)
        {
            using (stop)
            {
                try { stop.Cancel(); }
                catch (AggregateException) { /* Observe every in-flight response even if a cancellation callback fails. */ }
                await Task.WhenAll(pending.Select(ReleaseAttemptAsync)).ConfigureAwait(false);
            }
        }

        private static async Task ReleaseAttemptAsync(Task<PreparedFlvBackup?> attempt)
        {
            try { (await attempt.ConfigureAwait(false))?.Input.Dispose(); }
            catch (Exception) { /* Losing HTTP requests may terminate with either a cancelled read or a transport error. */ }
        }
    }
}
