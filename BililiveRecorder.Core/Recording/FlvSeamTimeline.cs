using System;
using System.Buffers.Binary;
using System.Collections.Generic;
using BililiveRecorder.Flv;
using FastHashes;

namespace BililiveRecorder.Core.Recording
{
    internal readonly record struct FlvPacketMark(bool IsVideo, ulong Hash, long Pts);

    internal readonly record struct FlvMediaStamp(bool IsVideo, bool IsKeyframe, long Dts, long Pts)
    {
        private static readonly FarmHash64 hash = new();

        internal static bool TryRead(TagType type, byte[] bytes, int start, int length, long dts, out FlvMediaStamp stamp)
        {
            stamp = default;
            if (length <= 2 || bytes[start + 1] != 1) return false;
            if (type == TagType.Audio && bytes[start] >> 4 == 10)
            {
                stamp = new(false, false, dts, dts);
                return true;
            }
            if (type != TagType.Video || length <= 5 || (bytes[start] & 15) != 7) return false;
            var composition = bytes[start + 2] << 16 | bytes[start + 3] << 8 | bytes[start + 4];
            if ((composition & 0x800000) != 0) composition -= 0x1000000;
            stamp = new(true, bytes[start] >> 4 == 1, dts, dts + composition);
            return true;
        }

        internal FlvPacketMark Fingerprint(byte[] bytes, int start, int length)
        {
            var header = this.IsVideo ? 5 : 2;
            // Hash only codec bytes. The FLV composition time belongs to the clock.
            var value = hash.ComputeHash(bytes, start + header, length - header);
            return new(this.IsVideo, BinaryPrimitives.ReadUInt64LittleEndian(value), this.Pts);
        }
    }

    internal sealed class FlvSeamTimeline
    {
        private readonly List<FlvPacketMark> marks = new();
        private readonly HashSet<FlvPacketMark> packets = new();
        private const int MaxMarks = 2048;
        internal IReadOnlyList<FlvPacketMark> Marks => this.marks;
        internal long? FirstVideo { get; private set; }
        internal long? FirstAudio { get; private set; }
        internal long? LastVideo { get; private set; }
        internal long? LastAudio { get; private set; }
        internal bool StartsAtKeyframe { get; private set; }
        internal bool HasBoundary => this.StartsAtKeyframe && this.FirstAudio.HasValue && this.FirstVideo.HasValue;
        internal BilibiliEncoderClock EncoderClock { get; } = new(trackOpening: true);

        internal bool ContainsPrimaryPacket(FlvPacketMark mark, long primaryMinusBackup)
        {
            var aligned = mark with { Pts = mark.Pts - primaryMinusBackup };
            return this.packets.Contains(aligned) || this.packets.Contains(aligned with { Pts = aligned.Pts - 1 }) ||
                this.packets.Contains(aligned with { Pts = aligned.Pts + 1 });
        }

        internal void Observe(TagType type, byte[] bytes, int start, int length, long dts)
        {
            if (!FlvMediaStamp.TryRead(type, bytes, start, length, dts, out var stamp)) return;
            if (stamp.IsVideo)
            {
                if (stamp.IsKeyframe) this.EncoderClock.ObserveKeyframe(bytes, start, length, stamp.Dts);
                if (!this.FirstVideo.HasValue) this.StartsAtKeyframe = stamp.IsKeyframe;
                this.FirstVideo = Math.Min(this.FirstVideo ?? stamp.Pts, stamp.Pts);
                this.LastVideo = Math.Max(this.LastVideo ?? stamp.Pts, stamp.Pts);
            }
            else
            {
                this.FirstAudio = Math.Min(this.FirstAudio ?? stamp.Pts, stamp.Pts);
                this.LastAudio = Math.Max(this.LastAudio ?? stamp.Pts, stamp.Pts);
            }

            if (this.packets.Count < MaxMarks)
            {
                var mark = stamp.Fingerprint(bytes, start, length);
                this.packets.Add(mark);
                if ((!stamp.IsVideo || stamp.IsKeyframe) && this.marks.Count < MaxMarks) this.marks.Add(mark);
            }
        }
    }
}
