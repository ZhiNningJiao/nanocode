/**
 * /login for a browser that is already signed in: the accounts nanocode runs on
 * — Claude's pools (same control as on the quota tab) and the ChatGPT teams.
 */
import { mountSignInControls } from './pool-login-panel.js'
import { mountCodexTeams } from './codex-teams-panel.js'
import { esc } from './codex-team-format.js'

async function mountClaudePools(host) {
  const res = await fetch('/api/pool-login/pools')
  if (!res.ok) { host.textContent = `读不到 Claude 的几个号（${res.status}）`; return }
  const { pools } = await res.json()
  host.innerHTML = pools.map((p) => `<div class="ccq-card"><div class="ccq-pool">${esc(p.label)}</div></div>`).join('')
  mountSignInControls(host)
}

// 401 = not signed in: leave the token form alone.
if ((await fetch('/api/codex/teams')).ok) {
  document.getElementById('login').hidden = true
  document.getElementById('accounts').hidden = false
  mountCodexTeams(document.getElementById('codex-teams'))
  mountClaudePools(document.getElementById('claude-pools'))
}
