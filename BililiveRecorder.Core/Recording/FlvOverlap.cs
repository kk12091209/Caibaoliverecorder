using System;
using System.Collections.Generic;
using BililiveRecorder.Flv;
using BililiveRecorder.Flv.Pipeline.Actions;

namespace BililiveRecorder.Core.Recording
{
    internal sealed class FlvOverlap
    {
        private const int WrittenMarkLimit = 2048;
        private readonly Queue<FlvPacketMark> written = new();
        private FlvPacketMark[]? previous;
        private HashSet<FlvPacketMark>? previousPackets;
        private long? clockOffset;

        internal FlvOverlap(FlvPacketMark[]? previous) => this.previous = previous;

        internal FlvPacketMark[] GetWrittenMarks() => this.written.ToArray();

        internal bool TrySkip(PipelineDataAction group, bool followedByKeyframe, out (int Video, int Audio) skipped)
        {
            skipped = default;
            if (this.previous is not { Length: > 0 } history) return false;

            // A remaining partial GOP has to start at its keyframe to decode independently.
            if (followedByKeyframe && this.TryMatchGroup(group, history, out skipped))
                return true;

            this.previous = null;
            this.previousPackets = null;
            return false;
        }

        private bool TryMatchGroup(PipelineDataAction group, FlvPacketMark[] history, out (int Video, int Audio) skipped)
        {
            skipped = default;
            var video = 0;
            var audio = 0;
            var marks = new List<FlvPacketMark>(group.Tags.Count);
            var anchors = new List<FlvPacketMark>();
            foreach (var tag in group.Tags)
            {
                if (!TryMark(tag, out var stamp, out var mark) ||
                    (stamp.IsVideo && video == 0 && !stamp.IsKeyframe))
                    return false;
                marks.Add(mark);
                if (!stamp.IsVideo || stamp.IsKeyframe) anchors.Add(mark);
                if (stamp.IsVideo) video++; else audio++;
            }

            if (FlvTailJoin.MatchClock(history, anchors, out var offset) != FlvTailJoin.ClockMatch.Confirmed ||
                offset is not long delta || (this.clockOffset is long prior && Math.Abs(prior - delta) > 1))
                return false;

            var previousPackets = this.previousPackets ??= new(history);
            foreach (var mark in marks)
            {
                var aligned = mark with { Pts = mark.Pts + delta };
                if (!previousPackets.Contains(aligned) &&
                    !previousPackets.Contains(aligned with { Pts = aligned.Pts - 1 }) &&
                    !previousPackets.Contains(aligned with { Pts = aligned.Pts + 1 }))
                    return false;
            }

            this.clockOffset = delta;
            skipped = (video, audio);
            return true;
        }

        internal Dictionary<Tag, FlvPacketMark> ReadInput(PipelineDataAction input)
        {
            var marks = new Dictionary<Tag, FlvPacketMark>();
            foreach (var tag in input.Tags)
                if (TryMark(tag, out _, out var mark)) marks[tag] = mark;
            return marks;
        }

        internal void RememberWritten(Dictionary<Tag, FlvPacketMark> input, IEnumerable<PipelineAction> actions)
        {
            foreach (var action in actions)
                if (action is PipelineDataAction output)
                    foreach (var tag in output.Tags)
                        if (input.TryGetValue(tag, out var mark))
                        {
                            this.written.Enqueue(mark);
                            if (this.written.Count > WrittenMarkLimit) this.written.Dequeue();
                        }
        }

        private static bool TryMark(Tag tag, out FlvMediaStamp stamp, out FlvPacketMark mark)
        {
            stamp = default;
            mark = default;
            if (tag.BinaryData is not { } body || !body.TryGetBuffer(out var bytes) ||
                !FlvMediaStamp.TryRead(tag.Type, bytes.Array!, bytes.Offset, bytes.Count, (uint)tag.Timestamp, out stamp))
                return false;
            mark = stamp.Fingerprint(bytes.Array!, bytes.Offset, bytes.Count);
            return true;
        }
    }
}
