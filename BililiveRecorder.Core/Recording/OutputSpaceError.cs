using System;
using System.IO;
using System.Runtime.InteropServices;

namespace BililiveRecorder.Core.Recording
{
    internal static class OutputSpaceError
    {
        internal static bool IsFull(Exception error)
        {
            if (error is RecordingLowSpaceException) return true;
            if (error is not IOException io) return false;
            if (RuntimeInformation.IsOSPlatform(OSPlatform.Windows))
                return io.HResult is unchecked((int)0x80070027) or unchecked((int)0x80070070) or unchecked((int)0x8007050F);

            // Unix FileStream supplies the native errno; EDQUOT differs on Darwin and Linux.
            return io.HResult == 28 || io.HResult == (RuntimeInformation.IsOSPlatform(OSPlatform.OSX) ? 69 : 122);
        }
    }
}
