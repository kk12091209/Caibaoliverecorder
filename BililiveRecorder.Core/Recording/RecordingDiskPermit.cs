using System;
using System.Globalization;
using System.IO;

namespace BililiveRecorder.Core.Recording
{
    // Node reads the same room/permit layout. Only the recording core grants or
    // revokes a Bilibili permit; a room without one stays stopped across restarts.
    internal sealed class RecordingDiskPermit
    {
        private static readonly object gate = new object();
        private readonly string? root;
        private readonly string group = "";
        private readonly string room = "";
        private readonly string permit = "";

        internal RecordingDiskPermit(string? root, int roomId)
        {
            if (string.IsNullOrEmpty(root)) return;
            if (roomId <= 0) throw new ArgumentOutOfRangeException(nameof(roomId));
            var pathRoot = Path.GetPathRoot(root);
            if (string.IsNullOrEmpty(pathRoot) || Path.DirectorySeparatorChar == '\\' && pathRoot!.Length < 3)
                throw new ArgumentException("录制许可目录必须是绝对路径。", nameof(root));

            this.root = Path.GetFullPath(root);
            this.group = Path.Combine(this.root, "bilibili");
            this.room = Path.Combine(this.group, roomId.ToString(CultureInfo.InvariantCulture));
            this.permit = Path.Combine(this.room, "permit");
        }

        internal bool IsStopped()
        {
            lock (gate) return this.root != null && this.HasRoom() && !Present(this.permit, false);
        }

        internal bool Prepare()
        {
            lock (gate)
            {
                if (this.root == null) return true;
                if (this.HasRoom()) return Present(this.permit, false);
                foreach (var directory in new[] { this.root, this.group })
                    if (!Present(directory, true)) CreateDirectory(directory);

                // Publish the whole initial room, so a competing/restarted core
                // cannot mistake a newly made directory for a revoked permit.
                var staging = Path.Combine(this.group, ".prepare-" + Guid.NewGuid().ToString("N"));
                CreateDirectory(staging);
                var file = Path.Combine(staging, "permit");
                try
                {
                    WritePermit(file);
                    try { Directory.Move(staging, this.room); }
                    catch (IOException) when (this.HasRoom()) { }
                }
                finally
                {
                    if (Directory.Exists(staging))
                    {
                        File.Delete(file);
                        Directory.Delete(staging);
                    }
                }
                return Present(this.permit, false);
            }
        }

        internal void Stop()
        {
            lock (gate)
            {
                if (this.root == null) return;
                if (!this.HasRoom()) throw new IOException("预先建立的录制许可目录已消失。");
                if (Present(this.permit, false)) File.Delete(this.permit);
            }
        }

        internal void Clear()
        {
            lock (gate)
            {
                if (this.Prepare()) return;
                // A failed manual recovery must leave the permit absent.
                var staged = Path.Combine(this.room, ".resume-" + Guid.NewGuid().ToString("N"));
                try
                {
                    WritePermit(staged);
                    try { File.Move(staged, this.permit); }
                    catch (IOException) when (Present(this.permit, false)) { }
                }
                finally { File.Delete(staged); }
            }
        }

        private bool HasRoom() =>
            Present(this.root!, true) && Present(this.group, true) && Present(this.room, true);

        private static bool Present(string path, bool directory)
        {
            try
            {
                var attributes = File.GetAttributes(path);
                if ((attributes & (FileAttributes.ReparsePoint | FileAttributes.Device)) != 0 ||
                    ((attributes & FileAttributes.Directory) != 0) != directory ||
                    !directory && new FileInfo(path).Length != 1)
                    throw new IOException("录制许可路径的类型或大小异常。");
                return true;
            }
            catch (FileNotFoundException) { return false; }
            catch (DirectoryNotFoundException) { return false; }
        }

        private static void CreateDirectory(string path)
        {
#if NET8_0_OR_GREATER
            if (!OperatingSystem.IsWindows())
            {
                Directory.CreateDirectory(path, UnixFileMode.UserRead | UnixFileMode.UserWrite | UnixFileMode.UserExecute);
                return;
            }
#endif
            Directory.CreateDirectory(path);
        }

        private static void WritePermit(string path)
        {
#if NET8_0_OR_GREATER
            var options = new FileStreamOptions { Mode = FileMode.CreateNew, Access = FileAccess.Write, Share = FileShare.None };
            if (!OperatingSystem.IsWindows()) options.UnixCreateMode = UnixFileMode.UserRead | UnixFileMode.UserWrite;
            using var file = new FileStream(path, options);
#else
            using var file = new FileStream(path, FileMode.CreateNew, FileAccess.Write, FileShare.None);
#endif
            // Unlike an empty FIFO/socket, our permit has a known nonzero size.
            // Existing entries are only stat'ed and never opened for inspection.
            file.WriteByte(1);
            file.Flush(true);
        }
    }
}
