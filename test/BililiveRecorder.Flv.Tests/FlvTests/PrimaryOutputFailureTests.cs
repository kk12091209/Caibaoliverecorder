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
