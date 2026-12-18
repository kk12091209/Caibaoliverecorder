using System;
using System.ComponentModel;
using System.Threading.Tasks;
using BililiveRecorder.Core.Config.V3;
using BililiveRecorder.Core.Event;
using Newtonsoft.Json.Linq;

namespace BililiveRecorder.Core
{
    // Optional local watchdog capability. A normal conditional stop still ends chat.
    public interface IRecordingRecoveryRoom
    {
        void StopForRecordingRecovery(Guid expectedTaskId);
    }

    public interface IRoom : INotifyPropertyChanged, IDisposable
    {
        Guid ObjectId { get; }

        RoomConfig RoomConfig { get; }

        int ShortId { get; }
        string Name { get; }
        long Uid { get;}
        string Title { get; }
        string AreaNameParent { get; }
        string AreaNameChild { get; }

        JObject? RawBilibiliApiJsonData { get; }

        bool Recording { get; }
        bool RecordingHasOutput { get; }
        Guid? RecordingTaskId { get; }
        Guid? DiskFullSessionId { get; }
        string? RecordingStopReason { get; }
        bool RecordingPolicyContinuation { get; }
        bool Streaming { get; }
        bool DanmakuConnected { get; }
        bool AutoRecordForThisSession { get; }
        RoomStats Stats { get; }

        event EventHandler<RecordSessionStartedEventArgs>? RecordSessionStarted;
        event EventHandler<RecordSessionEndedEventArgs>? RecordSessionEnded;
        event EventHandler<RecordFileOpeningEventArgs>? RecordFileOpening;
        event EventHandler<RecordFileClosedEventArgs>? RecordFileClosed;
        event EventHandler<RecordingStatsEventArgs>? RecordingStats;
        event EventHandler<IOStatsEventArgs>? IOStats;

        void StartRecord();
        void ResumeAfterDiskFull(Guid sessionId);
        void StopRecord();
        void StopRecord(Guid? expectedTaskId);
        void SplitOutput();
        Task RefreshRoomInfoAsync();
        Task<bool> ProbeAutomaticRecordingAsync();

        void MarkNextRecordShouldUseRawMode();
    }
}
