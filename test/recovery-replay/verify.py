#!/usr/bin/env python3
"""Packaged CLI smoke check with generated, reproducible local video and audio."""
import argparse
import json
import subprocess
import sys
from pathlib import Path

from audit import audit
from run import Sample, SCENARIOS


def verify(directory, scenario, ffprobe, ffmpeg):
    parts = sorted((directory / 'outputs').rglob('*.flv'), key=lambda p: p.name)
    reference = directory / 'reference.flv'
    result = audit(reference, parts, ffprobe, ffmpeg)
    (directory / 'audit.json').write_text(json.dumps(result, indent=2), encoding='utf-8')
    events = json.loads((directory / 'events.json').read_text(encoding='utf-8'))
    missing = {'video': 0, 'audio': 0}
    faults = [e for e in events if e['kind'] == 'fault']
    if scenario == 'first-503':
        requests = [e for e in events if e['kind'] == 'request' and e['at'] < SCENARIOS[scenario]]
        order = [(e['route'], e['status']) for e in requests]
        # C may use its own retry while B is still obtaining usable pictures.
        status_by_route = {route: [status for key, status in order if key == route] for route in 'ABC'}
        if (len(parts) != 2 or order[:1] != [('A', 200)] or len(order) not in (4, 5) or
                status_by_route['A'] != [200] or status_by_route['B'] != [503, 200] or
                status_by_route['C'] not in ([503], [503, 503]) or
                any(route not in status_by_route for route, _ in order)):
            raise AssertionError(f'Expected two recordings and at most one retry per backup, got {order}')
        # Baseline cold retry follows the ~8 s watchdog and the primary catch-up period.
        # The extra attempt should fit in the original warmup probe's deadline.
        failed, successful = [e for e in requests if e['route'] == 'B']
        if successful['at'] - failed['at'] > 4.5:
            raise AssertionError(f'Backup was only retried after normal recovery: {requests}')
        join = next(e for e in events if e['kind'] == 'join' and e['route'] == 'B')
        sample = Sample(reference, 0, SCENARIOS[scenario])
        for frame in sample.frames[faults[0]['first_blocked']:join['first_index']]:
            missing['video' if frame[0] == 9 else 'audio'] += 1
    elif len(parts) != 1 or [e['duration'] for e in faults] != [1, 3, 6]:
        raise AssertionError('Expected all three short interruptions within the original file')
    for track, metrics in result['tracks'].items():
        if (metrics['missing_inside'] != missing[track] or metrics['duplicate'] or metrics['head'] or metrics['tail']):
            raise AssertionError(f'{track} discontinuity beyond source coverage: expected {missing[track]}, got {metrics}')
    for row in result['parts']:
        av = row['added_av_offset']
        if row['video']['out_of_order'] or row['audio']['out_of_order'] or max(abs(av[k]) for k in ('min_ms', 'max_ms')) > 1:
            raise AssertionError(f'Packet order or relative AV timestamps changed: {row}')
    print(f"{scenario}: {len(parts)} closed files, missing={missing}, no extra gaps, overlap or AV shift")


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--cli', type=Path, required=True)
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--ffmpeg', default='ffmpeg')
    parser.add_argument('--ffprobe', default='ffprobe')
    args = parser.parse_args()
    for case in ('first-503', 'short'):
        dest = args.output.resolve() / case
        subprocess.run([sys.executable, Path(__file__).with_name('run.py'), '--cli', args.cli.resolve(),
                        '--scenario', case, '--ffmpeg', args.ffmpeg, '--output', dest], check=True)
        verify(dest, case, args.ffprobe, args.ffmpeg)
