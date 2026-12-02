using System;
using System.IO;
using BililiveRecorder.Core.SimpleWebhook;
using Newtonsoft.Json;

namespace BililiveRecorder.Core.Event
{
    /// <summary>
    /// <see cref="EventType.FileOpening"/>
    /// </summary>
    public sealed class RecordFileOpeningEventArgs : RecordEventArgsBase, IRecordSessionEventArgs
    {
        internal RecordFileOpeningEventArgs(IRoom room) : base(room) { }

        public Guid SessionId { get; set; }

        [JsonIgnore]
        public string FullPath { get; set; } = string.Empty;

        public string RelativePath { get; set; } = string.Empty;

        public DateTimeOffset FileOpenTime { get; set; }

        /// <summary>Creation times read from the newly created output handles.</summary>
        public long? FileCreatedUnixMs { get; internal set; }
        public long? DanmakuCreatedUnixMs { get; internal set; }
        public bool DanmakuFileCreated { get; internal set; }

        internal DiagnosticLogReceipt? DiagnosticLog { get; set; }

        internal static long? CreatedUnixMs(FileStream stream)
        {
#if NET8_0_OR_GREATER
            try { return new DateTimeOffset(File.GetCreationTimeUtc(stream.SafeFileHandle)).ToUnixTimeMilliseconds(); }
            catch (IOException) { }
            catch (UnauthorizedAccessException) { }
            catch (NotSupportedException) { }
#endif
            return null;
        }

        /// <summary>
        /// 录制画质 qn 值
        /// </summary>
        public int Qn { get; set; }

        /// <summary>
        /// 录制画质描述
        /// </summary>
        public string QnDescription { get; set; } = string.Empty;
    }
}
