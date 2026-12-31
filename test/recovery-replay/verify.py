#!/usr/bin/env python3
"""Packaged CLI smoke check with generated, reproducible local video and audio."""
import argparse
import json
import subprocess
import sys
from pathlib import Path

from audit import audit
from run import Sample, SCENARIOS


def verify(directory, scenario, ffprobe, ffmpeg, capture=False):
    parts = sorted((directory / 'outputs').rglob('*.flv'), key=lambda p: p.name)
    reference = directory / 'reference.flv'
    events = json.loads((directory / 'events.json').read_text(encoding='utf-8'))
    result = audit(reference, parts, ffprobe, ffmpeg, events)
    (directory / 'audit.json').write_text(json.dumps(result, indent=2), encoding='utf-8')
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
    elif scenario in ('short', 'catch-up'):
        pauses = [1, 3, 6] if scenario == 'short' else [9]
        if len(parts) != 1 or [e['duration'] for e in faults] != pauses:
            raise AssertionError('Expected a single complete recording after the primary caught up')
    elif not capture:
        raise ValueError('Extended checks target the independent writer')
    elif scenario in ('all-down', 'manual-stop'):
        if len(parts) != 1 or not faults:
            raise AssertionError('A failed probe must not create a second file')
        if scenario == 'manual-stop' and not any(e['kind'] == 'manual_stop_ack' for e in events):
            raise AssertionError('Stop was not acknowledged')
        sample = Sample(reference, 0, SCENARIOS[scenario])
        for frame in sample.frames[faults[0]['first_blocked']:]:
            missing['video' if frame[0] == 9 else 'audio'] += 1
    else:
        sample = Sample(reference, 0, SCENARIOS[scenario])
        # Count only the part that neither the original nor the replacement
        # actually supplied. Ignore a stale cached burst ending before the cut.
        joins = [e for e in events if e['kind'] == 'join' and e['route'] == 'B' and
                 e['first_index'] >= faults[0]['first_blocked']]
        if len(joins) != 1 or len(parts) != 2:
            raise AssertionError(f'Expected one fresh recovery and no redundant split: {joins}')
        for frame in sample.frames[faults[0]['first_blocked']:joins[0]['first_index']]:
            missing['video' if frame[0] == 9 else 'audio'] += 1
        if scenario == 'double-cut':
            resumed = [e for e in events if e['kind'] == 'join' and e['route'] == 'A']
            if len(faults) != 2 or len(resumed) != 2 or resumed[1]['first_index'] >= faults[1]['first_blocked']:
                raise AssertionError('Expected a partial GOP overlap on the recovered primary')
    terminal = scenario in ('all-down', 'manual-stop')
    for track, metrics in result['tracks'].items():
        inside, tail = (0, missing[track]) if terminal else (missing[track], 0)
        if (metrics['missing_inside'] != inside or metrics['duplicate'] or metrics['head'] or metrics['tail'] != tail):
            raise AssertionError(f'{track} discontinuity beyond source coverage: expected {missing[track]}, got {metrics}')
    for row in result['parts']:
        av = row['added_av_offset']
        if row['video']['out_of_order'] or row['audio']['out_of_order'] or max(abs(av[k]) for k in ('min_ms', 'max_ms')) > 1:
            raise AssertionError(f'Packet order or relative AV timestamps changed: {row}')
    print(f"{scenario}: {len(parts)} closed files, missing={missing}, no extra gaps, overlap or AV shift")


if __name__ == '__main__':
    parser = argparse.ArgumentParser(description=__doc__)
    engine = parser.add_mutually_exclusive_group(required=True)
    engine.add_argument('--cli', type=Path)
    engine.add_argument('--capture', type=Path, help='Node executable for the independent recorder')
    parser.add_argument('--all', action='store_true', help='also check extended fault cases with --capture')
    parser.add_argument('--output', type=Path, required=True)
    parser.add_argument('--ffmpeg', default='ffmpeg')
    parser.add_argument('--ffprobe', default='ffprobe')
    args = parser.parse_args()
    if args.all and not args.capture:
        parser.error('--all requires --capture')
    selector = '--capture' if args.capture else '--cli'
    for case in SCENARIOS if args.all else ('first-503', 'short'):
        dest = args.output.resolve() / case
        subprocess.run([sys.executable, Path(__file__).with_name('run.py'), selector, (args.capture or args.cli).resolve(),
                        '--scenario', case, '--ffmpeg', args.ffmpeg, '--output', dest], check=True)
        verify(dest, case, args.ffprobe, args.ffmpeg, capture=bool(args.capture))
