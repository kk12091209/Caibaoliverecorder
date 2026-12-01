using System;
using BililiveRecorder.Core.Recording;
using Xunit;

namespace BililiveRecorder.Core.UnitTests.Recording
{
    public class StreamRouteHealthTests
    {
        [Fact]
        public void ServerDeadlineBelongsToOneRoomAndRouteAndSurvivesSoftHealthUpdates()
        {
            var health = new StreamRouteHealth();
            var now = DateTimeOffset.UtcNow;
            var until = now.AddSeconds(30);
            const string route = "http_stream/flv:example.test:81";
            health.Defer(71, route, now, until);
            health.Failed(71, route, now, shortRun: true);
            health.Sustained(71, route);
            for (var i = 0; i < 520; i++)
                health.Defer(71, "http_stream/flv:alternative" + i, now, until.AddSeconds(1));
            health.Defer(71, route, now, now.AddSeconds(3));
            health.Defer(71, route, now, now.AddSeconds(-1));

            Assert.Equal(until, health.RetryAfter(71, route, now));
            Assert.Null(health.RetryAfter(72, route, now));
            Assert.Null(health.RetryAfter(71, "http_hls/ts:example.test:81", now));
            Assert.Null(health.RetryAfter(71, "http_stream/flv:example.test:82", now));
            var extended = until.AddSeconds(5);
            health.Defer(71, route, now, extended);
            Assert.Equal(extended, health.RetryAfter(71, route, until));
            Assert.Null(health.RetryAfter(71, route, extended));
        }

        [Fact]
        public void RepeatedBriefRecordingsLosePriorityEvenIfAllRoutesAreCoolingAndSustainedOutputRestoresIt()
        {
            var health = new StreamRouteHealth();
            var now = DateTimeOffset.UtcNow;
            var hosts = new[] { "short.example", "other.mcdn.example" };
            health.Failed(1, hosts[0], now, shortRun: true);
            health.Failed(1, hosts[0], now.AddSeconds(2), shortRun: true);
            health.Failed(1, hosts[1], now.AddSeconds(3));
            Assert.Equal(hosts[1], health.Select(1, hosts, now.AddSeconds(4)));
            Assert.Equal(hosts[0], health.Select(2, hosts, now.AddSeconds(4)));
            Assert.True(health.IsCoolingDown(1, hosts[0], now.AddMinutes(3)));
            Assert.Equal(hosts[0], health.Select(1, new[] { hosts[0] }, now.AddSeconds(5)));
            health.Sustained(1, hosts[0]);
            Assert.Equal(hosts[0], health.Select(1, hosts, now.AddSeconds(6)));
        }

        [Fact]
        public void PreferHealthyRoutesThenRecoverExpiredFailuresWithoutCrossRoomPenalty()
        {
            var health = new StreamRouteHealth(); var now = DateTimeOffset.UtcNow;
            var hosts = new[] { "https://first.example/", "https://second.example/", "https://fallback.mcdn.example/" };
            Assert.Equal(hosts[0], health.Select(1, hosts, now));
            health.Failed(1, hosts[0], now);
            Assert.Equal(hosts[1], health.Select(1, hosts, now));
            Assert.Equal(hosts[0], health.Select(2, hosts, now));
            health.Failed(1, hosts[1], now.AddSeconds(1));
            Assert.Equal(hosts[2], health.Select(1, hosts, now.AddSeconds(2)));
            health.Failed(1, hosts[2], now.AddSeconds(3));
            Assert.Equal(hosts[0], health.Select(1, hosts, now.AddSeconds(4)));
            Assert.Equal(hosts[0], health.Select(1, hosts, now.AddMinutes(3)));
        }
    }
}
