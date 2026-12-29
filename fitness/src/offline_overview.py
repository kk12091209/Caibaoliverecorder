"""Separate equipment index for the standalone build only."""
from library_build import read


def build_overview(guide, entries, assets):
    overview = read("overview.html")
    nav, sections = [], []
    for i, (group, items) in enumerate(guide['types'].items(), 1):
        nav.append(f'<a href="#group{i}">{group}</a>')
        cards = []
        for m in items:
            name = guide['machines'][m]['name']
            cards.append(f'<a href="index.html#gear={m}"><img src="{assets[m]["small"]}" '
                         f'decoding="async" loading="lazy" alt="">{name}</a>')
        sections.append(f'<section id="group{i}"><h2>{group}<small>{len(items)} 种</small></h2>'
                        f'<div class="grid">{"".join(cards)}</div></section>')
    overview = overview.replace('@@COUNT@@', str(len(assets))).replace('@@TYPES@@', str(len(sections)))
    overview = overview.replace('@@ACTIONS@@', str(len(entries) - len(guide['freeKeys'])))
    overview = overview.replace('@@FREE@@', str(len(guide['freeKeys'])))
    overview = overview.replace('@@NAV@@', ''.join(nav)).replace('@@BODY@@', '\n'.join(sections))
    assert '@@' not in overview
    return overview
