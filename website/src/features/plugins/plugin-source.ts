import type { BrowserPlugin } from '../../shared/data/browser-plugins'

// Check only the metadata block. A version prefix or a line in the script
// body is not enough to identify the source the user is about to copy.
export function matchesPluginSource(text: string, plugin: Pick<BrowserPlugin, 'name' | 'version'>) {
  const end = text.indexOf('// ==/UserScript==')
  if (end < 0 || !text.startsWith('// ==UserScript==') || !text.trimEnd().endsWith('})();'))
    return false
  const header = text.slice(0, end)
  const name = /^\/\/[ \t]+@name[ \t]+([^\r\n]+)/m.exec(header)?.[1].trim()
  const version = /^\/\/[ \t]+@version[ \t]+([^\r\n]+)/m.exec(header)?.[1].trim()
  return name === plugin.name && version === plugin.version
}
