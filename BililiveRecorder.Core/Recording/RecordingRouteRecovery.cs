using System;
using System.Diagnostics;
using System.Threading.Tasks;

namespace BililiveRecorder.Core.Recording
{
    internal sealed class RecordingRouteRecovery
    {
        internal StreamRouteHealth RouteHealth { get; } = new();
        private readonly object sync = new();
        private long? lastOutput;
        private int retrySlot;
        private long retryStarted;
        private (string Route, Guid TaskId, long ObservedAt, long? LastOutput)? incident;
        private BilibiliBackupProbe? pendingBackup;
        private (FlvPacketMark[] Marks, long SavedAt)? writtenTail;

        internal bool IsRecovering
        {
            get { lock (this.sync) return this.incident.HasValue; }
        }

        internal void RememberWrittenTail(Guid taskId, FlvOverlap overlap)
        {
            lock (this.sync)
                if (this.incident?.TaskId == taskId)
                    this.writtenTail = (overlap.GetWrittenMarks(), Stopwatch.GetTimestamp());
        }

        internal FlvPacketMark[]? GetWrittenTail()
        {
            lock (this.sync)
                return this.writtenTail is { } tail && SecondsBetween(tail.SavedAt, Stopwatch.GetTimestamp()) <= 30
                    ? tail.Marks : null;
        }

        internal void StageBackup(BilibiliBackupProbe backup)
        {
            BilibiliBackupProbe? previous;
            lock (this.sync)
            {
                previous = this.pendingBackup;
                this.pendingBackup = backup;
            }
            previous?.Dispose();
            _ = this.ExpireBackupAsync(backup);
        }

        internal BilibiliBackupProbe? TakeBackup()
        {
            lock (this.sync)
            {
                var backup = this.pendingBackup;
                this.pendingBackup = null;
                return backup;
            }
        }

        private async Task ExpireBackupAsync(BilibiliBackupProbe backup)
        {
            await Task.Delay(TimeSpan.FromSeconds(5)).ConfigureAwait(false);
            lock (this.sync)
            {
                if (!ReferenceEquals(this.pendingBackup, backup)) return;
                this.pendingBackup = null;
            }
            backup.Dispose();
        }

        internal void Failed(string route, Guid taskId, long? observedAt = null)
        {
            lock (this.sync)
                this.incident ??= (route, taskId, observedAt ?? Stopwatch.GetTimestamp(), this.lastOutput);
        }

        // Give an interrupted recording two earlier chances to rejoin. Stagger rooms
        // even during a prolonged outage, keeping the normal retry interval as a cap.
        internal uint NextRetryDelay(uint configuredMs, int roomId, long? timestamp = null)
        {
            lock (this.sync)
            {
                if (this.incident == null || this.lastOutput == null || configuredMs < 1000) return configuredMs;
                var spread = Math.Min(500u, configuredMs / 8);
                var jitter = unchecked((uint)roomId * 2654435761u) % (spread + 1);
                var now = timestamp ?? Stopwatch.GetTimestamp();
                if (this.retrySlot == 0) this.retryStarted = now;
                var elapsed = (long)(SecondsBetween(this.retryStarted, now) * 1000);
                // Insert one early attempt in each of the first two regular intervals.
                // A faster attempt must not shift the next regular opportunity later.
                while (this.retrySlot < 4)
                {
                    var due = ++this.retrySlot switch
                    {
                        1 => (long)configuredMs / 3 + jitter,
                        2 => configuredMs,
                        3 => configuredMs * 3L / 2 + jitter,
                        _ => configuredMs * 2L,
                    };
                    if (due - elapsed >= 500) return (uint)(due - elapsed);
                }
                return configuredMs - spread + jitter;
            }
        }

        internal (string Route, Guid PreviousTaskId, double RecoverySeconds, double? WriteGapSeconds)? Written(string? route, Guid taskId)
        {
            lock (this.sync)
            {
                if (this.incident is { } failed && failed.TaskId == taskId && failed.Route == route)
                    return null;

                var now = Stopwatch.GetTimestamp();
                this.lastOutput = now;
                if (this.incident is not { } interrupted) return null;
                this.incident = null;
                this.retrySlot = 0;
                this.writtenTail = null;
                return (interrupted.Route, interrupted.TaskId, SecondsBetween(interrupted.ObservedAt, now),
                    interrupted.LastOutput is long last ? SecondsBetween(last, now) : null);
            }
        }

        internal void Reset()
        {
            BilibiliBackupProbe? backup;
            lock (this.sync)
            {
                this.lastOutput = null;
                this.incident = null;
                this.retrySlot = 0;
                this.writtenTail = null;
                backup = this.pendingBackup;
                this.pendingBackup = null;
            }
            backup?.Dispose();
        }

        private static double SecondsBetween(long start, long end) => (end - start) / (double)Stopwatch.Frequency;
    }
}
