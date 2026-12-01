using System;
using System.IO;
using System.Linq;
using System.Net;
using System.Net.Sockets;
using System.Reflection;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using BililiveRecorder.Core.Api;
using BililiveRecorder.Core.Api.Http;
using BililiveRecorder.Core.Api.Model;
using BililiveRecorder.Core.Config.V3;
using Xunit;

namespace BililiveRecorder.Core.UnitTests.Api
{
    public class StreamApiCancellationTests
    {
        [Fact]
        public async Task CancellingQueuedAndActiveRequestsFreesBulkheadSlotsWithoutRetryingAsync()
        {
            var policies = new PollyPolicy();
            using var cache = policies.memoryCache;
            const int nextRoom = 7;
            var underlying = new HeldStreamApi(nextRoom);
            using var api = new PolicyWrappedApiClient<HeldStreamApi>(underlying, policies);
            using var activeLifetime = new CancellationTokenSource();
            using var queuedLifetime = new CancellationTokenSource();

            var active = api.GetStreamUrlAsync(1, 250, activeLifetime.Token);
            var others = Enumerable.Range(2, 4).Select(room => api.GetStreamUrlAsync(room, 250)).ToArray();
            var queued = api.GetStreamUrlAsync(6, 250, queuedLifetime.Token);
            var next = api.GetStreamUrlAsync(nextRoom, 250);
            try
            {
                Assert.Equal(5, underlying.Requests);
                queuedLifetime.Cancel();
                await AssertCancelsAsync(queued);
                Assert.Equal(5, underlying.Requests);

                activeLifetime.Cancel();
                await AssertCancelsAsync(active);
                Assert.Same(underlying.NextEntered, await Task.WhenAny(underlying.NextEntered, Task.Delay(TimeSpan.FromSeconds(3))));
                Assert.Equal(6, underlying.Requests);
            }
            finally
            {
                underlying.Release();
            }

            await Task.WhenAll(others.Append(next));
        }

        [Fact]
        public void AlreadyCancelledHttpRequestStopsBeforeSigning()
        {
            using var api = new HttpApiClient(new GlobalConfig());
            Assert.Throws<OperationCanceledException>(() =>
            {
                _ = api.GetStreamUrlAsync(1, 250, new CancellationToken(canceled: true));
            });
        }

        [Fact]
        public async Task CancellationInterruptsAnIncompleteHttpResponseAsync()
        {
            var server = new TcpListener(IPAddress.Loopback, 0);
            server.Start();
            try
            {
                var port = ((IPEndPoint)server.LocalEndpoint).Port;
                using var api = new HttpApiClient(new GlobalConfig { LiveApiHost = $"http://127.0.0.1:{port}", TimingApiTimeout = 30000 });
                // Seed an offline signing key so the test cannot request one from Bilibili.
                var signing = (Wbi)typeof(HttpApiClient).GetField("wbi", BindingFlags.Instance | BindingFlags.NonPublic)!.GetValue(api)!;
                signing.UpdateKey(new string('a', 32), new string('b', 32));
                using var requestLifetime = new CancellationTokenSource();
                using var testDeadline = new CancellationTokenSource(TimeSpan.FromSeconds(5));
                using var serverDeadline = testDeadline.Token.Register(server.Stop);
                var request = api.GetStreamUrlAsync(1, 250, requestLifetime.Token);
                using var connection = await server.AcceptTcpClientAsync();
                using var closeConnection = testDeadline.Token.Register(connection.Dispose);
                using var stream = connection.GetStream();
                using var reader = new StreamReader(stream);
                Assert.StartsWith("GET /xlive/web-room/v2/index/getRoomPlayInfo?", await reader.ReadLineAsync());
                while (!string.IsNullOrEmpty(await reader.ReadLineAsync())) { }

                var partial = Encoding.ASCII.GetBytes("HTTP/1.1 200 OK\r\nContent-Length: 1024\r\n\r\n{");
                await stream.WriteAsync(partial, 0, partial.Length, testDeadline.Token);
                Assert.False(request.IsCompleted);
                requestLifetime.Cancel();
                await AssertCancelsAsync(request);
            }
            finally
            {
                server.Stop();
            }
        }

        private static async Task AssertCancelsAsync(Task request)
        {
            Assert.Same(request, await Task.WhenAny(request, Task.Delay(TimeSpan.FromSeconds(3))));
            await Assert.ThrowsAnyAsync<OperationCanceledException>(() => request);
        }

        private sealed class HeldStreamApi : IApiClient, IDanmakuServerApiClient
        {
            private readonly TaskCompletionSource<bool> release = new(TaskCreationOptions.RunContinuationsAsynchronously);
            private readonly TaskCompletionSource<bool> nextEntered = new(TaskCreationOptions.RunContinuationsAsynchronously);
            private readonly int nextRoom;
            private int requests;

            public HeldStreamApi(int nextRoom) => this.nextRoom = nextRoom;
            public int Requests => Volatile.Read(ref this.requests);
            public Task NextEntered => this.nextEntered.Task;

            public async Task<BilibiliApiResponse<RoomPlayInfo>> GetStreamUrlAsync(int roomid, int qn, CancellationToken cancellationToken = default)
            {
                Interlocked.Increment(ref this.requests);
                if (roomid == this.nextRoom) this.nextEntered.TrySetResult(true);
                var cancelled = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
                using var registration = cancellationToken.Register(() => cancelled.TrySetResult(true));
                await Task.WhenAny(this.release.Task, cancelled.Task).ConfigureAwait(false);
                cancellationToken.ThrowIfCancellationRequested();
                return new BilibiliApiResponse<RoomPlayInfo> { Code = 0 };
            }

            public void Release() => this.release.TrySetResult(true);
            public void Dispose() => this.Release();
            public Task<BilibiliApiResponse<RoomInfo>> GetRoomInfoAsync(int roomid) => throw new NotSupportedException();
            public Task<BilibiliApiResponse<DanmuInfo>> GetDanmakuServerAsync(int roomid) => throw new NotSupportedException();
            public long GetUid() => 0;
            public string? GetBuvid3() => null;
        }
    }
}
