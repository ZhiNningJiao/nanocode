/**
 * Gemini tabs on an isolated server: /api/gemini/* hands everything to the gemini-web service (here a small stand-in)
 * and says in words when there is none; the tab keeps which conversation, model and depth it has.
 */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { lab, sleep } from './fixtures/cli-lab/lab.mjs'
import { setupSuite } from './fixtures/suite-hooks.mjs'

const TREE = resolve(new URL('.', import.meta.url).pathname, '../..')
const labWith = (dir, config) => {
  const file = join(dir, `${Math.random()}.json`)
  if (config !== null) writeFileSync(file, config)
  return lab(TREE, 'gemini', { env: { NANOCODE_GEMINI_WEB_CONFIG: file } })
}

describe('gemini tabs', { concurrency: true }, () => {
  let dir, L, bare, broken, svc
  const seen = []
  let closed = 0
  setupSuite(async () => {
    dir = mkdtempSync(join(tmpdir(), 'gemini-web-'))
    svc = http.createServer((req, res) => {
      const parts = []
      req.on('data', (d) => parts.push(d)).on('end', () => {
        seen.push({ method: req.method, url: req.url, head: req.headers, body: Buffer.concat(parts) })
        if (req.url === '/v1/state') return res.setHeader('content-type', 'application/json').end('{"login":{"state":"ok"}}')
        if (req.url === '/v1/jobs/a/events') {
          res.writeHead(200, { 'content-type': 'application/x-ndjson', 'cache-control': 'no-cache, no-transform' })
          res.write('{"add":"one"}\n')
          setTimeout(() => res.end('{"add":"two"}\n'), 700)
          return
        }
        if (req.url === '/v1/jobs/b/events') { res.writeHead(200, { 'content-type': 'application/x-ndjson' }); res.write('{}\n'); res.on('close', () => { closed++ }); return }
        if (req.url.startsWith('/v1/media/')) { res.writeHead(206, { 'content-type': 'video/mp4', 'content-range': 'bytes 1-3/9', 'content-length': 3, 'set-cookie': 'no=1' }); return res.end('abc') }
        res.writeHead(409, { 'content-type': 'application/json' }).end('{"error":"x","kind":"signed_out"}')
      })
    })
    await new Promise((r) => svc.listen(0, '127.0.0.1', r))
    ;[L, bare, broken] = await Promise.all([labWith(dir, JSON.stringify({ url: `http://127.0.0.1:${svc.address().port}` })), labWith(dir, null), labWith(dir, '{"url":"http://192.0.2.1:1"}')])
  }, () => { svc?.closeAllConnections?.(); svc?.close() }, () => L?.stop(), () => bare?.stop(), () => broken?.stop(), () => { if (dir) rmSync(dir, { recursive: true, force: true }) })
  const url = (x, p) => `http://127.0.0.1:${x.port}/api/gemini/${p}`

  it('says so when the host has no service, a wrong config, or the service is not running', async () => {
    const a = await fetch(url(bare, 'state')); assert.equal(a.status, 404); assert.equal((await a.json()).kind, 'absent')
    const b = await fetch(url(broken, 'state')); assert.equal(b.status, 502); assert.match((await b.json()).error, /127\.0\.0\.1/)
    const dead = await labWith(dir, '{"url":"http://127.0.0.1:1"}')
    try { const c = await fetch(url(dead, 'state')); assert.equal(c.status, 502); assert.equal((await c.json()).kind, 'service_down') } finally { await dead.stop() }
  })

  it('passes JSON, pictures, ranges and errors through', async () => {
    await fetch(url(L, 'jobs?x=1'), { method: 'POST', headers: { 'content-type': 'application/json', cookie: 'secret=1' }, body: '{"prompt":"你好"}' })
    const j = seen.find((s) => s.url === '/v1/jobs?x=1')
    assert.deepEqual(JSON.parse(j.body), { prompt: '你好' }); assert.equal(j.head['x-gemweb'], '1'); assert.equal(j.head.cookie, undefined, 'the nanocode login stays here')
    const pic = Buffer.alloc(300_000, 7)
    const r = await fetch(url(L, 'uploads'), { method: 'POST', headers: { 'content-type': 'image/png' }, body: pic })
    assert.equal(r.status, 409); assert.equal((await r.json()).kind, 'signed_out')
    assert.ok(seen.find((s) => s.url === '/v1/uploads').body.equals(pic))
    const m = await fetch(url(L, 'media/c/r/1'), { headers: { range: 'bytes=1-3' } })
    assert.deepEqual([m.status, m.headers.get('content-range'), await m.text(), m.headers.get('set-cookie')], [206, 'bytes 1-3/9', 'abc', null])
    assert.equal(seen.find((s) => s.url === '/v1/media/c/r/1').head.range, 'bytes=1-3')
    assert.equal((await fetch(url(L, 'jobs'), { method: 'DELETE' })).status, 405)
  })

  it('hands on each piece as it comes, and lets go when the page is closed', async () => {
    const t0 = Date.now()
    const reader = (await fetch(url(L, 'jobs/a/events'))).body.getReader()
    assert.match(Buffer.from((await reader.read()).value).toString(), /one/)
    assert.ok(Date.now() - t0 < 600, 'the first piece does not wait for the end')
    assert.match(Buffer.from((await reader.read()).value).toString(), /two/)
    const stop = new AbortController()
    await (await fetch(url(L, 'jobs/b/events'), { signal: stop.signal })).body.getReader().read()
    stop.abort()
    for (let i = 0; i < 40 && !closed; i++) await sleep(50)
    assert.equal(closed, 1)
  })

  it('keeps conversation, model and depth on the tab', async () => {
    const tabs = `/api/projects/${L.P}/tabs`
    const t = await L.post(tabs, { type: 'gemini' }); assert.equal(t.type, 'gemini')
    await L.post(`${tabs}/${t.id}/gemini`, { cid: 'c_1a', model: '4 Neon' }, 'PATCH')
    await L.post(`${tabs}/${t.id}/gemini`, { depth: 'extended' }, 'PATCH')
    assert.deepEqual((await L.get(tabs)).find((x) => x.id === t.id).gemini, { cid: 'c_1a', model: '4 Neon', depth: 'extended' })
    assert.equal((await L.post(`${tabs}/${t.id}/gemini`, { cid: null }, 'PATCH')).gemini.cid, null)
    assert.match((await L.post(`${tabs}/${t.id}/gemini`, { cid: '../x' }, 'PATCH')).error, /cid/)
    assert.match((await L.post(`${tabs}/${L.T}/gemini`, { cid: 'c' }, 'PATCH')).error, /no such/)
  })
})
