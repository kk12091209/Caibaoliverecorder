using System;
using System.Buffers.Binary;
using System.IO;
using System.Threading;
using System.Threading.Tasks;
using BililiveRecorder.Flv;

namespace BililiveRecorder.Core.Recording
{
    internal sealed class FlvBackupPrefix : Stream
    {
        internal const int MaxBytes = 4 * 1024 * 1024;
        private const int ReadBlock = 32 * 1024;

        private readonly Stream input;
        private byte[]? prefix;
        private readonly int length;
        private int position;

        private FlvBackupPrefix(Stream input, byte[] prefix, int length, FlvSeamTimeline timeline)
        {
            this.input = input;
            this.prefix = prefix;
            this.length = length;
            this.Timeline = timeline;
        }

        internal int BufferedBytes => this.length;
        internal FlvSeamTimeline Timeline { get; }

        internal static async Task<FlvBackupPrefix> ReadAsync(Stream input, CancellationToken token, bool requireAudio = false)
        {
            var data = new byte[ReadBlock];
            var length = 0;
            var offset = 0;
            var keyframes = 0;
            var hasAvcHeader = false;
            var timeline = new FlvSeamTimeline();

            while (length < MaxBytes)
            {
                token.ThrowIfCancellationRequested();
                if (length == data.Length)
                    Array.Resize(ref data, Math.Min(MaxBytes, data.Length * 2));

                var count = await input.ReadAsync(data, length, Math.Min(ReadBlock, data.Length - length), token).ConfigureAwait(false);
                if (count == 0)
                    throw new EndOfStreamException("备线在提供有效音视频前结束");
                length += count;

                if (offset == 0)
                {
                    if (length < 9) continue;
                    var headerLength = BinaryPrimitives.ReadInt32BigEndian(data.AsSpan(5, 4));
                    if (data[0] != 'F' || data[1] != 'L' || data[2] != 'V' || data[3] != 1 ||
                        headerLength < 9 || headerLength > MaxBytes - 4)
                        throw new InvalidDataException("备线返回的 FLV 文件头无效");
                    offset = headerLength + 4;
                }

                while (length - offset >= 15)
                {
                    var size = (data[offset + 1] << 16) | (data[offset + 2] << 8) | data[offset + 3];
                    var payload = offset + 11;
                    var end = payload + size;
                    if (end > MaxBytes - 4)
                        throw new InvalidDataException("备线 FLV 标签超过预收上限");
                    if (length < end + 4) break;
                    if (BinaryPrimitives.ReadInt32BigEndian(data.AsSpan(end, 4)) != size + 11)
                        throw new InvalidDataException("备线 FLV 标签长度无效");

                    var dts = (uint)data[offset + 7] << 24 | (uint)data[offset + 4] << 16 |
                        (uint)data[offset + 5] << 8 | data[offset + 6];
                    timeline.Observe((TagType)data[offset], data, payload, size, dts);
                    if (data[offset] == 9 && size > 5 && (data[payload] & 0x0f) == 7)
                    {
                        if (data[payload + 1] == 0) hasAvcHeader = true;
                        // The next keyframe lets the normal writer finish its first group.
                        if (hasAvcHeader && (data[payload] >> 4) == 1 && data[payload + 1] == 1)
                            keyframes++;
                    }
                    if (keyframes >= 2 && (!requireAudio || timeline.FirstAudio.HasValue))
                        return new FlvBackupPrefix(input, data, length, timeline);
                    offset = end + 4;
                }
            }

            throw new InvalidDataException(requireAudio && keyframes >= 2
                ? "备线未能在预收上限内提供有效音频"
                : "备线未能在预收上限内提供有效关键帧");
        }

        public override bool CanRead => this.input.CanRead;
        public override bool CanSeek => false;
        public override bool CanWrite => false;
        public override long Length => throw new NotSupportedException();
        public override long Position { get => throw new NotSupportedException(); set => throw new NotSupportedException(); }
        public override void Flush() { }
        public override long Seek(long offset, SeekOrigin origin) => throw new NotSupportedException();
        public override void SetLength(long value) => throw new NotSupportedException();
        public override void Write(byte[] buffer, int offset, int count) => throw new NotSupportedException();

        public override int Read(byte[] buffer, int offset, int count)
        {
            var cached = this.prefix;
            return cached is null ? this.input.Read(buffer, offset, count) : this.ReadPrefix(cached, buffer.AsSpan(offset, count));
        }

        public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var cached = this.prefix;
            return cached is null
                ? this.input.ReadAsync(buffer, offset, count, cancellationToken)
                : Task.FromResult(this.ReadPrefix(cached, buffer.AsSpan(offset, count)));
        }

#if NET6_0_OR_GREATER
        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            cancellationToken.ThrowIfCancellationRequested();
            var cached = this.prefix;
            return cached is null
                ? this.input.ReadAsync(buffer, cancellationToken)
                : new ValueTask<int>(this.ReadPrefix(cached, buffer.Span));
        }
#endif

        private int ReadPrefix(byte[] cached, Span<byte> destination)
        {
            var count = Math.Min(destination.Length, this.length - this.position);
            cached.AsSpan(this.position, count).CopyTo(destination);
            this.position += count;
            if (this.position == this.length) this.prefix = null;
            return count;
        }

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                this.prefix = null;
                this.input.Dispose();
            }
            base.Dispose(disposing);
        }
    }
}
