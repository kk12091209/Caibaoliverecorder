using System;
using System.Diagnostics;
using System.IO;
using System.Runtime.InteropServices;
using System.Security;

namespace BililiveRecorder.Core.Recording
{
    internal sealed class RecordingLowSpaceException : IOException
    {
        internal RecordingLowSpaceException() : base("原片所在卷的可用空间将达到 256 MiB 预留线。") { }
    }

    internal sealed class RecordingOutputSpace
    {
        internal const long Reserve = 256L * 1024 * 1024;
        private const long SampleBytes = 8L * 1024 * 1024;
        private readonly Func<string, long?> availableBytes;
        private readonly Func<long> timestamp;
        private string? sampledPath;
        private long sampledAt;
        private long remainingBudget;

        internal RecordingOutputSpace() : this(ReadAvailableBytes, Stopwatch.GetTimestamp) { }

        internal RecordingOutputSpace(Func<string, long?> availableBytes, Func<long> timestamp)
        {
            this.availableBytes = availableBytes;
            this.timestamp = timestamp;
        }

        internal void Check(string fullPath, long upcomingBytes, bool opening = false)
        {
            var now = this.timestamp();
            upcomingBytes = Math.Max(0, upcomingBytes);
            if (!opening && this.sampledPath == fullPath && now - this.sampledAt < 2 * Stopwatch.Frequency &&
                upcomingBytes < this.remainingBudget)
            {
                this.remainingBudget -= upcomingBytes;
                return;
            }

            var available = this.availableBytes(fullPath);
            this.sampledAt = now;
            this.sampledPath = fullPath;
            this.remainingBudget = 0;
            var budget = SampleBytes;
            if (available is long free && free >= 0)
            {
                if (free <= Reserve || upcomingBytes >= free - Reserve)
                    throw new RecordingLowSpaceException();
                budget = Math.Min(budget, free - Reserve);
            }
            this.remainingBudget = Math.Max(0, budget - upcomingBytes);
        }

        internal static long? ReadAvailableBytes(string fullPath)
        {
            try
            {
                var root = Path.GetPathRoot(fullPath);
                if (string.IsNullOrEmpty(root) || Path.DirectorySeparatorChar == '\\' && root!.Length < 3) return null;
                var directory = Path.GetDirectoryName(fullPath);
                if (string.IsNullOrEmpty(directory)) return null;
                // The caller creates this exact directory before opening the FLV.
                // Never fall back to the system drive if a mount becomes unavailable.
                if (!RuntimeInformation.IsOSPlatform(OSPlatform.Windows))
                    return new DriveInfo(directory).AvailableFreeSpace;

                // DriveInfo on Windows reduces a directory to a drive letter. This
                // API follows directory mount points, junctions and UNC shares.
                if (!directory!.EndsWith("\\", StringComparison.Ordinal)) directory += "\\";
                if (!GetDiskFreeSpaceEx(directory, out var free, IntPtr.Zero, IntPtr.Zero)) return null;
                return free > long.MaxValue ? long.MaxValue : (long)free;
            }
            catch (Exception ex) when (ex is IOException or UnauthorizedAccessException or ArgumentException or
                                            NotSupportedException or SecurityException)
            {
                return null; // Real output-write errors still reach the disk-full handler.
            }
        }

        [DllImport("kernel32.dll", EntryPoint = "GetDiskFreeSpaceExW", ExactSpelling = true, CharSet = CharSet.Unicode)]
        [return: MarshalAs(UnmanagedType.Bool)]
        private static extern bool GetDiskFreeSpaceEx(string directory, out ulong availableToCaller,
            IntPtr totalBytes, IntPtr totalFreeBytes);
    }
}
