import { readFileSync } from 'node:fs'

const DEFAULT_MANIFEST = { name: '@local/dsh-session-collab', version: '0.0.0' }
let manifest = DEFAULT_MANIFEST
try {
  const parsed = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
  if (parsed && typeof parsed.name === 'string' && typeof parsed.version === 'string') manifest = parsed
} catch {}

export const PLUGIN_NAME = manifest.name
export const PLUGIN_VERSION = manifest.version
