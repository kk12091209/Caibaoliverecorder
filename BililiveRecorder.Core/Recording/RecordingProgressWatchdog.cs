using System;

namespace BililiveRecorder.Core.Recording
{
    // All times are elapsed monotonic milliseconds, never the wall clock.
    internal sealed class RecordingProgressWatchdog
    {
        internal const double StartupTimeout = 20000;
        internal const double ProgressTimeout = 15000;
        private readonly object sync = new();
        private double started, network, disk, video, audio;
        private bool checkMedia, wrote, sawVideo, sawAudio, inputEnded;
        private int videoTimestamp = -1, audioTimestamp = -1;

        // Standard mode can exclude file headers. Raw mode can confirm a
        // completed stream write without decoding its contents.
        public bool HasRecordedOutput
        {
            get { lock (this.sync) return this.checkMedia ? this.sawVideo || this.sawAudio : this.wrote; }
        }

        public void Start(double now, bool checkMedia)
        {
            lock (this.sync)
            {
                this.started = this.network = this.disk = this.video = this.audio = now;
                this.checkMedia = checkMedia;
                this.wrote = this.sawVideo = this.sawAudio = false;
                this.inputEnded = false;
                this.videoTimestamp = this.audioTimestamp = -1;
            }
        }

        // Call only after the write has completed, not when a frame is parsed.
        public bool Written(double now, int bytes, int videoTimestamp = -1, int audioTimestamp = -1)
        {
            if (bytes <= 0) return false;
            lock (this.sync)
            {
                var advanced = !this.checkMedia || videoTimestamp > this.videoTimestamp || audioTimestamp > this.audioTimestamp;
                this.disk = now;
                this.wrote = true;
                if (videoTimestamp >= 0 && videoTimestamp > this.videoTimestamp)
                {
                    this.video = now; this.sawVideo = true; this.videoTimestamp = videoTimestamp;
                }
                if (audioTimestamp >= 0 && audioTimestamp > this.audioTimestamp)
                {
                    this.audio = now; this.sawAudio = true; this.audioTimestamp = audioTimestamp;
                }
                return advanced;
            }
        }

        public void NewFile()
        {
            lock (this.sync) this.videoTimestamp = this.audioTimestamp = -1;
        }

        public void InputEnded()
        {
            lock (this.sync) this.inputEnded = true;
        }

        public void Received(double now)
        {
            lock (this.sync) this.network = Math.Max(this.network, now);
        }

        internal double NetworkSilence(double now)
        {
            lock (this.sync) return this.inputEnded ? 0 : now - this.network;
        }

        public string? Check(double now, uint networkTimeout)
        {
            lock (this.sync)
            {
                string? reason = null;
                if (!this.inputEnded && now - this.network >= Math.Max(1000, networkTimeout)) reason = "未收到直播数据";
                else if (now - this.disk >= (this.wrote ? ProgressTimeout : StartupTimeout)) reason = "录制文件停止写入";
                else if (this.checkMedia)
                {
                    if (!this.sawVideo && !this.sawAudio && now - this.started >= StartupTimeout) reason = "尚未写入有效音视频";
                    else if (this.sawVideo && now - this.video >= ProgressTimeout) reason = "视频时间停止推进";
                    else if (this.sawAudio && now - this.audio >= ProgressTimeout) reason = "音频时间停止推进";
                }
                return reason is null ? null : $"{reason}；距收包 {(now - this.network) / 1000:F1} 秒，距写入 {(now - this.disk) / 1000:F1} 秒，距视频推进 {(now - this.video) / 1000:F1} 秒，距音频推进 {(now - this.audio) / 1000:F1} 秒";
            }
        }
    }
}
