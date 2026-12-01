using System;
using BililiveRecorder.Core.Api;
using BililiveRecorder.Core.Recording;
using Xunit;
using static BililiveRecorder.Core.Api.Model.RoomPlayInfo;

namespace BililiveRecorder.Core.UnitTests.Recording
{
    public class BilibiliRecordingSourceTests
    {
        private static readonly StreamCodecQn[] Allowed = { new() { Codec = StreamCodec.AVC, Qn = 10000 }, new() { Codec = StreamCodec.AVC, Qn = 250 } };
        private static StreamItem Stream(string protocol, string format, string codec, string? host = "https://video.example", int[]? accept = null, int current = 250) =>
            new()
            {
                ProtocolName = protocol, Formats = new[] { new FormatItem { FormatName = format, Codecs = new[] { new CodecItem
                {
                    CodecName = codec, CurrentQn = current, AcceptQn = accept ?? new[] {10000, 250},
                    BaseUrl = "/live", UrlInfos = host == null ? Array.Empty<UrlInfoItem>() : new[] {new UrlInfoItem {Host = host, Extra = "?signed=example"}}
                }}}}
            };

        [Theory]
        [InlineData("ts")]
        [InlineData("fmp4")]
        public void SupportsAdvertisedAvcHlsWhenFlvHasNoRecordingRoute(string format)
        {
            var streams = new[] { Stream("http_stream", "flv", "avc", null), Stream("http_hls", format, "avc") };
            var source = BilibiliRecordingSource.Select(streams, Allowed, true, new StreamRouteHealth(), 721, DateTimeOffset.UtcNow);
            Assert.True(source!.IsHls);
            Assert.Equal(10000, source.Requested.Qn);
            Assert.Equal(250, source.CurrentQn);
            Assert.Equal("https://video.example/live?signed=example", source.Url);
            Assert.Null(BilibiliRecordingSource.Select(streams, Allowed, false, new StreamRouteHealth(), 721, DateTimeOffset.UtcNow));
        }

        [Theory]
        [InlineData(false)]
        [InlineData(true)]
        public void HardDeadlinesExcludeOnlyMatchingOriginsAndReportTheEarliestWhenAllAreUnavailable(bool recovering)
        {
            var streams = new[] { Stream("http_stream", "flv", "avc", "https://b.example"),
                Stream("http_stream", "flv", "avc", "https://c.example") };
            var now = DateTimeOffset.UtcNow;
            var health = new StreamRouteHealth();
            const int room = 71;
            var routes = BilibiliRecordingSource.Plan(streams, Allowed, false, health, room, now);
            var earlier = now.AddSeconds(2);
            var later = now.AddSeconds(30);

            health.Defer(room, routes[0].Route, now, later);
            health.Failed(room, routes[1].Route, now);
            Assert.Equal(new[] { routes[1] }, BilibiliRecordingSource.Plan(streams, Allowed, false, health,
                room, now, recovering, out var wait));
            Assert.Null(wait);
            Assert.Equal(routes, BilibiliRecordingSource.Plan(streams, Allowed, false, health, room + 1, now));

            health.Defer(room, routes[1].Route, now, earlier);
            Assert.Empty(BilibiliRecordingSource.Plan(streams, Allowed, false, health, room, now, recovering, out wait));
            Assert.Equal(earlier, wait);
            Assert.Equal(new[] { routes[1] }, BilibiliRecordingSource.Plan(streams, Allowed, false, health,
                room, earlier, recovering, out wait));
            Assert.Null(wait);
            Assert.Empty(BilibiliRecordingSource.Plan(Array.Empty<StreamItem>(), Allowed, false, health,
                room, now, recovering, out wait));
            Assert.Null(wait);
        }

        [Fact]
        public void PrefersFlvAndFallsBackWhenItsRouteFailsWithoutPenalizingTheOtherRoom()
        {
            var streams = new[] { Stream("http_hls", "fmp4", "avc"), Stream("http_stream", "flv", "avc") };
            var now = DateTimeOffset.UtcNow;
            var health = new StreamRouteHealth();
            var flv = BilibiliRecordingSource.Select(streams, Allowed, true, health, 721, now)!;
            Assert.False(flv.IsHls);
            health.Failed(721, flv.Route, now);
            Assert.True(BilibiliRecordingSource.Select(streams, Allowed, true, health, 721, now)!.IsHls);
            Assert.False(BilibiliRecordingSource.Select(streams, Allowed, true, health, 5017134, now)!.IsHls);
            Assert.False(BilibiliRecordingSource.Select(streams, Allowed, true, health, 721, now.AddMinutes(3))!.IsHls);
        }


        [Fact]
        public void RecoveryRanksHealthyRoutesFirstAndRetriesCooledRoutesInTheSameRound()
        {
            const int roomId = 721;
            var streams = new[] { Stream("http_stream", "flv", "avc", "https://first.example"),
                Stream("http_stream", "flv", "avc", "https://second.example") };
            var health = new StreamRouteHealth();
            var now = DateTimeOffset.UtcNow;
            var urls = BilibiliRecordingSource.Plan(streams, Allowed, false, health, roomId, now);
            health.Failed(roomId, urls[0].Route, now);
            Assert.Equal(new[] { urls[1], urls[0] }, BilibiliRecordingSource.Plan(streams, Allowed, false, health, roomId, now, true));
            health.Failed(roomId, urls[1].Route, now.AddSeconds(1));
            Assert.Equal(urls, BilibiliRecordingSource.Plan(streams, Allowed, false, health, roomId, now.AddSeconds(2), true));
        }

        [Theory]
        [InlineData("http_stream", "flv")]
        [InlineData("http_hls", "fmp4")]
        public void RepeatedShortRouteCannotWinAllCoolingJustByBeingInAnEarlierApiItem(string protocol, string format)
        {
            var streams = new[] { Stream(protocol, format, "avc", "https://short.example"), Stream(protocol, format, "avc", "https://other.example") };
            var health = new StreamRouteHealth();
            var now = DateTimeOffset.UtcNow;
            var routes = BilibiliRecordingSource.Plan(streams, Allowed, true, health, 71, now);
            health.Failed(71, routes[0].Route, now, true);
            health.Failed(71, routes[0].Route, now.AddSeconds(1), true);
            health.Failed(71, routes[1].Route, now.AddSeconds(2));
            Assert.Equal(new[] { routes[1], routes[0] }, BilibiliRecordingSource.Plan(streams, Allowed, true, health, 71, now.AddSeconds(3), true));
        }

        [Theory]
        [InlineData("http_stream", "flv")]
        [InlineData("http_hls", "fmp4")]
        public void UnlistedCurrentAvcQualityRequiresExplicitFallback(string protocol, string format)
        {
            var health = new StreamRouteHealth();
            var now = DateTimeOffset.UtcNow;
            var streams = new[] { Stream(protocol, format, "avc", accept: new[] {888}, current: 888) };
            Assert.Null(BilibiliRecordingSource.Select(streams, Allowed, true, health, 721, now));
            var flexible = RecordTaskBase.ParseAllowedQn("avc10000,avc250,avc*");
            var chosen = BilibiliRecordingSource.Select(streams, flexible, true, health, 721, now)!;
            Assert.Equal(888, chosen.CurrentQn);
            Assert.Equal(chosen.CurrentQn, chosen.Requested.Qn);
            Assert.Null(BilibiliRecordingSource.Select(new[] { Stream(protocol, format, "av1") }, flexible, true, health, 721, now));
            Assert.Null(BilibiliRecordingSource.Select(new[] { Stream(protocol, format, "avc", accept: Array.Empty<int>(), current: 0) },
                flexible, true, health, 721, now));
        }

        [Fact]
        public void RequestedHlsQualityPrecedesUnlistedFlvQuality()
        {
            var streams = new[] { Stream("http_stream", "flv", "avc", accept: new[] {888}, current: 888), Stream("http_hls", "ts", "avc") };
            var selected = BilibiliRecordingSource.Select(streams, RecordTaskBase.ParseAllowedQn("avc250,avc*"), true,
                new StreamRouteHealth(), 721, DateTimeOffset.UtcNow)!;
            Assert.True(selected.IsHls);
            Assert.Equal(250, selected.Requested.Qn);
            Assert.Empty(RecordTaskBase.ParseAllowedQn("-2,hevc-2,avc-2"));
        }

        [Fact]
        public void SelectsActualQualityWhenAcceptListIsEmptyAndRejectsUnsupportedOrMismatchedMedia()
        {
            var streams = new[] { Stream("http_hls", "fmp4", "avc", accept: Array.Empty<int>()) };
            Assert.Equal(250, BilibiliRecordingSource.Select(streams, Allowed, true, new StreamRouteHealth(), 721, DateTimeOffset.UtcNow)!.Requested.Qn);
            streams = new[] { Stream("http_hls", "fmp4", "av1"), Stream("http_hls", "fmp4", "hevc"), Stream("http_stream", "dash", "avc") };
            Assert.Null(BilibiliRecordingSource.Select(streams, Allowed, true, new StreamRouteHealth(), 721, DateTimeOffset.UtcNow));
        }
    }
}
