using System;
using System.IO;
using System.Linq;
using System.Reflection;
using System.Threading;
using System.Xml;
using System.Xml.Linq;
using BililiveRecorder.Core.Api.Danmaku;
using BililiveRecorder.Core.Config.V3;
using BililiveRecorder.Core.Scripting;
using Newtonsoft.Json.Linq;
using Serilog;
using System.Threading.Tasks;
using BililiveRecorder.Core.Danmaku;
using Xunit;

namespace BililiveRecorder.Core.UnitTests.Danmaku
{
    [Collection("Danmaku budget")]
    public class DanmakuBurstTests
    {
        [Fact]
        public async Task AReceiptInTheSameSecondRestartsAnInterruptedWriterAsync()
        {
            var config = new GlobalConfig();
            var room = new RoomConfig { RoomId = 42, RecordDanmakuRaw = false };
            room.SetParent(config);
            using var logger = new LoggerConfiguration().CreateLogger();
            var calls = 0;
            var drained = new TaskCompletionSource<bool>(TaskCreationOptions.RunContinuationsAsynchronously);
            double Clock()
            {
                var count = Interlocked.Increment(ref calls);
                if (count == 2) throw new InvalidOperationException("single injected clock failure");
                if (count >= 5) drained.TrySetResult(true);
                return count <= 3 ? 0.25 : 2.0;
            }
            using var output = new StringWriter();
            using var writer = new BasicDanmakuWriter(logger, new UserScriptRunner(config), Clock);
            var xml = XmlWriter.Create(output, new XmlWriterSettings { Async = true, CloseOutput = false });
            await xml.WriteStartElementAsync(null, "i", null);
            const BindingFlags flags = BindingFlags.Instance | BindingFlags.NonPublic;
            typeof(BasicDanmakuWriter).GetField("xmlWriter", flags)!.SetValue(writer, xml);
            typeof(BasicDanmakuWriter).GetField("config", flags)!.SetValue(writer, room);
            var info = new JArray(new JArray(0, 1, 25, 16777215, 1800000001000L, 0, 0, "", 0, 1), "chat");
            info.Add(new JArray(123, "viewer", 0, 0));
            while (info.Count < 7) info.Add(new JArray());
            info.Add(0);
            var comment = new DanmakuModel(new JObject { ["cmd"] = "DANMU_MSG", ["info"] = info }.ToString());
            await writer.WriteAsync(comment);
            var pump = (Task)typeof(BasicDanmakuWriter).GetField("pump", flags)!.GetValue(writer)!;
            Assert.Same(pump, await Task.WhenAny(pump, Task.Delay(5000)));
            await writer.WriteAsync(comment);
            Assert.Same(drained.Task, await Task.WhenAny(drained.Task, Task.Delay(5000)));
            writer.Disable();
            Assert.Equal(2, XDocument.Parse(output.ToString()).Root!.Elements("d").Count());
            Assert.Equal(0, DanmakuBufferBudget.Bytes);
        }

        [Theory]
        [InlineData(false, 50)]
        [InlineData(true, 100)]
        public void FiveSecondsOfChatArrivingTogetherRetainsDensity(bool enabled, int expected)
        {
            var buffer = new BoundedDanmakuBuffer<int>();
            var generation = buffer.Begin();
            buffer.SetBurstMode(enabled);
            for (var i = 0; i < 100; i++) buffer.Add(i, 128, 5, generation, true);
            using (var current = buffer.Take(5, false)) Assert.Empty(current.Items);
            using (var batch = buffer.Take(6, false))
            {
                Assert.Equal(expected, batch.Items.Distinct().Count());
                Assert.Equal(100, Assert.Single(batch.Density).Count);
                Assert.Equal(expected, batch.Density[0].Kept);
                if (enabled) Assert.Equal(Enumerable.Range(0, 100), batch.Items);
            }
            Assert.Equal(0, DanmakuBufferBudget.Bytes);
        }

        [Fact]
        public void SustainedFloodConsumesOnlyRefilledCreditsAndIdleRefillIsCapped()
        {
            var buffer = new BoundedDanmakuBuffer<int>();
            var generation = buffer.Begin();
            buffer.SetBurstMode(true);
            void CheckWindow(long second, int expected)
            {
                for (var i = 0; i < 1000; i++) buffer.Add(i, 128, second, generation, true);
                using var batch = buffer.Take(second + 1, false);
                Assert.Equal(expected, batch.Items.Count);
                Assert.Equal(expected, batch.Items.Distinct().Count());
                Assert.Equal(1000, Assert.Single(batch.Density).Count);
                Assert.Equal(expected, batch.Density[0].Kept);
            }
            CheckWindow(0, 200);
            for (var second = 1; second <= 60; second++) CheckWindow(second, 50);
            CheckWindow(63, 150);
            CheckWindow(long.MaxValue - 1, 200);
            Assert.Equal(0, DanmakuBufferBudget.Bytes);
        }

        [Fact]
        public void DrainedAndRetiredSecondsCannotReuseTheCachedWindow()
        {
            var buffer = new BoundedDanmakuBuffer<int>();
            var generation = buffer.Begin();
            Assert.Null(buffer.FirstSecond);
            Assert.True(buffer.Add(1, 512, 3, generation, true, out var opened));
            Assert.True(opened);
            Assert.True(buffer.Add(2, 512, 3, generation, true, out opened));
            Assert.False(opened);
            Assert.True(buffer.Add(3, 512, 1, generation, true));
            Assert.Equal(1L, buffer.FirstSecond);
            using (var batch = buffer.Take(3, false)) Assert.Equal(new[] { 3 }, batch.Items);
            Assert.Equal(3L, buffer.FirstSecond);
            Assert.True(buffer.Add(4, 512, 1, generation, true, out opened));
            Assert.True(opened);
            using (var batch = buffer.Take(4, false)) Assert.Equal(new[] { 4, 1, 2 }, batch.Items);
            Assert.True(buffer.Add(5, 512, 1, generation, true));
            generation = buffer.Begin();
            Assert.Null(buffer.FirstSecond);
            Assert.True(buffer.Add(6, 512, 1, generation, true, out opened));
            Assert.True(opened);
            using (var batch = buffer.Take(2, false)) Assert.Equal(new[] { 6 }, batch.Items);
            Assert.Equal(0, DanmakuBufferBudget.Bytes);
        }

        [Fact]
        public void ConcurrentRoomsShareOneCapIncludingInFlightBatchesAndEmptyDensityWindows()
        {
            var queues = Enumerable.Range(0, 12).Select(_ => new BoundedDanmakuBuffer<int>()).ToArray();
            var generations = queues.Select(q => q.Begin()).ToArray();
            try
            {
                Parallel.For(0, queues.Length, i =>
                {
                    for (var j = 0; j < 512; j++)
                        queues[i].Add(j, 16384, j / 50, generations[i], true);
                });
                Assert.Equal(32 * 1024 * 1024, DanmakuBufferBudget.Bytes);
                Assert.False(queues[0].Add(513, 1, 20, generations[0], true, out var opened));
                Assert.True(opened);
                var batches = queues.Select(q => q.Take(21, true)).ToArray();
                try
                {
                    Assert.Equal(32 * 1024 * 1024, DanmakuBufferBudget.Bytes);
                    Assert.Equal(2048, batches.Sum(batch => batch.Items.Count));
                    var missed = Assert.Single(batches[0].Density.Where(p => p.Second == 20));
                    Assert.Equal(1, missed.Count);
                    Assert.Equal(0, missed.Kept);
                    Assert.False(queues[queues.Length - 1].Add(0, 1, 22, generations[queues.Length - 1], true));
                }
                finally { Parallel.ForEach(batches, b => { b.Dispose(); b.Dispose(); }); }
                Assert.All(batches, b => Assert.Empty(b.Density));
            }
            finally { foreach (var queue in queues) queue.Clear(); }
            Assert.Equal(0, DanmakuBufferBudget.Bytes);
        }

        [Fact]
        public void FullWindowsDrainSeparatelyAndInFlightBytesStayCharged()
        {
            var buffer = new BoundedDanmakuBuffer<int>();
            var generation = buffer.Begin();
            buffer.SetBurstMode(true);
            const int size = 16 * 1024;
            for (var i = 0; i < 400; i++) Assert.True(buffer.Add(i, size, i / 200 * 4, generation, true));
            using (var first = buffer.Take(8, false))
            {
                Assert.Equal(200, first.Items.Count);
                Assert.Equal(0, Assert.Single(first.Density).Second);
                using var second = buffer.Take(8, false);
                Assert.Equal(200, second.Items.Count);
                Assert.Equal(4, Assert.Single(second.Density).Second);
                for (var i = 0; i < 112; i++) Assert.True(buffer.Add(i, size, 8, generation, true));
                Assert.False(buffer.Add(112, size, 8, generation, true));
                Assert.Equal(8 * 1024 * 1024, DanmakuBufferBudget.Bytes);
            }
            buffer.End();
            using (var tail = buffer.Take(8, true))
            {
                Assert.Equal(112, tail.Items.Count);
                Assert.Equal(113, Assert.Single(tail.Density).Count);
            }
            Assert.Equal(0, DanmakuBufferBudget.Bytes);
        }
    }
}
