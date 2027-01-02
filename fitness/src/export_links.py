"""Export the validated fitness catalog as UTF-8 CSV files for Notion."""

import csv
import io
import re
from urllib.parse import urlencode

BASE = 'https://caibao.media/tools/fitness#'


def link(**params):
    return BASE + urlencode(params)


def make_csv(columns, rows):
    output = io.StringIO(newline='')
    writer = csv.writer(output)
    writer.writerow(columns)
    writer.writerows(rows)
    return '\ufeff' + output.getvalue()


def link_tables(guide, lessons):
    machines = guide['machines']
    free = set(guide['freeKeys'])
    names = guide['muscleNames']
    assert names[0] == '' and all(names[1:])
    assert set(guide['primary'].values()) == set(range(len(names)))

    def muscles(key):
        primary = guide['primary'][key]
        return [primary] if primary else guide['cardioAreas'][key]

    actions, stations, pairs = [], [], []
    equipment = {key: [] for key in lessons}
    alternatives = {key: [] for key in lessons}
    for category, group in guide['types'].items():
        for machine in group:
            item = machines[machine]
            targets = []
            for key in item['keys']:
                targets.extend(muscles(key))
                alternative = key in item.get('alternatives', {})
                (alternatives if alternative else equipment)[key].append(machine)
                role = '替代器械' if alternative else '组合器械' if key in guide['combinations'] else '单项器械'
                title = lessons[key]['title']
                pairs.append((title + ' · ' + item['name'], title, item['name'], role,
                              link(action=key, gear=machine), key, machine))
            stations.append((item['name'], category, link(gear=machine),
                             '、'.join(names[i] for i in dict.fromkeys(targets)), len(item['keys']), machine))

    for key, lesson in lessons.items():
        assert re.fullmatch(r'[a-zA-Z0-9_-]+', key)
        assert (key in free) == (not equipment[key] and not alternatives[key])
        # Combination entries are used together. An alternative is a different station.
        required = guide['combinations'].get(key, equipment[key])
        kind = '徒手' if key in free else '有氧' if key in guide['cardioAreas'] else '器械'
        aliases = [lesson['name'], *guide['aliases'].get(key, [])]
        actions.append((lesson['title'], '、'.join(names[i] for i in muscles(key)), link(action=key),
                        kind, ' + '.join(machines[m]['name'] for m in required),
                        '、'.join(machines[m]['name'] for m in alternatives[key]),
                        '、'.join(a for a in dict.fromkeys(aliases) if a != lesson['title']), key))

    return {
        'actions.csv': make_csv(
            ['动作名称', '对应肌群', '查看动作', '训练类型', '使用器械', '替代器械', '别名', '动作ID'], actions),
        'equipment.csv': make_csv(
            ['器械名称', '器械类型', '查看器械', '对应肌群', '动作数', '器械ID'], stations),
        'pairs.csv': make_csv(
            ['动作与器械', '动作名称', '器械名称', '器械用途', '查看动作', '动作ID', '器械ID'], pairs),
    }
