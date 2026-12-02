using System;
using System.Collections.Generic;
using System.IO;
using System.Text;
using System.Threading.Tasks;
using BililiveRecorder.Flv.Pipeline;
using BililiveRecorder.Flv.Pipeline.Actions;
using BililiveRecorder.Flv.Writer;
using Xunit;

namespace BililiveRecorder.Flv.Tests.FlvTests
{
    public class AccompanyingLogTests
    {
        public enum Failure { Create, Write, Close }

        [Theory]
        [InlineData(Failure.Create)]
        [InlineData(Failure.Write)]
        [InlineData(Failure.Close)]
        public async Task LogFailurePreservesVideoAndNextSegmentLog(Failure failure)
        {
            var firstVideo = new MemoryStream();
            var nextVideo = new MemoryStream();
            var videos = new Queue<Stream>(new[] { firstVideo, nextVideo });
            var firstLog = new FaultingStream { FailWrite = failure == Failure.Write, FailClose = failure == Failure.Close };
            var nextLog = new MemoryStream();
            var starts = 0;
            Stream OpenLog()
            {
                if (++starts == 2) return nextLog;
                if (failure == Failure.Create) throw new UnauthorizedAccessException("Cannot create diagnostic text");
                return firstLog;
            }

            var closed = new List<FileClosedEventArgs>();
            using (var writer = CreateWriter(videos.Dequeue, OpenLog))
            {
                writer.FileClosed += (_, file) => closed.Add(file);
                foreach (var message in new[] { "first segment", "second segment" })
                {
                    await Write(writer, Audio(1000));
                    await Write(writer, new PipelineLogMessageWithLocationAction(message));
                    Assert.True(await Write(writer, Audio(2000)) > 0);
                    await Write(writer, PipelineNewFileAction.Instance);
                }
            }

            Assert.Equal(2, starts);
            if (failure != Failure.Create) Assert.True(firstLog.FaultTriggered);
            Assert.Equal(2, closed.Count);
            Assert.All(closed, file => Assert.Equal(2d, file.Duration));
            Assert.Equal(firstVideo.ToArray().LongLength, closed[0].FileSize);
            Assert.Equal(nextVideo.ToArray().LongLength, closed[1].FileSize);
            Assert.Equal(nextVideo.ToArray(), firstVideo.ToArray());
            Assert.Contains("second segment", Encoding.UTF8.GetString(nextLog.ToArray()));
        }

        [Fact]
        public async Task VideoWriteFailureStillPropagates()
        {
            var video = new FaultingStream();
            using var writer = CreateWriter(() => video, () => new MemoryStream());
            await Write(writer, Audio(1000));
            video.FailWrite = true;
            await Assert.ThrowsAsync<IOException>(() => Write(writer, Audio(2000)));
            Assert.True(video.FaultTriggered);
        }

        private static PipelineDataAction Audio(int timestamp) => new(new[]
        {
            new Tag { Type = TagType.Audio, Timestamp = timestamp, BinaryData = new MemoryStream(new byte[] { 0xaf, 1, 42 }) }
        });

        private static Task<int> Write(FlvProcessingContextWriter writer, PipelineAction action) =>
            writer.WriteAsync(new FlvProcessingContext(action, new Dictionary<object, object?>()));

        private static FlvProcessingContextWriter CreateWriter(Func<Stream> video, Func<Stream> log) =>
            new(new FlvTagFileWriter(new Targets(video, log), new TestRecyclableMemoryStreamProvider(), null),
                allowMissingHeader: true, disableKeyframes: true, logger: null);

        private sealed class Targets : IFlvWriterTargetProvider
        {
            private readonly Func<Stream> video;
            private readonly Func<Stream> log;

            public Targets(Func<Stream> video, Func<Stream> log) => (this.video, this.log) = (video, log);
            public (Stream stream, object? state) CreateOutputStream() => (this.video(), null);
            public Stream CreateAccompanyingTextLogStream() => this.log();
        }

        private sealed class FaultingStream : MemoryStream
        {
            public bool FailWrite { get; set; }
            public bool FailClose { get; set; }
            public bool FaultTriggered { get; private set; }

            public override void Write(byte[] buffer, int offset, int count)
            {
                if (this.FailWrite)
                {
                    this.FaultTriggered = true;
                    throw new IOException("Simulated write failure");
                }
                base.Write(buffer, offset, count);
            }

            protected override void Dispose(bool disposing)
            {
                base.Dispose(disposing);
                if (disposing && this.FailClose)
                {
                    this.FaultTriggered = true;
                    throw new IOException("Simulated close failure");
                }
            }
        }
    }
}
