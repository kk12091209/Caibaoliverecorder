using System;
using System.Buffers.Binary;
using System.Diagnostics;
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
        private const int ContinuedInputMs = 80;

        private readonly Stream input;
        private byte[]? prefix;
        private int length;
        private int position;
        private IDisposable? budget;
        private Task<int>? pendingRead;

        private FlvBackupPrefix(Stream input, byte[] prefix, int length, FlvSeamTimeline timeline, FlvReadTimes readTimes,
            bool continued = false, Task<int>? pendingRead = null)
        {
            this.input = input;
            this.prefix = prefix;
            this.length = length;
            this.Timeline = timeline;
            this.ReadTimes = readTimes;
            this.HasContinuedMedia = continued;
            this.pendingRead = pendingRead;
            if (pendingRead != null) ObserveReadFailure(pendingRead);
        }

        internal int BufferedBytes => this.length;
        internal FlvSeamTimeline Timeline { get; }
        internal FlvReadTimes ReadTimes { get; }
        internal bool HasContinuedMedia { get; }
        internal void HoldBudget(IDisposable lease) => this.budget = lease;
        internal void ReleaseBudget() => Interlocked.Exchange(ref this.budget, null)?.Dispose();

        internal static async Task<FlvBackupPrefix> ReadAsync(Stream input, CancellationToken token, bool requireAudio = false,
            Func<FlvSeamTimeline, FlvBackupFit>? evaluate = null, Action<int>? onRead = null)
        {
            var data = new byte[ReadBlock];
            var length = 0;
            var offset = 0;
            var keyframes = 0;
            var hasAvcHeader = false;
            var timeline = new FlvSeamTimeline();
            var readTimes = new FlvReadTimes();
            long? reviewedVideo = null, reviewedAudio = null;
            var clock = evaluate == null ? null : Stopwatch.StartNew();
            long? sampledAt = null;
            bool continuedVideo = false, continuedAudio = false;
            bool Continued() => timeline.StartsAtKeyframe && continuedVideo && (!requireAudio || continuedAudio);
            Task? observationDeadline = null;

            while (length < MaxBytes)
            {
                token.ThrowIfCancellationRequested();
                if (length == data.Length)
                    Array.Resize(ref data, Math.Min(MaxBytes, data.Length * 2));

                // The caller closes the transport on cancellation while probing. A pending lookahead
                // passed to the winner must survive cancellation of the other probe's token.
                var read = input.ReadAsync(data, length, Math.Min(ReadBlock, data.Length - length),
                    observationDeadline == null ? token : CancellationToken.None);
                if (observationDeadline != null && !read.IsCompleted &&
                    await Task.WhenAny(read, observationDeadline).ConfigureAwait(false) != read)
                {
                    if (token.IsCancellationRequested) ObserveReadFailure(read);
                    token.ThrowIfCancellationRequested();
                    return new FlvBackupPrefix(input, data, length, timeline, readTimes, Continued(), read);
                }
                var count = await read.ConfigureAwait(false);
                var receivedAt = clock?.ElapsedMilliseconds ?? 0;
                if (count == 0)
                {
                    if (observationDeadline != null) return new FlvBackupPrefix(input, data, length, timeline, readTimes, Continued());
                    throw new EndOfStreamException("备线在提供有效音视频前结束");
                }
                length += count;
                readTimes.Received(length, Stopwatch.GetTimestamp(), false);
                onRead?.Invoke(count);
                var beforeVideo = timeline.LastVideo;
                var beforeAudio = timeline.LastAudio;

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
                    if (!sampledAt.HasValue && timeline.FirstVideo.HasValue && (!requireAudio || timeline.FirstAudio.HasValue))
                        sampledAt = receivedAt;
                    if (receivedAt - sampledAt >= ContinuedInputMs)
                    {
                        continuedVideo |= timeline.LastVideo > beforeVideo;
                        continuedAudio |= timeline.LastAudio > beforeAudio;
                    }
                    if (data[offset] == 9 && size > 5 && (data[payload] & 0x0f) == 7)
                    {
                        if (data[payload + 1] == 0) hasAvcHeader = true;
                        // The next keyframe lets the normal writer finish its first group.
                        if (hasAvcHeader && (data[payload] >> 4) == 1 && data[payload + 1] == 1)
                            keyframes++;
                    }
                    if (keyframes >= 2 && (!requireAudio || timeline.FirstAudio.HasValue))
                    {
                        // After a proven stale prefix, keep reading the same bounded buffer. A later
                        // packet can catch up while the other route is still competing.
                        var video = timeline.LastVideo;
                        var audio = timeline.LastAudio;
                        // Cached GOPs can arrive in one burst even on a dead upstream. For a
                        // production probe, require fresh progress on a later network read.
                        if ((evaluate == null || Continued()) &&
                            (!reviewedVideo.HasValue || video - reviewedVideo >= 120 || audio - reviewedAudio >= 120))
                        {
                            if (evaluate?.Invoke(timeline) != FlvBackupFit.Stale)
                                return new FlvBackupPrefix(input, data, length, timeline, readTimes, Continued());
                            reviewedVideo = video;
                            reviewedAudio = audio;
                        }
                        if (evaluate != null) observationDeadline ??= Task.Delay(220, token);
                    }
                    offset = end + 4;
                }
                if (observationDeadline?.IsCompleted == true)
                {
                    token.ThrowIfCancellationRequested();
                    return new FlvBackupPrefix(input, data, length, timeline, readTimes, Continued());
                }
            }

            if (observationDeadline != null) return new FlvBackupPrefix(input, data, length, timeline, readTimes, Continued());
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
            if (count > 0 && this.position == this.length && this.pendingRead is { } read)
                if (!this.FinishLookahead(read.GetAwaiter().GetResult())) return 0;
            var cached = this.prefix;
            return cached is null ? this.input.Read(buffer, offset, count) : this.ReadPrefix(cached, buffer.AsSpan(offset, count));
        }

        public override Task<int> ReadAsync(byte[] buffer, int offset, int count, CancellationToken cancellationToken)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (count > 0 && this.position == this.length && this.pendingRead != null)
                return this.ReadLookaheadAsync(buffer.AsMemory(offset, count), cancellationToken);
            var cached = this.prefix;
            return cached is null
                ? this.input.ReadAsync(buffer, offset, count, cancellationToken)
                : Task.FromResult(this.ReadPrefix(cached, buffer.AsSpan(offset, count)));
        }

#if NET6_0_OR_GREATER
        public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
        {
            cancellationToken.ThrowIfCancellationRequested();
            if (!buffer.IsEmpty && this.position == this.length && this.pendingRead != null)
                return new ValueTask<int>(this.ReadLookaheadAsync(buffer, cancellationToken));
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
            if (this.position == this.length && this.pendingRead == null) this.prefix = null;
            return count;
        }

        private async Task<int> ReadLookaheadAsync(Memory<byte> destination, CancellationToken token)
        {
            using var cancel = token.Register(this.input.Dispose);
            var cached = this.prefix ?? throw new ObjectDisposedException(nameof(FlvBackupPrefix));
            var count = await this.pendingRead!.ConfigureAwait(false);
            token.ThrowIfCancellationRequested();
            return this.FinishLookahead(count) ? this.ReadPrefix(cached, destination.Span) : 0;
        }

        private bool FinishLookahead(int count)
        {
            this.pendingRead = null;
            if (count == 0) this.prefix = null;
            this.length += count;
            this.ReadTimes.Received(this.length, Stopwatch.GetTimestamp(), false);
            return count != 0;
        }

        private static void ObserveReadFailure(Task<int> pending) =>
            _ = pending.ContinueWith(task => { _ = task.Exception; }, CancellationToken.None,
                TaskContinuationOptions.OnlyOnFaulted | TaskContinuationOptions.ExecuteSynchronously, TaskScheduler.Default);

        protected override void Dispose(bool disposing)
        {
            if (disposing)
            {
                this.prefix = null;
                try { this.input.Dispose(); }
                finally { this.ReleaseBudget(); }
            }
            base.Dispose(disposing);
        }
    }
}
