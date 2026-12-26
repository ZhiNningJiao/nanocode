/**
 * The "ChatGPT 团队" block of the /login page. First a big button: sign in to a
 * team. ChatGPT opens in a new tab and ends on an address that cannot be opened
 * (it is this server's own 1455); pasted here, it goes on by itself — and so it
 * does without pasting when the browser runs on the server's machine. Below it the
 * box for a token. Whatever is pasted, anywhere on the page, finds its own way.
 * Tokens and addresses leave the page the moment they are sent.
 */
import { balanceText, esc, expiryText, realName, teamApi } from './codex-team-format.js'

const POLL_MS = 1500
const daysField = (first) => `<label>有效期<select name="days">${first}${[7, 30, 60, 90].map((n) => `<option value="${n}"${n === 90 && !first ? ' selected' : ''}>${n} 天</option>`).join('')}</select></label>`
const DAYS = daysField('')
const token = (text) => `<input name="token" type="password" placeholder="${text}" aria-label="令牌" autocomplete="new-password" spellcheck="false" required />`
const looksLikeToken = (text) => /^\s*at-\S{8,}\s*$/.test(text)
const looksLikeAnswer = (text) => /:1455\/auth\/callback\?/.test(text)

const rawHtml = (raw) => (raw ? `<details><summary>OpenAI 的原话</summary><code>${esc(raw)}</code></details>` : '')
const verdictHtml = (v) => `<p class="ct-no">✗ ${esc(v.say)}${v.where ? ` <a href="${esc(v.where)}" target="_blank" rel="noopener noreferrer">去这里改</a>` : ''}</p>${rawHtml(v.raw)}`

function stateHtml(team) {
  const wait = team.checking ? '<p class="ct-wait">正在核对，一分钟内出结果…</p>' : ''
  const failed = team.replaceFailed ? `<p class="ct-no">新的没换上，还在用原来的：</p>${verdictHtml(team.replaceFailed)}` : ''
  if (!team.check) return wait || `<p class="ct-wait">还没核对过，点「再试」。</p>${failed}`
  if (!team.check.ok) return wait || verdictHtml(team.check) + (team.followsWindows && team.canMend ? '<p>在 Windows 的 Codex 里重新登录也行，登完点「再试」。</p>' : '') + failed
  const spent = team.limits?.limitReached
  const facts = [spent ? '✗ 额度用完了，先用别的团队' : '✓ 能用 Astra 6.3', spent ? '' : balanceText(team.limits), expiryText(team)].filter(Boolean)
  return `<p class="${spent ? 'ct-no' : 'ct-ok'}">${facts.map(esc).join(' · ')}</p>${wait || failed}`
}

/** Exported for the pure-render test. */
export function teamHtml(team) {
  const tail = [realName(team), team.followsWindows ? '跟着 Windows 上的 Codex 走' : team.last4 ? `令牌末四位 ${team.last4}` : team.canRetry ? '' : '令牌没存', team.seats.length ? `${team.seats.join('、')} 在用` : ''].filter(Boolean)
  const off = team.checking ? ' disabled' : ''
  const act = (name, text, cls = '') => `<button type="button" data-act="${name}"${cls}${name === 'edit' ? '' : off}>${text}</button>`
  return `<article class="ct-team" data-id="${esc(team.id)}">
    <h3>${esc(team.name)} <small>${tail.map(esc).join(' · ')}</small></h3>
    <div class="ct-state">${stateHtml(team)}</div>
    <div class="ct-slot"></div>
    <div class="ct-acts">${team.canMend ? act('login', '重新登录', ' class="ct-main"') : ''}${team.canRetry ? act('check', '再试') : ''}${act('edit', team.signedIn ? '改名' : '改名、到期日')}${team.signedIn ? '' : act('replace', '换令牌')}${team.builtin ? '' : act('remove', '删掉')}</div>
    <div class="ct-form"></div>
  </article>`
}

/** The open sign-in, or how the last one ended. `team` = the card it is for, or the one it made. Exported for the pure-render test. */
export function loginHtml(login, team) {
  if (login.phase === 'checking') return '<p class="ct-wait">收到了，正在登录，再问 Astra 一句，一分钟内出结果…</p>'
  if (login.phase === 'failed') return `<p class="ct-no">✗ ${esc(login.say)}</p>${rawHtml(login.raw)}<div class="ct-acts"><button type="button" data-act="login" class="ct-main">再来一次</button></div>`
  if (login.phase === 'done') return `<p class="ct-ok"><b>成了：${esc(team.name)}</b></p>${stateHtml(team)}`
  return `<form autocomplete="off"><p class="ct-how">${team ? `重新登录「${esc(team.name)}」，还是选${team.workspace ? ` ${esc(team.workspace)}` : '这个 team'}。` : '选好 team、'}点确认以后，浏览器会跳到一个打不开的页面。把那一页地址栏里的整串地址复制，贴到这里。</p>
    <textarea name="url" rows="3" placeholder="http://127.0.0.1:1455/auth/callback?code=…" aria-label="打不开的那一页的地址" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false" required></textarea>
    <p class="ct-err" role="alert"></p>
    <div class="ct-acts"><a class="rp-btn-sm" href="${esc(login.link)}" target="_blank" rel="noopener noreferrer">没弹出来？打开 ChatGPT 登录页</a><button type="button" data-act="login">换个新链接</button><button type="button" data-act="login-stop">算了</button></div></form>`
}

export async function mountCodexTeams(host) {
  const first = await teamApi('GET')
  if (!first.enabled) return
  host.innerHTML = `<h2>ChatGPT 团队</h2>
    <button type="button" class="ct-main ct-big" data-act="login">登录一个 team</button>
    <p class="ct-err ct-login-err" role="alert"></p>
    <div class="ct-top"><div class="ct-login" role="status" hidden></div></div>
    <form class="ct-add" autocomplete="off">${token('有令牌就贴这里，贴上就开始核对')}
      <p class="ct-err" role="alert"></p><div class="ct-now" role="status"></div>
      <details><summary>给令牌起名字、填有效期</summary>
        <div class="ct-row"><label>名字<input name="name" maxlength="40" placeholder="不填就用 team 的真名" /></label>${DAYS}<button type="submit">核对</button></div>
        <p>令牌在 <a href="https://chatgpt.com/admin/access-tokens" target="_blank" rel="noopener noreferrer">ChatGPT 的 Access tokens 页</a>建：先切到要用的团队，再点 Create。</p></details></form>
    <div class="ct-list"></div>`
  const list = host.querySelector('.ct-list')
  const add = host.querySelector('.ct-add')
  const top = host.querySelector('.ct-top')
  const box = host.querySelector('.ct-login')
  const loginErr = host.querySelector('.ct-login-err')
  let timer = null
  let latest = null // the team the last paste went to: its answer also shows right under the token box

  function show({ teams, login }) {
    // Redraw a card only when it changed: a form open in another one keeps its text.
    const old = new Map([...list.children].map((el) => [el.dataset.id, el]))
    list.replaceChildren(...teams.map((team) => {
      const html = teamHtml(team)
      const had = old.get(team.id)
      if (had?._html === html) return had
      const box = document.createElement('div')
      box.innerHTML = html
      const el = box.firstElementChild
      el._html = html
      el._team = team
      return el
    }))
    const team = teams.find((t) => t.id === latest)
    add.querySelector('.ct-now').innerHTML = team ? `<b>${esc(team.name)}</b>${stateHtml(team)}` : ''
    showLogin(login, teams)
    clearTimeout(timer)
    if (teams.some((t) => t.checking) || ['waiting', 'checking'].includes(login?.phase)) timer = setTimeout(refresh, POLL_MS)
  }
  /** One box: in the card it is for, else under the big button. */
  function showLogin(login, teams) {
    const team = login && teams.find((t) => t.id === login.team)
    if (login?.phase === 'done' && !team) login = null // deleted since
    const html = login ? loginHtml(login, team) : ''
    const slot = (login?.phase !== 'done' && team && [...list.children].find((el) => el.dataset.id === team.id)?.querySelector('.ct-slot')) || top
    if (box.parentElement !== slot) slot.replaceChildren(box)
    box.hidden = !login
    if (box._html === html) return // an address being typed stays
    box._html = html
    box._team = login?.phase === 'done' ? undefined : team?.id
    box.innerHTML = html
  }
  /** Open ChatGPT in a new tab. The tab has to be opened within the click, before the link is known. */
  async function signIn(team) {
    const page = window.open('', '_blank')
    if (page) { page.opener = null; page.document.title = 'ChatGPT'; page.document.body.textContent = '正在打开 ChatGPT 的登录页…' }
    loginErr.textContent = ''
    try {
      const answer = await teamApi('POST', 'login', { team })
      page?.location.replace(answer.login.link)
      show(answer)
      box.scrollIntoView({ block: 'nearest' })
      box.querySelector('textarea')?.focus({ preventScroll: true })
    } catch (err) {
      page?.close()
      loginErr.textContent = err.message
      loginErr.scrollIntoView({ block: 'nearest' })
      refresh()
    }
  }
  async function refresh() {
    try { show(await teamApi('GET')) } catch { timer = setTimeout(refresh, POLL_MS) }
  }

  /** Send a form; its token or address is emptied whatever happens. */
  async function submit(form, method, path) {
    const err = form.querySelector('.ct-err')
    const body = Object.fromEntries(new FormData(form))
    for (const f of ['token', 'url']) if (form.elements[f]) form.elements[f].value = ''
    err.textContent = ''
    try {
      const answer = await teamApi(method, path, body)
      if (form === add) { latest = answer.id; form.elements.name.value = '' }
      show(answer)
      return true
    } catch (e) { err.textContent = e.message; return false }
  }

  add.addEventListener('submit', (e) => { e.preventDefault(); submit(add, 'POST', 'teams') })
  box.addEventListener('submit', (e) => { e.preventDefault(); submit(e.target, 'POST', 'login/answer') })
  // Phone keyboards put a copied text in without a paste event.
  let typing
  box.addEventListener('input', (e) => {
    clearTimeout(typing)
    typing = setTimeout(() => { if (e.target.value.trim().length > 12) route(e.target.value, e.target) }, 500)
  })

  /** Whatever lands in one of our boxes — and a token or an address wherever it lands — is sent without another click. */
  function route(text, target) {
    const url = box.querySelector('[name="url"]')
    const form = looksLikeToken(text) ? (list.contains(target) && target.form?.elements.token && target.form) || add
      : url && (looksLikeAnswer(text) || target === url) ? url.form
        : target.name === 'token' && host.contains(target) ? target.form : null
    if (!form) return false
    if (target === url) url.value = ''
    ;(form.elements.token || form.elements.url).value = text.trim()
    form.requestSubmit()
    if (form === add && target === url) form.scrollIntoView({ block: 'nearest' })
    return true
  }
  document.addEventListener('paste', (e) => {
    const text = e.clipboardData?.getData('text') || ''
    if (text.trim() && route(text, e.target)) e.preventDefault()
  })

  host.addEventListener('click', async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act
    if (act === 'login') signIn(e.target.closest('.ct-login') ? box._team : e.target.closest('.ct-team')?.dataset.id)
    if (act === 'login-stop') { try { show(await teamApi('DELETE', 'login')) } catch { refresh() } }
  })

  list.addEventListener('click', async (e) => {
    const act = e.target.closest('[data-act]')?.dataset.act
    if (!act || act.startsWith('login')) return
    const card = e.target.closest('.ct-team')
    const team = card._team
    const slot = card.querySelector('.ct-form')
    const path = `teams/${team.id}`
    if (act === 'edit' || act === 'replace') {
      const edit = act === 'edit'
      slot.innerHTML = `<form autocomplete="off">${edit ? `<label>名字<input name="name" value="${esc(team.name)}" maxlength="40" required /></label>${team.signedIn ? '' : daysField(`<option value="">不改（${esc(expiryText(team))}）</option>`)}` : token('把新令牌贴在这里，贴上就开始核对') + DAYS}
        <div class="ct-acts"><button type="submit" class="ct-main">${edit ? '改好了' : '核对'}</button><button type="button" data-act="close">算了</button></div><p class="ct-err" role="alert"></p></form>`
      const form = slot.firstElementChild
      form.elements[0].focus()
      form.addEventListener('submit', async (ev) => {
        ev.preventDefault()
        if (await submit(form, edit ? 'PATCH' : 'POST', edit ? path : `${path}/token`)) slot.innerHTML = ''
      })
    } else if (act === 'close') {
      slot.innerHTML = ''
    } else if (act === 'check' || confirm(`${team.seats.length ? `${team.seats.join('、')} 在用它，删了这几席就停了。\n` : ''}删掉「${team.name}」？用它开的标签要先换到别的团队才能接着聊。`)) {
      try { show(await teamApi(act === 'check' ? 'POST' : 'DELETE', act === 'check' ? `${path}/check` : path)) } catch (err) { alert(err.message) }
    }
  })
  show(first)
  box.querySelector('textarea')?.focus({ preventScroll: true })
}
