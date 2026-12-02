using System;
using System.Buffers.Binary;
using System.IO;

namespace BililiveRecorder.Core.Recording
{
    // Observe the FLV framing without buffering audio/video. Unknown framing disables trimming.
    internal sealed class RawFlvTail
    {
        private const int FileHeader = 13; // FLV v1's 9-byte header plus PreviousTagSize0
        private const int TagHeader = 11;
        private const int PreviousSize = 4;
        private const int CheckpointStride = 64 * 1024;
        private readonly byte[] field = new byte[FileHeader];
        private int fieldSize = FileHeader;
        private int filled;
        private int payloadLeft;
        private int tagSize;
        private long position;
        private long lastTagEnd;
        private (long start, long end) checkpoint, priorCheckpoint;
        private bool valid = true;

        // A reserve stop may finish tags from this already-received block, without further network reads.
        internal int Observe(ReadOnlySpan<byte> bytes)
        {
            var start = this.position;
            while (this.valid && !bytes.IsEmpty)
            {
                if (this.payloadLeft > 0)
                {
                    var count = Math.Min(this.payloadLeft, bytes.Length);
                    this.position += count;
                    this.payloadLeft -= count;
                    bytes = bytes.Slice(count);
                    continue;
                }

                var take = Math.Min(this.fieldSize - this.filled, bytes.Length);
                bytes.Slice(0, take).CopyTo(this.field.AsSpan(this.filled));
                bytes = bytes.Slice(take);
                this.filled += take;
                this.position += take;
                if (this.filled != this.fieldSize) break;
                this.valid = this.FinishField();
                this.filled = 0;
            }
            return this.valid && this.lastTagEnd > start ? (int)(this.lastTagEnd - start) : 0;
        }

        private bool FinishField()
        {
            if (this.fieldSize == FileHeader)
            {
                if (this.field[0] != 'F' || this.field[1] != 'L' || this.field[2] != 'V' || this.field[3] != 1
                    || this.field[4] is not (1 or 4 or 5) || BinaryPrimitives.ReadInt32BigEndian(this.field.AsSpan(5)) != 9
                    || BinaryPrimitives.ReadInt32BigEndian(this.field.AsSpan(9)) != 0) return false;
                this.fieldSize = TagHeader;
            }
            else if (this.fieldSize == TagHeader)
            {
                if (!this.PlausiblePartialField()) return false;
                this.payloadLeft = (this.field[1] << 16) | (this.field[2] << 8) | this.field[3];
                this.tagSize = TagHeader + this.payloadLeft;
                this.fieldSize = PreviousSize;
            }
            else
            {
                if (BinaryPrimitives.ReadInt32BigEndian(this.field) != this.tagSize) return false;
                this.lastTagEnd = this.position;
                if (this.position - this.checkpoint.end >= CheckpointStride)
                {
                    this.priorCheckpoint = this.checkpoint;
                    this.checkpoint = (this.position - this.tagSize - PreviousSize, this.position);
                }
                this.fieldSize = TagHeader;
            }
            return true;
        }

        private bool PlausiblePartialField()
        {
            if (this.fieldSize == TagHeader)
                return (this.filled == 0 || this.field[0] is 8 or 9 or 18)
                    && (this.filled < 9 || this.field[8] == 0)
                    && (this.filled < 10 || this.field[9] == 0)
                    && (this.filled < 11 || this.field[10] == 0);
            for (var i = 0; i < this.filled; i++)
                if (this.field[i] != (byte)(this.tagSize >> (24 - 8 * i))) return false;
            return true;
        }

        internal long TrimIncompleteTag(FileStream original)
        {
            var length = original.Length;
            if (!this.valid || this.lastTagEnd == 0 || length == this.lastTagEnd || length > this.position) return length;

            // Recheck actual bytes from the pinned original file after the writer and its buffer closed.
            // A checkpoint starts at a whole tag so its header AND trailer are verified again.
            var checkpoint = this.checkpoint.end <= length ? this.checkpoint : this.priorCheckpoint;
            if (checkpoint.end > length || length - checkpoint.start > 2L * (0xffffff + 15 + CheckpointStride)) return length;
            var verifier = new RawFlvTail();
            var buffer = new byte[8192];
            original.Position = 0;
            while (verifier.position < FileHeader && verifier.valid)
            {
                var count = original.Read(buffer, 0, FileHeader - (int)verifier.position);
                if (count == 0) return length;
                verifier.Observe(buffer.AsSpan(0, count));
            }
            if (!verifier.valid) return length;
            if (checkpoint.start > FileHeader)
                original.Position = verifier.position = checkpoint.start;
            while (verifier.position < length && verifier.valid)
            {
                if (verifier.payloadLeft > 0)
                {
                    var skip = (int)Math.Min(verifier.payloadLeft, length - verifier.position);
                    verifier.position += skip;
                    verifier.payloadLeft -= skip;
                    original.Position = verifier.position;
                    continue;
                }
                var count = original.Read(buffer, 0, (int)Math.Min(buffer.Length, length - verifier.position));
                if (count == 0) return length;
                verifier.Observe(buffer.AsSpan(0, count));
            }
            if (verifier.valid && verifier.lastTagEnd > 0 && verifier.lastTagEnd < length
                && verifier.PlausiblePartialField() && original.Length == length)
            {
                original.SetLength(verifier.lastTagEnd);
                return verifier.lastTagEnd;
            }
            return length;
        }
    }
}
