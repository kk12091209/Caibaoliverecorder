#if NET8_0_OR_GREATER
using System;
using System.IO;
using System.Linq;
using System.Threading;
using System.Threading.Tasks;
using BililiveRecorder.Core.Api;
using BililiveRecorder.Core.Config.V3;
using BililiveRecorder.Core.Event;
using BililiveRecorder.Core.Recording;
using BililiveRecorder.Core.Scripting;
using BililiveRecorder.DependencyInjection;
using Microsoft.Extensions.DependencyInjection;
using Serilog;
using Xunit;

namespace BililiveRecorder.Core.UnitTests.Recording
{
    public class RawOutputDiskFullTests
    {
        private static IOException DiskFull() => new("isolated space error",
            OperatingSystem.IsWindows() ? unchecked((int)0x80070070) : 28);

        [Theory]
        [InlineData("write", 8192 + 137, true)]
        [InlineData("flush", 12288, true)]
        [InlineData("close", 12288, true)]
        [InlineData("input", 8192, false)]
        public async Task ClosesWithActualOutputSizeAndDistinguishesReadErrors(string failure, int expectedLength, bool full)
        {
            var directory = Directory.CreateDirectory(Path.Combine(Path.GetTempPath(), "caibo-raw-space-" + Guid.NewGuid().ToString("N")));
            try
            {
                var config = new ConfigV3 { DisableConfigSave = true };
                config.Global.WorkDirectory = directory.FullName;
                using var logger = new LoggerConfiguration().CreateLogger();
                using var services = new ServiceCollection().AddSingleton<ILogger>(logger)
                    .AddRecorderConfig(config).AddRecorder().AddFlv().BuildServiceProvider();
                var roomConfig = new RoomConfig { RoomId = 134, AutoRecord = false };
                roomConfig.SetParent(config.Global);
                using var room = services.GetRequiredService<IRoomFactory>().CreateRoom(roomConfig, initDelayFactor: 7200);
                var task = new RawDataRecordTask(room, logger, services.GetRequiredService<IApiClient>(), new UserScriptRunner(config.Global));
                var opening = new RecordFileOpeningEventArgs(room)
                {
                    FullPath = Path.Combine(directory.FullName, "sample.flv"),
                    RelativePath = "sample.flv",
                    FileOpenTime = DateTimeOffset.UtcNow,
                };
                var bytes = Enumerable.Range(0, 12288).Select(x => (byte)x).ToArray();
                using var input = new TestInput(bytes, failure == "input");
                var output = new TestOutput(opening.FullPath, failure);
                RecordFileClosedEventArgs? closed = null;
                var ended = 0;
                task.RecordFileClosed += (_, e) => closed = e;
                task.RecordSessionEnded += (_, _) => ended++;
                await task.WriteStreamToFileAsync(input, output, opening);
                Assert.Equal(full, task.OutputDiskFull);
                Assert.NotNull(closed);
                Assert.Equal(expectedLength, closed!.FileSize);
                Assert.Equal(1, ended);
                Assert.Equal(bytes.Take(expectedLength).ToArray(), File.ReadAllBytes(opening.FullPath));
                Assert.False(input.CanRead);
                Assert.False(output.CanWrite);
            }
            finally { directory.Delete(recursive: true); }
        }

        private sealed class TestInput : MemoryStream
        {
            private readonly bool fail;
            internal TestInput(byte[] bytes, bool fail) : base(bytes) => this.fail = fail;

            public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
                => this.fail && this.Position != 0 ? throw DiskFull() : base.ReadAsync(buffer, cancellationToken);
        }

        private sealed class TestOutput : FileStream
        {
            private readonly string failure;
            internal TestOutput(string path, string failure) : base(path, FileMode.CreateNew) => this.failure = failure;

            public override async ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken cancellationToken = default)
            {
                if (this.failure == "write" && this.Position != 0)
                {
                    await base.WriteAsync(buffer.Slice(0, 137), cancellationToken);
                    throw DiskFull();
                }
                await base.WriteAsync(buffer, cancellationToken);
            }

            public override Task FlushAsync(CancellationToken cancellationToken)
                => this.failure == "flush" ? throw DiskFull() : base.FlushAsync(cancellationToken);

            public override async ValueTask DisposeAsync()
            {
                await base.DisposeAsync();
                if (this.failure == "close") throw DiskFull();
            }
        }
    }
}
#endif
