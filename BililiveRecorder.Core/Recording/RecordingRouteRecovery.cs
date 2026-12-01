using System;
using System.Diagnostics;
using System.Threading.Tasks;

namespace BililiveRecorder.Core.Recording
{
    internal sealed class RecordingRouteRecovery
    {
        private readonly object sync = new();
        private long? lastOutput;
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

        internal (string Route, double RecoverySeconds, double? WriteGapSeconds)? Written(string? route, Guid taskId)
        {
            lock (this.sync)
            {
                if (this.incident is { } failed && failed.TaskId == taskId && failed.Route == route)
                    return null;

                var now = Stopwatch.GetTimestamp();
                this.lastOutput = now;
                if (this.incident is not { } interrupted) return null;
                this.incident = null;
                this.writtenTail = null;
                return (interrupted.Route, SecondsBetween(interrupted.ObservedAt, now),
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
                this.writtenTail = null;
                backup = this.pendingBackup;
                this.pendingBackup = null;
            }
            backup?.Dispose();
        }

        private static double SecondsBetween(long start, long end) => (end - start) / (double)Stopwatch.Frequency;
    }
}
