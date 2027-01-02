import { mkdir, readFile, readdir, unlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { buildSite, digest, publicBase, sourceForSite, website } from './lib/fitness-build.mjs'

// Build the website directly from ../fitness/src. The offline HTML can be absent.
const args = process.argv.slice(2)
if (args.length > 1 || args.some((a) => a !== '--check')) {
  throw new Error('Usage: node scripts/import-fitness.mjs [--check]')
}
const check = args.includes('--check')
const output = join(website, 'public', publicBase)
const source = sourceForSite()
const { files, html, stats } = await buildSite(source)

async function sync(file, content) {
  const bytes = Buffer.from(content)
  const current = await readFile(file).catch((error) => {
    if (error.code !== 'ENOENT') throw error
  })
  if (current?.equals(bytes)) return
  if (check) throw new Error('健身助手产物缺失或过期 ' + file)
  await mkdir(dirname(file), { recursive: true })
  await writeFile(file, bytes)
}

// Standalone tables for Notion. They are not imported by the browser bundle.
for (const [name, csv] of Object.entries(source.linkTables)) {
  if (!/^[a-z]+\.csv$/.test(name)) throw new Error('Unexpected fitness table filename')
  await sync(join(website, 'public', 'fitness-links', name), csv)
}
for (const [name, data] of files) await sync(join(output, name), data)
await sync(join(website, 'src/features/fitness/fitness.html'), html)
await sync(join(website, 'src/shared/data/fitness-stats.generated.ts'), stats)

// Vite copies public/ wholesale. Prune only obsolete generated outputs whose
// contents still match their fingerprint. Never touch a hand-edited file.
for (const folder of await readdir(output, { withFileTypes: true })) {
  if (!folder.isDirectory()) continue
  const root = join(output, folder.name)
  for (const file of await readdir(root, { withFileTypes: true })) {
    const name = folder.name + '/' + file.name
    if (files.has(name) || !file.isFile()) continue
    const fingerprint =
      /^(?:thumb|equipment)\/[\w-]+\.([a-f0-9]{16})\.webp$/.exec(name)?.[1] ??
      /^([a-f0-9]{16})\/viewer\.(?:css|js)$/.exec(name)?.[1]
    if (!fingerprint) continue
    const path = join(root, file.name)
    if (check || digest(await readFile(path)) !== fingerprint)
      throw new Error('发现旧版或手工修改的健身助手产物 ' + path)
    await unlink(path)
  }
}
console.log(publicBase, files.size, 'files')
