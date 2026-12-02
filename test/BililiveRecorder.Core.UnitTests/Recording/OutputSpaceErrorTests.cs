using System;
using System.IO;
using System.Runtime.InteropServices;
using BililiveRecorder.Core.Recording;
using Xunit;

namespace BililiveRecorder.Core.UnitTests.Recording
{
    public class OutputSpaceErrorTests
    {
        [Fact]
        public void OnlyNativeCapacityErrorsOnTheOutputVolumeStopRecording()
        {
            var windows = RuntimeInformation.IsOSPlatform(OSPlatform.Windows);
            var mac = RuntimeInformation.IsOSPlatform(OSPlatform.OSX);
            bool Full(int code) => OutputSpaceError.IsFull(new IOException("fixture", code));

            Assert.Equal(windows, Full(unchecked((int)0x80070027))); // ERROR_HANDLE_DISK_FULL
            Assert.Equal(windows, Full(unchecked((int)0x80070070))); // ERROR_DISK_FULL
            Assert.Equal(windows, Full(unchecked((int)0x8007050F))); // ERROR_DISK_QUOTA_EXCEEDED
            Assert.Equal(!windows, Full(28));
            Assert.Equal(mac, Full(69));
            Assert.Equal(!windows && !mac, Full(122));
            Assert.False(Full(5));
            Assert.False(Full(13));
            Assert.False(OutputSpaceError.IsFull(new IOException("No space left on device")));
            Assert.False(OutputSpaceError.IsFull(new UnauthorizedAccessException()));
        }
    }
}
