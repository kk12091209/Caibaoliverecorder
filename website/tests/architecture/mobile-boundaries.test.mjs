import { readFileSync, readdirSync } from 'node:fs'
import { test } from 'node:test'
import assert from 'node:assert/strict'

test('mobile navigation does not depend on an individual tool’s DOM or frame globals', () => {
  const dir = new URL('../../src/shared/mobile/', import.meta.url)
  for (const file of readdirSync(dir).filter((name) => name.endsWith('.ts'))) {
    const code = readFileSync(new URL(file, dir), 'utf8')
    assert.doesNotMatch(
      code,
      /\.(?:tp-|md-|fitness-app)|#(?:photoZoom|training)\b|caibao(?:Depth|Back|CanSwipe)\b/,
      file,
    )
  }
})
