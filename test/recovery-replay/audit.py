"""Verify FLV recording boundaries against the original AVC/AAC replay with FFmpeg."""
import argparse
import json
import subprocess
from bisect import bisect_left
from collections import Counter, defaultdict
from dataclasses import dataclass
from pathlib import Path


@dataclass(frozen=True)
class Packet:
    digest: str
    dts: int
    pts: int
    duration: int
    ordinal: int
    end_byte: int


def probe(command, path):
    args = ["-show_packets", "-show_data_hash", "sha256", "-show_entries",
            "packet=stream_index,dts,pts,duration,data_hash,pos,size:stream=index,codec_type,time_base,codec_name",
            "-of", "json", str(path)]
    data = json.loads(subprocess.check_output([command, "-v", "error", *args]))
    types = {s["index"]: s["codec_type"] for s in data["streams"]
             if s["codec_type"] in ("audio", "video")}
    if (sorted(s["codec_name"] for s in data["streams"] if s["index"] in types) != ["aac", "h264"] or
            any(s["time_base"] != "1/1000" for s in data["streams"] if s["index"] in types)):
        raise ValueError(f"Expected two FLV audio/video tracks with millisecond timestamps in {path}")
    tracks = {"audio": [], "video": []}
    for ordinal, p in enumerate(p for p in data["packets"] if p["stream_index"] in types):
        track = types[p["stream_index"]]
        # FFprobe gives the FLV tag offset and elementary payload size. Include
        # the 11-byte tag header, 4-byte trailer and AVC/AAC transport prefix.
        end = int(p["pos"]) + int(p["size"]) + 15 + (5 if track == "video" else 2)
        tracks[track].append(Packet(p["data_hash"], int(p["dts"]), int(p["pts"]),
                                    int(p.get("duration", 0)), ordinal, end))
    return tracks


def locate(reference, recorded, locations):
    # Identical silent AAC packets may occur at several points in the reference.
    # Use an adjacent unique match and its clock offset, never the first occurrence.
    anchors = [i for i, p in enumerate(recorded) if len(locations.get(p.digest, ())) == 1]
    result = []
    for i, p in enumerate(recorded):
        candidates = locations.get(p.digest, ())
        if len(candidates) != 1:
            near = bisect_left(anchors, i)
            expected = set()
            for j in anchors[max(0, near - 1):near + 1]:
                anchor = recorded[j]
                ref_dts = reference[locations[anchor.digest][0]].dts
                expected.add(ref_dts + p.dts - anchor.dts)
            candidates = [k for k in candidates if reference[k].dts in expected]
        if len(candidates) != 1:
            raise ValueError(f"Cannot unambiguously match output packet {i} ({p.digest})")
        result.append(candidates[0])
    return result


def relative_av_offset(offsets):
    audio_times = [dts for dts, _ in offsets["audio"]]
    if not audio_times:
        raise ValueError("Missing audio for the AV time comparison")
    differences = []
    for dts, offset in offsets["video"]:
        at = bisect_left(audio_times, dts)
        peers = offsets["audio"][max(0, at - 1):at + 1]
        time, audio_offset = min(peers, key=lambda pair: abs(pair[0] - dts))
        if abs(time - dts) <= 75:
            differences.append(offset - audio_offset)
    if not differences:
        raise ValueError("No nearby reference audio/video packets for timestamp comparison")
    return {"paired_video": len(differences), "min_ms": min(differences), "max_ms": max(differences)}


def audit(reference_file, parts, ffprobe="ffprobe", ffmpeg="ffmpeg", events=()):
    reference = probe(ffprobe, reference_file)
    counts = {track: Counter() for track in reference}
    indices = {track: defaultdict(list) for track in reference}
    for track, packets in reference.items():
        for i, p in enumerate(packets):
            indices[track][p.digest].append(i)
    report = {"parts": [], "tracks": {}, "faults": []}
    faults = [e for e in events if e["kind"] == "fault"]
    for e in faults:
        report["faults"].append({"mode": e["mode"], "route": e["route"], "fault_at": e["at"],
                                 "first_new_audio_s": None, "first_new_video_s": None})
    for path in parts:
        subprocess.run([ffmpeg, "-v", "error", "-xerror", "-nostdin", "-threads", "2", "-i",
                        str(path), "-map", "0:v:0", "-map", "0:a:0", "-f", "null", "-"], check=True)
        offsets = {}
        row = {"file": path.name}
        sizes = [(e["bytes"], e["at"]) for e in events if e["kind"] == "file_size" and e["file"] == path.name]
        for track, packets in probe(ffprobe, path).items():
            ref = reference[track]
            found = locate(ref, packets, indices[track])
            if not found:
                raise ValueError(f"No {track} packets in {path}")
            counts[track].update(found)
            offsets[track] = sorted((ref[k].dts, p.pts - ref[k].pts) for k, p in zip(found, packets))
            for fault, timing in zip(faults, report["faults"]):
                packet = next((p for k, p in zip(found, packets) if ref[k].ordinal >= fault["first_blocked"]), None)
                if packet is None:
                    continue
                observation = bisect_left(sizes, (packet.end_byte, -1))
                if observation < len(sizes):
                    seconds = round(sizes[observation][1] - fault["at"], 3)
                    field = "first_new_" + track + "_s"
                    if seconds >= 0 and (timing[field] is None or seconds < timing[field]):
                        timing[field] = seconds
            row[track] = {"first": found[0], "last": found[-1], "packets": len(found),
                          "out_of_order": sum(b < a for a, b in zip(found, found[1:]))}
        row["added_av_offset"] = relative_av_offset(offsets)
        report["parts"].append(row)
    for track, ref in reference.items():
        freq = counts[track]
        first, last = min(freq), max(freq)
        missing = [i for i in range(first, last) if i not in freq]
        end_dts = ref[-1].dts + ref[-1].duration
        joins = []
        for a, b in zip(report["parts"], report["parts"][1:]):
            after = a[track]["last"] + 1
            start = b[track]["first"]
            expected_dts = ref[after].dts if after < len(ref) else end_dts
            joins.append({"signed_packets": start - after, "signed_ms": ref[start].dts - expected_dts})
        report["tracks"][track] = {"reference": len(ref), "recorded": sum(freq.values()),
                                   "missing_inside": len(missing),
                                   "missing_ms": sum(ref[i + 1].dts - ref[i].dts for i in missing),
                                   "duplicate": sum(count - 1 for count in freq.values()),
                                   "head": first, "head_ms": ref[first].dts - ref[0].dts,
                                   "tail": len(ref) - last - 1,
                                   "tail_ms": end_dts - ref[last + 1].dts if last + 1 < len(ref) else 0,
                                   "joins": joins}
    return report


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("run", type=Path, help="directory containing reference.flv and outputs")
    parser.add_argument("--ffprobe", default="ffprobe")
    parser.add_argument("--ffmpeg", default="ffmpeg")
    parser.add_argument("--parts", nargs="+", type=Path, help="override chronological output order")
    args = parser.parse_args()
    files = args.parts or sorted((args.run / "outputs").rglob("*.flv"), key=lambda path: path.name)
    if not files:
        parser.error("No recorded FLV files")
    events_path = args.run / "events.json"
    events = json.loads(events_path.read_text(encoding="utf-8")) if events_path.exists() else ()
    results = audit(args.run / "reference.flv", files, args.ffprobe, args.ffmpeg, events)
    (args.run / "audit.json").write_text(json.dumps(results, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
    print(json.dumps(results["tracks"], ensure_ascii=False))
