using System;
using System.Collections.Generic;
using System.Linq;

namespace BililiveRecorder.Core.Recording
{
    // Owned by the monitored room. Keep only route identities, never signed URLs or cookies.
    internal sealed class StreamRouteHealth
    {
        private const int MaxEntries = 512;
        private readonly object sync = new();
        private sealed record Failure(DateTimeOffset Until, int ShortRuns);
        private readonly Dictionary<string, Failure> failures = new();
        // Service deadlines remain independent of soft penalties and concurrent successful connections.
        private readonly Dictionary<(int Room, string Route), DateTimeOffset> retryAfter = new();

        internal void Defer(int room, string route, DateTimeOffset now, DateTimeOffset until)
        {
            if (string.IsNullOrEmpty(route) || until <= now) return;
            lock (this.sync)
            {
                var key = (room, route);
                if (this.retryAfter.TryGetValue(key, out var old))
                {
                    if (until > old) this.retryAfter[key] = until;
                    return;
                }
                foreach (var expired in this.retryAfter.Where(entry => entry.Value <= now).Select(entry => entry.Key).ToArray())
                    this.retryAfter.Remove(expired);
                this.retryAfter.Add(key, until);
            }
        }

        internal DateTimeOffset? RetryAfter(int room, string route, DateTimeOffset now)
        {
            lock (this.sync)
            {
                var key = (room, route);
                if (!this.retryAfter.TryGetValue(key, out var until)) return null;
                if (until > now) return until;
                this.retryAfter.Remove(key);
                return null;
            }
        }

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
                if (prior == null && this.failures.Count >= MaxEntries)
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
