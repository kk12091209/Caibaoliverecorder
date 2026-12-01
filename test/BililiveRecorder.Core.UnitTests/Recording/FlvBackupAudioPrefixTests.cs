using System;
using System.IO;
using System.IO.Pipelines;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using BililiveRecorder.Core.Api;
using BililiveRecorder.Core.Recording;
using Xunit;

namespace BililiveRecorder.Core.UnitTests.Recording
{
    public class FlvBackupAudioPrefixTests
    {
        [Theory]
        [InlineData(false)]
        [InlineData(true)]
        public async Task PendingObservationReplaysEveryByteOnFormalReadAsync(bool synchronousRead)
        {
            var pipe = new Pipe();
            using var input = pipe.Reader.AsStream();
            using var deadline = new CancellationTokenSource(5000);
            var initial = VideoPrefix().Concat(AudioPacket()).ToArray();
            await pipe.Writer.WriteAsync(initial, deadline.Token);
            using var prefix = await FlvBackupPrefix.ReadAsync(input, deadline.Token, true, _ => FlvBackupFit.Unconfirmed);
            Assert.False(prefix.HasContinuedMedia);
            var next = AdvancingPackets();
            await pipe.Writer.WriteAsync(next, deadline.Token);
            await pipe.Writer.CompleteAsync();
            using var output = new MemoryStream();
            if (synchronousRead) prefix.CopyTo(output);
            else await prefix.CopyToAsync(output);
            Assert.Equal(initial.Concat(next), output.ToArray());
        }

        [Fact]
        public async Task MetadataAndASingleAdvancingTrackDoNotProveAContinuingAudioVideoBackupAsync()
        {
            var pipe = new Pipe();
            using var deadline = new CancellationTokenSource(5000);
            using var input = pipe.Reader.AsStream();
            await pipe.Writer.WriteAsync(VideoPrefix(includeSecondKeyframe: false).Concat(AudioPacket()).ToArray(), deadline.Token);
            var pending = FlvBackupPrefix.ReadAsync(input, deadline.Token, true, _ => FlvBackupFit.Unconfirmed);
            await Task.Delay(110, deadline.Token);
            using var next = new MemoryStream();
            WriteSecondKeyframe(next, 2150);
            WriteTag(next, 18, 2300, 2, 0, 1);
            WriteTag(next, 9, 2300, 0x27, 1, 0, 0, 0, 6);
            await pipe.Writer.WriteAsync(next.ToArray(), deadline.Token);
            await pipe.Writer.CompleteAsync();
            using var prefix = await pending;
            Assert.False(prefix.HasContinuedMedia);
            Assert.Equal(2300L, prefix.Timeline.LastVideo);
            Assert.Equal(2100L, prefix.Timeline.LastAudio);
        }

        [Fact]
        public async Task BothReadyRoutesPreferTheOneThatCoversTheWrittenTailAsync()
        {
            using var deadline = new CancellationTokenSource(5000);
            var b = new BilibiliRecordingSource("http://b.example/live.flv", "b.example", false,
                new StreamCodecQn { Codec = StreamCodec.AVC, Qn = 10000 }, 10000);
            var c = b with { Route = "c.example", Url = "http://c.example/live.flv" };
            async Task<FlvBackupPrefix> LivePrefixAsync()
            {
                var pipe = new Pipe();
                // Establish both media clocks first. Deliver the second keyframe with the
                // advancing packets so a slow test scheduler cannot expire the lookahead first.
                await pipe.Writer.WriteAsync(VideoPrefix(includeSecondKeyframe: false).Concat(AudioPacket()).ToArray(), deadline.Token);
                var reading = FlvBackupPrefix.ReadAsync(pipe.Reader.AsStream(), deadline.Token, true, _ => FlvBackupFit.Unconfirmed);
                await Task.Delay(110, deadline.Token);
                await pipe.Writer.WriteAsync(AdvancingPackets(includeSecondKeyframe: true), deadline.Token);
                await pipe.Writer.CompleteAsync();
                return await reading;
            }
            var prefixes = await Task.WhenAll(LivePrefixAsync(), LivePrefixAsync());
            using var bInput = prefixes[0];
            using var cInput = prefixes[1];
            Assert.True(bInput.HasContinuedMedia && cInput.HasContinuedMedia);
            var bReady = new TaskCompletionSource<PreparedFlvBackup?>(TaskCreationOptions.RunContinuationsAsynchronously);
            Task<PreparedFlvBackup?> OpenAsync(BilibiliRecordingSource route, bool concurrent, CancellationToken token)
            {
                if (route == b) return bReady.Task;
                Assert.True(concurrent);
                bReady.SetResult(new(b, bInput));
                return Task.FromResult<PreparedFlvBackup?>(new(c, cInput));
            }
            var chosen = await FlvBackupRace.PrepareAsync(new[] { b, c }, OpenAsync, deadline.Token,
                (route, _) => route == c ? FlvBackupFit.CoversWrittenTail : FlvBackupFit.Unconfirmed);
            Assert.Same(cInput, chosen!.Input);
        }

        [Fact]
        public async Task PreparedSocketHoldsItsBudgetUntilClaimOrDisposalAsync()
        {
            var budget = new RecordingProbeBudget();
            var reserved = Enumerable.Range(0, 7).Select(_ => budget.TryAcquire(false)!).ToArray();
            try
            {
                foreach (var claim in new[] { false, true })
                {
                    using var input = await FlvBackupPrefix.ReadAsync(new MemoryStream(VideoPrefix()), CancellationToken.None);
                    input.HoldBudget(budget.TryAcquire(false)!);
                    Assert.Null(budget.TryAcquire(false));
                    if (claim)
                    {
                        var source = new BilibiliRecordingSource("http://b.example/live.flv", "b.example", false,
                            new StreamCodecQn { Codec = StreamCodec.AVC, Qn = 10000 }, 10000);
                        using var probe = new BilibiliBackupProbe(_ => Task.FromResult<PreparedFlvBackup?>(new(source, input)));
                        Assert.Same(input, (await probe.ClaimAsync(CancellationToken.None))!.Input);
                        Assert.True(input.CanRead);
                    }
                    else input.Dispose();
                    using var available = budget.TryAcquire(false);
                    Assert.NotNull(available);
                    Assert.Null(budget.TryAcquire(false));
                }
            }
            finally { foreach (var lease in reserved) lease.Dispose(); }
        }

        [Fact]
        public async Task AProvenOldBurstAllowsTheOtherRouteToCompeteAndSurvivesIfTheOtherRouteFailsAsync()
        {
            var b = new BilibiliRecordingSource("http://b.example/live.flv", "b.example", false,
                new StreamCodecQn { Codec = StreamCodec.AVC, Qn = 10000 }, 10000);
            var c = b with { Route = "c.example", Url = "http://c.example/live.flv" };
            var bytes = VideoPrefix().Concat(AudioPacket()).ToArray();
            using var deadline = new CancellationTokenSource(5000);
            using var input = await FlvBackupPrefix.ReadAsync(new MemoryStream(bytes), deadline.Token, true, _ => FlvBackupFit.Stale);
            Assert.False(input.HasContinuedMedia);
            var cTried = false;
            Task<PreparedFlvBackup?> OpenAsync(BilibiliRecordingSource route, bool concurrent, CancellationToken token)
            {
                if (route == b) return Task.FromResult<PreparedFlvBackup?>(new(b, input));
                cTried = true;
                Assert.True(concurrent);
                return Task.FromResult<PreparedFlvBackup?>(null);
            }
            var chosen = await FlvBackupRace.PrepareAsync(new[] { b, c }, OpenAsync, deadline.Token, (_, _) => FlvBackupFit.Stale);
            Assert.True(cTried);
            Assert.Same(input, chosen!.Input);
            using var copy = new MemoryStream();
            await chosen.Input.CopyToAsync(copy);
            Assert.Equal(bytes, copy.ToArray());
        }

        private static byte[] AdvancingPackets(bool includeSecondKeyframe = false)
        {
            using var stream = new MemoryStream();
            if (includeSecondKeyframe) WriteSecondKeyframe(stream, 2150);
            WriteTag(stream, 9, 2200, 0x27, 1, 0, 0, 0, 5);
            WriteTag(stream, 8, 2200, 0xaf, 1, 6);
            return stream.ToArray();
        }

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

        private static byte[] VideoPrefix(bool includeSecondKeyframe = true)
        {
            using var stream = new MemoryStream();
            var header = new byte[] { 70, 76, 86, 1, 5, 0, 0, 0, 9, 0, 0, 0, 0 };
            stream.Write(header, 0, header.Length);
            WriteTag(stream, 9, 0, 0x17, 0, 0, 0, 0, 1);
            WriteTag(stream, 8, 0, 0xaf, 0, 0x12, 0x10); // AAC configuration only
            WriteTag(stream, 9, 1000, 0x17, 1, 0, 0, 0, 2);
            if (includeSecondKeyframe) WriteSecondKeyframe(stream, 2000);
            return stream.ToArray();
        }

        private static void WriteSecondKeyframe(Stream stream, int timestamp) =>
            WriteTag(stream, 9, timestamp, 0x17, 1, 0, 0, 0, 3);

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
