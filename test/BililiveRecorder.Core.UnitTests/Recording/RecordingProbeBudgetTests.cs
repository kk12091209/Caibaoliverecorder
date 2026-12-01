using System;
using System.Diagnostics;
using System.Linq;
using System.Threading.Tasks;
using BililiveRecorder.Core.Recording;
using Xunit;

namespace BililiveRecorder.Core.UnitTests.Recording
{
    public class RecordingProbeBudgetTests
    {
        [Fact]
        public void MultipleRoomsReserveCapacityForFirstBackup()
        {
            var budget = new RecordingProbeBudget();
            var slots = new IDisposable?[64];
            Parallel.For(0, slots.Length, i => slots[i] = budget.TryAcquire(speculative: true));
            Assert.Equal(2, slots.Count(slot => slot != null));
            var firstBackups = Enumerable.Range(0, 6).Select(_ => budget.TryAcquire(false)).ToArray();
            Assert.All(firstBackups, slot => Assert.NotNull(slot));
            Assert.Null(budget.TryAcquire(false));
            foreach (var slot in slots.Concat(firstBackups))
            {
                slot?.Dispose();
                slot?.Dispose();
            }
            var next = Enumerable.Range(0, 8).Select(_ => budget.TryAcquire(false)).ToArray();
            Assert.All(next, slot => Assert.NotNull(slot));
            Assert.Null(budget.TryAcquire(false));
            foreach (var slot in next) slot!.Dispose();
        }

        [Fact]
        public void RecoveryRetryIsBoundedSpreadAcrossRoomsAndResetsAfterWriting()
        {
            var a = Guid.NewGuid();
            var b = Guid.NewGuid();
            var first = Enumerable.Range(1, 64).Select(roomId =>
            {
                var recovery = new RecordingRouteRecovery();
                Assert.Equal(6000u, recovery.NextRetryDelay(6000, roomId));
                recovery.Written("a", a);
                recovery.Failed("a", a);
                static long Ticks(long milliseconds) => milliseconds * Stopwatch.Frequency / 1000;
                var early = recovery.NextRetryDelay(6000, roomId, 0);
                Assert.InRange(early, 2000u, 2500u);
                Assert.InRange(early + recovery.NextRetryDelay(6000, roomId, Ticks(early)), 6000u, 6001u);
                var secondEarly = recovery.NextRetryDelay(6000, roomId, Ticks(6000));
                Assert.InRange(secondEarly, 3000u, 3500u);
                Assert.InRange(secondEarly + recovery.NextRetryDelay(6000, roomId, Ticks(6000 + secondEarly)), 6000u, 6001u);
                recovery.Written("b", b);
                recovery.Failed("b", b);
                Assert.Equal(early, recovery.NextRetryDelay(6000, roomId, 0));
                recovery.Reset();
                Assert.Equal(6000u, recovery.NextRetryDelay(6000, roomId));
                return early;
            }).ToArray();
            Assert.True(first.Distinct().Count() > 32);
        }
    }
}
