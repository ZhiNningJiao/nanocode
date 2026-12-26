/**
 * HTTP layer for gemini tabs: hands /api/gemini/* to the gemini-web service of this host, which talks to Gemini.
 * It is a separate program (own process, own environment); this file only knows its address, from
 * config/gemini-web.local.json: { "url": "http://127.0.0.1:<port>" }. Without that file every call answers 404
 * and the "+" menu shows no Gemini.
 */
import http from 'node:http'
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import express from 'express'

const CONFIG_PATH = process.env.NANOCODE_GEMINI_WEB_CONFIG || join(dirname(fileURLToPath(import.meta.url)), '..', 'config', 'gemini-web.local.json')
const PASS_ON = ['content-type', 'content-length', 'content-range', 'accept-ranges', 'content-disposition', 'cache-control', 'x-content-type-options']

function serviceUrl() {
  let text
  try { text = readFileSync(CONFIG_PATH, 'utf8') } catch (err) { if (err.code === 'ENOENT') return null; throw err }
  const url = new URL(JSON.parse(text).url)
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') throw new Error(`${CONFIG_PATH}: url must be http://127.0.0.1:<port>`)
  return url
}

export function createGeminiWebRoutes() {
  const router = express.Router()
  let url = null
  let wrong = '' // a bad config file must not keep nanocode from starting
  try { url = serviceUrl() } catch (err) { wrong = `config/gemini-web.local.json 读不懂：${err.message}`; console.error('[gemini]', wrong) }
  router.use('/api/gemini', (req, res) => {
    if (wrong) return res.status(502).json({ error: wrong, kind: 'service_down' })
    if (!url) return res.status(404).json({ error: '这台服务器没有装 Gemini 服务', kind: 'absent' })
    if (!['GET', 'HEAD', 'POST'].includes(req.method)) return res.status(405).json({ error: 'no' })
    const headers = { 'X-Gemweb': '1' }
    for (const k of ['content-type', 'range']) if (req.headers[k]) headers[k] = req.headers[k]
    // express.json has read a JSON body already; anything else (a picture) is passed through as it comes.
    const json = req.is('application/json') ? Buffer.from(JSON.stringify(req.body)) : null
    if (json) headers['content-length'] = json.length
    else if (req.headers['content-length']) headers['content-length'] = req.headers['content-length']
    const up = http.request({ host: url.hostname, port: url.port, method: req.method, path: `/v1${req.url}`, headers }, (from) => {
      res.status(from.statusCode)
      for (const k of PASS_ON) if (from.headers[k]) res.setHeader(k, from.headers[k])
      from.on('error', () => res.destroy())
      from.pipe(res)
    })
    up.on('error', (err) => {
      if (res.headersSent) return res.destroy()
      res.status(502).json({ error: '这台服务器上的 Gemini 服务（gemini-web）没在跑，要有人去启动它', kind: 'service_down', raw: err.code || err.message })
    })
    res.on('close', () => up.destroy())
    if (json) up.end(json)
    else req.pipe(up)
  })
  return router
}
