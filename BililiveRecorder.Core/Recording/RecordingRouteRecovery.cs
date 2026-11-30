using System;
using System.Diagnostics;

namespace BililiveRecorder.Core.Recording
{
    internal sealed class RecordingRouteRecovery
    {
        private readonly object sync = new();
        private long? lastOutput;
        private (string Route, Guid TaskId, long ObservedAt, long? LastOutput)? incident;

        internal void Failed(string route, Guid taskId)
        {
            lock (this.sync)
                this.incident ??= (route, taskId, Stopwatch.GetTimestamp(), this.lastOutput);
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
                return (interrupted.Route, SecondsBetween(interrupted.ObservedAt, now),
                    interrupted.LastOutput is long last ? SecondsBetween(last, now) : null);
            }
        }

        internal void Reset()
        {
            lock (this.sync)
            {
                this.lastOutput = null;
                this.incident = null;
            }
        }

        private static double SecondsBetween(long start, long end) => (end - start) / (double)Stopwatch.Frequency;
    }
}
