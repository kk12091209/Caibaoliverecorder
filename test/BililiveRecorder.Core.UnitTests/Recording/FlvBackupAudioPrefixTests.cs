using System;
using System.IO;
using System.IO.Pipelines;
using System.Threading;
using System.Threading.Tasks;
using BililiveRecorder.Core.Api;
using BililiveRecorder.Core.Recording;
using Xunit;

namespace BililiveRecorder.Core.UnitTests.Recording
{
    public class FlvBackupAudioPrefixTests
    {
        [Fact]
        public async Task VideoOnlyRecordingKeepsItsTwoKeyframeStartAsync()
        {
            using var stream = new MemoryStream(VideoPrefix());
            using var prefix = await FlvBackupPrefix.ReadAsync(stream, CancellationToken.None, requireAudio: false);
            Assert.True(prefix.Timeline.StartsAtKeyframe);
            Assert.Null(prefix.Timeline.FirstAudio);
        }

        [Fact]
        public async Task AudioCanArriveAfterBothKeyframesAsync()
        {
            var pipe = new Pipe();
            using var stream = pipe.Reader.AsStream();
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(5));
            await pipe.Writer.WriteAsync(VideoPrefix(), deadline.Token);
            var reading = FlvBackupPrefix.ReadAsync(stream, deadline.Token, requireAudio: true);
            Assert.False(reading.IsCompleted);
            await pipe.Writer.WriteAsync(AudioPacket(), deadline.Token);
            using var prefix = await reading;
            Assert.Equal(2100L, prefix.Timeline.FirstAudio);
            await pipe.Writer.CompleteAsync();
        }

        [Fact]
        public async Task AudioHeaderAloneCannotWinAgainstAnAudioVideoBackupAsync()
        {
            var b = new BilibiliRecordingSource("http://b.example/live.flv", "b.example", false,
                new StreamCodecQn { Codec = StreamCodec.AVC, Qn = 10000 }, 10000);
            var c = b with { Route = "c.example", Url = "http://c.example/live.flv" };
            var pipe = new Pipe();
            using var silent = pipe.Reader.AsStream();
            using var healthy = new MemoryStream();
            var video = VideoPrefix();
            var audio = AudioPacket();
            healthy.Write(video, 0, video.Length);
            healthy.Write(audio, 0, audio.Length);
            healthy.Position = 0;
            using var deadline = new CancellationTokenSource(TimeSpan.FromSeconds(5));
            await pipe.Writer.WriteAsync(video, deadline.Token);
            var silentStopped = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            async Task<PreparedFlvBackup?> OpenAsync(BilibiliRecordingSource source, CancellationToken token)
            {
                try
                {
                    return new(source, await FlvBackupPrefix.ReadAsync(source == b ? silent : healthy, token, requireAudio: true));
                }
                finally
                {
                    if (source == b) silentStopped.TrySetResult(true);
                }
            }

            var winner = await FlvBackupRace.PrepareAsync(new[] { b, c }, OpenAsync, deadline.Token);
            Assert.NotNull(winner);
            using var prefix = winner!.Input;
            Assert.Equal(c, winner.Source);
            Assert.Equal(2100L, prefix.Timeline.FirstAudio);
            Assert.Same(silentStopped.Task, await Task.WhenAny(silentStopped.Task, Task.Delay(-1, deadline.Token)));
            await pipe.Writer.CompleteAsync();
        }

        private static byte[] VideoPrefix()
        {
            using var stream = new MemoryStream();
            var header = new byte[] { 70, 76, 86, 1, 5, 0, 0, 0, 9, 0, 0, 0, 0 };
            stream.Write(header, 0, header.Length);
            WriteTag(stream, 9, 0, 0x17, 0, 0, 0, 0, 1);
            WriteTag(stream, 8, 0, 0xaf, 0, 0x12, 0x10); // AAC configuration only
            WriteTag(stream, 9, 1000, 0x17, 1, 0, 0, 0, 2);
            WriteTag(stream, 9, 2000, 0x17, 1, 0, 0, 0, 3);
            return stream.ToArray();
        }

        private static byte[] AudioPacket()
        {
            using var stream = new MemoryStream();
            WriteTag(stream, 8, 2100, 0xaf, 1, 4);
            return stream.ToArray();
        }

        private static void WriteTag(Stream stream, byte type, int timestamp, params byte[] payload)
        {
            var header = new byte[] { type, 0, 0, (byte)payload.Length, 0, (byte)(timestamp >> 8),
                (byte)timestamp, 0, 0, 0, 0 };
            stream.Write(header, 0, header.Length);
            stream.Write(payload, 0, payload.Length);
            var size = new byte[] { 0, 0, 0, (byte)(11 + payload.Length) };
            stream.Write(size, 0, size.Length);
        }
    }
}
