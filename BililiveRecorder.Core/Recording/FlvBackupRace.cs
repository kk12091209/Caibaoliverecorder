using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;

namespace BililiveRecorder.Core.Recording
{
    internal enum FlvBackupFit { Stale, Unconfirmed, CoversWrittenTail }

    internal static class FlvBackupRace
    {
        internal const int StaggerMs = 800;
        private enum Priority { Old, Decodable, CoversTail, Advancing, AdvancingAcrossTail }

        internal static Task<PreparedFlvBackup?> PrepareAsync(IReadOnlyList<BilibiliRecordingSource> candidates,
            Func<BilibiliRecordingSource, CancellationToken, Task<PreparedFlvBackup?>> prepare, CancellationToken token) =>
            PrepareAsync(candidates, (source, _, attempt) => prepare(source, attempt), token);

        internal static async Task<PreparedFlvBackup?> PrepareAsync(IReadOnlyList<BilibiliRecordingSource> candidates,
            Func<BilibiliRecordingSource, bool, CancellationToken, Task<PreparedFlvBackup?>> prepare, CancellationToken token,
            Func<BilibiliRecordingSource, FlvSeamTimeline, FlvBackupFit>? evaluate = null, long? cutoff = null)
        {
            if (candidates.Count == 0 || token.IsCancellationRequested) return null;
            // Primary input recovery cancels the probe from its network read loop. Let that
            // callback signal the race without synchronously closing two network responses.
            var stop = new CancellationTokenSource();
            var cancelled = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            using var registration = token.Register(() => cancelled.TrySetResult(true));
            var pending = new List<Task<PreparedFlvBackup?>>(2);
            Task<PreparedFlvBackup?>? retained = null;
            Priority Rank(PreparedFlvBackup backup)
            {
                var fit = evaluate?.Invoke(backup.Source, backup.Input.Timeline) ?? FlvBackupFit.Unconfirmed;
                if (fit == FlvBackupFit.Stale) return Priority.Old;
                if (evaluate == null || backup.Input.HasContinuedMedia)
                    return fit == FlvBackupFit.CoversWrittenTail ? Priority.AdvancingAcrossTail : Priority.Advancing;
                return fit == FlvBackupFit.CoversWrittenTail ? Priority.CoversTail : Priority.Decodable;
            }
            try
            {
                var stagger = candidates.Count > 1 ? Task.Delay(StaggerMs, stop.Token) : null;
                Task? finalChoice = null;
                pending.Add(prepare(candidates[0], false, stop.Token));
                while (pending.Count > 0 || stagger != null)
                {
                    var waits = new List<Task>(pending) { cancelled.Task };
                    if (stagger != null) waits.Add(stagger);
                    if (finalChoice != null) waits.Add(finalChoice);
                    await Task.WhenAny(waits).ConfigureAwait(false);
                    if (token.IsCancellationRequested) return null;
                    var best = retained == null ? Priority.Old : Rank((await retained.ConfigureAwait(false))!);
                    var finished = pending.Where(task => task.IsCompleted).ToArray();
                    foreach (var attempt in finished)
                    {
                        var ready = await attempt.ConfigureAwait(false);
                        if (ready == null)
                        {
                            pending.Remove(attempt);
                            continue;
                        }
                        var rank = Rank(ready);
                        pending.Remove(attempt);
                        if (retained == null || rank > best)
                        {
                            if (retained is { } previous) _ = Task.Run(() => ReleaseAttemptAsync(previous));
                            best = rank;
                            retained = attempt;
                        }
                        else _ = Task.Run(() => ReleaseAttemptAsync(attempt));
                    }
                    if (retained != null)
                    {
                        if (best >= Priority.Advancing || finalChoice?.IsCompleted == true || (pending.Count == 0 && stagger == null)) break;
                        // Keep the decodable bytes while the other route still has a chance. Leave
                        // a short handoff margin inside the original probe deadline.
                        var remaining = cutoff is long end ? (end - Stopwatch.GetTimestamp()) * 1000 / Stopwatch.Frequency : StaggerMs * 2;
                        finalChoice ??= Task.Delay((int)Math.Max(0, remaining - 100), stop.Token);
                    }
                    // An explicit failure starts C immediately. A slow B keeps competing with C.
                    if (stagger != null && (stagger.IsCompleted || (pending.Count == 0 && (retained == null || best == Priority.Old))))
                    {
                        stagger = null;
                        pending.Add(prepare(candidates[1], pending.Count > 0 || retained != null, stop.Token));
                    }
                }
                if (retained == null) return null;
                var chosen = retained;
                retained = null;
                return await chosen.ConfigureAwait(false);
            }
            finally
            {
                if (retained != null) pending.Add(retained);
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
