using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Threading;
using System.Threading.Tasks;
using BililiveRecorder.Core.Recording;

#nullable enable
namespace BililiveRecorder.Core.Danmaku
{
    internal interface IClockedDanmakuWriter
    {
        bool Bridging { get; }
        void StartClock();
        void Observe(RecordingClockSample sample);
        void Bridge();
    }

    internal partial class BasicDanmakuWriter : IClockedDanmakuWriter
    {
        // Do not block the media write callback on XML or the network.
        private readonly Queue<RecordingClockSample> clocks = new();
        private readonly object receiptGate = new();
        private long clockOrigin, bridgeUntil, clockFlushAt;
        private int nextClock;
        private volatile bool clocked;
        private const int BridgeSeconds = 90;

        public bool Bridging => this.clocked && Interlocked.Read(ref this.bridgeUntil) > Stopwatch.GetTimestamp();

        public void StartClock() => Interlocked.Exchange(ref this.nextClock, 1);

        private void OpenClock(bool enabled)
        {
            lock (this.clocks)
            {
                this.clocks.Clear();
                Interlocked.Exchange(ref this.bridgeUntil, 0);
                this.clockOrigin = Stopwatch.GetTimestamp();
                this.dmTime.Restart();
                this.clocked = enabled;
            }
            this.pending.SetBurstMode(enabled);
        }

        private void CloseClock()
        {
            lock (this.clocks)
            {
                this.clocked = false;
                this.clocks.Clear();
                Interlocked.Exchange(ref this.bridgeUntil, 0);
            }
        }

        public void Observe(RecordingClockSample sample)
        {
            bool first;
            lock (this.clocks)
            {
                if (!this.clocked || Interlocked.Read(ref this.bridgeUntil) != 0) return;
                first = this.clocks.Count == 0;
                if (first) this.clockFlushAt = Stopwatch.GetTimestamp() + Stopwatch.Frequency / 10;
                if (this.clocks.Count == 256) this.clocks.Dequeue();
                this.clocks.Enqueue(sample);
            }
            if (first || this.pump?.IsCompleted == true) this.SignalPump();
        }

        // The same room is still live. Leave the previous XML journal open while
        // the video producer recovers. A real stop always calls Disable instead.
        public void Bridge()
        {
            lock (this.clocks)
            {
                if (!this.clocked) return;
                Interlocked.CompareExchange(ref this.bridgeUntil, Stopwatch.GetTimestamp() + BridgeSeconds * Stopwatch.Frequency, 0);
            }
            this.SignalPump();
        }

        // Called with the XML semaphore held. Receipt offsets may precede file
        // creation (the first keyframe may already have been buffered).
        private async Task<bool> WriteClocksAsync()
        {
            var writer = this.xmlWriter;
            if (writer == null || !this.clocked) return false;
            RecordingClockSample[] samples;
            lock (this.clocks)
            {
                if (this.clocks.Count == 0) return false;
                samples = this.clocks.ToArray();
                this.clocks.Clear();
            }
            foreach (var sample in samples)
            {
                var at = (sample.ReceivedTicks - this.clockOrigin) / (double)Stopwatch.Frequency;
                var xml = FormattableString.Invariant($"<cbclock at=\"{at:F6}\" input=\"{sample.InputMs / 1000d:F3}\" output=\"{sample.OutputMs / 1000d:F3}\" reliable=\"{(sample.Reliable ? 1 : 0)}\"/>");
                await writer.WriteRawAsync(xml).ConfigureAwait(false);
            }
            return true;
        }
    }
}
