using System;
using BililiveRecorder.Flv;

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
        private InputTrack inputVideo, inputAudio;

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
                this.inputVideo = this.inputAudio = default;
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

        internal bool MediaReceived(double now, TagType track, int timestamp)
        {
            lock (this.sync)
            {
                if (this.inputEnded) return false;
                return track switch
                {
                    TagType.Video => this.inputVideo.Observe(now, timestamp),
                    TagType.Audio => this.inputAudio.Observe(now, timestamp),
                    _ => false,
                };
            }
        }

        internal double MediaSilence(double now)
        {
            lock (this.sync) return this.GetMediaSilence(now);
        }

        internal bool BothInputTracksStalled(double now, uint timeout)
        {
            lock (this.sync)
                return !this.inputEnded && this.inputVideo.Silence(now) >= timeout && this.inputAudio.Silence(now) >= timeout;
        }

        private double GetMediaSilence(double now) => this.inputEnded ? 0 :
            Math.Max(this.inputVideo.Silence(now), this.inputAudio.Silence(now));

        internal MediaPosition CaptureInputProgress()
        {
            lock (this.sync) return new(this.inputVideo.Position, this.inputAudio.Position);
        }

        internal bool HasInputCaughtUp(double now, MediaPosition origin, int minimumAdvanceMs, int freshnessMs)
        {
            lock (this.sync)
            {
                return !this.inputEnded &&
                    (origin.Video.Timestamp.HasValue || origin.Audio.Timestamp.HasValue) &&
                    now - this.network <= freshnessMs &&
                    this.GetMediaSilence(now) <= freshnessMs &&
                    this.inputVideo.HasAdvancedFrom(origin.Video, minimumAdvanceMs) &&
                    this.inputAudio.HasAdvancedFrom(origin.Audio, minimumAdvanceMs);
            }
        }

        internal readonly record struct MediaPosition(TrackPosition Video, TrackPosition Audio);

        internal readonly record struct TrackPosition(int? Timestamp, int Discontinuity);

        private struct InputTrack
        {
            // Match the FLV pipeline's timestamp-jump tolerance. A timestamp
            // jump establishes a new baseline, but cannot prove catch-up.
            private const int TimelineJumpMs = 500;
            private int? timestamp;
            private double advancedAt;
            private int discontinuity;

            internal TrackPosition Position => new(this.timestamp, this.discontinuity);

            internal double Silence(double now) => this.timestamp.HasValue ? now - this.advancedAt : 0;

            internal bool Observe(double now, int timestamp)
            {
                if (this.timestamp is int previous)
                {
                    var delta = unchecked(timestamp - previous);
                    if (delta is < -TimelineJumpMs or > TimelineJumpMs)
                    {
                        this.discontinuity++;
                        this.timestamp = timestamp;
                        // A forward jump still means the input is advancing,
                        // for example on a low-frame-rate source.
                        if (delta < 0) return false;
                    }
                    if (delta <= 0) return false;
                }

                this.timestamp = timestamp;
                this.advancedAt = now;
                return true;
            }

            internal bool HasAdvancedFrom(TrackPosition origin, int minimumAdvanceMs) =>
                origin.Timestamp is not int previous ||
                (this.timestamp is int current && this.discontinuity == origin.Discontinuity &&
                    unchecked(current - previous) >= minimumAdvanceMs);
        }

        public string? Check(double now, uint networkTimeout)
        {
            lock (this.sync)
            {
                string? reason = null;
                if (!this.inputEnded && now - this.network >= Math.Max(1000, networkTimeout)) reason = "未收到直播数据";
                else if (this.WritesStalled(now)) reason = "录制文件停止写入";
                else if (this.checkMedia)
                {
                    if (!this.sawVideo && !this.sawAudio && now - this.started >= StartupTimeout) reason = "尚未写入有效音视频";
                    else if (this.sawVideo && now - this.video >= ProgressTimeout) reason = "视频时间停止推进";
                    else if (this.sawAudio && now - this.audio >= ProgressTimeout) reason = "音频时间停止推进";
                }
                return reason is null ? null : $"{reason}；距收包 {(now - this.network) / 1000:F1} 秒，距写入 {(now - this.disk) / 1000:F1} 秒，距视频推进 {(now - this.video) / 1000:F1} 秒，距音频推进 {(now - this.audio) / 1000:F1} 秒";
            }
        }

        internal bool WritesStalled(double now)
        {
            lock (this.sync) return now - this.disk >= (this.wrote ? ProgressTimeout : StartupTimeout);
        }
    }
}
