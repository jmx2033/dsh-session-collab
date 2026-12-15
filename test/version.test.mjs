import test from 'node:test'
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { PLUGIN_NAME, PLUGIN_VERSION } from '../version.js'

test('plugin version is a documented semver release', async () => {
  const pkg = JSON.parse(await readFile(new URL('../package.json', import.meta.url), 'utf8'))
  const changelog = await readFile(new URL('../CHANGELOG.md', import.meta.url), 'utf8')
  const readme = await readFile(new URL('../README.md', import.meta.url), 'utf8')
  assert.equal(PLUGIN_NAME, pkg.name)
  assert.equal(PLUGIN_VERSION, pkg.version)
  assert.match(pkg.version, /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/)
  assert.match(changelog, new RegExp(`^## \\[${pkg.version.replaceAll('.', '\\.')}\\]`, 'm'))
  assert.ok(readme.includes(`v${pkg.version}`))
})
