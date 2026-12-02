#if NET8_0_OR_GREATER
using System;
using System.Collections.Generic;
using System.IO;
using System.Linq;
using System.Threading.Tasks;
using BililiveRecorder.Core.Api;
using BililiveRecorder.Core.Config.V3;
using BililiveRecorder.Core.Event;
using BililiveRecorder.Core.Recording;
using BililiveRecorder.Core.Scripting;
using BililiveRecorder.DependencyInjection;
using BililiveRecorder.Flv;
using BililiveRecorder.Flv.Pipeline;
using BililiveRecorder.Flv.Pipeline.Actions;
using BililiveRecorder.Flv.Writer;
using Microsoft.Extensions.DependencyInjection;
using Serilog;
using Xunit;

namespace BililiveRecorder.Core.UnitTests.Recording
{
    public class StandardOutputReserveTests
    {
        [Theory]
        [InlineData("first-open", 0)]
        [InlineData("append", 1)]
        [InlineData("second-open", 1)]
        [InlineData("both-open", 2)]
        public async Task ChecksEachActualDestinationBeforeWriting(string scenario, int expectedFiles)
        {
            var dir = Directory.CreateTempSubdirectory("caibo-standard-reserve-");
            try
            {
                var config = new ConfigV3 { DisableConfigSave = true };
                config.Global.WorkDirectory = dir.FullName;
                config.Global.FileNameRecordTemplate = "nested/part-{{ partIndex }}.flv";
                using var logger = new LoggerConfiguration().CreateLogger();
                using var services = new ServiceCollection().AddSingleton<ILogger>(logger)
                    .AddRecorderConfig(config).AddRecorder().AddFlv().BuildServiceProvider();
                var rc = new RoomConfig { RoomId = 134, AutoRecord = false };
                rc.SetParent(config.Global);
                using var room = services.GetRequiredService<IRoomFactory>().CreateRoom(rc, initDelayFactor: 7200);
                var opened = new List<string>();
                var closed = new List<FileClosedEventArgs>();
                var opencalls = 0;
                var appendBlocked = false;
                var allowedTagBytes = new Dictionary<string, long>();
                var task = new SpaceTestTask(room, services, logger, config, (path, bytes, opening) =>
                {
                    if (opening)
                    {
                        Assert.True(Directory.Exists(Path.GetDirectoryName(path)));
                        Assert.False(File.Exists(path));
                        Assert.Equal(13, bytes);
                        opencalls++;
                        if (scenario == "first-open" || scenario == "second-open" && opencalls == 2) throw new RecordingLowSpaceException();
                        allowedTagBytes[path] = 0;
                    }
                    else
                    {
                        Assert.Equal(opened.Last(), path);
                        if (appendBlocked) { Assert.Equal(18, bytes); throw new RecordingLowSpaceException(); }
                        allowedTagBytes[path] += bytes;
                    }
                });
                var target = new StandardRecordTask.WriterTargetProvider(task, (paths, _) =>
                {
                    opened.Add(paths.fullPath);
                    return new RecordFileOpeningEventArgs(room) { FullPath = paths.fullPath, RelativePath = paths.relativePath };
                });
                using (var writer = new FlvProcessingContextWriter(
                    new FlvTagFileWriter(target, services.GetRequiredService<IMemoryStreamProvider>(), logger, task.Report), true, true, logger))
                {
                    writer.FileClosed += (_, e) => { target.FileClosed((RecordFileOpeningEventArgs)e.State!); closed.Add(e); };
                    if (scenario == "first-open") await Assert.ThrowsAsync<RecordingLowSpaceException>(() => Write(writer, Audio(1000)));
                    else
                    {
                        await Write(writer, Audio(1000));
                        if (scenario == "append")
                        {
                            var before = ReadOpenRecording(opened[0]);
                            appendBlocked = true;
                            await Assert.ThrowsAsync<RecordingLowSpaceException>(() => Write(writer, Audio(2000)));
                            Assert.Equal(before, ReadOpenRecording(opened[0]));
                        }
                        else
                        {
                            await Write(writer, PipelineNewFileAction.Instance);
                            Assert.Single(closed);
                            if (scenario == "second-open") await Assert.ThrowsAsync<RecordingLowSpaceException>(() => Write(writer, Audio(2000)));
                            else await Write(writer, Audio(2000));
                        }
                    }
                }
                Assert.Equal(expectedFiles, Directory.GetFiles(dir.FullName, "*.flv", SearchOption.AllDirectories).Length);
                Assert.Equal(expectedFiles, opened.Count);
                Assert.Equal(expectedFiles, closed.Count);
                for (var i = 0; i < closed.Count; ++i)
                {
                    Assert.Equal(i + 1d, closed[i].Duration);
                    Assert.Equal(new FileInfo(opened[i]).Length, closed[i].FileSize);
                    Assert.Equal(13 + allowedTagBytes[opened[i]], closed[i].FileSize);
                }
                Assert.Equal(scenario != "both-open", task.OutputDiskFull);
            }
            finally { dir.Delete(true); }
        }

        private static byte[] ReadOpenRecording(string path)
        {
            // Windows requires the reader to share the current recorder's write access.
            using var input = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite);
            using var bytes = new MemoryStream();
            input.CopyTo(bytes);
            return bytes.ToArray();
        }

        private static PipelineDataAction Audio(int time) => new(new[]
        {
            new Tag { Type = TagType.Audio, Timestamp = time, BinaryData = new MemoryStream(new byte[] { 0xaf, 1, 42 }) }
        });
        private static Task<int> Write(FlvProcessingContextWriter writer, PipelineAction action) =>
            writer.WriteAsync(new FlvProcessingContext(action, new Dictionary<object, object?>()));

        private sealed class SpaceTestTask : StandardRecordTask
        {
            private readonly Action<string, long, bool> check;
            public SpaceTestTask(IRoom room, IServiceProvider sp, ILogger logger, ConfigV3 config, Action<string, long, bool> check)
                : base(room, logger, sp.GetRequiredService<IProcessingPipelineBuilder>(), sp.GetRequiredService<IApiClient>(),
                    sp.GetRequiredService<IFlvTagReaderFactory>(), sp.GetRequiredService<ITagGroupReaderFactory>(),
                    sp.GetRequiredService<IFlvProcessingContextWriterFactory>(), new UserScriptRunner(config.Global))
                => this.check = check;
            public bool Report(IOException error) => this.MarkOutputDiskFull(error);
            protected override void CheckOutputSpace(string fullPath, long upcomingBytes, bool opening = false)
                => this.check(fullPath, upcomingBytes, opening);
        }
    }
}
#endif
