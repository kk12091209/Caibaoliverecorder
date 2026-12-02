using System;
using System.IO;
using System.Threading;
using System.Threading.Tasks;
using Xunit;

namespace BililiveRecorder.Core.UnitTests.Recording
{
    public class StreamCoverTests : IDisposable
    {
        private readonly string directory = Directory.CreateDirectory(
            Path.Combine(Path.GetTempPath(), "caibo-stream-cover-" + Guid.NewGuid().ToString("N"))).FullName;
        private string CoverPath => Path.Combine(this.directory, "recording.cover.jpg");

        [Fact]
        public async Task SavesCoverAndPreservesExistingImage()
        {
            var original = new byte[] { 1, 2, 3 };
            using var first = new MemoryStream(original);
            Assert.True(await Room.WriteStreamCoverAsync(this.CoverPath, first));
            using var other = new MemoryStream(new byte[] { 4, 5 });
            Assert.False(await Room.WriteStreamCoverAsync(this.CoverPath, other));
            Assert.Equal(original, File.ReadAllBytes(this.CoverPath));
            Assert.Equal(new[] { this.CoverPath }, Directory.GetFileSystemEntries(this.directory));
        }

        [Fact]
        public async Task InterruptedDownloadLeavesNothingAndAllowsRetry()
        {
            using var interrupted = new InterruptedDownload();
            await Assert.ThrowsAsync<IOException>(() => Room.WriteStreamCoverAsync(this.CoverPath, interrupted));
            Assert.Empty(Directory.GetFileSystemEntries(this.directory));

            var complete = new byte[] { 3, 4, 5 };
            using var retry = new MemoryStream(complete);
            Assert.True(await Room.WriteStreamCoverAsync(this.CoverPath, retry));
            Assert.Equal(complete, File.ReadAllBytes(this.CoverPath));
            Assert.Equal(new[] { this.CoverPath }, Directory.GetFileSystemEntries(this.directory));
        }

        public void Dispose() => Directory.Delete(this.directory, recursive: true);

        private sealed class InterruptedDownload : MemoryStream
        {
            public override async Task CopyToAsync(Stream destination, int bufferSize, CancellationToken cancellationToken)
            {
                await destination.WriteAsync(new byte[] { 1, 2 }, 0, 2, cancellationToken);
                throw new IOException("Download stopped after the first bytes");
            }
        }
    }
}
