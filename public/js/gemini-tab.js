/**
 * A tab that talks to Gemini on the web (the owner's own conversations there), through the gemini-web service of the
 * host (server/gemini-web-routes.js). Text goes out from the common input box; this file has the conversation, the
 * pickers above it and the strip below it (pictures to send along, what is running, stop).
 *
 * The conversation lives on the web: nothing of it is kept here. The tab only remembers { cid, model, depth }.
 */
import { patchTab } from './api.js'

const css = document.createElement('link')
css.rel = 'stylesheet'
css.href = '/gemini-tab.css'
document.head.append(css)

const LOGIN_KINDS = ['signed_out', 'window_down', 'account']
const IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'image/gif']
const STALE_MS = 20_000 // coming back to the tab after this long reads the conversation again
const over = (job) => !['waiting', 'running'].includes(job.state)
const src = (m) => `/api/gemini/${m.url}`

function el(tag, cls, text) {
  const e = document.createElement(tag)
  if (cls) e.className = cls
  if (text != null) e.textContent = text
  return e
}
function button(cls, text, act) {
  const b = el('button', cls, text)
  b.type = 'button'
  b.addEventListener('click', act)
  return b
}

async function api(method, path, body) {
  let res
  try {
    res = await fetch(`/api/gemini/${path}`, body instanceof Blob ? { method, body, headers: { 'Content-Type': body.type } }
      : { method, ...(body && { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) }) })
  } catch { throw Object.assign(new Error('连不上 nanocode，看看网络'), { kind: 'offline' }) }
  const data = await res.json().catch(() => ({ error: `nanocode 回了 ${res.status}` }))
  if (!res.ok) throw Object.assign(new Error(data.error), { kind: data.kind })
  return data
}

/** Markdown of an answer. No pictures from elsewhere: loading them would tell their site who is reading. */
function markdown(text) {
  if (!window.marked || !window.DOMPurify) return null
  const box = el('div')
  box.innerHTML = window.DOMPurify.sanitize(window.marked.parse(text), { FORBID_TAGS: ['img', 'picture', 'video', 'audio', 'iframe', 'form', 'input', 'button', 'style', 'svg'], FORBID_ATTR: ['style', 'class', 'id'] })
  for (const a of box.querySelectorAll('a')) { a.target = '_blank'; a.rel = 'noopener noreferrer' }
  for (const t of box.querySelectorAll('table')) { const w = el('div', 'gem-table'); t.replaceWith(w); w.append(t) }
  for (const pre of box.querySelectorAll('pre')) pre.append(copyButton(() => pre.querySelector('code')?.textContent ?? ''))
  return box
}
function copyButton(text) {
  const b = button('gem-copy', '复制', async () => {
    try { await navigator.clipboard.writeText(text()); b.textContent = '已复制' } catch { b.textContent = '没复制成' }
    setTimeout(() => { b.textContent = '复制' }, 1500)
  })
  return b
}

function when(at) {
  const d = new Date(at * 1000)
  const days = Math.floor((new Date().setHours(0, 0, 0, 0) - new Date(d).setHours(0, 0, 0, 0)) / 86400e3)
  const pad = (n) => String(n).padStart(2, '0')
  return days <= 0 ? `今天 ${pad(d.getHours())}:${pad(d.getMinutes())}` : days === 1 ? '昨天' : days < 7 ? `${days} 天前` : `${d.getMonth() + 1} 月 ${d.getDate()} 日`
}

/** One answer: thoughts (folded), text, pictures and videos, and what went wrong. */
class Answer {
  constructor(tab) {
    this.tab = tab
    this.box = el('article', 'gem-answer')
    this.thoughts = el('details', 'gem-thoughts')
    this.thoughts.append(el('summary', '', '思考过程'), el('div', 'gem-md'))
    this.thoughts.hidden = true
    this.body = el('div', 'gem-md')
    this.wait = el('div', 'gem-dots')
    this.wait.append(el('i'), el('i'), el('i'))
    this.wait.hidden = true
    this.media = el('div', 'gem-media')
    this.foot = el('div', 'gem-foot')
    this.box.append(this.thoughts, this.body, this.wait, this.media, this.foot)
    this.text = ''
  }

  write(text, thoughts) {
    if (thoughts != null && thoughts !== this.thought) { this.thought = thoughts; this.dirtyThoughts = true }
    if (text === this.text && !this.dirtyThoughts) return
    this.text = text
    if (this.frame) return
    this.frame = setTimeout(() => this.draw(), 60)
  }

  draw() {
    clearTimeout(this.frame)
    this.frame = null
    const stick = this.tab.atBottom()
    const show = (box, text) => { const md = markdown(text); if (md) box.replaceChildren(...md.childNodes); else box.textContent = text }
    show(this.body, this.text)
    if (this.dirtyThoughts) { this.dirtyThoughts = false; this.thoughts.hidden = !this.thought; show(this.thoughts.lastChild, this.thought || '') }
    if (stick) this.tab.toBottom()
  }

  /** What stays when it is over. */
  finish({ text, thoughts, media = [], links = [] }) {
    this.text = text
    this.thought = thoughts
    this.dirtyThoughts = true
    this.wait.hidden = true
    this.draw()
    const stick = this.tab.atBottom()
    this.media.replaceChildren(...media.map((m) => {
      const f = el('figure', `gem-${m.kind}`)
      const open = el('a', 'gem-open', '打开原件')
      open.href = src(m); open.target = '_blank'; open.rel = 'noopener'
      let show
      if (m.kind === 'video') {
        show = el('video'); show.controls = true; show.playsInline = true; show.preload = 'metadata'; show.src = src(m)
      } else {
        show = el('a'); show.href = src(m); show.target = '_blank'; show.rel = 'noopener'
        const img = el('img'); img.alt = 'Gemini 画的图，点开看原件'; img.src = src(m); img.decoding = 'async'
        img.addEventListener('load', () => { if (this.stick) this.tab.toBottom() }, { once: true })
        show.append(img)
      }
      const broken = () => { f.replaceChildren(el('p', 'gem-lost', `这${m.kind === 'video' ? '段视频' : '张图'}没取下来`), button('gem-btn', '再取一次', () => { this.finish({ text, thoughts, media, links }) }), open) }
      ;(m.kind === 'video' ? show : show.firstChild).addEventListener('error', broken, { once: true })
      f.append(show, open)
      return f
    }))
    this.stick = stick
    this.foot.replaceChildren()
    for (const l of links) { const a = el('a', '', `网上的图：${l.title}`); a.href = l.url; a.target = '_blank'; a.rel = 'noopener noreferrer'; this.foot.append(a) }
    if (this.text) this.foot.append(copyButton(() => this.text))
    if (stick) this.tab.toBottom()
  }

  say(text, buttons = [], bad = true) {
    this.wait.hidden = true
    const p = el('div', bad ? 'gem-problem' : 'gem-note', text)
    p.append(...buttons)
    this.foot.append(p)
    if (this.tab.atBottom(120)) this.tab.toBottom()
  }
}

export class GeminiTab {
  constructor(container, { projectId, tabId, onStatusChange, tab }) {
    Object.assign(this, { container, projectId, tabId, onStatusChange, record: tab })
    this.at = { cid: null, model: null, depth: 'standard', ...tab.gemini }
    this.jobs = new Map() // running or waiting, of this tab: id → { job, answer }
    this.pictures = [] // to send with the next message: { url, id: Promise }
    this.titles = new Map()
    this.up = true
    this.build()
    this.seen = new IntersectionObserver(([e]) => { this.visible = e.isIntersecting; if (this.visible) this.shown() })
    this.seen.observe(container)
    this.onPaste = (e) => { if (this.visible && this.take(e.clipboardData?.files)) e.preventDefault() }
    this.onBack = () => { if (!document.hidden && this.visible) this.shown() }
    document.addEventListener('paste', this.onPaste)
    document.addEventListener('visibilitychange', this.onBack)
  }

  // ---- what terminal-view and tab-manager ask of a tab ----
  get _ws() { return { readyState: this.up ? WebSocket.OPEN : WebSocket.CLOSED } }
  fitAddon = { fit() {} }
  sendInputWithEcho(text) { this.send(text) }
  sendRaw(data) { if (data === '\x03' || data === '\x1b') this.stop() }
  dispose() {
    this.gone = true
    this.seen.disconnect()
    clearInterval(this.clock)
    this.closeList()
    document.removeEventListener('paste', this.onPaste)
    document.removeEventListener('visibilitychange', this.onBack)
  }
  /** The tab's record changed on the server (this page, or another one with the same tab open). */
  update(gemini) {
    const old = this.at
    this.at = { cid: null, model: null, depth: 'standard', ...gemini }
    this.labels()
    if (this.at.cid !== old.cid && !this.jobs.size) this.load()
  }

  build() {
    this.container.classList.add('gem')
    const bar = el('div', 'gem-bar')
    this.chatBtn = button('gem-pick gem-chat', '', () => this.pickChat())
    this.modelBtn = button('gem-pick', '', () => this.pickModel())
    this.depthBtn = button('gem-pick', '', () => this.pickDepth())
    this.usedBox = el('span', 'gem-used')
    this.again = button('gem-btn gem-icon', '↻', () => this.load())
    this.again.title = '重新读这个对话（在网页里聊过的也会出来）'
    this.again.setAttribute('aria-label', '重新读这个对话')
    this.row = el('div', 'gem-row1')
    this.row.append(this.chatBtn, this.again, button('gem-btn', '新对话', () => this.go(null)), button('gem-btn', '加图片', () => this.file.click()), this.modelBtn, this.depthBtn)
    bar.append(this.row, this.usedBox)
    this.banner = el('div', 'gem-banner')
    this.banner.hidden = true
    this.scroll = el('div', 'gem-scroll')
    this.list = el('div', 'gem-list')
    this.scroll.append(this.list)
    this.strip = el('div', 'gem-strip')
    this.pics = el('div', 'gem-pics')
    this.status = el('span', 'gem-status')
    this.stopBtn = button('gem-btn gem-stop', '停', () => this.stop())
    this.stopBtn.hidden = true
    this.file = el('input')
    this.file.type = 'file'; this.file.accept = IMAGE_TYPES.join(','); this.file.multiple = true; this.file.hidden = true
    this.file.addEventListener('change', () => { this.take(this.file.files); this.file.value = '' })
    this.strip.append(this.pics, this.status, this.stopBtn, this.file)
    this.container.replaceChildren(bar, this.banner, this.scroll, this.strip)
    this.container.addEventListener('dragover', (e) => { if (e.dataTransfer?.types.includes('Files')) e.preventDefault() })
    this.container.addEventListener('drop', (e) => { if (e.dataTransfer?.files.length) { e.preventDefault(); this.take(e.dataTransfer.files) } })
    this.labels()
  }

  labels() {
    this.chatBtn.textContent = this.at.cid ? this.titles.get(this.at.cid) || '网页里的对话' : '旧对话'
    this.again.hidden = !this.at.cid
    this.modelBtn.textContent = `模型：${this.at.model || '自动'}`
    this.depthBtn.textContent = `思考：${this.at.depth === 'extended' ? '深入' : '普通'}`
  }

  // ---- reading ----
  async shown() {
    if (this.jobs.size || this.loading || Date.now() - (this.loadedAt || 0) < STALE_MS) return
    if (!this.loadedAt) await this.pickUp()
    if (!this.jobs.size) await this.load({ quiet: !!this.loadedAt })
  }

  /** After a reload of the page: what this tab asked for and is not over yet; and a failure nobody has seen. */
  async pickUp() {
    let jobs = []
    try { ({ jobs } = await api('GET', `jobs?tab=${encodeURIComponent(this.tabId)}`)) } catch (e) { return this.trouble(e) }
    const last = jobs.at(-1)
    if (!this.at.cid && last?.cid) this.keep({ cid: last.cid })
    const open = jobs.filter((j) => !over(j))
    if (!open.length) return
    await this.load({ also: open })
  }

  async load({ quiet = false, also = [] } = {}) {
    const cid = this.at.cid
    this.loading = cid || 'new'
    this.look()
    if (!quiet) this.list.replaceChildren(el('p', 'gem-hint', cid ? '正在读这个对话…' : '新对话。写一句话就开始；要图就说「画一张…」，要视频就说「做一段视频…」。'))
    try {
      const got = cid ? await api('GET', `chats/${cid}?turns=30`) : { turns: [] }
      if (this.gone || this.at.cid !== cid || (this.jobs.size && !also.length)) return // moved on meanwhile
      this.trouble(null)
      const sign = JSON.stringify(got)
      if (quiet && sign === this.sign) return
      this.sign = sign
      const stick = !quiet || this.atBottom()
      if (cid || also.length) this.list.replaceChildren(...got.turns.map((t) => this.turn(t)))
      if (got.busy && !also.length) this.list.append(el('p', 'gem-hint', '网页那边还在写这个对话的回答，写完才读得到。过一会儿点 ↻。'))
      else if (cid && !got.turns.length && !also.length) this.list.append(el('p', 'gem-hint', '这个对话是空的，或者在网页里删掉了。'))
      for (const j of also) this.watch(j)
      if (stick) this.toBottom()
      if (cid && !this.titles.has(cid)) this.readTitles()
    } catch (e) {
      if (this.gone || this.at.cid !== cid) return
      if (!quiet) this.list.replaceChildren(el('p', 'gem-hint', `没读到：${e.message}`))
      this.trouble(e)
      for (const j of also) this.watch(j)
    } finally {
      if (this.loading === (cid || 'new')) this.loading = null
      this.loadedAt = Date.now()
    }
  }

  turn(t) {
    if (t.role === 'user') return this.mine(t.text)
    const a = new Answer(this)
    a.finish(t)
    return a.box
  }

  mine(text, pictures = []) {
    const box = el('div', 'gem-mine')
    if (pictures.length) { const p = el('div', 'gem-pics'); p.append(...pictures.map((u) => { const i = el('img'); i.src = u; i.alt = '一起发的图'; return i })); box.append(p) }
    box.append(el('p', '', text))
    return box
  }

  async readTitles() {
    try { for (const c of (await api('GET', 'chats?n=40')).chats) this.titles.set(c.cid, c.title); this.labels() } catch { /* the button just says less */ }
  }

  /** Is the login good, how much is used. */
  async look() {
    try {
      const st = await api('GET', 'state')
      const part = [['5 小时', st.used?.hours5], ['本周', st.used?.week]].filter(([, u]) => u?.percent != null)
      this.usedBox.textContent = part.length ? `已用：${part.map(([n, u]) => `${n} ${Math.round(u.percent)}%`).join(' · ')}` : st.used ? '额度没给' : ''
      this.usedBox.title = st.used && !part.length ? '谷歌不告诉这个号用了多少；用完时发出去会直接说' : ''
      this.setUp(true)
      this.trouble(st.login.state === 'ok' || st.login.state === 'unknown' ? null : Object.assign(new Error(st.login.say), { kind: st.login.state }))
    } catch (e) { this.trouble(e) }
  }

  setUp(up) { if (this.up !== up) { this.up = up; this.onStatusChange(up) } }

  /** The bar across the top: only for what stops everything. */
  trouble(e) {
    if (e?.kind === 'service_down' || e?.kind === 'absent') this.setUp(false)
    const show = e && (LOGIN_KINDS.includes(e.kind) || ['service_down', 'absent', 'offline'].includes(e.kind))
    this.banner.hidden = !show
    if (show) this.banner.replaceChildren(el('span', '', e.message), LOGIN_KINDS.includes(e.kind) ? this.loginButton() : button('gem-btn', '再试一次', () => this.load()))
  }

  loginButton() {
    const b = button('gem-btn gem-main', '重新取登录', async () => {
      b.disabled = true
      b.textContent = '正在取…'
      try {
        await api('POST', 'login')
        this.trouble(null)
        b.textContent = '好了，可以接着发'
        if (!this.jobs.size && !this.list.querySelector('.gem-mine')) this.load()
        this.readTitles()
      } catch (e) {
        b.disabled = false
        b.textContent = '重新取登录'
        this.trouble(e)
        if (e.kind === 'busy') this.flash(e.message)
      }
    })
    return b
  }

  // ---- choosing ----
  async keep(change) {
    Object.assign(this.at, change)
    this.record.gemini = { ...this.at }
    this.labels()
    try {
      const r = await fetch(`/api/projects/${this.projectId}/tabs/${this.tabId}/gemini`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(change) })
      if (!r.ok) throw new Error(r.status)
    } catch { this.flash('选择没存住，刷新页面后要重新选') }
  }

  go(cid, title) {
    if (this.jobs.size) return this.flash('这一条还没答完，等它完或者点「停」再换对话')
    if (title) this.titles.set(cid, title)
    this.keep({ cid })
    this.rename(title)
    this.load()
  }

  /** A tab still called "gemini 1" takes the name of its conversation. */
  rename(title) {
    if (title && (/^gemini \d+$/i.test(this.record.label) || this.record.label === this.named)) { this.named = title.slice(0, 16); patchTab(this.projectId, this.tabId, this.named).catch(() => {}) }
  }

  pickChat() {
    this.openList(this.chatBtn, '网页里的对话', async () => {
      const { chats } = await api('GET', 'chats?n=60')
      for (const c of chats) this.titles.set(c.cid, c.title)
      this.labels()
      return chats.map((c) => ({ name: c.title || '没有标题', note: (c.pinned ? '置顶 · ' : '') + when(c.at), on: c.cid === this.at.cid, act: () => this.go(c.cid, c.title) }))
    }, true)
  }

  pickModel() {
    this.openList(this.modelBtn, '模型（刚从网页读的）', async () => [
      { name: '自动', note: '用网页自己的默认', on: !this.at.model, act: () => this.keep({ model: null }) },
      ...(await api('GET', 'models')).models.map((m) => ({ name: m.name, note: m.note, on: m.name === this.at.model, act: () => this.keep({ model: m.name }) }))])
  }

  pickDepth() {
    this.openList(this.depthBtn, '思考深度', async () => (await api('GET', 'models')).depths.map((d) => ({ name: d.name, note: d.id === 'extended' ? '想得久一点再答' : '', on: d.id === this.at.depth, act: () => this.keep({ depth: d.id }) })))
  }

  async openList(anchor, title, read, searchable = false) {
    const same = this.pop?.anchor === anchor
    this.closeList()
    if (same) return
    const pop = el('div', 'gem-pop')
    const body = el('div', 'gem-pop-body')
    body.append(el('p', 'gem-hint', '正在读…'))
    pop.append(el('b', '', title), body)
    const away = (e) => { if (!pop.contains(e.target) && e.target !== anchor) this.closeList() }
    const esc = (e) => { if (e.key === 'Escape') { e.stopPropagation(); this.closeList(); anchor.focus() } }
    this.pop = { box: pop, anchor, off: () => { document.removeEventListener('pointerdown', away, true); document.removeEventListener('keydown', esc, true) } }
    document.addEventListener('pointerdown', away, true)
    document.addEventListener('keydown', esc, true)
    const bar = this.container.getBoundingClientRect(), at = anchor.getBoundingClientRect()
    pop.style.top = `${at.bottom - bar.top + 4}px`
    pop.style.left = `${Math.max(8, Math.min(at.left - bar.left, bar.width - Math.min(360, bar.width - 16) - 8))}px`
    this.container.append(pop)
    try {
      const items = await read()
      if (this.pop?.box !== pop) return
      const rows = items.map((i) => {
        const b = button(`gem-row${i.on ? ' on' : ''}`, '', () => { this.closeList(); i.act() })
        b.append(el('span', '', i.name), el('small', '', i.note || ''))
        return b
      })
      body.replaceChildren(...(rows.length ? rows : [el('p', 'gem-hint', '还没有')]))
      if (searchable && rows.length > 8) {
        const find = el('input', 'gem-find')
        find.type = 'search'; find.placeholder = '找标题'
        find.addEventListener('input', () => { const q = find.value.trim().toLowerCase(); rows.forEach((r, k) => { r.hidden = !items[k].name.toLowerCase().includes(q) }) })
        body.before(find)
        if (matchMedia('(hover: hover)').matches) find.focus()
      }
    } catch (e) {
      if (this.pop?.box !== pop) return
      body.replaceChildren(el('p', 'gem-hint', e.message), ...(LOGIN_KINDS.includes(e.kind) ? [this.loginButton()] : []))
      this.trouble(e)
    }
  }
  closeList() { this.pop?.off(); this.pop?.box.remove(); this.pop = null }

  // ---- pictures to send along ----
  take(files) {
    const all = [...files || []]
    const good = all.filter((f) => IMAGE_TYPES.includes(f.type))
    if (all.length > good.length) this.flash('只能带图片：png、jpg、webp、gif')
    for (const f of good) {
      const p = { url: URL.createObjectURL(f), id: api('POST', 'uploads', f).then((r) => r.id) }
      p.id.catch((e) => { this.pictures = this.pictures.filter((x) => x !== p); this.drawPictures(); this.flash(`这张图没传上去：${e.message}`) })
      this.pictures.push(p)
    }
    this.drawPictures()
    return good.length > 0
  }

  drawPictures() {
    this.strip.classList.toggle('gem-has-pics', this.pictures.length > 0)
    this.pics.replaceChildren(...this.pictures.map((p) => {
      const b = button('gem-thumb', '', () => { this.pictures = this.pictures.filter((x) => x !== p); this.drawPictures() })
      b.title = '点一下拿掉'
      b.setAttribute('aria-label', '拿掉这张图')
      const i = el('img'); i.src = p.url; i.alt = ''
      b.append(i, el('span', '', '×'))
      return b
    }))
  }

  // ---- sending ----
  async send(text, pictures = this.pictures) {
    if (!text.trim()) return
    if (pictures === this.pictures) { this.pictures = []; this.drawPictures() }
    if (!this.at.cid && !this.jobs.size && !this.list.querySelector('.gem-mine')) this.list.replaceChildren()
    const answer = new Answer(this)
    answer.wait.hidden = false
    this.list.append(this.mine(text, pictures.map((p) => p.url)), answer.box)
    this.toBottom()
    const retry = () => button('gem-btn', '再发一次', (e) => { e.target.disabled = true; this.send(text, pictures) })
    try {
      const last = [...this.jobs.values()].at(-1)?.job
      const job = await api('POST', 'jobs', { prompt: text, files: await Promise.all(pictures.map((p) => p.id)), cid: this.at.cid, after: this.at.cid ? null : last?.id,
        model: this.at.model, depth: this.at.depth, tab: this.tabId, who: `nanocode 标签「${this.record.label}」` })
      this.follow(job, answer, retry)
    } catch (e) {
      answer.say(`没发出去：${e.message}`, [retry()])
      this.trouble(e)
    }
  }

  /** A job found after a reload: show the question too. */
  watch(job) {
    const answer = new Answer(this)
    answer.wait.hidden = false
    this.list.append(this.mine(job.prompt, job.files.map((f) => `/api/gemini/uploads/${f}`)), answer.box)
    this.follow(job, answer, () => button('gem-btn', '再发一次', (e) => { e.target.disabled = true; this.send(job.prompt, job.files.map((f) => ({ url: `/api/gemini/uploads/${f}`, id: f }))) }))
  }

  async follow(job, answer, retry) {
    this.jobs.set(job.id, { job, answer })
    this.tell()
    let text = job.text, thoughts = job.thoughts, misses = 0
    while (!over(job) && !this.gone) {
      try {
        const res = await fetch(`/api/gemini/jobs/${job.id}/events`)
        if (res.status === 404) { job = { ...job, state: 'lost', text, thoughts }; break }
        if (!res.ok) throw new Error(res.status)
        const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
        let rest = ''
        for (;;) {
          const { done, value } = await reader.read()
          if (done || this.gone) break
          misses = 0
          const lines = (rest + value).split('\n')
          rest = lines.pop()
          for (const line of lines) {
            const e = JSON.parse(line)
            if (e.job) {
              job = e.job
              ;({ text, thoughts } = job)
              this.jobs.set(job.id, { job, answer })
              if (job.cid && !this.at.cid) this.keep({ cid: job.cid })
              this.tell()
            }
            text = (e.text ?? text) + (e.add ?? '')
            thoughts = e.thoughts ?? thoughts
          }
          answer.write(text, thoughts)
        }
      } catch { /* the line dropped: the job goes on, look again */ }
      if (!over(job) && !this.gone) { if (++misses > 3) this.tell('连不上 nanocode，正在重连…'); await new Promise((r) => setTimeout(r, Math.min(500 * misses, 5000))) }
    }
    if (this.gone) return
    this.jobs.delete(job.id)
    answer.finish(job)
    if (job.state === 'failed') {
      const e = Object.assign(new Error(job.problem.say), { kind: job.problem.kind })
      answer.say(LOGIN_KINDS.includes(e.kind) ? '登录掉了，这句没发成。上面重新取好登录，再发一次。' : e.message, [retry()])
      this.trouble(e)
    } else if (job.state === 'stopped') answer.say(job.started === null || !job.text ? '停了。' : '停了。网页那边可能还会把它写完，点 ↻ 就看得到。', [], false)
    else if (job.state === 'lost') { this.look(); answer.say('Gemini 服务中途重启过，这一条跟丢了。它要是已经发到网页，点 ↻ 就看得到。', [retry()]) }
    this.tell()
    this.loadedAt = Date.now()
    this.sign = null
    if (job.state === 'done') {
      this.trouble(null)
      if (!this.titles.has(job.cid)) this.readTitles().then(() => this.rename(this.titles.get(job.cid)))
      setTimeout(() => { if (!this.gone) this.look() }, 2500) // the figures come a moment after the answer
    }
  }

  stop() {
    const mine = [...this.jobs.values()].map((x) => x.job)
    const j = mine.find((x) => x.state === 'running') || mine[0]
    if (!j) return
    this.stopBtn.disabled = true
    api('POST', `jobs/${j.id}/stop`).catch((e) => this.flash(`没停成：${e.message}`)).finally(() => { this.stopBtn.disabled = false })
  }

  /** The strip: what is running for this tab, or whom it waits for. */
  tell(instead) {
    clearInterval(this.clock)
    const mine = [...this.jobs.values()].map((x) => x.job)
    const j = mine.find((x) => x.state === 'running') || mine[0]
    this.stopBtn.hidden = !j
    this.strip.classList.toggle('gem-busy', !!j)
    this.status.className = 'gem-status'
    if (!j) { this.status.textContent = ''; return }
    this.stopBtn.textContent = j.state === 'running' ? '停' : '不等了'
    const began = Date.now() - j.seconds * 1000
    const more = mine.length > 1 ? `，后面还有 ${mine.length - 1} 条` : ''
    const line = () => {
      this.status.textContent = instead || (j.state === 'running' ? `正在回答 · ${Math.round((Date.now() - began) / 1000)} 秒${more}`
        : j.ahead.length ? `排在 ${j.ahead.length} 个后面：${j.ahead.map((a) => `${a.who}（${a.what}${a.state === 'running' ? '，正在做' : ''}）`).join('，')}` : '马上开始')
    }
    line()
    this.clock = setInterval(line, 1000)
  }

  flash(text) {
    clearTimeout(this.flashing)
    if (!this.note) { this.note = el('div', 'gem-flash'); this.note.setAttribute('role', 'status'); this.strip.before(this.note) }
    this.note.textContent = text
    this.flashing = setTimeout(() => { this.note?.remove(); this.note = null }, 5000)
  }

  atBottom(slack = 60) { const s = this.scroll; return s.scrollHeight - s.scrollTop - s.clientHeight < slack }
  toBottom() { this.scroll.scrollTop = this.scroll.scrollHeight }
}
