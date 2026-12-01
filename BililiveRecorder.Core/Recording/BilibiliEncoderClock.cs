using System;
using System.Buffers.Binary;
using System.Linq;
using System.Text;
using Newtonsoft.Json;
using Newtonsoft.Json.Linq;

namespace BililiveRecorder.Core.Recording
{
    // The transcoder inserts this user-data SEI before the CDN remuxes the FLV.
    // Its processing clock can establish a conservative ordering, not a frame-exact offset.
    internal sealed class BilibiliEncoderClock
    {
        private const int MaximumSeiSize = 32 * 1024;
        private const int MaximumAnchorDistanceMs = 10000;
        private const int MaximumClockDriftMs = 180;
        private const int SeparationMarginMs = 500;
        private static readonly byte[] Marker = Encoding.ASCII.GetBytes("BVCLIVESTREAMHOP");
        private sealed record Encoder(string Host, string Cluster, string Version);
        private sealed record Anchor(Encoder Encoder, long InputClock, long OutputClock, long Dts);
        private Anchor? previous, last;
        private Anchor? opening, second;
        private bool trackOpening;

        internal BilibiliEncoderClock(bool trackOpening = false) => this.trackOpening = trackOpening;

        internal void ObserveKeyframe(byte[] bytes, int start, int length, long dts)
        {
            var next = ReadAnchor(bytes.AsSpan(start + 5, length - 5), dts);
            this.previous = next != null && this.last != null && next.Encoder == this.last.Encoder &&
                next.Dts - this.last.Dts is >= 250 and <= MaximumAnchorDistanceMs &&
                Math.Abs((next.InputClock - this.last.InputClock) - (next.Dts - this.last.Dts)) <= MaximumClockDriftMs &&
                Math.Abs((next.OutputClock - this.last.OutputClock) - (next.Dts - this.last.Dts)) <= 400
                ? this.last : null;
            if (this.trackOpening)
            {
                if (next == null || (this.last != null && this.previous == null))
                {
                    this.trackOpening = false;
                    this.opening = this.second = null;
                }
                else if (this.last == null) this.opening = next;
                else this.second ??= next;
            }
            this.last = next;
        }

        internal bool EndsBefore(long primaryKeyframeDts, long primaryEnd, BilibiliEncoderClock backup, long backupStart)
        {
            if (this.previous is not { } a0 || this.last is not { } a1 ||
                backup.opening is not { } b0 || backup.second is not { } b1 || a1.Encoder != b0.Encoder ||
                primaryKeyframeDts != a1.Dts || primaryEnd - a1.Dts is < 0 or > MaximumAnchorDistanceMs ||
                Math.Abs(backupStart - b0.Dts) > 250 || b0.InputClock - a1.InputClock is <= 0 or > MaximumAnchorDistanceMs)
                return false;

            // Evaluate both calibrations on each side. Leave a further margin for
            // transcoder scheduling and timestamp reordering before retaining a group.
            bool Separated(long aFirst, long aLast, long bFirst, long bLast) =>
                primaryEnd + Math.Max(aFirst - a0.Dts, aLast - a1.Dts) + SeparationMarginMs <
                backupStart + Math.Min(bFirst - b0.Dts, bLast - b1.Dts);
            return Separated(a0.InputClock, a1.InputClock, b0.InputClock, b1.InputClock) &&
                Separated(a0.OutputClock, a1.OutputClock, b0.OutputClock, b1.OutputClock);
        }

        private static Anchor? ReadAnchor(ReadOnlySpan<byte> avc, long dts)
        {
            // Support four-byte AVCC lengths. An unknown encoding or ambiguous
            // marker simply leaves this optional observation unavailable.
            Anchor? found = null;
            var hasIdr = false;
            for (var i = 0; avc.Length >= 4 && i < 128; i++)
            {
                var count = BinaryPrimitives.ReadInt32BigEndian(avc);
                if (count <= 0 || count > avc.Length - 4) return null;
                var nal = avc.Slice(4, count);
                avc = avc.Slice(4 + count);
                if ((nal[0] & 0x9f) == 5 && count > 1) hasIdr = true;
                if ((nal[0] & 0x9f) != 6 || count > MaximumSeiSize || nal.IndexOf(Marker) < 0) continue;
                if (!ReadSei(nal.Slice(1), dts, ref found)) return null;
            }
            return avc.IsEmpty && hasIdr ? found : null;
        }

        private static bool ReadSei(ReadOnlySpan<byte> encoded, long dts, ref Anchor? found)
        {
            // Header sizes count RBSP bytes, excluding emulation-prevention bytes.
            var rbsp = encoded.ToArray();
            int used = 0, zeroes = 0;
            foreach (var b in encoded)
            {
                if (zeroes == 2 && b == 3) { zeroes = 0; continue; }
                rbsp[used++] = b;
                zeroes = b == 0 ? Math.Min(2, zeroes + 1) : 0;
            }
            var pos = 0;
            while (pos < used)
            {
                if (pos == used - 1 && rbsp[pos] == 128) return true;
                if (!ReadField(rbsp, used, ref pos, out var type) || !ReadField(rbsp, used, ref pos, out var size) ||
                    size > used - pos) return false;
                if (type == 5 && size > Marker.Length && rbsp.AsSpan(pos, Marker.Length).SequenceEqual(Marker))
                {
                    if (found != null) return false;
                    found = ParseHop(rbsp, pos + Marker.Length, size - Marker.Length, dts);
                    if (found == null) return false;
                }
                pos += size;
            }
            return false;
        }

        private static bool ReadField(byte[] bytes, int end, ref int pos, out int value)
        {
            value = 0;
            while (pos < end)
            {
                var b = bytes[pos++];
                value += b;
                if (b != 255) return true;
            }
            return false;
        }

        private static Anchor? ParseHop(byte[] bytes, int start, int length, long dts)
        {
            try
            {
                var hops = JArray.Parse(Encoding.UTF8.GetString(bytes, start, length),
                    new JsonLoadSettings { DuplicatePropertyNameHandling = DuplicatePropertyNameHandling.Error });
                var inputs = hops.OfType<JObject>().Where(h => (string?)h["desc"] == "before-dec").Take(2).ToArray();
                var outputs = hops.OfType<JObject>().Where(h => (string?)h["desc"] == "after-enc").Take(2).ToArray();
                if (inputs.Length != 1 || outputs.Length != 1) return null;
                var input = inputs[0];
                var output = outputs[0];
                var encoder = ReadEncoder(input);
                if (encoder == null || encoder != ReadEncoder(output) || !TryReadClock(input, out var arrival) ||
                    !TryReadClock(output, out var encoded) || encoded - arrival is < 0 or > 2000)
                    return null;
                return new(encoder, arrival, encoded, dts);
            }
            catch (JsonException) { return null; }
            catch (ArgumentException) { return null; }
        }

        private static Encoder? ReadEncoder(JObject hop)
        {
            if ((string?)hop["author"] != "transcoder" ||
                hop["host"]?.Type != JTokenType.String || hop["cluster"]?.Type != JTokenType.String ||
                hop["author_ver"]?.Type != JTokenType.String) return null;
            var host = (string)hop["host"]!;
            var cluster = (string)hop["cluster"]!;
            var version = (string)hop["author_ver"]!;
            return string.IsNullOrWhiteSpace(host) || string.IsNullOrWhiteSpace(cluster) || string.IsNullOrWhiteSpace(version)
                ? null : new(host, cluster, version);
        }

        private static bool TryReadClock(JObject hop, out long clock)
        {
            clock = 0;
            return hop["curr_ms"]?.Type == JTokenType.Integer && hop["buffer_ms"]?.Type == JTokenType.Integer &&
                hop["buffer_ms"]!.ToString() == "0" && long.TryParse(hop["curr_ms"]!.ToString(), out clock) &&
                clock is >= 946684800000 and <= 4102444800000;
        }
    }
}
