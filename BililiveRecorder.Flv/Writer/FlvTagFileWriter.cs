using System;
using System.Buffers;
using System.Buffers.Binary;
using System.IO;
using System.Text;
using System.Threading.Tasks;
using BililiveRecorder.Flv.Amf;
using Microsoft.Win32.SafeHandles;
using Serilog;

namespace BililiveRecorder.Flv.Writer
{
    public class FlvTagFileWriter : IFlvTagWriter
    {
        private static readonly byte[] FLV_FILE_HEADER = new byte[] { (byte)'F', (byte)'L', (byte)'V', 1, 0b0000_0101, 0, 0, 0, 9, 0, 0, 0, 0 };

        private readonly IFlvWriterTargetProvider targetProvider;
        private readonly ISpaceCheckedFlvWriterTargetProvider? spaceCheck;
        private readonly IMemoryStreamProvider memoryStreamProvider;
        private readonly ILogger? logger;

        private readonly Func<IOException, bool>? stopOnOutputError;
        private IOException? terminalCloseError;
        private SafeFileHandle? pinnedFile;
        private bool pinnedFileAsync;
        private long tailCheckpoint;
        private long priorTailCheckpoint;
        private bool repairTailOnClose;
        private bool metadataRewriteFailed;
        private Stream? stream;
        private StreamWriter? textFile;
        private uint lastMetadataLength;
        private bool disposedValue;

        public FlvTagFileWriter(IFlvWriterTargetProvider targetProvider, IMemoryStreamProvider memoryStreamProvider, ILogger? logger)
            : this(targetProvider, memoryStreamProvider, logger, null) { }

        public FlvTagFileWriter(IFlvWriterTargetProvider targetProvider, IMemoryStreamProvider memoryStreamProvider, ILogger? logger, Func<IOException, bool>? stopOnOutputError)
        {
            this.targetProvider = targetProvider ?? throw new ArgumentNullException(nameof(targetProvider));
            this.spaceCheck = targetProvider as ISpaceCheckedFlvWriterTargetProvider;
            this.memoryStreamProvider = memoryStreamProvider ?? throw new ArgumentNullException(nameof(memoryStreamProvider));
            this.logger = logger?.ForContext<FlvTagFileWriter>();
            this.stopOnOutputError = stopOnOutputError;
        }

        public long FileSize => this.stream?.Length ?? 0;
        internal long? ClosedFileSize { get; private set; }
        public object? State { get; private set; }

        public bool CloseCurrentFile()
        {
            if (this.disposedValue)
                throw new ObjectDisposedException(nameof(FlvTagFileWriter));

            if (this.stream is null)
                return false;

            var output = this.stream;
            this.ClosedFileSize = null;
            if (this.repairTailOnClose && this.pinnedFile is null)
                this.RepairOpenStream(output);

            try
            { output.Dispose(); }
            catch (Exception ex)
            {
                // A buffered file may report its first write failure only during Dispose.
                if (ex is IOException io && this.stopOnOutputError?.Invoke(io) == true)
                {
                    this.terminalCloseError = io;
                    this.repairTailOnClose = !this.metadataRewriteFailed;
                }
                this.logger?.Warning(ex, "关闭录像文件时发生错误");
            }
            this.RepairPinnedFile();

            this.stream = null;

            if (this.textFile is not null)
            {
                try
                { this.textFile.Dispose(); }
                catch (Exception ex)
                { this.logger?.Warning(ex, "关闭录像记录文本文件时发生错误"); }

                this.textFile = null;
            }

            return true;
        }

        public async Task CreateNewFile()
        {
            if (this.disposedValue)
                throw new ObjectDisposedException(nameof(FlvTagFileWriter));

            System.Diagnostics.Debug.Assert(this.stream is null, "stream is not null");
            this.CloseCurrentFile();
            if (this.terminalCloseError != null)
                throw new IOException("上一段原片收尾时磁盘空间不足。", this.terminalCloseError);

            (this.stream, this.State) = this.targetProvider.CreateOutputStream();
            this.tailCheckpoint = this.priorTailCheckpoint = 0;
            this.repairTailOnClose = false;
            this.metadataRewriteFailed = false;
            this.ClosedFileSize = null;

            try
            {
                if (this.stopOnOutputError != null && this.stream is FileStream file && file.CanRead && file.CanSeek)
                {
                    var handle = file.SafeFileHandle;
                    var pinned = false;
                    handle.DangerousAddRef(ref pinned);
                    this.pinnedFile = handle;
                    this.pinnedFileAsync = file.IsAsync;
                }
                await this.stream.WriteAsync(FLV_FILE_HEADER, 0, FLV_FILE_HEADER.Length).ConfigureAwait(false);
            }
            catch (IOException ex)
            {
                this.MarkIncompleteAppend(ex);
                throw;
            }
        }

        // Only called for an interrupted append. A metadata rewrite can be in
        // the middle of an otherwise valid recording and must never trim it.
        private void MarkIncompleteAppend(IOException error)
        {
            if (this.stopOnOutputError?.Invoke(error) != true) return;
            this.terminalCloseError = error;
            if (this.stream is not { CanSeek: true } output) return;
            this.repairTailOnClose = true;
            if (this.pinnedFile is null)
                this.RepairOpenStream(output);
        }

        private void RepairOpenStream(Stream output)
        {
            try
            {
                // In-memory streams have no pending OS writes. Other targets
                // must flush before exposing a reliable length.
                if (output is not MemoryStream) output.Flush();
                this.ClosedFileSize = this.TrimIncompleteTail(output);
                this.repairTailOnClose = false;
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or NotSupportedException)
            {
                this.logger?.Warning(ex, "原片写满，无法裁去最后一个未写完的 FLV 标签，保留现有数据");
            }
        }

        private void RepairPinnedFile()
        {
            var handle = this.pinnedFile;
            if (handle is null) return;
            this.pinnedFile = null;
            try
            {
                if (!this.repairTailOnClose) return;
                // Disposing the writer first drops its failed buffer. Borrow the
                // same still-open file, even if the pathname has since changed.
                using var borrowed = new SafeFileHandle(handle.DangerousGetHandle(), ownsHandle: false);
                using var original = new FileStream(borrowed, FileAccess.ReadWrite, 4096, this.pinnedFileAsync);
                this.ClosedFileSize = original.Length;
                this.ClosedFileSize = this.TrimIncompleteTail(original);
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or NotSupportedException)
            {
                this.logger?.Warning(ex, "原片写满，无法裁去最后一个未写完的 FLV 标签，保留现有数据");
            }
            finally { handle.DangerousRelease(); }
        }

        private const int TailCheckpointBytes = 64 * 1024;

        private long TrimIncompleteTail(Stream output)
        {
            var length = output.Length;
            long KeepUnverifiedTail()
            {
                this.logger?.Warning("无法核实满盘后原片的 FLV 标签边界，保留现有数据");
                return length;
            }
            if (!output.CanRead) return KeepUnverifiedTail();

            var field = new byte[FLV_FILE_HEADER.Length];
            output.Position = 0;
            var headerBytes = (int)Math.Min(length, field.Length);
            if (!ReadField(output, field, headerBytes) ||
                !field.AsSpan(0, headerBytes).SequenceEqual(FLV_FILE_HEADER.AsSpan(0, headerBytes)))
                return KeepUnverifiedTail();
            if (headerBytes < field.Length)
                return TruncateTail(output, length, 0);

            var checkpoint = this.tailCheckpoint < length ? this.tailCheckpoint : this.priorTailCheckpoint;
            var complete = Math.Max(field.Length, checkpoint);
            // FileStream can retain the last few kilobytes. The preceding
            // checkpoint also allows for a full-size tag crossing the boundary.
            if (complete > length || length - complete > 2L * (0xffffff + 15 + TailCheckpointBytes))
                return KeepUnverifiedTail();
            output.Position = complete;
            while (complete < length)
            {
                var tagHeaderBytes = (int)Math.Min(11, length - complete);
                if (!ReadField(output, field, tagHeaderBytes) || field[0] is not (8 or 9 or 18))
                    return KeepUnverifiedTail();
                for (var i = 8; i < tagHeaderBytes; i++)
                    if (field[i] != 0) return KeepUnverifiedTail();
                if (tagHeaderBytes < 11)
                    return TruncateTail(output, length, complete);

                var tagSize = 11 + (field[1] << 16) + (field[2] << 8) + field[3];
                if (length < complete + tagSize)
                    return TruncateTail(output, length, complete);
                output.Position = complete + tagSize;
                var trailerBytes = (int)Math.Min(4, length - output.Position);
                if (!ReadField(output, field, trailerBytes)) return KeepUnverifiedTail();
                for (var i = 0; i < trailerBytes; i++)
                    if (field[i] != (byte)(tagSize >> (8 * (3 - i)))) return KeepUnverifiedTail();
                if (trailerBytes < 4)
                    return TruncateTail(output, length, complete);
                complete += tagSize + 4;
            }
            return length;
        }

        private static bool ReadField(Stream input, byte[] field, int count)
        {
            for (var offset = 0; offset < count;)
            {
                var read = input.Read(field, offset, count - offset);
                if (read == 0) return false;
                offset += read;
            }
            return true;
        }

        private static long TruncateTail(Stream output, long length, long complete)
        {
            if (output.Length != length) return output.Length;
            if (complete < length) output.SetLength(complete);
            return complete;
        }

        public async Task OverwriteMetadata(ScriptTagBody metadata)
        {
            if (this.disposedValue)
                throw new ObjectDisposedException(nameof(FlvTagFileWriter));

            if (this.stream is null || metadata is null)
                return;

            using var buf = this.memoryStreamProvider.CreateMemoryStream(nameof(FlvTagFileWriter) + ":" + nameof(OverwriteMetadata) + ":Temp");
            metadata.WriteTo(buf);
            if (buf.Length == this.lastMetadataLength)
            {
                buf.Seek(0, SeekOrigin.Begin);
                try
                {
                    try
                    {
                        this.stream.Seek(9 + 4 + 11, SeekOrigin.Begin);
                        await buf.CopyToAsync(this.stream);
                        await this.stream.FlushAsync();
                    }
                    finally
                    {
                        this.stream.Seek(0, SeekOrigin.End);
                    }
                }
                catch (IOException ex)
                {
                    this.metadataRewriteFailed = true;
                    this.stopOnOutputError?.Invoke(ex);
                    throw;
                }
            }
            else
            {
                this.logger?.Warning("因 Script tag 输出长度不一致跳过修改");
            }
        }

        public async Task WriteAccompanyingTextLog(double lastTagDuration, string message)
        {
            if (this.disposedValue)
                throw new ObjectDisposedException(nameof(FlvTagFileWriter));

            if (this.stream is null) return;
            if (this.textFile is null || !this.textFile.BaseStream.CanWrite)
            {
                this.textFile = new StreamWriter(this.targetProvider.CreateAccompanyingTextLogStream(), Encoding.UTF8);

                await this.textFile.WriteLineAsync("此文件内记录了对应的视频文件中可能存在的问题").ConfigureAwait(false);
                await this.textFile.WriteAsync("mikufans录播姬 ").ConfigureAwait(false);
                await this.textFile.WriteLineAsync(GitVersionInformation.FullSemVer).ConfigureAwait(false);
                await this.textFile.WriteLineAsync().ConfigureAwait(false);
            }

            var fileTime = TimeSpan.FromSeconds(lastTagDuration);

            await this.textFile.WriteLineAsync("-----记录开始-----").ConfigureAwait(false);
            await this.textFile.WriteAsync("记录时间: ").ConfigureAwait(false);
            await this.textFile.WriteLineAsync(DateTimeOffset.Now.ToString("O")).ConfigureAwait(false);
            await this.textFile.WriteAsync("视频时间: ").ConfigureAwait(false);
            await this.textFile.WriteLineAsync($"{(int)Math.Floor(fileTime.TotalHours):D2}:{fileTime.Minutes:D2}:{fileTime.Seconds:D2}.{fileTime.Milliseconds:D3}").ConfigureAwait(false);
            await this.textFile.WriteAsync("文件位置: ").ConfigureAwait(false);
            await this.textFile.WriteAsync(this.FileSize.ToString()).ConfigureAwait(false);
            await this.textFile.WriteLineAsync(" 字节").ConfigureAwait(false);

            await this.textFile.WriteLineAsync(message).ConfigureAwait(false);

            await this.textFile.WriteLineAsync("-----记录结束-----").ConfigureAwait(false);

            await this.textFile.FlushAsync().ConfigureAwait(false);
        }

        public async Task WriteTag(Tag tag)
        {
            if (this.disposedValue)
                throw new ObjectDisposedException(nameof(FlvTagFileWriter));

            if (this.stream is null)
                throw new InvalidOperationException("stream is null");

            var start = this.stopOnOutputError != null && this.stream.CanSeek ? this.stream.Position : 0;
            try
            {
                var write = tag switch
                {
                    Tag { Type: TagType.Script } => this.WriteScriptTagImpl(tag),
                    Tag header when header.IsHeader() => header.WriteTo(this.stream, 0, this.memoryStreamProvider, this.spaceCheck),
                    Tag => tag.WriteTo(this.stream, tag.Timestamp, this.memoryStreamProvider, this.spaceCheck),
                    _ => Task.CompletedTask,
                };
                await write.ConfigureAwait(false);
                if (start - this.tailCheckpoint >= TailCheckpointBytes)
                {
                    this.priorTailCheckpoint = this.tailCheckpoint;
                    this.tailCheckpoint = start;
                }
            }
            catch (IOException ex)
            {
                this.MarkIncompleteAppend(ex);
                throw;
            }
        }

        private async Task WriteScriptTagImpl(Tag tag)
        {
            if (this.stream is null)
                throw new Exception("stream is null");

            if (tag.ScriptData is null)
                throw new Exception("Script Data is null");

            var bytes = ArrayPool<byte>.Shared.Rent(11);
            try
            {
                using var bodyStream = this.memoryStreamProvider.CreateMemoryStream(nameof(FlvTagFileWriter) + ":" + nameof(WriteScriptTagImpl) + ":Temp");
                tag.ScriptData.WriteTo(bodyStream);
                this.lastMetadataLength = (uint)bodyStream.Length;
                bodyStream.Seek(0, SeekOrigin.Begin);

                BinaryPrimitives.WriteUInt32BigEndian(new Span<byte>(bytes, 0, 4), this.lastMetadataLength);
                bytes[0] = (byte)TagType.Script;

                bytes[4] = 0;
                bytes[5] = 0;
                bytes[6] = 0;
                bytes[7] = 0;
                bytes[8] = 0;
                bytes[9] = 0;
                bytes[10] = 0;

                this.spaceCheck?.CheckBeforeAppend(11 + bodyStream.Length + 4);
                await this.stream.WriteAsync(bytes, 0, 11).ConfigureAwait(false);
                await bodyStream.CopyToAsync(this.stream);

                BinaryPrimitives.WriteUInt32BigEndian(new Span<byte>(bytes, 0, 4), this.lastMetadataLength + 11);
                await this.stream.WriteAsync(bytes, 0, 4).ConfigureAwait(false);

                await this.stream.FlushAsync();
            }
            finally
            {
                ArrayPool<byte>.Shared.Return(bytes);
            }
        }

        protected virtual void Dispose(bool disposing)
        {
            if (!this.disposedValue)
            {
                if (disposing)
                    this.CloseCurrentFile();

                // free unmanaged resources (unmanaged objects) and override finalizer
                // set large fields to null
                this.disposedValue = true;
            }
        }

        // override finalizer only if 'Dispose(bool disposing)' has code to free unmanaged resources
        // ~FlvTagFileWriter()
        // {
        //     // Do not change this code. Put cleanup code in 'Dispose(bool disposing)' method
        //     Dispose(disposing: false);
        // }

        public void Dispose()
        {
            // Do not change this code. Put cleanup code in 'Dispose(bool disposing)' method
            this.Dispose(disposing: true);
            GC.SuppressFinalize(this);
        }
    }
}
