import { readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const pkg = JSON.parse(await readFile(path.join(root, 'package.json'), 'utf8'))
const changelog = await readFile(path.join(root, 'CHANGELOG.md'), 'utf8')
const readme = await readFile(path.join(root, 'README.md'), 'utf8')
const semver = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/

if (!semver.test(pkg.version)) throw new Error(`package.json version is not semver: ${pkg.version}`)
if (!changelog.includes(`## [${pkg.version}]`)) throw new Error(`CHANGELOG.md has no entry for ${pkg.version}`)
if (!readme.includes(`v${pkg.version}`)) throw new Error(`README.md does not mention v${pkg.version}`)
console.log(`${pkg.name}@${pkg.version} version check passed`)
