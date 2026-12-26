/**
 * HTTP layer for the ChatGPT teams (terminal/codex-teams.js) — parse, call,
 * respond. A token, or the address a sign-in ended at, comes in through a request
 * body and never goes out.
 */
import express from 'express'
import { codexTeams } from '../terminal/codex-teams.js'

export function createCodexTeamRoutes({ teams = codexTeams } = {}) {
  const router = express.Router()

  const answer = (act) => async (req, res) => {
    try {
      const all = teams()
      if (!all) {
        if (req.method === 'GET') return res.json({ enabled: false, teams: [] })
        return res.status(404).json({ error: '这台服务器没有配置 ChatGPT 团队' })
      }
      const extra = await act(all, req)
      res.json({ enabled: true, teams: all.list(), login: all.login.view(), ...extra })
    } catch (err) {
      if (!err.status) console.error('[codex-teams]', err.message)
      res.status(err.status || 500).json({ error: err.message, raw: err.raw })
    }
  }

  router.get('/api/codex/teams', answer(() => ({})))
  router.post('/api/codex/teams', answer((all, req) => ({ id: all.put(req.body || {}) })))
  router.patch('/api/codex/teams/:id', answer((all, req) => { all.edit(req.params.id, req.body || {}) }))
  router.post('/api/codex/teams/:id/token', answer((all, req) => { all.replaceToken(req.params.id, req.body || {}) }))
  router.post('/api/codex/teams/:id/check', answer((all, req) => { all.recheck(req.params.id) }))
  router.delete('/api/codex/teams/:id', answer((all, req) => { all.remove(req.params.id) }))
  // The seats on a team of ours or on another engine, for the quota page. Nothing is told that is not in the seats file or in the list above.
  router.get('/api/codex/seats', (req, res) => {
    const all = teams()
    const list = all?.list() ?? []
    res.json({ seats: (all?.seats() ?? []).map(({ seat, engine, name, team, tab }) => {
      const t = list.find((x) => x.id === team)
      return { seat, engine, name, team, tab, workspace: t?.workspace ?? null, check: t?.check ?? null, checking: !!t?.checking, limits: t?.limits ?? null }
    }) })
  })
  // Signing in: { team } = again for that one, nothing = a new one; then { url } = where the browser ended.
  router.post('/api/codex/login', answer((all, req) => all.login.start(req.body?.team)))
  router.post('/api/codex/login/answer', answer((all, req) => all.login.paste(req.body?.url)))
  router.delete('/api/codex/login', answer((all) => all.login.cancel()))
  return router
}
