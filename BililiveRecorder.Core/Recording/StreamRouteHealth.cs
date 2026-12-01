using System;
using System.Collections.Generic;
using System.Linq;

namespace BililiveRecorder.Core.Recording
{
    // Process-local, bounded history. Never retain signed stream URLs or cookies.
    internal sealed class StreamRouteHealth
    {
        internal static readonly StreamRouteHealth Shared = new();
        private readonly object sync = new();
        private sealed record Failure(DateTimeOffset Until, int ShortRuns);
        private readonly Dictionary<string, Failure> failures = new();
        internal string Select(int room, IEnumerable<string> hosts, DateTimeOffset now)
            => this.Rank(room, hosts, now).First();

        internal IReadOnlyList<string> Rank(int room, IEnumerable<string> hosts, DateTimeOffset now)
        {
            lock (this.sync)
            {
                foreach (var old in this.failures.Where(x => x.Value.Until <= now).Select(x => x.Key).ToArray()) this.failures.Remove(old);
                return hosts.Distinct().OrderBy(host => this.failures.ContainsKey(room + ":" + host) ? 1 : 0)
                    .ThenBy(host => this.failures.TryGetValue(room + ":" + host, out var failure) ? Math.Max(0, failure.ShortRuns - 1) : 0)
                    .ThenBy(host => host.Contains(".mcdn.") ? 1 : 0)
                    .ThenBy(host => this.failures.TryGetValue(room + ":" + host, out var failure) ? failure.Until : DateTimeOffset.MinValue).ToArray();
            }
        }
        internal bool IsCoolingDown(int room, string host, DateTimeOffset now)
        {
            lock (this.sync)
                return this.failures.TryGetValue(room + ":" + host, out var failure) && failure.Until > now;
        }

        internal int ShortRunPenalty(int room, string host, DateTimeOffset now)
        {
            lock (this.sync)
                return this.failures.TryGetValue(room + ":" + host, out var failure) && failure.Until > now
                    ? Math.Max(0, failure.ShortRuns - 1) : 0;
        }

        internal void Failed(int room, string host, DateTimeOffset now, bool shortRun = false)
        {
            if (string.IsNullOrEmpty(host)) return;
            lock (this.sync)
            {
                var key = room + ":" + host;
                this.failures.TryGetValue(key, out var prior);
                if (prior == null && this.failures.Count >= 512)
                    this.failures.Remove(this.failures.OrderBy(x => x.Value.Until).First().Key);
                var shortRuns = prior != null && prior.Until > now ? prior.ShortRuns : 0;
                if (shortRun) shortRuns = Math.Min(3, shortRuns + 1);
                this.failures[key] = new(now.AddMinutes(2 << Math.Max(0, shortRuns - 1)), shortRuns);
            }
        }

        internal void Sustained(int room, string host)
        {
            lock (this.sync) this.failures.Remove(room + ":" + host);
        }
    }
}
