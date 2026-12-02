#if NET8_0_OR_GREATER
using System;
using System.Buffers.Binary;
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
    public class RawFlvTailRecoveryTests
    {
        private static readonly byte[] Header = { 0x46, 0x4c, 0x56, 1, 5, 0, 0, 0, 9, 0, 0, 0, 0 };
        private static readonly byte[] First = Tag(8, 20);
        private static readonly byte[] Second = Tag(9, 17);
        private static readonly byte[] Good = Header.Concat(First).Concat(Second).ToArray();
        private static readonly byte[] Last = Tag(9, 200);
        private static readonly byte[] Partial = Good.Concat(Last.Take(20)).ToArray();
        private static readonly byte[] Complete = Good.Concat(Last).ToArray();

        private static byte[] Tag(byte type, int size)
        {
            var tag = new byte[11 + size + 4];
            tag[0] = type;
            tag[1] = (byte)(size >> 16);
            tag[2] = (byte)(size >> 8);
            tag[3] = (byte)size;
            tag[6] = 30;
            Array.Fill(tag, (byte)0x55, 11, size);
            tag[11] = type == 9 ? (byte)0x17 : (byte)0xaf;
            BinaryPrimitives.WriteInt32BigEndian(tag.AsSpan(11 + size), size + 11);
            return tag;
        }

        [Fact]
        public Task PartialNativeWriteKeepsCompleteTagFromThatSameWrite() =>
            VerifyAsync(Complete, Good, Fault.Write, firstRead: Header.Length + First.Length);

        [Fact]
        public Task ReserveCompletesTheLastTagAlreadyReceived() =>
            VerifyAsync(Complete, Complete, Fault.Reserve, firstRead: Partial.Length);

        [Fact]
        public Task ReserveKeepsOnlyCompletedTagsFromTheLastRead()
        {
            var firstRead = Header.Length + First.Length + 11;
            return VerifyAsync(Complete, Good, Fault.Reserve, firstRead, readLimit: Partial.Length - firstRead);
        }

        [Fact]
        public Task ReserveDropsIncompleteTagWhenReceivedBytesCannotFinishIt() =>
            VerifyAsync(Complete, Good, Fault.Reserve, firstRead: Partial.Length, readLimit: 23);

        [Theory]
        [InlineData(Fault.Flush)]
        [InlineData(Fault.Close)]
        [InlineData(Fault.ReplaceOnClose)]
        public Task DelayedDiskFullTrimsOnlyOriginalHandleIncludingBufferedBytes(Fault fault) =>
            VerifyAsync(Partial, Good, fault, readLimit: 3);

        [Fact]
        public Task VerifiesTheLastTagsOfLargerRecordings()
        {
            var prefix = Good.Concat(Tag(9, 85_000)).Concat(Tag(9, 90_000)).ToArray();
            return VerifyAsync(prefix.Concat(Last.Take(20)).ToArray(), prefix, Fault.Flush);
        }

        [Fact]
        public Task MatchingPartialPreviousSizeAllowsTrimmingTheIncompleteTag() =>
            VerifyAsync(Good.Concat(Tag(8, 0x127)[..^1]).ToArray(), Good, Fault.Flush);

        [Theory]
        [InlineData(Fault.None)]
        [InlineData(Fault.Input)]
        [InlineData(Fault.UserStop)]
        public Task OrdinaryEndOrInputFailurePreservesRawBytes(Fault fault) =>
            VerifyAsync(fault == Fault.None ? Partial : Complete, Partial, fault, firstRead: Partial.Length);

        [Theory]
        [InlineData("complete")]
        [InlineData("firstTagIncomplete")]
        [InlineData("notFlv")]
        [InlineData("unsupportedType")]
        [InlineData("onlyUnsupportedTypeByte")]
        [InlineData("reservedFlags")]
        [InlineData("initialPreviousSize")]
        [InlineData("incorrectPreviousSize")]
        [InlineData("incorrectPartialPreviousSize")]
        [InlineData("invalidStreamId")]
        public Task OnlyProvenIncompleteTagsCanBeRemoved(string scenario)
        {
            var bytes = (byte[])Partial.Clone();
            switch (scenario)
            {
                case "complete": bytes = Complete; break;
                case "firstTagIncomplete": bytes = bytes[..(Header.Length + 17)]; break;
                case "notFlv": bytes[2] = 0x42; break;
                case "unsupportedType": bytes[Good.Length] = 0x7f; break;
                case "onlyUnsupportedTypeByte": bytes = Good.Append((byte)0x7f).ToArray(); break;
                case "reservedFlags": bytes[4] = 0xff; break;
                case "initialPreviousSize": bytes[12] = 1; break;
                case "incorrectPreviousSize": bytes[Good.Length - 1] ^= 1; break;
                case "incorrectPartialPreviousSize":
                    bytes = Complete[..^2];
                    bytes[^1] ^= 1;
                    break;
                case "invalidStreamId": bytes[Good.Length + 10] = 1; break;
                default: throw new ArgumentOutOfRangeException(nameof(scenario));
            }
            return VerifyAsync(bytes, bytes, Fault.Flush);
        }

        public enum Fault { None, Write, Reserve, Flush, Close, ReplaceOnClose, Input, UserStop }

        private static IOException DiskFull() => new("isolated output space failure",
            OperatingSystem.IsWindows() ? unchecked((int)0x80070070) : 28);

        private static async Task VerifyAsync(byte[] source, byte[] expected, Fault fault, int firstRead = int.MaxValue, int readLimit = int.MaxValue)
        {
            var directory = Directory.CreateTempSubdirectory("caibo-raw-flv-tail-");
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
                var task = new TestTask(room, logger, services.GetRequiredService<IApiClient>(), new UserScriptRunner(config.Global), fault);
                var name = fault == Fault.Write ? "without-extension" : "sample.flv";
                var opening = new RecordFileOpeningEventArgs(room)
                {
                    FullPath = Path.Combine(directory.FullName, name),
                    RelativePath = name,
                    FileOpenTime = DateTimeOffset.UtcNow,
                };
                using var input = new TestInput(source, firstRead, readLimit, fault, task.RequestStop);
                using var file = new TestOutput(opening.FullPath, fault);
                RecordFileClosedEventArgs? closed = null;
                var ended = 0;
                task.RecordFileClosed += (_, args) => closed = args;
                task.RecordSessionEnded += (_, _) => ended++;
                await task.WriteStreamToFileAsync(input, file, opening);
                if (fault == Fault.Reserve) Assert.Equal(2, input.ReadCalls);
                var original = opening.FullPath;
                if (fault == Fault.ReplaceOnClose)
                {
                    Assert.Equal(TestOutput.Replacement, File.ReadAllBytes(original));
                    original = file.MovedPath;
                }
                Assert.Equal(expected, File.ReadAllBytes(original));
                Assert.Equal(fault is not (Fault.None or Fault.Input or Fault.UserStop), task.OutputDiskFull);
                Assert.NotNull(closed);
                Assert.Equal(expected.LongLength, closed!.FileSize);
                Assert.Equal(1, ended);
            }
            finally { directory.Delete(recursive: true); }
        }

        private sealed class TestInput : MemoryStream
        {
            private readonly int firstRead;
            private readonly int readLimit;
            private readonly Fault fault;
            private readonly Action stop;
            internal int ReadCalls { get; private set; }

            internal TestInput(byte[] bytes, int firstRead, int readLimit, Fault fault, Action stop) : base(bytes)
                => (this.firstRead, this.readLimit, this.fault, this.stop) = (firstRead, readLimit, fault, stop);

            public override ValueTask<int> ReadAsync(Memory<byte> buffer, CancellationToken cancellationToken = default)
            {
                this.ReadCalls++;
                if (this.Position == this.firstRead)
                {
                    if (this.fault == Fault.Input) throw DiskFull();
                    if (this.fault == Fault.UserStop) this.stop();
                }
                var limit = this.Position == 0 && this.firstRead != int.MaxValue ? this.firstRead : this.readLimit;
                return base.ReadAsync(buffer[..Math.Min(limit, buffer.Length)], cancellationToken);
            }
        }

        private sealed class TestTask : RawDataRecordTask
        {
            private readonly Fault fault;
            private int checks;
            internal TestTask(IRoom room, ILogger logger, IApiClient api, UserScriptRunner runner, Fault fault)
                : base(room, logger, api, runner) => this.fault = fault;

            protected override void CheckOutputSpace(string fullPath, long upcomingBytes, bool opening = false)
            {
                if (this.fault == Fault.Reserve && !opening && ++this.checks == 2)
                {
                    var error = new RecordingLowSpaceException();
                    this.MarkOutputDiskFull(error);
                    throw error;
                }
            }
        }

        private sealed class TestOutput : FileStream
        {
            internal static readonly byte[] Replacement = Good.Concat(Last.Take(87)).ToArray();
            private readonly Fault fault;
            private int writes;
            internal TestOutput(string path, Fault fault)
                : base(path, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.Read | FileShare.Delete)
                => this.fault = fault;
            internal string MovedPath => this.Name + ".moved";

            public override async ValueTask WriteAsync(ReadOnlyMemory<byte> buffer, CancellationToken cancellationToken = default)
            {
                if (this.fault == Fault.Write && ++this.writes == 2)
                {
                    var available = Partial.Length - (Header.Length + First.Length);
                    await base.WriteAsync(buffer[..available], cancellationToken);
                    throw DiskFull();
                }
                await base.WriteAsync(buffer, cancellationToken);
            }

            public override Task FlushAsync(CancellationToken cancellationToken)
                => this.fault == Fault.Flush ? throw DiskFull() : base.FlushAsync(cancellationToken);

            public override async ValueTask DisposeAsync()
            {
                await base.DisposeAsync();
                if (this.fault == Fault.ReplaceOnClose)
                {
                    File.Move(this.Name, this.MovedPath);
                    File.WriteAllBytes(this.Name, Replacement);
                    throw DiskFull();
                }
                if (this.fault == Fault.Close) throw DiskFull();
            }
        }
    }
}
#endif
