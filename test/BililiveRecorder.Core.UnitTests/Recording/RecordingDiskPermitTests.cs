using System;
using System.IO;
using System.Threading.Tasks;
using BililiveRecorder.Core.Recording;
using Xunit;

namespace BililiveRecorder.Core.UnitTests.Recording
{
    public sealed class RecordingDiskPermitTests : IDisposable
    {
        private readonly string root = Path.Combine(Path.GetTempPath(), "caibo-disk-permit-" + Guid.NewGuid().ToString("N"));
        private string Group => Path.Combine(this.root, "bilibili");
        private string Room => Path.Combine(this.Group, "42");
        private string Permit => Path.Combine(this.Room, "permit");
        private RecordingDiskPermit Load(int room = 42) => new RecordingDiskPermit(this.root, room);

        [Fact]
        public void FullDiskStopSurvivesRestartAndOnlyManualClearRegrants()
        {
            Assert.False(this.Load().IsStopped());
            Assert.False(Directory.Exists(this.root));
            Assert.True(this.Load().Prepare());
            Assert.True(this.Load(43).Prepare());
            Assert.Equal(new byte[] { 1 }, File.ReadAllBytes(this.Permit));
            this.Load().Stop();
            Assert.True(Directory.Exists(this.Room));
            Assert.False(File.Exists(this.Permit));
            this.Load().Stop();

            Parallel.For(0, 12, _ => Assert.False(this.Load().Prepare()));
            Assert.True(this.Load().IsStopped());
            Assert.False(this.Load(43).IsStopped());
            this.Load().Clear();
            Assert.True(this.Load().Prepare());
            Assert.False(this.Load().IsStopped());
        }

        [Fact]
        public void IncompleteSetupRequiresAnExplicitClear()
        {
            Directory.CreateDirectory(this.Room);
            Assert.True(this.Load().IsStopped());
            Assert.False(this.Load().Prepare());
            this.Load().Clear();
            Assert.True(this.Load().Prepare());
        }

        [Fact]
        public void ConcurrentFirstPreparationCreatesASinglePermit()
        {
            Parallel.For(0, 12, _ => Assert.True(this.Load().Prepare()));
            Assert.Equal(new[] { this.Permit }, Directory.GetFileSystemEntries(this.Room));
        }

        [Fact]
        public void InvalidRoomOrPermitTypesNeverAuthorizeOrGetRemoved()
        {
            Directory.CreateDirectory(this.Group);
            File.WriteAllText(this.Room, "user file");
            Assert.Throws<IOException>(() => this.Load().IsStopped());
            Assert.Throws<IOException>(() => this.Load().Prepare());
            Assert.Equal("user file", File.ReadAllText(this.Room));
            File.Delete(this.Room);
            Directory.CreateDirectory(this.Permit);
            Assert.Throws<IOException>(() => this.Load().Stop());
            Assert.Throws<IOException>(() => this.Load().Clear());
            Assert.True(Directory.Exists(this.Permit));
        }

#if NET8_0_OR_GREATER
        [Fact]
        public void SpecialFilesArePreservedWithoutOpeningThem()
        {
            if (!OperatingSystem.IsMacOS()) return;
            Directory.CreateDirectory(this.Room);
            var command = new System.Diagnostics.ProcessStartInfo("/usr/bin/mkfifo") { UseShellExecute = false };
            command.ArgumentList.Add(this.Permit);
            using var process = System.Diagnostics.Process.Start(command)!;
            process.WaitForExit();
            Assert.Equal(0, process.ExitCode);
            Assert.Throws<IOException>(() => this.Load().Prepare());
            Assert.Throws<IOException>(() => this.Load().Clear());
            Assert.Throws<IOException>(() => this.Load().Stop());
            Assert.True(File.Exists(this.Permit));
        }

        [Fact]
        public void AnInaccessibleRoomDoesNotLookRevokedOrNew()
        {
            if (!OperatingSystem.IsMacOS() || Environment.UserName == "root") return;
            Assert.True(this.Load().Prepare());
            var mode = File.GetUnixFileMode(this.Room);
            try
            {
                File.SetUnixFileMode(this.Room, UnixFileMode.None);
                Assert.Throws<UnauthorizedAccessException>(() => this.Load().IsStopped());
                Assert.Throws<UnauthorizedAccessException>(() => this.Load().Prepare());
            }
            finally { File.SetUnixFileMode(this.Room, mode); }
            Assert.True(this.Load().Prepare());
        }

        [Fact]
        public void ALinkCannotServeAsPermissionOnMac()
        {
            if (!OperatingSystem.IsMacOS()) return;
            Directory.CreateDirectory(this.Room);
            var target = Path.Combine(this.root, "unrelated");
            File.WriteAllText(target, "untouched");
            File.CreateSymbolicLink(this.Permit, target);
            Assert.Throws<IOException>(() => this.Load().Prepare());
            Assert.Throws<IOException>(() => this.Load().Stop());
            Assert.Equal("untouched", File.ReadAllText(target));
        }
#endif

        [Fact]
        public void DisabledIntegrationRequiresNoFiles()
        {
            var permit = new RecordingDiskPermit(null, 0);
            Assert.True(permit.Prepare());
            permit.Stop();
            Assert.False(permit.IsStopped());
            permit.Clear();
            Assert.False(Directory.Exists(this.root));
            Assert.Throws<ArgumentException>(() => new RecordingDiskPermit("relative-path", 42));
        }

        public void Dispose()
        {
            if (Directory.Exists(this.root)) Directory.Delete(this.root, true);
        }
    }
}
