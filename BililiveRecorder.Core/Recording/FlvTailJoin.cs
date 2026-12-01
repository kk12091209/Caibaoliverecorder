using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Linq;
using BililiveRecorder.Flv;
using BililiveRecorder.Flv.Pipeline.Actions;

namespace BililiveRecorder.Core.Recording
{
    internal sealed class FlvTailJoin
    {
        private const int MaxPrimaryMarks = 2048;
        private const int CalibrationLifetimeSeconds = 30;
        private const int MaxBoundaryDistanceMs = 10000;
        private readonly Queue<FlvPacketMark> primaryMarks = new();
        private readonly BilibiliEncoderClock encoderClock = new();
        private (BilibiliRecordingSource Source, FlvSeamTimeline Timeline, long SavedAt)? previous;
        private long? submittedVideo, submittedAudio, lastInputDts;
        private bool continuous = true;

        internal void Remember(PreparedFlvBackup backup)
        {
            var timeline = backup.Input.Timeline;
            if (timeline.HasBoundary)
                this.previous = (backup.Source, timeline, Stopwatch.GetTimestamp());
        }

        internal FlvBackupFit EvaluateBackup(BilibiliRecordingSource source, FlvSeamTimeline timeline, IReadOnlyList<FlvPacketMark> written)
        {
            if (!this.continuous || this.submittedVideo is not long video || this.submittedAudio is not long audio ||
                !this.TryGetBoundary(source, timeline, out var nextVideo, out var nextAudio, out _))
                return FlvBackupFit.Unconfirmed;

            var writtenVideo = written.Where(mark => mark.IsVideo).Max(mark => (long?)mark.Pts);
            var writtenAudio = written.Where(mark => !mark.IsVideo).Max(mark => (long?)mark.Pts);
            // A prefix that starts earlier may also end earlier. It must reach
            // both written tails and cover any group already submitted to disk.
            if (writtenVideo is not long lastWrittenVideo || writtenAudio is not long lastWrittenAudio)
                return FlvBackupFit.Unconfirmed;
            var endVideo = nextVideo + (timeline.LastVideo!.Value - timeline.FirstVideo!.Value);
            var endAudio = nextAudio + (timeline.LastAudio!.Value - timeline.FirstAudio!.Value);
            if (endVideo < lastWrittenVideo && endAudio < lastWrittenAudio) return FlvBackupFit.Stale;
            return nextVideo <= lastWrittenVideo + 1 && nextAudio <= lastWrittenAudio + 1 &&
                endVideo >= video && endAudio >= audio &&
                written.Where(mark => mark.Pts >= (mark.IsVideo ? nextVideo : nextAudio))
                    .All(mark => timeline.ContainsPrimaryPacket(mark, nextVideo - timeline.FirstVideo!.Value))
                ? FlvBackupFit.CoversWrittenTail : FlvBackupFit.Unconfirmed;
        }

        internal bool Observe(PipelineDataAction data, PreparedFlvBackup? backup, out (int Video, int Audio, bool Aligned, bool Earlier) kept)
        {
            kept = default;
            var stamps = new FlvMediaStamp?[data.Tags.Count];
            for (var i = 0; i < data.Tags.Count; i++)
            {
                var tag = data.Tags[i];
                if (tag.BinaryData is not { } body || !body.TryGetBuffer(out var buffer) ||
                    !FlvMediaStamp.TryRead(tag.Type, buffer.Array!, buffer.Offset, buffer.Count, (uint)tag.Timestamp, out var stamp))
                    continue;

                stamps[i] = stamp;
                if (stamp.IsVideo && stamp.IsKeyframe)
                    this.encoderClock.ObserveKeyframe(buffer.Array!, buffer.Offset, buffer.Count, stamp.Dts);
                if (this.lastInputDts is long last && (stamp.Dts + 2000 < last || stamp.Dts > last + 20000))
                    this.continuous = false;
                this.lastInputDts = Math.Max(this.lastInputDts ?? stamp.Dts, stamp.Dts);
                if (!stamp.IsVideo || stamp.IsKeyframe)
                    this.primaryMarks.Enqueue(stamp.Fingerprint(buffer.Array!, buffer.Offset, buffer.Count));
                if (this.primaryMarks.Count > MaxPrimaryMarks)
                    this.primaryMarks.Dequeue();
            }

            if (backup is null) { this.RememberSubmitted(stamps); return true; }

            var aligned = this.TryGetBoundary(backup.Source, backup.Input.Timeline, out var nextVideo, out var nextAudio, out var noCommonPackets);
            // Without a trustworthy cut, seal the original input as a separate FLV.
            // A later group may still supply the matching packets needed to trim it.
            if (!this.continuous || this.submittedVideo is not long savedVideo || this.submittedAudio is not long savedAudio ||
                !aligned ||
                nextVideo - savedVideo > MaxBoundaryDistanceMs || nextAudio - savedAudio > MaxBoundaryDistanceMs)
            {
                if (this.continuous && !aligned && noCommonPackets && this.EntireGroupPrecedesBackup(stamps, backup.Input.Timeline))
                    kept = (stamps.Count(x => x!.Value.IsVideo), stamps.Count(x => !x!.Value.IsVideo), false, true);
                this.RememberSubmitted(stamps);
                return true;
            }
            var firstDroppedVideo = 0;
            var videoEnd = long.MinValue;
            var audioStep = EstimateStep(stamps, false);
            if (nextVideo > savedVideo || nextAudio > savedAudio)
            {
                var videoStep = EstimateStep(stamps, true);
                if (videoStep == 0 || audioStep == 0)
                {
                    this.RememberSubmitted(stamps);
                    return true;
                }
                var audioEnd = stamps.OfType<FlvMediaStamp>().Where(x => !x.IsVideo && x.Pts > savedAudio && x.Pts < nextAudio)
                    .Select(x => x.Pts + audioStep).DefaultIfEmpty(long.MinValue).Max();
                firstDroppedVideo = stamps.Length;
                for (var i = 0; i < stamps.Length; i++)
                {
                    if (stamps[i] is not { IsVideo: true } video) continue;
                    var end = video.Pts + videoStep;
                    // A later B-frame may depend on the first excluded frame.
                    if (video.Pts <= savedVideo || video.Pts >= nextVideo || end > audioEnd + 1)
                    {
                        firstDroppedVideo = i;
                        break;
                    }
                    videoEnd = Math.Max(videoEnd, end);
                }
                var keptAudioEnd = stamps.OfType<FlvMediaStamp>().Where(x => !x.IsVideo && x.Pts > savedAudio &&
                    x.Pts < nextAudio && x.Pts + audioStep <= videoEnd + 1)
                    .Select(x => x.Pts + audioStep).DefaultIfEmpty(long.MinValue).Max();
                if (keptAudioEnd == long.MinValue || videoEnd - keptAudioEnd > videoStep + 1)
                {
                    firstDroppedVideo = 0;
                    videoEnd = long.MinValue;
                }
            }

            var keep = new bool[stamps.Length];
            var offset = nextVideo - backup.Input.Timeline.FirstVideo!.Value;
            for (var i = 0; i < stamps.Length; i++)
            {
                if (stamps[i] is not { } media)
                {
                    this.RememberSubmitted(stamps);
                    return true;
                }
                keep[i] = media.IsVideo ? i < firstDroppedVideo : media.Pts > savedAudio &&
                    media.Pts < nextAudio && media.Pts + audioStep <= videoEnd + 1;
                if (keep[i]) continue;

                // Shared keyframes and a clock offset do not prove the intervening
                // packets exist on both tracks. Verify each omission before changing the GOP.
                var body = data.Tags[i].BinaryData!;
                body.TryGetBuffer(out var bytes);
                if (!backup.Input.Timeline.ContainsPrimaryPacket(media.Fingerprint(bytes.Array!, bytes.Offset, bytes.Count), offset))
                {
                    this.RememberSubmitted(stamps);
                    return true;
                }
            }

            kept = (0, 0, true, false);
            var tags = new List<Tag>(data.Tags.Count);
            for (var i = 0; i < data.Tags.Count; i++)
            {
                if (!keep[i])
                {
                    data.Tags[i].BinaryData?.Dispose();
                    continue;
                }
                tags.Add(data.Tags[i]);
                var media = stamps[i]!.Value;
                if (media.IsVideo)
                {
                    kept.Video++;
                    this.submittedVideo = Math.Max(this.submittedVideo!.Value, media.Pts);
                }
                else
                {
                    kept.Audio++;
                    this.submittedAudio = Math.Max(this.submittedAudio!.Value, media.Pts);
                }
            }
            data.Tags = tags;
            return tags.Count > 0;
        }

        private void RememberSubmitted(FlvMediaStamp?[] stamps)
        {
            foreach (var stamp in stamps)
                if (stamp is { } media)
                {
                    if (media.IsVideo) this.submittedVideo = Math.Max(this.submittedVideo ?? media.Pts, media.Pts);
                    else this.submittedAudio = Math.Max(this.submittedAudio ?? media.Pts, media.Pts);
                }
        }

        private bool EntireGroupPrecedesBackup(FlvMediaStamp?[] stamps, FlvSeamTimeline backup)
        {
            if (!backup.HasBoundary || stamps.Any(s => !s.HasValue) ||
                this.submittedVideo is not long savedVideo || this.submittedAudio is not long savedAudio)
                return false;
            var video = stamps.OfType<FlvMediaStamp>().Where(s => s.IsVideo).ToArray();
            var audio = stamps.OfType<FlvMediaStamp>().Where(s => !s.IsVideo).ToArray();
            if (video.Length < 3 || audio.Length < 3 || !video[0].IsKeyframe ||
                video.Min(s => s.Pts) - savedVideo is <= 0 or > 200 || audio.Min(s => s.Pts) - savedAudio is <= 0 or > 200)
                return false;
            var lastVideo = video.Max(s => s.Pts);
            var lastAudio = audio.Max(s => s.Pts);
            var videoStep = EstimateStep(stamps, true);
            var audioStep = EstimateStep(stamps, false);
            if (videoStep == 0 || audioStep == 0 || Math.Abs(lastVideo - lastAudio) > 200) return false;
            return this.encoderClock.EndsBefore(video[0].Dts, Math.Max(lastVideo + videoStep, lastAudio + audioStep),
                backup.EncoderClock, Math.Min(backup.FirstVideo!.Value, backup.FirstAudio!.Value));
        }

        private bool TryGetBoundary(BilibiliRecordingSource source, FlvSeamTimeline current, out long video, out long audio, out bool noCommonPackets)
        {
            video = audio = 0;
            noCommonPackets = false;
            if (!current.HasBoundary) return false;

            var match = MatchClock(this.primaryMarks, current.Marks, out var offset);
            if (match == ClockMatch.Conflict) return false;
            noCommonPackets = match == ClockMatch.Insufficient && offset is null;
            if (match == ClockMatch.Insufficient)
            {
                // Only reuse a recent proof from the same delivery path whose two clocks
                // continue forward. A raw timestamp alone is never an alignment proof.
                if (this.previous is not { } old || old.Source.Route != source.Route ||
                    old.Source.CurrentQn != source.CurrentQn ||
                    !string.Equals(new Uri(old.Source.Url).AbsolutePath, new Uri(source.Url).AbsolutePath, StringComparison.Ordinal) ||
                    Stopwatch.GetTimestamp() - old.SavedAt > Stopwatch.Frequency * CalibrationLifetimeSeconds ||
                    current.FirstVideo <= old.Timeline.LastVideo || current.FirstAudio <= old.Timeline.LastAudio ||
                    MatchClock(this.primaryMarks, old.Timeline.Marks, out var priorOffset) != ClockMatch.Confirmed ||
                    priorOffset is not long calibrated || Math.Abs(calibrated) > 1 ||
                    offset is long observed && Math.Abs(observed - calibrated) > 1)
                    return false;
                offset = calibrated;
            }

            video = current.FirstVideo!.Value + offset!.Value;
            audio = current.FirstAudio!.Value + offset.Value;
            return true;
        }

        internal enum ClockMatch { Insufficient, Conflict, Confirmed }

        internal static ClockMatch MatchClock(IEnumerable<FlvPacketMark> main, IEnumerable<FlvPacketMark> backup, out long? offset)
        {
            var primary = Unique(main);
            var candidate = Unique(backup);
            int video = 0, audio = 0;
            offset = null;
            foreach (var entry in candidate)
            {
                if (entry.Value is not long other || !primary.TryGetValue(entry.Key, out var local) || local is not long ours)
                    continue;

                var delta = ours - other;
                if (offset.HasValue && Math.Abs(offset.Value - delta) > 1) return ClockMatch.Conflict;
                offset ??= delta;
                if (entry.Key.Video) video++; else audio++;
            }

            return video < 1 || audio < 2 ? ClockMatch.Insufficient : ClockMatch.Confirmed;
        }

        private static Dictionary<(bool Video, ulong Hash), long?> Unique(IEnumerable<FlvPacketMark> marks)
        {
            var result = new Dictionary<(bool, ulong), long?>();
            foreach (var mark in marks)
            {
                var key = (mark.IsVideo, mark.Hash);
                result[key] = result.ContainsKey(key) ? null : mark.Pts;
            }
            return result;
        }

        private static long EstimateStep(IEnumerable<FlvMediaStamp?> stamps, bool video)
        {
            var times = stamps.OfType<FlvMediaStamp>().Where(x => x.IsVideo == video).Select(x => x.Pts).Distinct().OrderBy(x => x).ToArray();
            var differences = times.Skip(1).Zip(times, (next, prev) => next - prev).Where(d => d >= 5 && d <= 200).OrderBy(x => x).ToArray();
            return differences.Length >= 2 ? differences[differences.Length / 2] : 0;
        }

    }
}
