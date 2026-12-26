/** The service list edited on the page is still there after a restart, also on a site with its own services-config.local.json. */
import { it } from 'node:test'
import assert from 'node:assert/strict'
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { lab } from './fixtures/cli-lab/lab.mjs'

const TREE = fileURLToPath(new URL('../..', import.meta.url))

it('an edit goes to the local file, not to the tracked one, and survives a restart', async () => {
  const tree = mkdtempSync(join(tmpdir(), 'services-config-')) // the server writes next to its own code
  let L
  try {
    for (const d of ['server', 'terminal', 'public', 'tools', 'plugins', 'config', 'package.json']) if (existsSync(join(TREE, d))) cpSync(join(TREE, d), join(tree, d), { recursive: true, filter: (f) => !f.startsWith(join(TREE, 'server/tests')) && !f.endsWith('.local.json') })
    symlinkSync(join(TREE, 'node_modules'), join(tree, 'node_modules'))
    const tracked = readFileSync(join(tree, 'server/services-config.json'), 'utf8')
    L = await lab(tree, 'services')
    const services = [{ name: 'demo', host: '127.0.0.1', port: 1 }]
    assert.deepEqual(await L.post('/api/services-config', { services }, 'PUT'), { ok: true })
    assert.equal(readFileSync(join(tree, 'server/services-config.json'), 'utf8'), tracked)
    assert.ok(existsSync(join(tree, 'server/services-config.local.json')))
    await L.kill(); await L.start({ ensure: false })
    await L.until(() => L.get('/api/health').then(() => true, () => false), 15_000)
    assert.ok('demo' in await L.get('/api/services'))
  } finally { await L?.stop(); rmSync(tree, { recursive: true, force: true }) }
})
