import { execFileSync } from 'node:child_process'
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { transformWithEsbuild } from 'vite'

export const website = fileURLToPath(new URL('../../', import.meta.url))
export const publicBase = '/assets/fitness-generated/'
const src = fileURLToPath(new URL('../../../fitness/src/', import.meta.url))
const feature = join(website, 'src/features/fitness')

export function sourceForSite() {
  const runner = process.env.PYTHON || (process.platform === 'win32' ? 'python' : 'python3')
  const output = execFileSync(runner, ['-B', join(src, 'build.py'), '--web-source'], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024,
  })
  const data = JSON.parse(output)
  if (data.version !== 1) throw new Error('Unsupported fitness source contract')
  return data
}

export function digest(bytes) {
  return createHash('sha256').update(bytes).digest('hex').slice(0, 16)
}

function slot(template, name, value) {
  const parts = template.split('<!--' + name + '-->')
  if (parts.length !== 2) throw new Error('Missing or duplicated fitness template slot ' + name)
  return parts.join(value)
}

async function compile(files, ext, source) {
  const filename = 'viewer.' + ext
  const result = await transformWithEsbuild(source, filename, {
    loader: ext,
    minify: true,
    target: 'es2020',
    charset: 'utf8',
  })
  if (result.warnings.length) throw new Error(JSON.stringify(result.warnings))
  const path = digest(result.code) + '/' + filename
  files.set(path, Buffer.from(result.code))
  return publicBase + path
}

// Keep the registry small enough to import without pulling the viewer into the homepage.
export function statsModule({ muscles, machines, lessons, free }) {
  return (
    '// Generated from fitness/src by scripts/import-fitness.mjs.\n' +
    'export const fitnessStats = { muscles: ' +
    muscles +
    ', machines: ' +
    machines +
    ', lessons: ' +
    lessons +
    ', free: ' +
    free +
    ' } as const\n'
  )
}

export async function buildSite(source) {
  const files = new Map()
  const urls = Object.create(null)
  // Only the individual image content determines its cache key. Keep the
  // order deterministic even if multiple reads complete at the same time.
  for (const [id, refs] of Object.entries(source.pictures)) {
    urls[id] = {}
    for (const [size, folder] of [
      ['small', 'thumb'],
      ['full', 'equipment'],
    ]) {
      const bytes = await readFile(join(src, refs[size]))
      const path = folder + '/' + id + '.' + digest(bytes) + '.webp'
      files.set(path, bytes)
      urls[id][size] = publicBase + path
    }
  }
  const [adapter, theme] = await Promise.all([
    readFile(join(feature, 'gesture-bridge.js'), 'utf8'),
    readFile(join(feature, 'viewer-theme.css'), 'utf8'),
  ])
  const js = [
    '(()=>{',
    '"use strict";',
    source.program,
    adapter,
    'mountFitness(' + JSON.stringify(urls) + ', fitnessHost)',
    '})()',
  ].join('\n')
  const script = await compile(files, 'js', js)
  const stylesheet = await compile(files, 'css', source.styles + '\n' + theme)
  const frame = slot(source.template, 'STYLE', '<link rel="stylesheet" href="' + stylesheet + '">')
  const html = slot(frame, 'SCRIPT', '<script defer src="' + script + '"></script>')
  return { files, html, stats: statsModule(source.stats), urls }
}
