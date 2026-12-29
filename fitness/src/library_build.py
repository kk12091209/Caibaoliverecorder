"""Offline and web targets share the same source of truth and content checks."""
import json
import re
from pathlib import Path

SRC = Path(__file__).resolve().parent
SETS = (
    'exercises', 'barbell', 'dumbbell', 'legs', 'core', 'extras', 'arms', 'upper',
    'lower', 'abs', 'hips', 'stations', 'cardio', 'racks', 'leggear', 'uppergear',
    'functional', 'dbplus', 'bbplus', 'pulley', 'moregear', 'bodyplus', 'pushset',
    'midset', 'legset', 'stationsplus',
)


def read(filename):
    return (SRC / filename).read_text(encoding='utf-8')


def load_library(verbose=False):
    if not __debug__:
        raise RuntimeError('Run without -O to keep all fitness catalog checks enabled.')
    guide = json.loads(read('catalog.json'))
    entries, videos = {}, {}
    for name in SETS:
        clips = 'videos' if name == 'exercises' else name + '-videos'
        movements = json.loads(read(name + '.json'))
        media = json.loads(read(clips + '.json'))
        assert movements.keys() == media.keys(), name
        assert not entries.keys() & movements.keys(), name
        entries.update(movements)
        videos.update(media)
    validate_equipment(guide, entries)
    validate_routes(guide, entries, verbose)
    attach_videos(entries, videos)
    pictures = {}
    for machine in guide['machines']:
        if not re.fullmatch('[a-zA-Z0-9_-]+', machine):
            raise ValueError('Invalid equipment ID: ' + machine)
        pictures[machine] = {
            'small': f'equipment/thumb/{machine}.webp',
            'full': f'equipment/{machine}.webp',
        }
        for filename in pictures[machine].values():
            with (SRC / filename).open('rb') as image:
                header = image.read(12)
            if header[:4] != b'RIFF' or header[8:] != b'WEBP':
                raise ValueError('Invalid WebP: ' + filename)
    return guide, entries, pictures


def validate_equipment(guide, entries):
    machines = guide['machines']
    typed = [key for group in guide['types'].values() for key in group]
    assert sorted(typed) == sorted(machines), 'Every station needs exactly one equipment type'
    free = set(guide['freeKeys'])
    assert len(free) == len(guide['freeKeys'])
    assert set(guide['combinations']) <= entries.keys()
    assert entries.keys() == guide['primary'].keys()
    owners = {key: [] for key in entries}
    for machine, item in machines.items():
        keys = item['keys']
        assert keys and len(keys) == len(set(keys)) and set(keys) <= entries.keys(), machine
        # Alternate equipment shares a lesson, with model-specific setup text.
        alternatives = item.get('alternatives', {})
        assert set(alternatives) <= set(keys), machine
        assert not item.get('modes') or set(item['modes']) == set(keys), machine
        for key in keys:
            if key not in alternatives:
                owners[key].append(machine)
        targets = [guide['primary'][key] for key in keys]
        assert all((t == 0) == item.get('cardio', False) for t in targets), machine
        if len(set(targets)) > 1:
            assert item.get('note'), machine
        for target in set(targets):
            if targets.count(target) > 1:
                assert str(target) in item.get('pairNames', {}), (machine, target)

    for key, bindings in owners.items():
        if key in free:
            assert not bindings and key not in guide['combinations'], key
        elif key in guide['combinations']:
            group = guide['combinations'][key]
            assert len(bindings) >= 2 and sorted(group) == sorted(bindings), (key, bindings, group)
        else:
            assert len(bindings) == 1, (key, bindings)


def validate_routes(guide, entries, verbose):
    primary = guide['primary']
    muscles = set(range(1, 19))
    assert sorted(n for group in guide['filters'].values() for n in group) == list(range(19))
    assert set(primary.values()) == muscles | {0}, 'Missing category'
    assert set(guide['cardioAreas']) == {k for k, t in primary.items() if t == 0}
    for key, zones in guide['cardioAreas'].items():
        assert zones and set(zones) <= muscles and len(zones) == len(set(zones)), key
    family_keys = set()
    for name, levels in guide['families'].items():
        keys = [key for level in levels for key in level]
        assert len(levels) == 3 and len(keys) == len(set(keys)) and set(keys) <= entries.keys(), name
        family_keys.update(keys)
    assert set(guide['freeKeys']) <= family_keys
    assert {primary[k] for k in guide['freeKeys']} == muscles
    assert set(guide.get('aliases', {})) <= entries.keys()
    assert set(guide['secondary']) <= entries.keys()
    for key, ids in guide['secondary'].items():
        assert set(ids) <= muscles and primary[key] not in ids, key
    for group, extras in guide['additional'].items():
        assert int(group) in muscles and set(extras).issubset(guide['freeKeys'])
        assert all(int(group) in guide['secondary'][key] for key in extras)

    # Real equipment routes are independent of bodyweight and assistance.
    for zone in sorted(muscles):
        choices = {m for m, item in guide['machines'].items()
                   if any(primary[k] == zone for k in item['keys'])}
        assert choices, f'No equipment for muscle {zone}'
        order = guide['priority'].get(str(zone), [])
        assert len(order) == len(set(order)) and set(order) <= choices, (zone, order)
        if verbose:
            free = sum(primary[k] == zone for k in guide['freeKeys'])
            free += len(guide['additional'].get(str(zone), []))
            print(f'{zone:2}: {len(choices)} equipment, {free} bodyweight')


def attach_videos(entries, videos):
    assert len({(v['bvid'], v.get('page', 1)) for v in videos.values()}) == len(entries)
    assert all(type(v.get('page', 1)) is int and v.get('page', 1) > 0 for v in videos.values())
    for key, exercise in entries.items():
        assert len(exercise['steps']) == 3 and all(len(step) == 2 for step in exercise['steps']), key
        assert all(alt in entries and key != alt for alt in exercise['also']), key
        assert exercise['ref'].startswith('https://'), key
        assert videos[key]['bvid'].startswith('BV') and len(videos[key]['bvid']) == 12, key
        exercise['video'] = videos[key]
