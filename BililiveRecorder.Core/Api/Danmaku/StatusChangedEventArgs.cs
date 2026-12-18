using System;

namespace BililiveRecorder.Core.Api.Danmaku
{
    internal class StatusChangedEventArgs : EventArgs
    {
        public static readonly StatusChangedEventArgs True = new StatusChangedEventArgs
        {
            Connected = true
        };
        public static readonly StatusChangedEventArgs False = new StatusChangedEventArgs
        {
            Connected = false
        };

        internal static readonly StatusChangedEventArgs Interrupted = new StatusChangedEventArgs
        {
            TransportInterrupted = true
        };

        public bool Connected { get; private set; }
        internal bool TransportInterrupted { get; private set; }
    }
}
