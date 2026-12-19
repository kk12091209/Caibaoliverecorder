using System.Linq;
using System.Text;
using System.Threading;
using System.Threading.Tasks;
using Xunit;

namespace BililiveRecorder.Core.UnitTests.Danmaku
{
    public partial class DanmakuConnectionTests
    {
        [Theory]
        [InlineData(3)]
        [InlineData(20)]
        public async Task TruncatedPacketCannotConsumeChatOnTheNextConnectionAsync(int prefix)
        {
            using var f = new Fixture();
            var first = new Transport();
            var next = new Transport();
            f.Transports.Enqueue(first);
            f.Transports.Enqueue(next);
            var count = 0;
            f.Client.DanmakuReceived += (_, _) => Interlocked.Increment(ref count);
            var packet = Frame(5, Encoding.UTF8.GetBytes(Comment));

            await f.Connect();
            await first.Bytes(packet.Concat(packet.Take(prefix)).ToArray());
            await Until(() => Volatile.Read(ref count) == 1);
            await first.Input.Writer.CompleteAsync();
            await Until(() => !f.Client.Connected && f.States.Count == 2);

            await f.Connect();
            await next.Bytes(packet.Take(prefix).ToArray());
            await next.Bytes(packet.Skip(prefix).Concat(packet).ToArray());
            await Until(() => Volatile.Read(ref count) == 3);
            await f.Client.DisconnectAsync();
            await Until(() => f.States.Count == 4);
            Assert.Equal(new[] { true, false, true, false }, f.States.ToArray());
            Assert.Equal(3, Volatile.Read(ref count));
            Assert.Equal(2, f.Api.Requests);
        }
    }
}
