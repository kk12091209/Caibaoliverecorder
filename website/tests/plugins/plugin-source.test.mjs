import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import test from 'node:test'
import { matchesPluginSource } from '../../src/features/plugins/plugin-source.ts'
import { browserPlugins } from '../../src/shared/data/browser-plugins.ts'

for (const plugin of browserPlugins) {
  test(plugin.name + ' only offers the matching local script for copying', () => {
    const text = readFileSync(new URL('../../public' + plugin.source, import.meta.url), 'utf8')
    assert.ok(matchesPluginSource(text, plugin))
    assert.ok(matchesPluginSource(text.replaceAll('\n', '\r\n'), plugin))
    assert.equal(
      matchesPluginSource(text.replace(plugin.version, plugin.version + '0'), plugin),
      false,
    )
    assert.equal(matchesPluginSource(text.replace(plugin.name, '其他工具'), plugin), false)
    assert.equal(matchesPluginSource(text.replace('// ==/UserScript==', ''), plugin), false)
    assert.equal(matchesPluginSource(text.trimEnd().slice(0, -3), plugin), false)
    const moved = text
      .replace(/^\/\/ @version[^\n]*/m, '')
      .replace('// ==/UserScript==', '// ==/UserScript==\n// @version      ' + plugin.version)
    assert.equal(matchesPluginSource(moved, plugin), false)
  })
}
