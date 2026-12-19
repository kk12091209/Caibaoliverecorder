using System;
using System.Globalization;
using BililiveRecorder.Core;
using BililiveRecorder.Core.Templating;
using Newtonsoft.Json.Linq;

namespace BililiveRecorder.Web.Models.Rest
{
    internal static class RestMapping
    {
        public static RoomDto Room(IRoom room) => new RoomDto
        {
            ObjectId = room.ObjectId,
            RoomId = room.RoomConfig.RoomId,
            AutoRecord = room.RoomConfig.AutoRecord,
            ShortId = room.ShortId,
            Name = room.Name,
            Uid = room.Uid,
            Title = room.Title,
            AreaNameParent = room.AreaNameParent,
            AreaNameChild = room.AreaNameChild,
            Recording = room.Recording,
            RecordingHasOutput = room.RecordingHasOutput,
            RecordingTaskId = room.RecordingTaskId,
            DiskFullSessionId = room.DiskFullSessionId,
            RecordingStopReason = room.RecordingStopReason,
            RecordingPolicyContinuation = room.RecordingPolicyContinuation,
            RecordingPolicyOwnerId = room.Uid.ToString(CultureInfo.InvariantCulture),
            Streaming = room.Streaming,
            DanmakuConnected = room.DanmakuConnected,
            AutoRecordForThisSession = room.AutoRecordForThisSession,
            RecordingStats = RecordingStats(room.Stats),
            IoStats = IoStats(room.Stats),
        };

        public static RoomRecordingStatsDto RecordingStats(RoomStats stats) => new RoomRecordingStatsDto
        {
            SessionDuration = stats.SessionDuration.TotalMilliseconds,
            TotalInputBytes = stats.TotalInputBytes,
            TotalOutputBytes = stats.TotalOutputBytes,
            CurrentFileSize = stats.CurrentFileSize,
            SessionMaxTimestamp = Convert.ToInt32(stats.SessionMaxTimestamp.TotalMilliseconds),
            FileMaxTimestamp = Convert.ToInt32(stats.FileMaxTimestamp.TotalMilliseconds),
            AddedDuration = stats.AddedDuration,
            PassedTime = stats.PassedTime,
            DurationRatio = stats.DurationRatio,
            InputVideoBytes = stats.InputVideoBytes,
            InputAudioBytes = stats.InputAudioBytes,
            OutputVideoFrames = stats.OutputVideoFrames,
            OutputAudioFrames = stats.OutputAudioFrames,
            OutputVideoBytes = stats.OutputVideoBytes,
            OutputAudioBytes = stats.OutputAudioBytes,
            TotalInputVideoBytes = stats.TotalInputVideoBytes,
            TotalInputAudioBytes = stats.TotalInputAudioBytes,
            TotalOutputVideoFrames = stats.TotalOutputVideoFrames,
            TotalOutputAudioFrames = stats.TotalOutputAudioFrames,
            TotalOutputVideoBytes = stats.TotalOutputVideoBytes,
            TotalOutputAudioBytes = stats.TotalOutputAudioBytes,
        };

        public static RoomIOStatsDto IoStats(RoomStats stats) => new RoomIOStatsDto
        {
            StreamHost = stats.StreamHost,
            StartTime = stats.StartTime,
            EndTime = stats.EndTime,
            Duration = stats.Duration.TotalMilliseconds,
            NetworkBytesDownloaded = stats.NetworkBytesDownloaded,
            NetworkMbps = stats.NetworkMbps,
            DiskWriteDuration = stats.DiskWriteDuration.TotalMilliseconds,
            DiskBytesWritten = stats.DiskBytesWritten,
            DiskMBps = stats.DiskMBps,
        };

        public static FileNameTemplateContext FileNameContext(FileNameTemplateContextDto input) => new FileNameTemplateContext
        {
            RoomId = input.RoomId,
            ShortId = input.ShortId,
            Name = input.Name,
            Uid = input.Uid,
            Title = input.Title,
            AreaParent = input.AreaParent,
            AreaChild = input.AreaChild,
            PartIndex = input.PartIndex,
            Qn = input.Qn,
            Json = input.Json is null ? null : JObject.Parse(input.Json),
        };
    }
}
