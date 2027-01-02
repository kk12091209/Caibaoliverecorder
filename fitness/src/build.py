"""Build the offline viewer, or supply validated inputs to the Vite site builder."""
import argparse
import base64
import json
import sys

from export_links import link_tables
from library_build import SETS, SRC, load_library, read
from offline_overview import build_overview

SCRIPTS = (
    'atlas', 'figure', 'render', 'interaction', 'labels', 'motion', 'closeups',
    'catalog', 'connections', 'search', 'families', 'sheet', 'links', 'training',
)
STYLES = (
    'frame', 'stage', 'training', 'labels', 'guide', 'expanded', 'connections',
    'families', 'sheet', 'links',
)


def inline_data(filename):
    return base64.b64encode((SRC / filename).read_bytes()).decode('ascii')


def js_data(obj):
    return json.dumps(obj, ensure_ascii=False, separators=(',', ':')).replace('<', r'\u003c')


def slot(template, token, text):
    if template.count(token) != 1:
        raise ValueError('Expected one template placeholder: ' + token)
    return template.replace(token, text)


def program(guide, entries):
    """Both targets run the same engine. Pictures and the site adapter are arguments."""
    js = '\n'.join(read(name + '.js') for name in SCRIPTS)
    js = slot(js, '@@RELIEF@@', inline_data('relief.bin'))
    js = slot(js, '@@FIGURE@@', inline_data('figure.bin'))
    drawings = '\n'.join(read(name + '-motion.js') for name in SETS if name != 'exercises')
    js = slot(js, '/* EXTRA_DRAWINGS */', drawings)
    result = (
        'function mountFitness(machinePictures, viewerHost) {\n"use strict";\n'
        f'const lessons={js_data(entries)};\nconst library={js_data(guide)};\n'
        + js + '\n}'
    )
    if '@@' in result or '</script>' in result.lower():
        raise ValueError('Invalid inline fitness program')
    return result


def page_template(web):
    title = '菜包健身助手' if web else '菜包健身助手 · 综合训练版'
    rotate = '拖动人物旋转' if web else '左右拖动旋转'
    template = slot(read('frame.html'), '@@TITLE@@', title)
    template = slot(template, '@@ROTATE_LABEL@@', rotate)
    return slot(template, '<!--TRAINING-->', read('training.html'))


def offline_file(filename, text, check):
    destination = SRC.parent / filename
    if check:
        if not destination.is_file() or destination.read_bytes() != text.encode('utf-8'):
            raise ValueError('Offline output missing or stale: ' + filename)
    else:
        destination.write_bytes(text.encode('utf-8'))


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    mode = parser.add_mutually_exclusive_group()
    mode.add_argument('--web-source', action='store_true', help='Return source inputs as JSON on stdout')
    mode.add_argument('--check', action='store_true', help='Verify existing offline pages without writing')
    args = parser.parse_args()
    guide, entries, pictures = load_library(verbose=not args.web_source)
    html = page_template(args.web_source)
    styles = '\n'.join(read(name + '.css') for name in STYLES)
    script = program(guide, entries)
    if args.web_source:
        # File references only; never embed image bytes in the site payload.
        source = {
            'version': 1,
            'template': html,
            'program': script,
            'styles': styles,
            'pictures': pictures,
            'linkTables': link_tables(guide, entries),
            'stats': {
                'muscles': len(set(guide['primary'].values()) - {0}),
                'machines': len(pictures),
                'lessons': len(entries),
                'free': len(guide['freeKeys']),
            },
        }
        sys.stdout.buffer.write(js_data(source).encode('utf-8'))
        return

    assets = {
        key: {size: 'data:image/webp;base64,' + inline_data(filename)
              for size, filename in files.items()}
        for key, files in pictures.items()
    }
    offline = f'<script>\n(()=>{{\n{script}\nmountFitness({js_data(assets)}, null)\n}})()\n</script>'
    html = slot(html, '<!--STYLE-->', '<style>\n' + styles + '\n</style>')
    html = slot(html, '<!--SCRIPT-->', offline)
    overview = build_overview(guide, entries, assets)
    offline_file('index.html', html, args.check)
    offline_file('器材总览.html', overview, args.check)
    print(len(entries), 'lessons,', len(assets), 'product images,', len(html.encode()), 'bytes')


if __name__ == '__main__':
    main()
