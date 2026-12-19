using System;
using System.Collections.Generic;
using System.Linq;
using System.Threading;

namespace BililiveRecorder.Core.Danmaku
{
    // Non-generic so all rooms and payload types share the same process budget.
    internal static class DanmakuBufferBudget
    {
        private const long MaxProcessBytes = 32 * 1024 * 1024;
        private static long bytes;
        internal static long Bytes => Volatile.Read(ref bytes);

        // Only the byte reservation crosses room boundaries. A failed
        // reservation never temporarily exceeds the shared high-water mark.
        internal static bool TryAdjust(long delta)
        {
            if (delta <= 0)
            {
                if (delta < 0) Interlocked.Add(ref bytes, delta);
                return true;
            }
            var current = Bytes;
            while (current + delta <= MaxProcessBytes)
            {
                var observed = Interlocked.CompareExchange(ref bytes, current + delta, current);
                if (observed == current) return true;
                current = observed;
            }
            return false;
        }
    }

    internal sealed class BoundedDanmakuBuffer<T>
    {
        private const int PerSecond = 50, MaxMessages = 2000, MaxMessageBytes = 16 * 1024;
        private const int BurstCapacity = 4 * PerSecond, MaxBatch = 250;
        private const long MaxRoomBytes = 8 * 1024 * 1024;
        private readonly object gate = new object();
        private readonly SortedDictionary<long, Window> windows = new SortedDictionary<long, Window>();
        private readonly Random random = new Random();
        private long bytes;
        private int count, generation;
        private bool accepting;
        private bool burstMode;
        private int credits;
        private long refillSecond;

        // The common case is a run of packets for one second. Keep the
        // original sorted lookup for out-of-order and retired windows.
        private Window? recent;
        private long recentSecond;

        private readonly struct Entry
        {
            internal readonly T Item;
            internal readonly int Bytes;
            internal readonly bool Comment;
            internal Entry(T item, int bytes, bool comment)
            { this.Item = item; this.Bytes = bytes; this.Comment = comment; }
        }
        private sealed class Window
        {
            internal long Seen, Comments;
            internal readonly List<Entry> Items = new List<Entry>();
        }
        internal sealed class DensityPoint
        {
            internal long Second, Count;
            internal int Kept;
        }
        internal sealed class Batch : IDisposable
        {
            internal readonly List<T> Items;
            internal readonly List<DensityPoint> Density;
            private BoundedDanmakuBuffer<T>? owner;
            private readonly long heldBytes;
            private readonly int heldCount;
            internal Batch(List<T> items, List<DensityPoint> density, BoundedDanmakuBuffer<T> owner, long bytes)
            {
                this.Items = items;
                this.Density = density;
                this.owner = owner;
                this.heldBytes = bytes;
                this.heldCount = items.Count;
            }
            public void Dispose()
            {
                var buffer = Interlocked.Exchange(ref this.owner, null);
                if (buffer is null) return;
                this.Items.Clear(); this.Density.Clear();
                lock (buffer.gate) buffer.Release(this.heldBytes, this.heldCount);
            }
        }

        internal int Begin()
        {
            lock (this.gate)
            {
                this.Clear(); this.accepting = true;
                this.credits = BurstCapacity;
                this.refillSecond = 0;
                return ++this.generation;
            }
        }
        // Set at file open. The receipt clock continues through socket retries.
        internal void SetBurstMode(bool enabled)
        {
            lock (this.gate) this.burstMode = enabled;
        }
        internal void End() { lock (this.gate) this.accepting = false; }
        internal void Clear()
        {
            lock (this.gate)
            {
                long total = 0;
                var messages = 0;
                foreach (var window in this.windows.Values)
                    foreach (var item in window.Items) { total += item.Bytes; messages++; }
                this.windows.Clear();
                this.recent = null;
                this.Release(total, messages);
            }
        }
        private void Release(long size, int messages)
        { this.bytes -= size; this.count -= messages; DanmakuBufferBudget.TryAdjust(-size); }

        internal long? FirstSecond
        {
            get { lock (this.gate) return this.windows.Count == 0 ? (long?)null : this.windows.First().Key; }
        }

        internal bool Add(T item, int retainedBytes, long second, int receiptGeneration, bool comment)
            => this.Add(item, retainedBytes, second, receiptGeneration, comment, out _);

        internal bool Add(T item, int retainedBytes, long second, int receiptGeneration, bool comment, out bool opened)
        {
            opened = false;
            lock (this.gate)
            {
                if (!this.accepting || receiptGeneration != this.generation || second < 0 || retainedBytes < 1 || retainedBytes > MaxMessageBytes) return false;
                var window = this.recent;
                if (window is null || this.recentSecond != second)
                {
                    if (!this.windows.TryGetValue(second, out window))
                    {
                        if (this.windows.Count >= MaxMessages) return false;
                        this.windows.Add(second, window = new Window());
                        opened = true; // Even an empty sampled window has a density point.
                    }
                    this.recent = window;
                    this.recentSecond = second;
                }
                window.Seen++;
                if (comment) window.Comments++;
                if (this.burstMode && second > this.refillSecond)
                {
                    // A short network pause can deliver several seconds of chat at once.
                    // Cap before multiplying so a large timestamp cannot overflow the budget.
                    var elapsed = (int)Math.Min(second - this.refillSecond, BurstCapacity / PerSecond);
                    this.credits = Math.Min(BurstCapacity, this.credits + elapsed * PerSecond);
                    this.refillSecond = second;
                }
                var append = this.burstMode ? this.credits > 0 && window.Items.Count < BurstCapacity : window.Items.Count < PerSecond;
                // A replacement samples the full second without spending another credit.
                var index = append ? window.Items.Count : (long)(this.random.NextDouble() * window.Seen);
                if (!append && index >= window.Items.Count) return false;
                var delta = retainedBytes - (append ? 0 : window.Items[(int)index].Bytes);
                if ((append && this.count >= MaxMessages) || this.bytes + delta > MaxRoomBytes || !DanmakuBufferBudget.TryAdjust(delta)) return false;
                var entry = new Entry(item, retainedBytes, comment);
                if (append)
                {
                    window.Items.Add(entry);
                    this.count++;
                    if (this.burstMode) this.credits--;
                }
                else window.Items[(int)index] = entry;
                this.bytes += delta;
                return true;
            }
        }
        internal Batch Take(long second, bool force)
        {
            lock (this.gate)
            {
                var items = new List<T>(); var density = new List<DensityPoint>();
                long heldBytes = 0;
                foreach (var pair in this.windows)
                {
                    if (!force && pair.Key >= second) break;
                    // Drain whole windows, always making progress on the first eligible one.
                    if (!force && density.Count > 0 && (items.Count + pair.Value.Items.Count > MaxBatch || density.Count >= MaxBatch)) break;
                    var window = pair.Value;
                    var point = new DensityPoint { Second = pair.Key, Count = window.Comments };
                    density.Add(point);
                    foreach (var entry in window.Items)
                    {
                        items.Add(entry.Item);
                        heldBytes += entry.Bytes;
                        if (entry.Comment) point.Kept++;
                    }
                }
                foreach (var point in density)
                {
                    this.windows.Remove(point.Second);
                    if (point.Second == this.recentSecond) this.recent = null;
                }
                // A stalled disk retains its full budget until the writer disposes the batch.
                return new Batch(items, density, this, heldBytes);
            }
        }
    }
}
