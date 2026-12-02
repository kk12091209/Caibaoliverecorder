using System;
using System.IO;
using System.Threading.Tasks;
using BililiveRecorder.Core.Api;
using BililiveRecorder.Core.Event;
using BililiveRecorder.Core.Scripting;
using BililiveRecorder.Core.Templating;
using Microsoft.Win32.SafeHandles;
using Serilog;

namespace BililiveRecorder.Core.Recording
{
    internal class RawDataRecordTask : RecordTaskBase
    {
        public RawDataRecordTask(IRoom room,
                                 ILogger logger,
                                 IApiClient apiClient,
                                 UserScriptRunner userScriptRunner)
            : base(room: room,
                   logger: logger?.ForContext<RawDataRecordTask>().ForContext(LoggingContext.RoomId, room.RoomConfig.RoomId)!,
                   apiClient: apiClient,
                   userScriptRunner: userScriptRunner)
        {
        }

        public override void SplitOutput() { }

        protected override void StartRecordingLoop(Stream stream)
        {
            var (fullPath, relativePath) = this.CreateFileName();

            FileStream file;
            try
            {
                Directory.CreateDirectory(Path.GetDirectoryName(fullPath)!);
                this.CheckOutputSpace(fullPath, 13, opening: true);
                file = new FileStream(fullPath, FileMode.CreateNew, FileAccess.ReadWrite, FileShare.Read);
            }
            catch (Exception ex) when (this.MarkOutputDiskFull(ex))
            {
                this.logger.Warning(ex, "原片目录空间不足，无法创建录制文件");
                throw;
            }

            var opening = new RecordFileOpeningEventArgs(this.room)
            {
                SessionId = this.SessionId,
                FullPath = fullPath,
                RelativePath = relativePath,
                FileOpenTime = DateTimeOffset.Now,
                FileCreatedUnixMs = RecordFileOpeningEventArgs.CreatedUnixMs(file),
                Qn = this.qn,
                QnDescription = StreamQualityNumber.MapToString(this.qn),
            };
            try { this.OnRecordFileOpening(opening); }
            catch { file.Dispose(); throw; }

            this.logger.Information("新建录制文件 {Path}", fullPath);

            _ = Task.Run(() => this.WriteStreamToFileAsync(stream, file, opening));
        }

        internal async Task WriteStreamToFileAsync(Stream stream, FileStream file, RecordFileOpeningEventArgs opening)
        {
            var tail = new RawFlvTail();
            SafeFileHandle? handle = null;
            var keepHandle = false;
            try
            {
                // DisposeAsync can be the first operation to report ENOSPC. Keep access to the
                // original file through that point even if its directory entry is replaced.
                handle = file.SafeFileHandle;
                handle.DangerousAddRef(ref keepHandle);
                var buffer = new byte[1024 * 8];

                while (!this.ct.IsCancellationRequested)
                {
#if NET6_0_OR_GREATER
                    var bytesRead = await stream.ReadAsync(buffer, this.ct).ConfigureAwait(false);
#else
                    var bytesRead = await stream.ReadAsync(buffer, 0, buffer.Length, this.ct).ConfigureAwait(false);
#endif
                    if (bytesRead == 0)
                    {
                        if (this.room.Streaming)
                            this.MarkStreamRouteFailed();
                        break;
                    }

                    this.NetworkBytesReceived(bytesRead);

                    this.ioDiskStopwatch.Restart();

                    var completeBytes = tail.Observe(buffer.AsSpan(0, bytesRead));
                    try { this.CheckOutputSpace(opening.FullPath, bytesRead); }
                    catch (Exception ex) when (this.MarkOutputDiskFull(ex))
                    {
                        this.logger.Warning(ex, "原片目录达到空间预留线，正在关闭录制文件");
                        // A reserve stop still has headroom for the end of a tag already in hand.
                        if (ex is not RecordingLowSpaceException || completeBytes == 0) break;
                        bytesRead = completeBytes;
                    }
                    try
                    {
#if NET6_0_OR_GREATER
                        await file.WriteAsync(buffer.AsMemory(0, bytesRead)).ConfigureAwait(false);
#else
                        await file.WriteAsync(buffer, 0, bytesRead).ConfigureAwait(false);
#endif
                    }
                    catch (Exception ex) when (this.MarkOutputDiskFull(ex))
                    {
                        this.logger.Warning(ex, "原片写入空间不足，正在关闭录制文件");
                        break;
                    }

                    this.ioDiskStopwatch.Stop();
                    this.MediaWritten(bytesRead);

                    lock (this.ioDiskStatsLock)
                    {
                        this.ioDiskWriteDuration += this.ioDiskStopwatch.Elapsed;
                        this.ioDiskWrittenBytes += bytesRead;
                    }
                    this.ioDiskStopwatch.Reset();
                    if (this.OutputDiskFull) break;
                }
            }
            catch (OperationCanceledException ex)
            {
                this.logger.Debug(ex, "录制被取消");
            }
            catch (IOException ex)
            {
                this.logger.Warning(ex, "录制时发生IO错误");
            }
            catch (Exception ex)
            {
                this.logger.Warning(ex, "录制时发生了错误");
            }
            finally
            {
                this.StopTimers();
                this.RequestStop();

                long fileSize = -1;
                try
                {
                    await file.FlushAsync().ConfigureAwait(false);
                    fileSize = file.Length;
                }
                catch (Exception ex)
                {
                    this.MarkOutputDiskFull(ex);
                    this.logger.Warning(ex, "同步原片时发生错误");
                }

                try
                {
#if NET6_0_OR_GREATER
                    await file.DisposeAsync().ConfigureAwait(false);
#else
                    file.Dispose();
#endif
                }
                catch (Exception ex)
                {
                    fileSize = -1;
                    this.MarkOutputDiskFull(ex);
                    this.logger.Warning(ex, "关闭原片时发生错误");
                }

                try
                {
                    if (keepHandle && (this.OutputDiskFull || fileSize < 0))
                    {
                        using var borrowed = new SafeFileHandle(handle!.DangerousGetHandle(), ownsHandle: false);
                        using var original = new FileStream(borrowed, FileAccess.ReadWrite);
                        fileSize = original.Length;
                        if (this.OutputDiskFull)
                            fileSize = tail.TrimIncompleteTag(original);
                    }
                }
                catch (Exception ex) { this.logger.Warning(ex, "无法核对原片收尾"); }
                finally { if (keepHandle) handle!.DangerousRelease(); }

                try
                {
#if NET6_0_OR_GREATER
                    await stream.DisposeAsync();
#else
                    stream.Dispose();
#endif
                }
                catch (Exception) { }

                try
                {
                    this.OnRecordFileClosed(new RecordFileClosedEventArgs(this.room)
                    {
                        SessionId = this.SessionId,
                        FullPath = opening.FullPath,
                        RelativePath = opening.RelativePath,
                        FileOpenTime = opening.FileOpenTime,
                        DanmakuFileCreated = opening.DanmakuFileCreated,
                        FileCloseTime = DateTimeOffset.Now,
                        Duration = 0,
                        FileSize = fileSize,
                    });
                }
                catch (Exception ex)
                {
                    this.logger.Warning(ex, "Error calling OnRecordFileClosed");
                }

                this.OnRecordSessionEnded(EventArgs.Empty);

                this.logger.Information("录制结束");
            }
        }
    }
}
