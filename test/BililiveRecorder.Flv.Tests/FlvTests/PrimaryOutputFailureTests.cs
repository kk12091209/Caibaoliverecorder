using System;
using System.Collections.Generic;
using System.IO;
using System.Threading;
using System.Threading.Tasks;
using BililiveRecorder.Flv.Amf;
using BililiveRecorder.Flv.Pipeline;
using BililiveRecorder.Flv.Pipeline.Actions;
using BililiveRecorder.Flv.Writer;
using Xunit;

namespace BililiveRecorder.Flv.Tests.FlvTests
{
    public class PrimaryOutputFailureTests
    {
        [Theory]
        [InlineData(0)]  // no bytes of the next tag
        [InlineData(5)]  // partial tag header
        [InlineData(12)] // one byte of payload
        [InlineData(16)] // partial previous-tag size
        public async Task FullDuringAppendKeepsOnlyCompleteTags(int accepted)
        {
            var target = new Target();
            var reports = new List<IOException>();
            using var writer = target.Writer(reports);
            await writer.CreateNewFile();
            await writer.WriteTag(Audio(1000));
            var prefix = target.Video.ToArray();
            target.Video.Quota = prefix.Length + accepted;
            await Assert.ThrowsAsync<IOException>(() => writer.WriteTag(Audio(2000)));
            Assert.Same(target.Video.Full, Assert.Single(reports));
            Assert.Equal(prefix, target.Video.ToArray());
        }

        [Theory]
        [InlineData(5, false)]
        [InlineData(5, true)]
        [InlineData(16, true)]
        [InlineData(18, true)]
        public async Task FullDuringWriteAndCloseRepairsTheOriginalHandle(int accepted, bool replacePath)
        {
            var root = Directory.CreateTempSubdirectory("caibo-flv-tail-");
            var path = Path.Combine(root.FullName, "recording.flv");
            var oldPath = Path.Combine(root.FullName, "recording-original.flv");
            var replacement = new byte[] { 41, 42, 43 };
            try
            {
                var target = new FileTarget(path);
                var errors = new List<IOException>();
                using var writer = new FlvTagFileWriter(target, new TestRecyclableMemoryStreamProvider(), null,
                    error => { errors.Add(error); return true; });
                await writer.CreateNewFile();
                await writer.WriteTag(Audio(1000));
                target.Output.Flush();
                var prefix = new byte[new FileInfo(path).Length];
                using (var input = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete))
                    await input.ReadExactlyAsync(prefix);
                Assert.Equal(31, prefix.Length);
                target.Output.BytesBeforeFailure = accepted;
                await Assert.ThrowsAsync<IOException>(() => writer.WriteTag(Audio(2000)));
                Assert.Equal(prefix.Length + accepted, new FileInfo(path).Length);
                if (replacePath)
                {
                    File.Move(path, oldPath);
                    await File.WriteAllBytesAsync(path, replacement);
                }
                Assert.True(writer.CloseCurrentFile());
                Assert.Equal(2, errors.Count);
                await Assert.ThrowsAsync<IOException>(() => writer.CreateNewFile());
                var written = await File.ReadAllBytesAsync(replacePath ? oldPath : path);
                if (accepted == 18)
                {
                    using var expected = new MemoryStream();
                    await expected.WriteAsync(prefix);
                    await Audio(2000).WriteTo(expected, 2000);
                    Assert.Equal(expected.ToArray(), written);
                }
                else
                    Assert.Equal(prefix, written);
                if (replacePath)
                    Assert.Equal(replacement, await File.ReadAllBytesAsync(path));
            }
            finally { root.Delete(recursive: true); }
        }

        [Fact]
        public async Task FileClosedDurationEndsAtLastCompleteTag()
        {
            var target = new Target();
            var reports = new List<IOException>();
            var closed = new List<FileClosedEventArgs>();
            using (var writer = new FlvProcessingContextWriter(target.Writer(reports), true, true, null))
            {
                writer.FileClosed += (_, file) => closed.Add(file);
                await Write(writer, new PipelineDataAction(new[] { Audio(1000) }));
                // Each sample is an 18-byte tag. Finish the first, then fail in the next.
                target.Video.Quota = target.Video.Length + 18 + 5;
                await Assert.ThrowsAsync<IOException>(() => Write(writer, new PipelineDataAction(new[] { Audio(2000), Audio(3000) })));
            }
            var file = Assert.Single(closed);
            Assert.Equal(2d, file.Duration);
            Assert.Equal(target.Video.ToArray().LongLength, file.FileSize);
            Assert.Same(target.Video.Full, Assert.Single(reports));
        }

        [Fact]
        public async Task FullDuringMetadataRewriteLeavesExistingMediaInPlace()
        {
            var target = new Target();
            var reports = new List<IOException>();
            using var writer = target.Writer(reports);
            await writer.CreateNewFile();
            var metadata = new ScriptTagBody { Values = { (ScriptDataString)"onMetaData" } };
            await writer.WriteTag(new Tag { Type = TagType.Script, ScriptData = metadata });
            await writer.WriteTag(Audio(1000));
            var before = target.Video.ToArray();
            target.Video.FailFlush = true;
            await Assert.ThrowsAsync<IOException>(() => writer.OverwriteMetadata(metadata));
            Assert.Same(target.Video.Full, Assert.Single(reports));
            Assert.Equal(before, target.Video.ToArray());
        }

        [Fact]
        public async Task FullClosingVideoReportsClosedFileAndPreventsNextSegment()
        {
            var target = new Target();
            var reports = new List<IOException>();
            using var writer = new FlvProcessingContextWriter(target.Writer(reports), true, true, null);
            var closed = new List<FileClosedEventArgs>();
            writer.FileClosed += (_, file) => closed.Add(file);
            await Write(writer, new PipelineDataAction(new[] { Audio(1000) }));
            var before = target.Video.ToArray();
            target.Video.FailClose = true;
            await Write(writer, PipelineNewFileAction.Instance);
            await Assert.ThrowsAsync<IOException>(() => Write(writer, new PipelineDataAction(new[] { Audio(2000) })));
            Assert.Same(target.Video.Full, Assert.Single(reports));
            Assert.Equal(before.Length, Assert.Single(closed).FileSize);
            Assert.Equal(1, target.Opens);
            Assert.Equal(before, target.Video.ToArray());
        }

        [Fact]
        public async Task FullClosingDiagnosticLogDoesNotStopVideo()
        {
            var target = new Target();
            var reports = new List<IOException>();
            using var writer = target.Writer(reports);
            await writer.CreateNewFile();
            await writer.WriteTag(Audio(1000));
            await writer.WriteAccompanyingTextLog(1, "fixture");
            target.Log.FailClose = true;
            Assert.True(writer.CloseCurrentFile());
            Assert.Empty(reports);
        }

        private static Tag Audio(int timestamp) => new()
        {
            Type = TagType.Audio, Timestamp = timestamp, BinaryData = new MemoryStream(new byte[] { 0xaf, 1, 42 })
        };

        private static Task<int> Write(FlvProcessingContextWriter writer, PipelineAction action) =>
            writer.WriteAsync(new FlvProcessingContext(action, new Dictionary<object, object?>()));

        private sealed class Target : IFlvWriterTargetProvider
        {
            public FaultingStream Video { get; } = new();
            public FaultingStream Log { get; } = new();
            public int Opens { get; private set; }
            public (Stream stream, object? state) CreateOutputStream() { this.Opens++; return (this.Video, null); }
            public Stream CreateAccompanyingTextLogStream() => this.Log;
            public FlvTagFileWriter Writer(List<IOException> reports) =>
                new(this, new TestRecyclableMemoryStreamProvider(), null, error => { reports.Add(error); return true; });
        }

        private sealed class FileTarget : IFlvWriterTargetProvider
        {
            private readonly string path;
            public FaultingFileStream Output { get; private set; } = null!;
            public FileTarget(string path) => this.path = path;
            public (Stream stream, object? state) CreateOutputStream() => (this.Output = new FaultingFileStream(this.path), null);
            public Stream CreateAccompanyingTextLogStream() => Stream.Null;
        }

        private sealed class FaultingFileStream : FileStream
        {
            public int? BytesBeforeFailure { get; set; }
            private static readonly IOException full = new IOException("isolated video volume full", 28);

            public FaultingFileStream(string path)
                : base(path, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.ReadWrite | FileShare.Delete) { }

            public override Task WriteAsync(byte[] buffer, int offset, int count, CancellationToken token) =>
                this.WriteAsync(buffer.AsMemory(offset, count), token).AsTask();

            public override ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken token = default)
            {
                if (this.BytesBeforeFailure is not { } remaining)
                {
                    base.Write(buffer.Span);
                    return ValueTask.CompletedTask;
                }

                var accepted = Math.Min(remaining, buffer.Length);
                base.Write(buffer.Span[..accepted]);
                this.BytesBeforeFailure -= accepted;
                if (this.BytesBeforeFailure == 0)
                {
                    // Simulate the accepted prefix landing on disk before ENOSPC.
                    base.Flush();
                    throw full;
                }
                return ValueTask.CompletedTask;
            }

            public override void Flush()
            {
                if (this.BytesBeforeFailure != null) throw full;
                base.Flush();
            }

            protected override void Dispose(bool disposing)
            {
                base.Dispose(disposing);
                if (disposing && this.BytesBeforeFailure != null) throw full;
            }
        }

        private sealed class FaultingStream : MemoryStream
        {
            public IOException Full { get; } = new IOException("isolated video volume full", 28);
            public long Quota { get; set; } = long.MaxValue;
            public bool FailFlush { get; set; }
            public bool FailClose { get; set; }

            public override void Write(byte[] buffer, int offset, int count)
            {
                var accepted = (int)Math.Min(count, this.Quota - this.Position);
                base.Write(buffer, offset, accepted);
                if (accepted < count) throw this.Full;
            }

            public override Task FlushAsync(CancellationToken cancellationToken) =>
                this.FailFlush ? Task.FromException(this.Full) : base.FlushAsync(cancellationToken);

            protected override void Dispose(bool disposing)
            {
                base.Dispose(disposing);
                if (disposing && this.FailClose) throw this.Full;
            }
        }
    }
}
