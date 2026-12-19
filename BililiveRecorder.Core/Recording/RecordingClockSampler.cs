using System;
using System.Collections.Generic;
using System.Diagnostics;
using BililiveRecorder.Flv;
using BililiveRecorder.Flv.Pipeline.Actions;

namespace BililiveRecorder.Core.Recording
{
    internal interface IRecordingClockSource
    {
        event Action<RecordingClockSample>? ClockSample;
    }

    // Process-local Stopwatch ticks when the last byte of this tag arrived. The
    // opening GOP may have arrived before the associated file was created.
    internal readonly record struct RecordingClockSample(long ReceivedTicks, long InputMs, long OutputMs, bool Reliable);

    // One producer (network) and one consumer (parser). Keep only numeric
    // boundaries. If an extreme burst evicts a receipt, omit the sample instead
    // of attributing old bytes to the next read or slowing the stream.
    internal sealed class FlvReadTimes
    {
        private readonly Queue<(long End, long Ticks, bool Reliable)> reads = new();
        private long received, evicted;

        internal void Received(long end, long ticks, bool reliable)
        {
            lock (this.reads)
            {
                // Replaying a prewarmed prefix must not overwrite its original receipt times.
                if (end <= this.received) return;
                this.received = end;
                if (this.reads.Count == 1024) this.evicted = this.reads.Dequeue().End;
                this.reads.Enqueue((end, ticks, reliable));
            }
        }

        internal (long Ticks, bool Reliable)? At(long end)
        {
            lock (this.reads)
            {
                if (end <= this.evicted || end > this.received) return null;
                while (this.reads.Count > 0 && this.reads.Peek().End < end) this.reads.Dequeue();
                if (this.reads.Count == 0) return null;
                var read = this.reads.Peek();
                return (read.Ticks, read.Reliable);
            }
        }
    }

    internal sealed class RecordingClockSampler
    {
        private readonly record struct Frame(long Index, long ReceivedTicks, long InputMs, long CompositionMs, bool Reliable);
        private readonly Queue<Frame> frames = new();
        private readonly FlvReadTimes reads;
        private long received;
        // FlvTagPipeReader consumes the 9-byte header, then a previous-tag
        // size, an 11-byte tag header and the payload for each parsed tag.
        private long parsed = 9;
        private RecordingClockSample? previous, published;

        internal RecordingClockSampler(FlvReadTimes? prefix = null) => this.reads = prefix ?? new FlvReadTimes();

        internal void Received(int size, long ticks) => this.reads.Received(this.received += size, ticks, true);

        internal void Parsed(Tag tag)
        {
            this.parsed += 15L + tag.Size;
            if (tag.Type != TagType.Video || tag.Index < 0 || tag.BinaryData is not { } body ||
                !body.TryGetBuffer(out var bytes) ||
                !FlvMediaStamp.TryRead(tag.Type, bytes.Array!, bytes.Offset, bytes.Count, (uint)tag.Timestamp, out var stamp) ||
                this.reads.At(this.parsed) is not { } read) return;

            // Grouping, handoff and timestamp repair can defer, drop or mutate
            // these tags. Never retain the tag or its video payload.
            if (this.frames.Count == 2048) this.frames.Dequeue();
            this.frames.Enqueue(new Frame(tag.Index, read.Ticks, stamp.Pts, stamp.Pts - stamp.Dts, read.Reliable));
        }

        internal void Written(List<PipelineAction> actions, int bytes, Action<RecordingClockSample>? emit)
        {
            if (bytes <= 0 || emit == null) return;
            // WriteAsync may already have closed the old file and opened a new
            // one. Only the last file in this batch is still eligible.
            var start = actions.FindLastIndex(action => action is PipelineNewFileAction) + 1;
            for (var i = start; i < actions.Count; i++)
            {
                if (actions[i] is not PipelineDataAction data) continue;
                foreach (var tag in data.Tags)
                {
                    if (tag.Type != TagType.Video || tag.Index < 0) continue;
                    while (this.frames.Count > 0 && this.frames.Peek().Index < tag.Index) this.frames.Dequeue();
                    if (this.frames.Count == 0 || this.frames.Peek().Index != tag.Index) continue;
                    var frame = this.frames.Dequeue();
                    var output = tag.Timestamp + frame.CompositionMs;
                    if (tag.Timestamp < 0 || output < 0) continue;
                    this.Observe(new RecordingClockSample(frame.ReceivedTicks, frame.InputMs, output, frame.Reliable), emit);
                }
            }
        }

        private void Observe(RecordingClockSample point, Action<RecordingClockSample> emit)
        {
            var boundary = false;
            if (this.previous is { } last)
            {
                boundary = point.InputMs - point.OutputMs != last.InputMs - last.OutputMs ||
                    point.ReceivedTicks - last.ReceivedTicks > Stopwatch.Frequency ||
                    Math.Abs(point.OutputMs - last.OutputMs) > 500 || point.Reliable != last.Reliable;
                if (boundary) this.Publish(last, emit);
            }
            this.previous = point;
            if (boundary || this.published is not { } anchor || point.OutputMs - anchor.OutputMs >= 1000)
                this.Publish(point, emit);
        }

        internal void EndFile(Action<RecordingClockSample>? emit)
        {
            if (emit != null && this.previous is { } tail) this.Publish(tail, emit);
            // Already parsed tags can belong to the next file, so leave the
            // input queues and byte positions alone.
            this.previous = this.published = null;
        }

        private void Publish(RecordingClockSample point, Action<RecordingClockSample> emit)
        {
            if (this.published == point) return;
            var burst = this.published is { } anchor && point.OutputMs - anchor.OutputMs >= 750 &&
                point.ReceivedTicks - anchor.ReceivedTicks < Stopwatch.Frequency / 4;
            this.published = point;
            try { emit(burst ? point with { Reliable = false } : point); }
            catch (Exception) { /* Optional timing diagnostics cannot interrupt the recording. */ }
        }
    }
}
