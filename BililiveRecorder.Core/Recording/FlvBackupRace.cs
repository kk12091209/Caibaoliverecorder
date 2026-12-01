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

        internal static Task<PreparedFlvBackup?> PrepareAsync(IReadOnlyList<BilibiliRecordingSource> candidates,
            Func<BilibiliRecordingSource, bool, CancellationToken, Task<PreparedFlvBackup?>> prepare, CancellationToken token,
            Func<BilibiliRecordingSource, FlvSeamTimeline, FlvBackupFit>? evaluate = null, long? cutoff = null) =>
            PrepareAsync(candidates, (source, concurrent, attempt, _) => prepare(source, concurrent, attempt), token, evaluate, cutoff, null);

        internal static async Task<PreparedFlvBackup?> PrepareAsync(IReadOnlyList<BilibiliRecordingSource> candidates,
            Func<BilibiliRecordingSource, bool, CancellationToken, bool, Task<PreparedFlvBackup?>> prepare, CancellationToken token,
            Func<BilibiliRecordingSource, FlvSeamTimeline, FlvBackupFit>? evaluate, long? cutoff,
            Func<BilibiliRecordingSource, TimeSpan?>? retryDelay)
        {
            if (candidates.Count == 0 || token.IsCancellationRequested) return null;
            // Primary input recovery cancels the probe from its network read loop. Let that
            // callback signal the race without synchronously closing two network responses.
            var stop = new CancellationTokenSource();
            var cancelled = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            using var registration = token.Register(() => cancelled.TrySetResult(true));
            var pending = new List<(Task<PreparedFlvBackup?> Task, int Route, bool Retry)>(2);
            var retryDue = new long?[Math.Min(2, candidates.Count)];
            long preferredRetryStart = 0;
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
                void Start(int route, bool retry)
                {
                    var concurrent = pending.Count > 0 || retained != null;
                    if (route == 0 && retry) preferredRetryStart = Stopwatch.GetTimestamp();
                    pending.Add((prepare(candidates[route], concurrent, stop.Token, retry), route, retry));
                }
                Start(0, false);
                while (pending.Count > 0 || stagger != null || retryDue.Any(due => due.HasValue))
                {
                    if (token.IsCancellationRequested) return null;
                    // A waiting retry holds no stream lease. Its peer may still be reading a header.
                    long? wake = null;
                    var now = Stopwatch.GetTimestamp();
                    for (var i = 0; i < retryDue.Length; i++)
                    {
                        if (retryDue[i] is not long due) continue;
                        if (i == 1 && pending.Any(active => active.Route == 0 && active.Retry))
                            due = Math.Max(due, preferredRetryStart + StaggerMs * Stopwatch.Frequency / 1000);
                        if (!cutoff.HasValue || Math.Max(now, due) < cutoff.Value)
                        {
                            if (now < due)
                            {
                                wake = Math.Min(wake ?? due, due);
                                continue;
                            }
                            Start(i, true);
                        }
                        retryDue[i] = null;
                    }
                    if (pending.Count == 0 && stagger == null && wake == null) break;
                    var waits = pending.Select(active => (Task)active.Task).ToList();
                    waits.Add(cancelled.Task);
                    if (wake is long next)
                        waits.Add(Task.Delay((int)Math.Max(1, Math.Ceiling((next - now) * 1000d / Stopwatch.Frequency)), stop.Token));
                    if (stagger != null) waits.Add(stagger);
                    if (finalChoice != null) waits.Add(finalChoice);
                    await Task.WhenAny(waits).ConfigureAwait(false);
                    if (token.IsCancellationRequested) return null;
                    var best = retained == null ? Priority.Old : Rank((await retained.ConfigureAwait(false))!);
                    var finished = pending.Where(active => active.Task.IsCompleted).ToArray();
                    foreach (var attempt in finished)
                    {
                        var ready = await attempt.Task.ConfigureAwait(false);
                        pending.Remove(attempt);
                        if (ready == null)
                        {
                            if (!attempt.Retry && retryDelay?.Invoke(candidates[attempt.Route]) is { } delay)
                                retryDue[attempt.Route] = Stopwatch.GetTimestamp() + (long)Math.Ceiling(delay.TotalSeconds * Stopwatch.Frequency);
                            continue;
                        }
                        var rank = Rank(ready);
                        if (retained == null || rank > best)
                        {
                            if (retained is { } previous) _ = Task.Run(() => ReleaseAttemptAsync(previous));
                            best = rank;
                            retained = attempt.Task;
                        }
                        else _ = Task.Run(() => ReleaseAttemptAsync(attempt.Task));
                    }
                    if (retained != null)
                    {
                        // A usable result does not need to wait for another route's future retry.
                        if (best >= Priority.Advancing || finalChoice?.IsCompleted == true ||
                            (pending.Count == 0 && stagger == null && (best >= Priority.Decodable || !retryDue.Any(due => due.HasValue)))) break;
                        // Keep the decodable bytes while the other route still has a chance. Leave
                        // a short handoff margin inside the original probe deadline.
                        var remaining = cutoff is long end ? (end - Stopwatch.GetTimestamp()) * 1000 / Stopwatch.Frequency : StaggerMs * 2;
                        finalChoice ??= Task.Delay((int)Math.Max(0, remaining - 100), stop.Token);
                    }
                    // An explicit failure starts C immediately. A slow B keeps competing with C.
                    if (stagger != null && (stagger.IsCompleted || (pending.Count == 0 && (retained == null || best == Priority.Old))))
                    {
                        stagger = null;
                        Start(1, false);
                    }
                }
                if (retained == null) return null;
                var chosen = retained;
                retained = null;
                return await chosen.ConfigureAwait(false);
            }
            finally
            {
                if (retained != null) pending.Add((retained, -1, false));
                // Disposing a slow HTTP response may block. Never hold the winner's handoff for it.
                if (pending.Count > 0)
                    _ = Task.Run(() => ReleaseAsync(stop, pending.Select(active => active.Task)));
                else
                {
                    stop.Cancel();
                    stop.Dispose();
                }
            }
        }

        private static async Task ReleaseAsync(CancellationTokenSource stop, IEnumerable<Task<PreparedFlvBackup?>> pending)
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
