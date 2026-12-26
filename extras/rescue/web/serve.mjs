// serve.mjs — the rescue page as a small server of its own, so that it is still there when nanocode is not.
// Address, port and login token come from the config file (rescuectl.py labels). Already have a reverse proxy? Mount createRescueWeb there instead.
import { execFileSync } from 'node:child_process'
import http from 'node:http'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { createRescueWeb } from './rescue_web.mjs'

const ctl = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'rescuectl.py')
const c = JSON.parse(execFileSync('python3', ['-s', ctl, 'labels'], { encoding: 'utf8' }))
if (!c.nano_store) { console.error('nano_store is not set: the page needs it to check the login token'); process.exit(1) }
const log = (...a) => console.log(new Date().toISOString(), ...a)
const web = createRescueWeb({ storeFile: c.nano_store, stateDir: c.state_dir, ctl, log })
http.createServer((req, res) => {
  if (web.owns(req.url)) return web.handle(req, res)
  if (req.url === '/') { res.writeHead(302, { Location: '/rescue' }); return res.end() }
  res.writeHead(404); res.end()
}).listen(c.web_port, c.web_host, () => log(`rescue page on http://${c.web_host}:${c.web_port}/rescue`))
