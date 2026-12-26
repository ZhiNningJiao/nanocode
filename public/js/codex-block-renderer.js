/**
 * CodexBlockRenderer — PTY-output block renderer for Codex CLI tabs.
 *
 * Codex CLI outputs raw ANSI/PTY text (unlike Claude which outputs structured
 * JSON events). This renderer intercepts the PTY output stream, strips ANSI
 * escape codes, and detects Codex-specific patterns to render visual blocks
 * with fold states similar to ClaudeBlockRenderer.
 *
 * Detected block types:
 *   - bash_command  — lines starting with "$ " or indented command execution
 *   - bash_output   — stdout/stderr following a bash block
 *   - status_banner — "Working Xm Ys" / "Thinking…" / completion messages
 *   - exit_code     — exit code / error indicators
 *   - text          — general codex reasoning/response text
 *
 * Public API mirrors TerminalPane:
 *   new CodexBlockRenderer(container, { projectId, tabId, onStatusChange })
 *   .sendInputWithEcho(text)
 *   .sendRaw(data)
 *   .fitAddon  — stub { fit: () => {} }
 *   .dispose()
 */

// ── WS constants ──────────────────────────────────────────────────────────────
const WS_PATH = '/ws/terminal'
const BACKOFF_BASE = 500
const BACKOFF_MAX = 10_000
const PING_INTERVAL_MS = 5000

// ── Fold constants ─────────────────────────────────────────────────────────────
const FOLD_KEY = 'cbx_tool_fold'
const FOLD_LEVELS = ['full', 'header', 'line']

function getFoldLevel() {
  const v = localStorage.getItem(FOLD_KEY)
  return FOLD_LEVELS.includes(v) ? v : 'full'
}

/**
 * Attach fold toggle interaction to a header element.
 * Handles both click (desktop) and touchend (iOS Safari) to toggle
 * the article's data-fold attribute between 'full' and 'header'.
 *
 * iOS Safari does not reliably fire 'click' on non-interactive (div)
 * elements — using touchend as a primary handler avoids the 300ms delay
 * and ensures consistent tap response.
 */
function _attachFoldToggle(headerEl, article) {
  if (!headerEl) return
  let _touchHandled = false

  // Keyboard accessibility: make fold headers focusable and operable via Enter/Space
  headerEl.setAttribute('tabindex', '0')
  headerEl.setAttribute('role', 'button')
  const _syncAria = () => {
    headerEl.setAttribute('aria-expanded', article.getAttribute('data-fold') === 'full' ? 'true' : 'false')
  }
  _syncAria()

  const _doToggle = (e) => {
    if (e.target.closest('a') || e.target.tagName === 'A') return
    if (e.target.closest('button') && !e.target.closest('.cbx-fold-btn')) return
    const cur = article.getAttribute('data-fold') || 'full'
    article.setAttribute('data-fold', cur === 'full' ? 'header' : 'full')
    _syncAria()
    e.stopPropagation()
  }

  headerEl.addEventListener('touchstart', () => { _touchHandled = false }, { passive: true })
  headerEl.addEventListener('touchmove', () => { _touchHandled = true }, { passive: true })
  headerEl.addEventListener('touchend', (e) => {
    if (_touchHandled) return
    _touchHandled = true
    _doToggle(e)
    e.preventDefault()  // prevent delayed synthesized click from firing too
  }, { passive: false })

  headerEl.addEventListener('click', (e) => {
    if (_touchHandled) { _touchHandled = false; return }
    _doToggle(e)
  })

  headerEl.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' || e.key === ' ') {
      e.preventDefault()
      _doToggle(e)
    }
  })
}

// ── Alt-screen detection ──────────────────────────────────────────────────────
// Codex CLI uses the VT100 alternate screen buffer for its full-screen TUI.
// ESC[?1049h = enter alt-screen (save cursor + switch to alt buffer)
// ESC[?1049l = leave alt-screen (restore cursor + switch back to main buffer)
// We also handle the simpler ESC[?47h/l variants (xterm compat).
const ALT_SCREEN_ENTER_RE = /\x1b\[\?(?:1049|47)h/
const ALT_SCREEN_EXIT_RE  = /\x1b\[\?(?:1049|47)l/

// ── Synchronized Output detection (DEC private mode 2026) ────────────────────
// Codex CLI uses ESC[?2026h...ESC[?2026l to atomically batch screen updates.
// This is NOT the alt-screen buffer — it's in-place screen update batching.
//   ESC[?2026h = begin synchronized update (start buffering a frame)
//   ESC[?2026l = end synchronized update (flush/render frame)
// We detect these boundaries and use VT100Screen to render each frame.
const SYNC_OUTPUT_ENTER_RE = /\x1b\[\?2026h/
const SYNC_OUTPUT_EXIT_RE  = /\x1b\[\?2026l/

// ── Simple VT100 virtual screen (for alt-screen rendering) ────────────────────
// Minimal 2D char buffer that handles:
//   - CSI H / CSI f — cursor position (row;col)
//   - CSI A/B/C/D   — cursor up/down/forward/back
//   - CSI J         — erase in display (0/2/3)
//   - CSI K         — erase in line (0/1/2)
//   - CR (\r)       — carriage return
//   - LF (\n)       — line feed
//   - printable chars — write to buffer at cursor position
//
// Non-printable / color SGR sequences are ignored.
// This is intentionally minimal — good enough for Codex TUI text content.
class VT100Screen {
  constructor(cols = 220, rows = 50) {
    this.cols = cols
    this.rows = rows
    // Each row is a fixed-length array of chars (space-filled).
    this.buf = Array.from({ length: rows }, () => new Array(cols).fill(' '))
    this.cx = 0  // cursor col (0-based)
    this.cy = 0  // cursor row (0-based)
  }

  /** Write raw PTY data into the virtual screen. */
  write(data) {
    let i = 0
    while (i < data.length) {
      const ch = data[i]
      if (ch === '\r') {
        this.cx = 0; i++; continue
      }
      if (ch === '\n') {
        this.cy = Math.min(this.cy + 1, this.rows - 1); i++; continue
      }
      if (ch === '\x1b') {
        // ESC sequence
        const rest = data.slice(i)
        // OSC: ESC ] ... BEL or ST — skip
        if (rest[1] === ']') {
          const end = rest.search(/\x07|\x1b\\/)
          if (end === -1) { i = data.length; break }
          i += end + (rest[end] === '\x07' ? 1 : 2); continue
        }
        // DCS: ESC P ... ST — skip
        if (rest[1] === 'P') {
          const st = rest.indexOf('\x1b\\', 2)
          i += st === -1 ? data.length : st + 2; continue
        }
        // CSI: ESC [
        if (rest[1] === '[') {
          const m = rest.match(/^\x1b\[([0-9;?]*)([A-Za-z@`])/)
          if (!m) { i += 2; continue }
          const params = m[1]
          const cmd    = m[2]
          i += m[0].length
          this._csi(cmd, params); continue
        }
        // 2-char ESC sequences: skip
        i += 2; continue
      }
      // Printable char (includes UTF-8 multibyte — treated as 1 cell width for simplicity)
      const code = ch.charCodeAt(0)
      if (code >= 0x20) {
        if (this.cy < this.rows && this.cx < this.cols) {
          this.buf[this.cy][this.cx] = ch
        }
        this.cx++
        if (this.cx >= this.cols) { this.cx = 0; this.cy = Math.min(this.cy + 1, this.rows - 1) }
      }
      i++
    }
  }

  _csi(cmd, params) {
    const nums = params.split(';').map(n => parseInt(n, 10) || 0)
    const n0 = nums[0]
    switch (cmd) {
      case 'H': case 'f': {  // cursor position: row;col (1-based)
        this.cy = Math.max(0, Math.min((nums[0] || 1) - 1, this.rows - 1))
        this.cx = Math.max(0, Math.min((nums[1] || 1) - 1, this.cols - 1))
        break
      }
      case 'A': this.cy = Math.max(0, this.cy - (n0 || 1)); break  // up
      case 'B': this.cy = Math.min(this.rows - 1, this.cy + (n0 || 1)); break  // down
      case 'C': this.cx = Math.min(this.cols - 1, this.cx + (n0 || 1)); break  // right
      case 'D': this.cx = Math.max(0, this.cx - (n0 || 1)); break  // left
      case 'G': this.cx = Math.max(0, Math.min((n0 || 1) - 1, this.cols - 1)); break  // col
      case 'd': this.cy = Math.max(0, Math.min((n0 || 1) - 1, this.rows - 1)); break  // row
      case 'J': {  // erase in display
        if (n0 === 0) {
          // erase from cursor to end of screen
          for (let c = this.cx; c < this.cols; c++) { if (this.buf[this.cy]) this.buf[this.cy][c] = ' ' }
          for (let r = this.cy + 1; r < this.rows; r++) this.buf[r].fill(' ')
        } else if (n0 === 1) {
          // erase from start to cursor
          for (let r = 0; r < this.cy; r++) this.buf[r].fill(' ')
          for (let c = 0; c <= this.cx; c++) { if (this.buf[this.cy]) this.buf[this.cy][c] = ' ' }
        } else {
          // erase entire screen (2 or 3)
          for (const row of this.buf) row.fill(' ')
        }
        break
      }
      case 'K': {  // erase in line
        if (n0 === 0) {
          for (let c = this.cx; c < this.cols; c++) { if (this.buf[this.cy]) this.buf[this.cy][c] = ' ' }
        } else if (n0 === 1) {
          for (let c = 0; c <= this.cx; c++) { if (this.buf[this.cy]) this.buf[this.cy][c] = ' ' }
        } else {
          if (this.buf[this.cy]) this.buf[this.cy].fill(' ')
        }
        break
      }
      case 'P': {  // delete N chars at cursor (shift left)
        const count = n0 || 1
        if (this.buf[this.cy]) {
          const row = this.buf[this.cy]
          row.splice(this.cx, count)
          while (row.length < this.cols) row.push(' ')
        }
        break
      }
      case '@': {  // insert N blank chars at cursor
        const count = n0 || 1
        if (this.buf[this.cy]) {
          const row = this.buf[this.cy]
          for (let k = 0; k < count; k++) row.splice(this.cx, 0, ' ')
          row.length = this.cols
        }
        break
      }
      // SGR (m), cursor save/restore (s/u), private modes (?h/l) — ignore
      default: break
    }
  }

  /** Dump non-empty rows as plain text, trimming trailing whitespace.
   *  N40: collapse runs of >1 consecutive blank line into a single blank
   *  so the alt-screen result block stays visually compact. */
  dump() {
    const lines = []
    for (const row of this.buf) {
      const line = row.join('').trimEnd()
      lines.push(line)
    }
    // Remove trailing blank lines
    while (lines.length > 0 && !lines[lines.length - 1].trim()) lines.pop()
    // N40: collapse consecutive blank lines (≥2 in a row → 1)
    const collapsed = []
    let prevBlank = false
    for (const line of lines) {
      const blank = !line.trim()
      if (blank && prevBlank) continue  // skip duplicate blank
      collapsed.push(line)
      prevBlank = blank
    }
    return collapsed.join('\n')
  }
}

// ── ANSI strip ────────────────────────────────────────────────────────────────
// Standard CSI sequences: ESC [ ... final-byte
const ANSI_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g
// OSC sequences: ESC ] ... (BEL or ST)
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g
// DCS sequences: ESC P ... ST
const ANSI_DCS_RE = /\x1b[P][^\x1b]*(?:\x1b\\)?/g
// Other 2-char ESC sequences: ESC + single char
const ANSI_2CHAR_RE = /\x1b[@-Z\\-_]/g
// Bare BEL (0x07) and other control chars (NUL, SOH, STX, ETX, EOT, ENQ, ACK, SO, SI)
// that slip through after ANSI stripping — keep CR (0x0d) and LF (0x0a)
const BARE_CTRL_RE = /[\x00-\x06\x07\x08\x0e-\x0f\x10-\x1f]/g

function stripAnsi(s) {
  return s
    .replace(ANSI_OSC_RE, '')   // OSC first (contains BEL as terminator)
    .replace(ANSI_DCS_RE, '')   // DCS
    .replace(ANSI_CSI_RE, '')   // CSI (color, cursor, etc.)
    .replace(ANSI_2CHAR_RE, '') // 2-char ESC sequences
    .replace(BARE_CTRL_RE, '')  // stray control chars (BEL, BS, SO, SI, etc.)
}

// ── HTML escape ───────────────────────────────────────────────────────────────
function escHtml(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
}

// ── URL auto-link ─────────────────────────────────────────────────────────────
const URL_RE = /https?:\/\/[^\s"'<>[\]()]+[^\s"'<>[\]().,;:!?]/g

function linkifyText(text) {
  const safe = escHtml(text)
  return safe.replace(URL_RE, (url) => {
    return `<a href="${url}" target="_blank" rel="noopener noreferrer" class="cbx-url">${url}</a>`
  })
}

// ── Markdown rendering (mirrors claude-block-renderer) ──────────────────────
// Guards unclosed ``` fences during streaming to prevent layout chaos.
function _guardUnclosedFences(text) {
  if (!text) return { safe: text, truncated: false }
  const lines = text.split('\n')
  let fenceOpen = false
  let lastFenceStart = -1
  let charOffset = 0
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (/^```/.test(line)) {
      if (!fenceOpen) { fenceOpen = true; lastFenceStart = charOffset }
      else { fenceOpen = false; lastFenceStart = -1 }
    }
    charOffset += line.length + 1
  }
  if (fenceOpen && lastFenceStart > 0) {
    return { safe: text.slice(0, lastFenceStart).trimEnd(), truncated: true }
  }
  return { safe: text, truncated: false }
}

const XML_STRIP_TAGS = ['local-command-caveat', 'antml:function_calls', 'antml:invoke', 'antml:parameter', 'system-reminder']
function _stripXmlCaveats(text) {
  if (!text || !/</.test(text)) return text
  let out = text
  for (const tag of XML_STRIP_TAGS) {
    out = out.replace(new RegExp(`<${tag}(?:\\s[^>]*)?>.*?<\\/${tag}>`, 'gsi'), '')
    out = out.replace(new RegExp(`<${tag}(?:\\s[^>]*)?\\/?>`, 'gi'), '')
  }
  return out.trim()
}

function _renderCbxMarkdown(text, { streaming = false } = {}) {
  if (!text) return ''
  text = _stripXmlCaveats(text)
  if (!text) return ''
  let renderText = text
  if (streaming) {
    const { safe } = _guardUnclosedFences(text)
    renderText = safe || text
  }
  try {
    if (window.marked && window.DOMPurify) {
      let html = window.DOMPurify.sanitize(window.marked.parse(renderText))
      html = html.replace(/<a /g, '<a target="_blank" rel="noopener noreferrer" ')
      // Inject copy buttons into code blocks (matching Claude tab UX)
      html = html.replace(
        /<pre><code(?:\s+class="language-(\w+)")?>/g,
        (_, lang) => {
          const langLabel = lang ? `<span class="cbr-code-lang">${escHtml(lang)}</span>` : ''
          return `<div class="cbx-code-wrap"><div class="cbx-code-header">${langLabel}<button class="cbx-copy-btn" aria-label="Copy code">Copy</button></div><pre><code${lang ? ` class="language-${lang}"` : ''}>`
        }
      )
      html = html.replace(/<\/code><\/pre>/g, '</code></pre></div>')
      return html
    }
  } catch { /* fall through */ }
  return `<pre class="cbx-text-pre">${escHtml(renderText)}</pre>`
}

// ── Syntax highlighting (uses hljs if loaded, matching Claude tab) ─────────
function _highlightCodeBlocks(el) {
  if (!window.hljs) return
  el.querySelectorAll('pre code[class*="language-"]').forEach((block) => {
    try { window.hljs.highlightElement(block) } catch { /* ignore */ }
  })
}

// ── Tool icon map for command blocks (subset of Claude tab TOOL_ICONS) ───────
const CMD_ICONS = {
  git:    '⎇',
  npm:    '📦',
  node:   '⬡',
  python: '🐍', python3: '🐍', py: '🐍',
  cargo:  '🦀', rustc: '🦀',
  go:     '🔷',
  docker: '🐳',
  curl:   '🌐', wget: '🌐',
  ssh:    '🔑', scp: '🔑',
  make:   '⚙',  cmake: '⚙',
}

function _cmdIcon(cmd) {
  if (!cmd) return '$'
  const bin = cmd.split(/[\s/]/).pop()?.split(/[\s=]/)?.shift() || ''
  return CMD_ICONS[bin] || '$'
}

// ── Copy button handlers (mirrors Claude tab UX) ─────────────────────────────
function _attachCopyHandlers(el) {
  el.querySelectorAll('.cbx-copy-btn').forEach((btn) => {
    btn.addEventListener('click', (e) => {
      e.stopPropagation()
      const pre = btn.closest('.cbx-code-wrap')?.querySelector('pre')
      const text = pre ? pre.textContent : el.textContent
      navigator.clipboard.writeText(text).then(() => {
        const orig = btn.textContent
        btn.textContent = 'Copied!'
        setTimeout(() => { btn.textContent = orig }, 1500)
      }).catch(() => {})
    })
  })
}

// ── File path & URL auto-linking (ported from Claude block renderer) ─────────
// Makes file paths clickable (open in explorer) and URLs clickable (open in tab).
const CBX_PATH_RE = /(?:(?:\/(?:storage|home)\/[^\s,;:!?()\[\]"'<>]+)|(?:~\/[^\s,;:!?()\[\]"'<>]+)|(?<![:/])(?:[a-zA-Z][a-zA-Z0-9_.-]*(?:\/[a-zA-Z0-9_.+-]+)+\.[a-zA-Z]{2,10})(?=\s|$|[,;:!?()\[\]"'<>]))/g
const CBX_URL_RE = /https?:\/\/[^\s"'<>[\]()]+[^\s"'<>[\]().,;:!?]/g

function _attachPathAndUrlLinks(root) {
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, {
    acceptNode(node) {
      let p = node.parentElement
      while (p && p !== root) {
        const tag = p.tagName.toLowerCase()
        if (tag === 'a' || tag === 'pre' || tag === 'code') return NodeFilter.FILTER_REJECT
        p = p.parentElement
      }
      return NodeFilter.FILTER_ACCEPT
    },
  })
  const textNodes = []
  let node
  while ((node = walker.nextNode())) textNodes.push(node)

  for (const textNode of textNodes) {
    const text = textNode.nodeValue
    if (!text) continue
    if (!/https?:\/\//.test(text) && !/(\/storage\/|\/home\/|~\/|\w+\/\w+\.\w{1,10})/.test(text)) continue

    const matches = []
    let m
    CBX_URL_RE.lastIndex = 0
    CBX_PATH_RE.lastIndex = 0
    while ((m = CBX_URL_RE.exec(text)) !== null) {
      matches.push({ type: 'url', start: m.index, end: m.index + m[0].length, value: m[0] })
    }
    CBX_URL_RE.lastIndex = 0
    while ((m = CBX_PATH_RE.exec(text)) !== null) {
      if (m[0].length > 300) continue
      matches.push({ type: 'path', start: m.index, end: m.index + m[0].length, value: m[0] })
    }
    CBX_PATH_RE.lastIndex = 0
    if (!matches.length) continue

    matches.sort((a, b) => a.start - b.start)
    const deduped = []
    let lastEnd = 0
    for (const match of matches) {
      if (match.start < lastEnd) continue
      deduped.push(match)
      lastEnd = match.end
    }
    if (!deduped.length) continue

    const frag = document.createDocumentFragment()
    let pos = 0
    for (const match of deduped) {
      if (match.start > pos) frag.appendChild(document.createTextNode(text.slice(pos, match.start)))
      if (match.type === 'url') {
        const a = document.createElement('a')
        a.href = match.value
        a.target = '_blank'
        a.rel = 'noopener noreferrer'
        a.textContent = match.value
        a.className = 'cbx-autolink-url'
        frag.appendChild(a)
      } else {
        const span = document.createElement('span')
        span.className = 'cbx-path-link'
        span.textContent = match.value
        span.title = 'Open in explorer: ' + match.value
        span.dataset.path = match.value
        span.addEventListener('click', (e) => {
          e.stopPropagation()
          document.dispatchEvent(new CustomEvent('nanocode:open-in-explorer', {
            detail: { path: match.value },
            bubbles: true,
          }))
        })
        frag.appendChild(span)
      }
      pos = match.end
    }
    if (pos < text.length) frag.appendChild(document.createTextNode(text.slice(pos)))
    textNode.parentNode.replaceChild(frag, textNode)
  }
}

// ── Word-level inline diff highlighting ──────────────────────────────────────
// For adjacent removed/added line pairs, compute word-level diffs and wrap
// changed words in <span class="cbx-diff-word-*"> for highlight.
function _wordDiff(oldLine, newLine) {
  const oldWords = oldLine.split(/(\s+)/)
  const newWords = newLine.split(/(\s+)/)
  // Simple LCS on words
  const m = oldWords.length, n = newWords.length
  if (m > 200 || n > 200) return null // too long, skip
  const dp = Array.from({ length: m + 1 }, () => new Int32Array(n + 1))
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = oldWords[i] === newWords[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1])
    }
  }
  const oldMarks = new Uint8Array(m) // 1 = changed
  const newMarks = new Uint8Array(n)
  let i = 0, j = 0
  while (i < m || j < n) {
    if (i < m && j < n && oldWords[i] === newWords[j]) { i++; j++ }
    else if (j < n && (i >= m || dp[i][j + 1] >= dp[i + 1][j])) { newMarks[j] = 1; j++ }
    else { oldMarks[i] = 1; i++ }
  }
  const renderSide = (words, marks, cls) => {
    let html = ''
    for (let k = 0; k < words.length; k++) {
      html += marks[k] ? `<span class="${cls}">${escHtml(words[k])}</span>` : escHtml(words[k])
    }
    return html
  }
  return {
    oldHtml: renderSide(oldWords, oldMarks, 'cbx-diff-word-del'),
    newHtml: renderSide(newWords, newMarks, 'cbx-diff-word-add'),
  }
}

// ── LCS-based line diff (ported from Claude block renderer) ──────────────────
function _computeLineDiff(oldText, newText) {
  const oldLines = oldText.split('\n')
  const newLines = newText.split('\n')
  if (oldLines.length > 500 || newLines.length > 500) {
    return [
      ...oldLines.map((line) => ({ type: 'removed', line })),
      ...newLines.map((line) => ({ type: 'added', line })),
    ]
  }
  const m = oldLines.length
  const n = newLines.length
  const dp = Array.from({ length: m + 1 }, () => new Int32Array(n + 1))
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      if (oldLines[i] === newLines[j]) {
        dp[i][j] = dp[i + 1][j + 1] + 1
      } else {
        dp[i][j] = Math.max(dp[i + 1][j], dp[i][j + 1])
      }
    }
  }
  const result = []
  let i = 0, j = 0
  while (i < m || j < n) {
    if (i < m && j < n && oldLines[i] === newLines[j]) {
      result.push({ type: 'equal', line: oldLines[i] })
      i++; j++
    } else if (j < n && (i >= m || dp[i][j + 1] >= dp[i + 1][j])) {
      result.push({ type: 'added', line: newLines[j] })
      j++
    } else {
      result.push({ type: 'removed', line: oldLines[i] })
      i++
    }
  }
  return result
}

// ── Pattern detection ─────────────────────────────────────────────────────────
// Codex outputs several distinct line patterns.

// "Working 2m 15s" / "Working..." spinner lines
const STATUS_BANNER_RE = /^(?:Working|Thinking|Analyzing|Planning|Running|Executing|Reviewing)[\s.…]*/i

// Bash command line patterns.
//
// Codex CLI uses › (U+203A) as its native user-input echo prefix:
//   › ls -la           ← codex echoes the user's command
//
// The › prompt is followed by the actual command. We require the next char
// to be a word char or / or ~ or . to avoid matching codex update menu items
// like "› 1. Update now" or "› 2.Skip" (which start with digit+dot).
//
// Codex also spawns an inner bash shell that emits a full shell prompt:
//   user@host:~/path$ cmd          ← after ANSI stripping
//   $ cmd                          ← simplified form
//   > cmd                          ← git / python REPL continuation
//
// The shell-prompt pattern captures everything after the $ so we get
// just the command portion (e.g. "ls qatool/scripts").
// Also handles "[tmux-label] user@host:path$ cmd" (double-echo from OSC title)
// P2 fix: codex CLI echoes user input with a "›" prompt prefix. This is NOT a
// bash command — it's the user's natural-language message. We must detect it
// before BASH_CMD_RE and render as a user block, not a command block.
const USER_PROMPT_RE = /^[›]\s+(.+)/

// Bash command detection. Note: "›" (the codex user-input prompt) is NOT
// included — it is handled by USER_PROMPT_RE above. "❯" is kept because it is
// used by fish/starship shells as an actual command prompt.
const BASH_CMD_RE = /^(?:(?:[❯])\s+(?=[a-zA-Z/~\.]|\.\.)|\$\s+|Running:\s+|Executing:\s+|bash:\s+|cmd:\s+|(?:[^\s@]+@[^\s:]+:[^\s$]+\$\s+)|(?:\[[^\]]+\]\s+[^\s@]+@[^\s:]+:[^\s$]+\$\s+))/

// Regex to extract just the command part from a shell-prompt line
// matches  "user@host:path$ COMMAND"  →  group 1 = "COMMAND"
// Also handles "[tmux-label] user@host:path$ COMMAND" format
const SHELL_PROMPT_CMD_RE = /(?:\[[^\]]+\]\s+)?[^\s@]+@[^\s:]+:[^\s$]+\$\s+(.*)/

// Lines that are xterm title-set echoes.
// After OSC stripping, some terminals emit TWO copies of the title text —
// one inside the OSC sequence (stripped) and one as literal output.
// The literal form looks like: "[pek-idc] user@host:path$ cmd"
// We detect this as: optional [label] then user@host:path$ — same as a shell
// prompt, so the SHELL_PROMPT_CMD_RE + BASH_CMD_RE handles them correctly.
// Lines starting with bare "0;" or "2;" are raw xterm title remainders.
const XTERM_TITLE_RE = /^(?:0;|\d+;)[a-zA-Z\[]|\x1b\]0;/

// Exit status line: "Exit code: 0" / "exit 0" / "✓ Command succeeded" / "✗ Error"
const EXIT_STATUS_RE = /^(?:exit\s+code\s*[:=]?\s*(\d+)|exit\s+(\d+)|✓|✗|Error:|error:)/i

// apply_patch or file edit patterns
const PATCH_RE = /^(?:apply_patch|edit_file|write_file|create_file|patch:)/i

// Codex "turn" separator
const TURN_SEP_RE = /^[─═]{10,}/

// nanocode's own queue / interrupt status banners emitted by the codex SDK
// driver via codexBroadcast (no corresponding codex-event). Surfaced as system
// blocks even in SDK mode so the user gets queue/interrupt feedback.
const NANOCODE_STATUS_BANNER_RE = /^\[(?:queued:|Resuming with |Queue cleared|Request interrupted|Error:)/

// Box-drawing chars noise filter — codex update notification and TUI borders.
// Two patterns:
//   1. Lines that are purely box-drawing + spaces (╭─╮ ╰─╯ borders)
//   2. Lines that start with │ and contain codex startup info
//      (│ model: ... │ directory: ... │ permissions: ...)
//      These are inside the startup TUI box — shown as a subtler system block.
const BOX_DRAWING_RE = /^[\s╭╮╰╯─│├┤┬┴┼░▒▓]+$/
const BOX_CONTENT_RE = /^[│]\s+(?:>_\s|model:|directory:|permissions:|Tip:|[✨\s]*Update|Run\s+npm)/

// Codex update/tip banner detector — lines like "✨ Update available!" and
// "Tip: NEW: Codex can now..." are startup noise. Show once as a subtle notice.
const UPDATE_NOTICE_RE = /^[✨\s]*Update available!|^Tip:\s/i

// Codex startup noise: npm update spinner (\|/-), npm error output, "See full release"
const STARTUP_NOISE_RE = /^(?:[\\|\/\-]{1,4}$|-?npm\s+(?:error|warn|notice|info)\b|Updating\s+Codex\s+via\b|See\s+full\s+release\s+notes?:|Run\s+npm\s+install)/i

// Codex session info line — extract key info from startup banner lines like
// "│ model:       gpt-5.5 xhigh" → used to show a compact session header
// Capture up to but not including any trailing │ border char
const SESSION_INFO_RE = /^[│]\s+(model|directory|permissions):\s+(.*?)\s*[│]?\s*$/

// ── S5: todo_list event → nanocode:todo-update dispatch ───────────────────────
// The Codex SDK emits structured events for todo list updates. The driver
// forwards all raw events to the frontend via codex-event (codex-sdk-driver.js).
// extractCodexTodos pulls the todo array from the recognized event shapes
// (pure — no DOM — exported for unit testing); _maybeDispatchTodoUpdate wraps
// it in the nanocode:todo-update CustomEvent for the tasks panel.
//
// SDK ThreadItem shape (per @openai/codex-sdk index.d.ts:90-102): a todo_list
// item arrives inside item.started/updated/completed events as
//   { type: 'item.started', item: { type: 'todo_list', items: [{ text, completed }] } }
// The field is `items` (NOT `todos`). Both names are accepted for robustness.
export function extractCodexTodos(event) {
  if (!event) return null
  if (event.type === 'todo_list') {
    return Array.isArray(event.items) ? event.items
      : Array.isArray(event.todos) ? event.todos : null
  }
  if (event.type === 'item.started' || event.type === 'item.completed' || event.type === 'item.updated') {
    const item = event.item
    if (item && item.type === 'todo_list') {
      return Array.isArray(item.items) ? item.items
        : Array.isArray(item.todos) ? item.todos : null
    }
  }
  return null
}

function _maybeDispatchTodoUpdate(event, tabId) {
  const todos = extractCodexTodos(event)
  if (todos) {
    document.dispatchEvent(new CustomEvent('nanocode:todo-update', {
      detail: { source: 'codex', tabId, todos },
    }))
  }
}

// ── Main class ────────────────────────────────────────────────────────────────
export class CodexBlockRenderer {
  constructor(container, opts = {}) {
    this.container = container
    this.projectId = opts.projectId
    this.tabId = opts.tabId
    this.onStatusChange = opts.onStatusChange || (() => {})

    // Session stats counters
    this._stats = { blocks: 0, commands: 0, fileChanges: 0, turns: 0, errors: 0 }

    // File change grouping: track pending consecutive file changes to collapse
    this._pendingFileChangeGroup = null  // { el, items: [], timer }

    // Search state
    this._searchOpen = false
    this._searchMatches = []
    this._searchIndex = -1

    this.fitAddon = { fit: () => {} }

    container.classList.add('cbx-container')
    this._scroll = document.createElement('div')
    this._scroll.className = 'cbx-scroll'
    container.appendChild(this._scroll)

    // Scroll-to-bottom button
    this._scrollBtn = document.createElement('button')
    this._scrollBtn.className = 'cbr-scroll-to-bottom'
    this._scrollBtn.setAttribute('aria-label', 'Scroll to bottom')
    this._scrollBtn.innerHTML =
      `<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round">` +
      `<polyline points="6 9 12 15 18 9"/></svg>`
    this._scrollBtn.addEventListener('click', () => {
      this._userScrolledUp = false
      this._scroll.scrollTo({ top: this._scroll.scrollHeight, behavior: 'smooth' })
    })
    container.appendChild(this._scrollBtn)

    // Smart auto-scroll: track when user scrolls away from bottom
    this._userScrolledUp = false

    let _scrollRafPending = false
    this._scroll.addEventListener('scroll', () => {
      if (_scrollRafPending) return
      _scrollRafPending = true
      requestAnimationFrame(() => {
        _scrollRafPending = false
        const s = this._scroll
        const atBottom = s.scrollHeight - s.scrollTop - s.clientHeight < 40
        this._userScrolledUp = !atBottom
        this._updateScrollBtn()
      })
    }, { passive: true })

    this._ws = null
    this._exited = false
    this._reconnectAttempts = 0
    this._reconnectTimer = null
    this._pingInterval = null
    this._connLostEl = null          // in-place connection-lost block (avoid spam)

    // Raw PTY buffer — accumulate until we see a newline boundary
    this._ptybuf = ''

    // Current active bash block being built
    this._currentBashBlock = null

    // Status banner element (overwritten with each update)
    this._statusBannerEl = null

    // Track thinking state
    this._thinking = false

    // Live streaming agent-message block (Codex SDK path). Deltas arrive via
    // codex-stream-text and are appended here; item.completed finalizes it.
    this._liveAgentBlock = null
    this._liveAgentItemId = null
    this._liveAgentText = ''
    this._liveAgentRenderTimer = null  // throttle markdown re-render during streaming
    this._thinkingBlockEl = null       // SDK thinking indicator block
    this._thinkingStartTime = 0         // timestamp for elapsed timer

    // SDK mode: when codex-event messages arrive, we render from structured
    // events instead of PTY text. The driver also sends formatted PTY text
    // (codexBroadcast) for the same events — suppress that to avoid duplicates.
    this._sdkMode = false

    // P2 fix: track last user input sent via sendInputWithEcho so the PTY
    // echo (with "›" prefix) can be deduplicated in _processLine.
    this._lastSentUserText = null

    // Track active SDK command blocks by item ID for proper finalization
    this._sdkCommandBlocks = new Map()

    // Update/tip notice dedup — only show once per session
    this._shownUpdateNotice = false

    // Session stats bar — shows block/command/file-change/turn counts
    this._statsBar = document.createElement('div')
    this._statsBar.className = 'cbx-stats-bar'
    container.appendChild(this._statsBar)

    // P2: Loading indicator — show "Connecting…" until WS ready
    this._connectingEl = document.createElement('div')
    this._connectingEl.className = 'cbx-connecting'
    this._connectingEl.innerHTML =
      `<span class="cbx-connecting-dot"></span>` +
      `<span class="cbx-connecting-text">Connecting to Codex…</span>`
    this._scroll.appendChild(this._connectingEl)

    // ── Alt-screen (VT100 full-screen TUI) state ──────────────────────────────
    // When codex enters its full-screen TUI (ESC[?1049h), we switch to
    // VT100Screen rendering mode. A spinner block is shown while codex works.
    // When alt-screen ends (ESC[?1049l), the final VT100Screen state is dumped
    // as a result block so the user sees what codex produced.
    this._inAltScreen = false
    this._altScreenBuf = ''   // raw (pre-strip) data accumulation while in alt-screen
    this._altScreen = null    // VT100Screen instance while active
    this._altSpinnerEl = null // the spinner/progress block element

    // ── Synchronized Output (ESC[?2026h/l) state ──────────────────────────────
    // Codex CLI uses DEC private mode 2026 to batch screen updates atomically.
    // We buffer each sync frame through a VT100Screen and diff against the
    // previous frame to produce minimal DOM updates (no duplicate welcome screen).
    this._inSyncOutput = false
    this._syncBuf = ''         // raw data accumulation within a sync frame
    this._syncScreen = null    // VT100Screen for current sync frame
    this._prevSyncDump = ''    // last committed frame's dump (for dedup)
    this._syncSpinnerEl = null // shared spinner element while sync is active
    this._syncFrameCount = 0   // total frames committed this session
    this._lastWelcomeBlockEl = null   // reuse welcome block for in-place update
    this._lastResponseBlockEl = null  // reuse response block during rapid-fire frames
    this._lastResponseBlockTs = 0     // timestamp of last response block commit

    // P2: Welcome screen dedup — track content fingerprints already rendered
    this._renderedContentHashes = new Set()

    // Keyboard shortcuts: Ctrl+Shift+F = toggle fold all blocks
    this._foldAllHandler = (e) => {
      if (e.ctrlKey && e.shiftKey && e.key === 'F') {
        e.preventDefault()
        const blocks = this._scroll.querySelectorAll('[data-fold]')
        const anyOpen = [...blocks].some(b => b.getAttribute('data-fold') === 'full')
        const newFold = anyOpen ? 'header' : 'full'
        blocks.forEach(b => b.setAttribute('data-fold', newFold))
      }
      // Ctrl+G = open search overlay
      if (e.ctrlKey && !e.shiftKey && e.key === 'g') {
        e.preventDefault()
        this._toggleSearch()
      }
      // Alt+↑/↓ = jump between blocks
      if (e.altKey && (e.key === 'ArrowUp' || e.key === 'ArrowDown')) {
        e.preventDefault()
        this._navigateBlocks(e.key === 'ArrowUp' ? -1 : 1)
      }
    }
    document.addEventListener('keydown', this._foldAllHandler)

    // Search overlay
    this._searchOverlay = document.createElement('div')
    this._searchOverlay.className = 'cbx-search-overlay'
    this._searchOverlay.style.display = 'none'
    this._searchOverlay.innerHTML =
      `<input class="cbx-search-input" type="text" placeholder="Search blocks\u2026 (Esc to close)" spellcheck="false" />` +
      `<span class="cbx-search-count"></span>` +
      `<button class="cbx-search-prev" type="button" title="Previous (Shift+Enter)" aria-label="Previous match">\u25B2</button>` +
      `<button class="cbx-search-next" type="button" title="Next (Enter)" aria-label="Next match">\u25BC</button>` +
      `<button class="cbx-search-close" type="button" title="Close (Esc)" aria-label="Close search">\u2715</button>`
    container.appendChild(this._searchOverlay)
    this._initSearchHandlers()

    this._connect()
  }

  _updateScrollBtn() {
    const s = this._scroll
    const atBottom = s.scrollHeight - s.scrollTop - s.clientHeight < 60
    this._scrollBtn.classList.toggle('cbr-scroll-btn-visible', !atBottom)
  }

  isThinking() { return this._thinking }

  _setThinking(val) {
    if (this._thinking === val) return
    this._thinking = val
    document.dispatchEvent(new CustomEvent('nanocode:claude-thinking', {
      detail: { tabId: this.tabId, thinking: val },
    }))
  }

  // ── Public API ───────────────────────────────────────────────────────────────

  sendInputWithEcho(text, opts = {}) {
    // Show user input as a prompt block
    this._finalizeCurrentBlock()
    this._finalizeAgentMessage()
    this._appendUserBlock(text)
    // P2 fix: track the text we just rendered so the PTY echo (with "›"
    // prefix) can be deduplicated in _processLine instead of creating a
    // duplicate bash block.
    this._lastSentUserText = text
    // opts.sendNow (立刻发送): the server-side codex WS handler interrupts the
    // running turn and flushes this message as the next turn instead of queuing
    // it behind a possibly hour-long turn. Backward-compatible: absent = queue.
    this._send({ type: 'input', data: text + '\r', sendNow: opts.sendNow === true })
    this._setThinking(true)
    // Reset response block tracking: new turn always starts a fresh block
    this._lastResponseBlockEl = null
    this._lastResponseBlockTs = 0
    // Resume auto-scroll on new input
    this._userScrolledUp = false
  }

  sendRaw(data) {
    if (data === '\x03') {
      // Ctrl+C: POST interrupt API (matches Claude tab behavior)
      if (this.projectId && this.tabId) {
        fetch(`/api/projects/${this.projectId}/tabs/${this.tabId}/interrupt`, { method: 'POST' })
          .catch(() => {})
      }
      this._addSystemBlock('[Interrupted]')
      this._send({ type: 'input', data })
    }
    if (data === '\x0c') {
      this._scroll.innerHTML = ''
    }
  }

  dispose() {
    clearTimeout(this._reconnectTimer)
    this._stopPing()
    if (this._foldAllHandler) {
      document.removeEventListener('keydown', this._foldAllHandler)
      this._foldAllHandler = null
    }
    if (this._ws) {
      this._ws.onclose = null
      this._ws.close()
      this._ws = null
    }
  }

  // ── WS connection ────────────────────────────────────────────────────────────

  _connect() {
    this._exited = false
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:'
    this._ws = new WebSocket(`${proto}//${location.host}${WS_PATH}`)

    this._ws.onopen = () => {
      this._reconnectAttempts = 0
      // Clear connection-lost banner on successful reconnect
      if (this._connLostEl) {
        this._connLostEl.remove()
        this._connLostEl = null
      }
      this.onStatusChange(true)
      const { cols, rows } = this._dimensions()
      this._send({
        type: 'attach',
        projectId: this.projectId,
        sessionType: 'bash',
        // tabType hint: see claude-block-renderer. This renderer only drives a codex
        // tab; the hint keeps codex routing alive even if the stored tab metadata is
        // missing (which would otherwise default to bash and drop codex-input).
        tabType: 'codex',
        tabId: this.tabId,
        cols,
        rows,
      })
      this._startPing()
    }

    this._ws.onmessage = (e) => {
      let msg
      try { msg = JSON.parse(e.data) } catch { return }

      // P2: Remove "Connecting…" indicator once first message arrives
      if (this._connectingEl) {
        this._connectingEl.remove()
        this._connectingEl = null
      }

      if (msg.type === 'history') {
        // Replay historical PTY data
        if (msg.data) this._handlePtyData(msg.data, true)
      } else if (msg.type === 'output') {
        this._handlePtyData(msg.data, false)
        document.dispatchEvent(new CustomEvent('nanocode:terminal-output', { detail: msg.data }))
      } else if (msg.type === 'codex-event') {
        this._handleCodexEvent(msg.event)
      } else if (msg.type === 'codex-stream-text') {
        this._handleCodexStreamText(msg.itemId, msg.textDelta)
      } else if (msg.type === 'exit') {
        this._exited = true
        this._setThinking(false)
        this._finalizeCurrentBlock()
        this._addSystemBlock(`[Codex exited (code ${msg.exitCode ?? '?'}). Send a message to start a new session.]`)
      } else if (msg.type === 'error') {
        this._addSystemBlock('[Error: ' + (msg.error || 'unknown') + ']')
      } else if (msg.type === 'pong') {
        // ignore
      }
    }

    this._ws.onclose = () => {
      this._stopPing()
      this.onStatusChange(false)
      if (!this._exited) {
        const delay = Math.min(BACKOFF_BASE * 2 ** this._reconnectAttempts, BACKOFF_MAX)
        this._reconnectAttempts++
        const msg = `Connection lost. Reconnecting in ${(delay / 1000).toFixed(1)}s… (attempt ${this._reconnectAttempts})`
        // Update in-place instead of appending new blocks on each attempt
        if (this._connLostEl) {
          const span = this._connLostEl.querySelector('.cbx-system-text')
          if (span) span.textContent = `[${msg}]`
        } else {
          this._connLostEl = this._addSystemBlock(`[${msg}]`, true)
        }
        clearTimeout(this._reconnectTimer)
        this._reconnectTimer = setTimeout(() => this._connect(), delay)
      }
    }

    this._ws.onerror = () => {}
  }

  _send(msg) {
    if (this._ws && this._ws.readyState === WebSocket.OPEN) {
      this._ws.send(JSON.stringify(msg))
      return true
    }
    return false
  }

  _startPing() {
    this._stopPing()
    this._pingInterval = setInterval(() => {
      this._send({ type: 'ping', id: Date.now() })
    }, PING_INTERVAL_MS)
  }

  _stopPing() {
    if (this._pingInterval) {
      clearInterval(this._pingInterval)
      this._pingInterval = null
    }
  }

  _dimensions() {
    // Default dims — codex doesn't need precise terminal sizing
    return { cols: 200, rows: 50 }
  }

  // ── PTY data handling ─────────────────────────────────────────────────────────

  /**
   * Process raw PTY data. We handle alt-screen and sync-output transitions
   * BEFORE stripping ANSI. While in either mode, data is fed into a VT100Screen.
   * On exit, the screen is dumped as a result block.
   * Outside special modes, behavior is the original line-by-line processing.
   */
  _handlePtyData(data, fromHistory) {
    if (!data) return

    // N42: History replay — skip TUI rendering entirely.
    // Raw PTY bytes stored in scrollback contain ESC[?1049h/l and ESC[?2026h/l.
    // Re-running the state machine on replay creates phantom spinner/result blocks.
    // Instead, just strip ANSI and process the text lines as-is.
    if (fromHistory) {
      const cleaned = stripAnsi(data)
      this._ptybuf += cleaned
      const lines = this._ptybuf.split('\n')
      this._ptybuf = lines.pop() ?? ''
      for (const line of lines) this._processLine(line.replace(/\r/g, ''))
      return
    }

    // SDK mode: when codex-event messages drive rendering, suppress PTY text
    // to avoid duplicate blocks (command_execution / file_change / turn
    // boundaries all arrive as events). EXCEPTION: the driver's own queue /
    // interrupt status banners have NO corresponding codex-event, so without
    // this the user gets zero feedback that a message was queued or an
    // interrupt fired (the "queue does nothing" bug). Surface just those.
    if (this._sdkMode) {
      const cleaned = stripAnsi(data)
      for (const rawLine of cleaned.split('\n')) {
        const line = rawLine.replace(/\r/g, '').trim()
        if (NANOCODE_STATUS_BANNER_RE.test(line)) this._addSystemBlock(line)
      }
      return
    }

    // ── Sync output (ESC[?2026h/l) boundary detection ───────────────────────
    // Codex CLI uses DEC private mode 2026 for frame-level batching.
    // This takes priority over alt-screen detection.
    if (SYNC_OUTPUT_ENTER_RE.test(data) || SYNC_OUTPUT_EXIT_RE.test(data)) {
      this._handlePtyDataWithSyncOutput(data)
      return
    }

    if (this._inSyncOutput) {
      // Inside a sync frame — buffer to VT100Screen
      this._syncBuf += data
      this._syncScreen.write(data)
      this._updateSyncSpinner()
      return
    }

    // ── Alt-screen boundary detection (pre-ANSI-strip) ──────────────────────
    // Check if there are any alt-screen transitions in this chunk
    if (ALT_SCREEN_ENTER_RE.test(data) || ALT_SCREEN_EXIT_RE.test(data)) {
      // Process segment-by-segment around alt-screen boundaries
      this._handlePtyDataWithAltScreen(data, fromHistory)
      return
    }

    if (this._inAltScreen) {
      // We're inside an alt-screen TUI — feed raw data to virtual screen
      this._altScreenBuf += data
      this._altScreen.write(data)
      // Update spinner to show "still thinking"
      this._updateAltSpinner()
      return
    }

    // Normal path: strip ANSI codes, split lines
    const cleaned = stripAnsi(data)
    this._ptybuf += cleaned
    const lines = this._ptybuf.split('\n')
    this._ptybuf = lines.pop() ?? ''
    for (const line of lines) {
      this._processLine(line.replace(/\r/g, ''))
    }
  }

  /**
   * Handle PTY data that contains ESC[?2026h/l (Synchronized Output) boundaries.
   * Each frame is fed through a VT100Screen and the resulting dump is diffed
   * against the previous frame to avoid duplicating content (P2 welcome-screen fix).
   */
  _handlePtyDataWithSyncOutput(data) {
    let pos = 0
    while (pos < data.length) {
      const enterIdx = data.indexOf('\x1b[?2026h', pos)
      const exitIdx  = data.indexOf('\x1b[?2026l', pos)

      const nextEnter = enterIdx >= 0 ? enterIdx : Infinity
      const nextExit  = exitIdx  >= 0 ? exitIdx  : Infinity

      if (nextEnter === Infinity && nextExit === Infinity) {
        // No more boundaries — process remainder in current mode
        const rest = data.slice(pos)
        if (rest) {
          if (this._inSyncOutput) {
            this._syncBuf += rest
            this._syncScreen.write(rest)
            this._updateSyncSpinner()
          } else {
            const cleaned = stripAnsi(rest)
            this._ptybuf += cleaned
            const lines = this._ptybuf.split('\n')
            this._ptybuf = lines.pop() ?? ''
            for (const line of lines) this._processLine(line.replace(/\r/g, ''))
          }
        }
        break
      }

      if (!this._inSyncOutput && nextEnter < nextExit) {
        // Process text before the enter sequence (normal mode)
        const before = data.slice(pos, nextEnter)
        if (before) {
          const cleaned = stripAnsi(before)
          this._ptybuf += cleaned
          const lines = this._ptybuf.split('\n')
          this._ptybuf = lines.pop() ?? ''
          for (const line of lines) this._processLine(line.replace(/\r/g, ''))
        }
        // Enter sync mode
        this._enterSyncOutput()
        pos = nextEnter + 8  // '\x1b[?2026h'.length === 8
      } else if (this._inSyncOutput && nextExit < nextEnter) {
        // Feed data up to exit sequence into VT100Screen
        const before = data.slice(pos, nextExit)
        if (before) {
          this._syncBuf += before
          this._syncScreen.write(before)
        }
        // Exit sync mode — commit the frame
        this._exitSyncOutput()
        pos = nextExit + 8  // '\x1b[?2026l'.length === 8
      } else if (!this._inSyncOutput && nextExit <= nextEnter) {
        // Spurious exit while not in sync mode — skip
        pos = nextExit + 8
      } else {
        // Spurious enter while already in sync mode — skip
        pos = nextEnter + 8
      }
    }
  }

  /** Called when ESC[?2026h is received — begin synchronized output frame. */
  _enterSyncOutput() {
    if (this._inSyncOutput) return
    this._inSyncOutput = true
    this._syncBuf = ''
    this._syncScreen = new VT100Screen(220, 50)
    // Don't create a spinner for every frame; only on first active frame
    if (this._syncFrameCount === 0) {
      this._setThinking(true)
      this._showSyncSpinner()
    }
  }

  /** Called when ESC[?2026l is received — commit the synchronized output frame. */
  _exitSyncOutput() {
    if (!this._inSyncOutput) return
    this._inSyncOutput = false
    this._syncFrameCount++

    const dump = this._syncScreen ? this._syncScreen.dump() : ''
    this._syncScreen = null
    this._syncBuf = ''

    if (!dump || !dump.trim()) return

    // P2: Dedup frames — if this frame is identical to the last, skip
    if (dump === this._prevSyncDump) return
    this._prevSyncDump = dump

    // Remove the spinner once we get actual content
    this._clearSyncSpinner()

    // Determine if this is a codex welcome/startup screen
    const isWelcomeScreen = /OpenAI Codex|model:\s+\S|YOLO mode|context left/i.test(dump)
    const isSpinnerFrame = /Working\s+\d|Analyzing|Thinking\.\.\./i.test(dump) && dump.length < 200

    if (isSpinnerFrame) {
      // Show as a status banner update, not a full block
      const firstLine = dump.split('\n').find(l => l.trim()) || dump.slice(0, 80)
      this._updateStatusBanner(firstLine.trim())
      this._setThinking(true)
      return
    }

    // Welcome/startup frames: replace the previous welcome block in-place instead
    // of appending. Codex 0.134+ sends many startup frames during startup;
    // appending all of them creates DOM pollution. Replace in-place so the startup
    // sequence resolves to exactly one welcome block showing the final state.
    if (isWelcomeScreen && this._lastWelcomeBlockEl && this._lastWelcomeBlockEl.isConnected) {
      this._updateSyncScreenResultBlock(this._lastWelcomeBlockEl, dump)
      this._scrollBottom()
      return
    }

    // Non-welcome frames: check fingerprint dedup to avoid rendering duplicate
    // response frames (e.g. same result shown twice after interruption).
    if (!isWelcomeScreen) {
      const fingerprint = dump.slice(0, 200)
      if (this._renderedContentHashes.has(fingerprint)) return
      this._renderedContentHashes.add(fingerprint)
    }

    // Non-welcome response frames that arrive rapidly (within 300ms of the last
    // block): replace the last response block in-place. Codex 0.134+ animates
    // text character-by-character during startup, producing dozens of
    // nearly-identical frames in a burst. Replacing in-place keeps DOM clean.
    const now = Date.now()
    if (!isWelcomeScreen &&
        this._lastResponseBlockEl &&
        this._lastResponseBlockEl.isConnected &&
        now - this._lastResponseBlockTs < 300) {
      this._updateSyncScreenResultBlock(this._lastResponseBlockEl, dump)
      this._lastResponseBlockTs = now
      this._scrollBottom()
      return
    }

    // Render as a sync-screen result block (same style as alt-screen)
    const blockEl = this._addSyncScreenResultBlock(dump, isWelcomeScreen)
    if (isWelcomeScreen) {
      this._lastWelcomeBlockEl = blockEl
    } else {
      // Track the latest response block for rapid-frame replacement
      this._lastResponseBlockEl = blockEl
      this._lastResponseBlockTs = now
    }

    if (!isWelcomeScreen) {
      this._setThinking(false)
    }
  }

  /** Show (or reuse) a spinner indicating sync output is active. */
  _showSyncSpinner() {
    if (!this._syncSpinnerEl) {
      const el = document.createElement('div')
      el.className = 'cbx-alt-spinner cbx-sync-spinner'
      el.innerHTML =
        `<span class="cbx-alt-spinner-dot"></span>` +
        `<span class="cbx-alt-spinner-text">Codex thinking…</span>` +
        `<span class="cbx-alt-spinner-hint"></span>`
      this._scroll.appendChild(el)
      this._syncSpinnerEl = el
    }
    this._scrollBottom()
  }

  /** Update the sync spinner with activity feedback. */
  _updateSyncSpinner() {
    if (this._syncSpinnerEl) {
      const now = Date.now()
      if (!this._syncSpinnerLastUpdate || now - this._syncSpinnerLastUpdate > 500) {
        this._syncSpinnerLastUpdate = now
        const dots = '.'.repeat(((now / 500) | 0) % 4)
        const hint = this._syncSpinnerEl.querySelector('.cbx-alt-spinner-hint')
        if (hint) hint.textContent = `（sync frame ${this._syncFrameCount}${dots}）`
        this._scrollBottom()
      }
    }
  }

  /** Remove the sync output spinner. */
  _clearSyncSpinner() {
    if (this._syncSpinnerEl) {
      this._syncSpinnerEl.remove()
      this._syncSpinnerEl = null
    }
    this._syncSpinnerLastUpdate = 0
  }

  /**
   * Render a synchronized output frame dump as a collapsible block.
   * P3: Each line in the dump is rendered as a separate <div> for proper
   * line breaks — the dump may contain \n but we need explicit DOM elements.
   */
  _addSyncScreenResultBlock(text, isWelcome = false) {
    // Clear any status banner
    if (this._statusBannerEl) {
      this._statusBannerEl.remove()
      this._statusBannerEl = null
    }

    const blockClass = isWelcome ? 'cbx-block-sync cbx-block-sync-welcome' : 'cbx-block-sync'
    const article = this._makeBlock(blockClass)
    const foldLevel = isWelcome ? 'header' : getFoldLevel()
    article.setAttribute('data-fold', foldLevel)

    const labelText = isWelcome ? 'Codex Welcome' : 'Codex Response'
    const iconText = isWelcome ? '🖥' : '◈'

    article.innerHTML =
      `<div class="cbx-altscreen-card">` +
      `<div class="cbx-altscreen-header">` +
      `<span class="cbx-altscreen-icon">${iconText}</span>` +
      `<span class="cbx-altscreen-label">${labelText}</span>` +
      (isWelcome ? '' : `<span class="cbx-altscreen-done">✓ done</span>`) +
      (isWelcome ? '' : `<button class="cbx-copy-output-btn" type="button" title="Copy output" aria-label="Copy output">Copy</button>`) +
      `<button class="cbx-fold-btn" type="button" title="Toggle fold" aria-label="Toggle fold">` +
      `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>` +
      `</button>` +
      `</div>` +
      `<div class="cbx-altscreen-body cbx-sync-body"></div>` +
      `</div>`

    // Copy output button for non-welcome blocks
    if (!isWelcome) {
      const copyBtn = article.querySelector('.cbx-copy-output-btn')
      if (copyBtn) {
        copyBtn.addEventListener('click', (e) => {
          e.stopPropagation()
          const body = article.querySelector('.cbx-sync-body')
          const text = body ? body.textContent : ''
          navigator.clipboard.writeText(text).then(() => {
            copyBtn.textContent = 'Copied!'
            setTimeout(() => { copyBtn.textContent = 'Copy' }, 1500)
          }).catch(() => {})
        })
      }
    }

    // P3: Render each line as a separate div for proper line breaks
    const bodyEl = article.querySelector('.cbx-sync-body')
    const lines = text.split('\n')
    for (const line of lines) {
      const lineEl = document.createElement('div')
      lineEl.className = 'cbx-sync-line'
      lineEl.textContent = line  // safe — no HTML injection
      bodyEl.appendChild(lineEl)
    }

    // Click/touch header to toggle fold: full ↔ header
    const header = article.querySelector('.cbx-altscreen-header')
    _attachFoldToggle(header, article)
    article.style.cursor = 'pointer'

    this._scroll.appendChild(article)
    this._scrollBottom()
    return article
  }

  /**
   * Update an existing sync-screen result block in-place (for welcome screen
   * in-place refresh — avoids appending new blocks for each startup frame).
   */
  _updateSyncScreenResultBlock(article, text) {
    const bodyEl = article.querySelector('.cbx-sync-body')
    if (!bodyEl) return
    bodyEl.innerHTML = ''
    const lines = text.split('\n')
    for (const line of lines) {
      const lineEl = document.createElement('div')
      lineEl.className = 'cbx-sync-line'
      lineEl.textContent = line
      bodyEl.appendChild(lineEl)
    }
  }

  /**
   * Handle PTY data that contains alt-screen enter or exit sequences.
   * Splits the chunk on boundary sequences and processes each segment
   * in the correct mode (normal vs alt-screen).
   */
  _handlePtyDataWithAltScreen(data, fromHistory) {
    // Split on alt-screen enter/exit, keeping the delimiters
    // We walk through the data finding ESC[?1049h and ESC[?1049l sequences.
    let pos = 0
    while (pos < data.length) {
      // Find next alt-screen sequence
      const enterIdx = data.indexOf('\x1b[?1049h', pos)
      const exitIdx  = data.indexOf('\x1b[?1049l', pos)
      // Also handle ESC[?47h/l variants
      const enter47Idx = data.indexOf('\x1b[?47h', pos)
      const exit47Idx  = data.indexOf('\x1b[?47l', pos)

      // Determine the nearest event
      const nextEnter = Math.min(
        enterIdx  >= 0 ? enterIdx  : Infinity,
        enter47Idx >= 0 ? enter47Idx : Infinity,
      )
      const nextExit = Math.min(
        exitIdx  >= 0 ? exitIdx  : Infinity,
        exit47Idx >= 0 ? exit47Idx : Infinity,
      )

      if (nextEnter === Infinity && nextExit === Infinity) {
        // No more boundaries — process rest in current mode
        const rest = data.slice(pos)
        if (rest) {
          if (this._inAltScreen) {
            this._altScreenBuf += rest
            this._altScreen.write(rest)
            this._updateAltSpinner()
          } else {
            const cleaned = stripAnsi(rest)
            this._ptybuf += cleaned
            const lines = this._ptybuf.split('\n')
            this._ptybuf = lines.pop() ?? ''
            for (const line of lines) this._processLine(line.replace(/\r/g, ''))
          }
        }
        break
      }

      if (!this._inAltScreen && nextEnter < nextExit) {
        // Process normal data before the enter sequence
        const before = data.slice(pos, nextEnter)
        if (before) {
          const cleaned = stripAnsi(before)
          this._ptybuf += cleaned
          const lines = this._ptybuf.split('\n')
          this._ptybuf = lines.pop() ?? ''
          for (const line of lines) this._processLine(line.replace(/\r/g, ''))
        }
        // Enter alt-screen
        this._enterAltScreen()
        const seqLen = data[nextEnter + 2] === '?' && data.slice(nextEnter).startsWith('\x1b[?1049h') ? 8 : 6
        pos = nextEnter + seqLen
      } else if (this._inAltScreen && nextExit < nextEnter) {
        // Feed alt-screen data up to the exit sequence
        const before = data.slice(pos, nextExit)
        if (before) {
          this._altScreenBuf += before
          this._altScreen.write(before)
        }
        // Exit alt-screen — finalize and render
        const seqLen = data.slice(nextExit).startsWith('\x1b[?1049l') ? 8 : 6
        pos = nextExit + seqLen
        // Capture any data that follows on the same chunk (main-screen content)
        this._exitAltScreen()
      } else if (!this._inAltScreen && nextExit <= nextEnter) {
        // Spurious exit while not in alt-screen — skip sequence
        const seqLen = data.slice(nextExit).startsWith('\x1b[?1049l') ? 8 : 6
        pos = nextExit + seqLen
      } else {
        // Spurious enter while already in alt-screen — skip sequence
        const seqLen = data.slice(nextEnter).startsWith('\x1b[?1049h') ? 8 : 6
        pos = nextEnter + seqLen
      }
    }
  }

  /** Called when ESC[?1049h is received — codex enters full-screen TUI. */
  _enterAltScreen() {
    if (this._inAltScreen) return
    this._inAltScreen = true
    this._altScreenBuf = ''
    this._altScreen = new VT100Screen(220, 50)
    this._finalizeCurrentBlock()
    this._setThinking(true)
    // Show a progress spinner block
    this._showAltSpinner()
  }

  /** Called when ESC[?1049l is received — codex leaves full-screen TUI. */
  _exitAltScreen() {
    if (!this._inAltScreen) return
    this._inAltScreen = false
    const screenDump = this._altScreen ? this._altScreen.dump() : ''
    this._altScreen = null
    this._altScreenBuf = ''

    // Remove the spinner
    this._clearAltSpinner()

    // Render the screen dump as a result block (if non-empty content)
    if (screenDump && screenDump.trim()) {
      this._addAltScreenResultBlock(screenDump)
    }

    this._setThinking(false)
  }

  /** Show (or update) the "Codex thinking..." spinner block. */
  _showAltSpinner() {
    if (!this._altSpinnerEl) {
      const el = document.createElement('div')
      el.className = 'cbx-alt-spinner'
      el.innerHTML =
        `<span class="cbx-alt-spinner-dot"></span>` +
        `<span class="cbx-alt-spinner-text">Codex thinking…</span>` +
        `<span class="cbx-alt-spinner-hint">（全屏 TUI 渲染中）</span>`
      this._scroll.appendChild(el)
      this._altSpinnerEl = el
    }
    this._scrollBottom()
  }

  /** Update the alt-screen spinner to indicate ongoing activity. */
  _updateAltSpinner() {
    if (this._altSpinnerEl) {
      const now = Date.now()
      if (!this._altSpinnerLastUpdate || now - this._altSpinnerLastUpdate > 500) {
        this._altSpinnerLastUpdate = now
        const dots = '.'.repeat(((now / 500) | 0) % 4)
        const hint = this._altSpinnerEl.querySelector('.cbx-alt-spinner-hint')
        if (hint) hint.textContent = `（全屏 TUI 渲染中${dots}）`
        this._scrollBottom()
      }
    }
  }

  /** Remove the alt-screen spinner block. */
  _clearAltSpinner() {
    if (this._altSpinnerEl) {
      this._altSpinnerEl.remove()
      this._altSpinnerEl = null
    }
    this._altSpinnerLastUpdate = 0
  }

  /**
   * Render the alt-screen dump as a collapsible result block.
   * The screen dump is the final visual state of codex's TUI —
   * includes reasoning, tool calls, file changes, etc.
   */
  _addAltScreenResultBlock(text) {
    // Clear any status banner
    if (this._statusBannerEl) {
      this._statusBannerEl.remove()
      this._statusBannerEl = null
    }

    const article = this._makeBlock('cbx-block-altscreen')
    const foldLevel = getFoldLevel()
    article.setAttribute('data-fold', foldLevel)

    article.innerHTML =
      `<div class="cbx-altscreen-card">` +
      `<div class="cbx-altscreen-header">` +
      `<span class="cbx-altscreen-icon">◈</span>` +
      `<span class="cbx-altscreen-label">Codex Response</span>` +
      `<span class="cbx-altscreen-done">✓ done</span>` +
      `<button class="cbx-copy-output-btn" type="button" title="Copy output" aria-label="Copy output">Copy</button>` +
      `<button class="cbx-fold-btn" type="button" title="Toggle fold" aria-label="Toggle fold">` +
      `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>` +
      `</button>` +
      `</div>` +
      `<pre class="cbx-altscreen-body"></pre>` +
      `</div>`

    // Set text content safely (no HTML injection)
    article.querySelector('.cbx-altscreen-body').textContent = text

    // Copy output button handler
    const copyBtn = article.querySelector('.cbx-copy-output-btn')
    if (copyBtn) {
      copyBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        navigator.clipboard.writeText(text).then(() => {
          copyBtn.textContent = 'Copied!'
          setTimeout(() => { copyBtn.textContent = 'Copy' }, 1500)
        }).catch(() => {})
      })
    }

    // Click/touch header to toggle fold: full ↔ header
    const header = article.querySelector('.cbx-altscreen-header')
    _attachFoldToggle(header, article)
    article.style.cursor = 'pointer'

    this._scroll.appendChild(article)
    this._scrollBottom()
  }

  _processLine(line) {
    if (!line.trim()) {
      // Blank line: may indicate block boundary
      if (this._currentBashBlock) {
        // Add blank line to current bash output
        this._appendToBashOutput('\n')
      }
      return
    }

    // ── Filter noise lines ───────────────────────────────────────────────────────
    // xterm title-set echoes: "0;[pek-idc] hostname~/path$ cmd" or "\e]0;..."
    // These are OSC 0 remnants that survive ANSI stripping — silently discard.
    if (XTERM_TITLE_RE.test(line)) {
      return
    }

    // Box-drawing char lines (╭─╮ │ ╰─╯ borders from codex update/startup TUI) — noise.
    if (BOX_DRAWING_RE.test(line)) {
      return
    }

    // Codex startup info lines inside the TUI box (│ model: ... │ directory: ...)
    // Extract key=value and accumulate into a compact session-info block.
    if (BOX_CONTENT_RE.test(line) && !this._currentBashBlock) {
      const m = SESSION_INFO_RE.exec(line)
      if (m) {
        this._accumulateSessionInfo(m[1].trim(), m[2].trim())
      }
      // drop the line regardless (either accumulated or just visual)
      return
    }

    // Codex startup noise: npm spinner / npm error lines / "Updating Codex via…"
    // These appear before the codex TUI starts and are visual clutter.
    if (STARTUP_NOISE_RE.test(line) && !this._currentBashBlock) {
      return
    }

    // Codex startup tips — "Tip: NEW: …" — silently drop; not task-relevant.
    if (UPDATE_NOTICE_RE.test(line) && !this._currentBashBlock) {
      // Show update notice as subtle system block once
      if (!this._shownUpdateNotice) {
        this._shownUpdateNotice = true
        this._addSystemBlock(line.trim())
      }
      return
    }

    // Status banner (Working / Thinking) — update in-place
    if (STATUS_BANNER_RE.test(line)) {
      this._updateStatusBanner(line.trim())
      this._setThinking(true)
      return
    }

    // Turn separator ─────────
    if (TURN_SEP_RE.test(line)) {
      this._finalizeCurrentBlock()
      this._setThinking(false)
      this._statusBannerEl = null
      return
    }

    // P2 fix: codex user-input echo ("› <user message>"). The codex CLI echoes
    // the user's natural-language input with a "›" prompt prefix. This must
    // be rendered as a user block, not misclassified as a bash command.
    // Deduplicate against sendInputWithEcho which already rendered the block.
    const userPromptMatch = USER_PROMPT_RE.exec(line)
    if (userPromptMatch) {
      const userText = userPromptMatch[1].trim()
      this._finalizeCurrentBlock()
      // Skip if sendInputWithEcho already rendered this text. The PTY echo
      // may wrap or truncate the text slightly, so we check if the echoed text
      // starts with the sent text (or vice versa). Clear the tracker after
      // matching to avoid suppressing a subsequent legitimate user message.
      const sent = this._lastSentUserText
      if (sent != null) {
        const sentTrim = sent.trim()
        if (sentTrim && (userText === sentTrim || userText.startsWith(sentTrim) || sentTrim.startsWith(userText))) {
          this._lastSentUserText = null
          return
        }
      }
      if (userText) {
        this._appendUserBlock(userText)
      }
      return
    }

    // Bash command line (❯ prompt, $ prompt, Running:, user@host:path$ prompt)
    if (BASH_CMD_RE.test(line)) {
      this._finalizeCurrentBlock()

      // For full shell-prompt lines like "user@host:path$ cmd", extract just "cmd"
      const shellMatch = SHELL_PROMPT_CMD_RE.exec(line)
      const cmd = shellMatch ? shellMatch[1].trim() : line.replace(BASH_CMD_RE, '').trim()

      if (cmd) {
        this._startBashBlock(cmd)
      }
      return
    }

    // Exit status line
    if (EXIT_STATUS_RE.test(line)) {
      if (this._currentBashBlock) {
        this._finalizeBashBlockWithExit(line.trim())
      } else {
        this._finalizeCurrentBlock()
        this._addExitStatusBlock(line.trim())
      }
      return
    }

    // Patch/file edit
    if (PATCH_RE.test(line)) {
      this._finalizeCurrentBlock()
      this._addPatchBlock(line.trim())
      return
    }

    // If we're inside a bash block, this is output — but still suppress
    // codex startup noise (npm spinner/errors, TUI box-drawing) that arrive
    // as bash output while codex itself is initialising (auto-updating, etc.)
    if (this._currentBashBlock) {
      if (BOX_DRAWING_RE.test(line) || BOX_CONTENT_RE.test(line) || STARTUP_NOISE_RE.test(line)) {
        // Extract session info even when inside a bash block
        const m = SESSION_INFO_RE.exec(line)
        if (m) this._accumulateSessionInfo(m[1].trim(), m[2].trim())
        return
      }
      this._appendToBashOutput(line)
      return
    }

    // General text — show as response text
    this._appendTextLine(line)
  }

  // ── Block builders ────────────────────────────────────────────────────────────

  _startBashBlock(cmd) {
    // Clear any stale status banner
    if (this._statusBannerEl) {
      this._statusBannerEl.remove()
      this._statusBannerEl = null
    }
    this._stats.commands++

    const article = this._makeBlock('cbx-block-bash')
    const foldLevel = getFoldLevel()
    article.setAttribute('data-fold', foldLevel)

    const cmdHtml = `<code class="cbx-bash-cmd">${escHtml(cmd)}</code>`
    const icon = _cmdIcon(cmd)
    const now = new Date()
    const ts = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`

    article.innerHTML =
      `<div class="cbx-bash-card">` +
      `<div class="cbx-bash-header">` +
      `<span class="cbx-bash-icon">${escHtml(icon)}</span>` +
      `<span class="cbx-bash-cmd-text">${cmdHtml}</span>` +
      `<span class="cbx-bash-ts">${ts}</span>` +
      `<span class="cbx-bash-status cbx-bash-running">running…</span>` +
      `<span class="cbx-bash-elapsed"></span>` +
      `<button class="cbx-copy-output-btn" type="button" title="Copy output" aria-label="Copy output">Copy</button>` +
      `<button class="cbx-fold-btn" type="button" title="Toggle fold" aria-label="Toggle fold">` +
      `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>` +
      `</button>` +
      `</div>` +
      `<pre class="cbx-bash-output cbx-bash-body"></pre>` +
      `</div>`

    // Copy output button handler
    const copyBtn = article.querySelector('.cbx-copy-output-btn')
    if (copyBtn) {
      copyBtn.addEventListener('click', (e) => {
        e.stopPropagation()
        const output = article.querySelector('.cbx-bash-output')
        const text = output ? output.textContent : ''
        navigator.clipboard.writeText(text).then(() => {
          copyBtn.textContent = 'Copied!'
          setTimeout(() => { copyBtn.textContent = 'Copy' }, 1500)
        }).catch(() => {})
      })
    }

    // Click/touch header to toggle fold: full ↔ header
    const header = article.querySelector('.cbx-bash-header')
    _attachFoldToggle(header, article)
    article.style.cursor = 'pointer'

    this._scroll.appendChild(article)
    this._scrollBottom()

    // Elapsed timer for running commands
    const startTime = Date.now()
    const elapsedEl = article.querySelector('.cbx-bash-elapsed')
    const elapsedTimer = setInterval(() => {
      const sec = ((Date.now() - startTime) / 1000) | 0
      if (elapsedEl) elapsedEl.textContent = sec > 0 ? `${sec}s` : ''
    }, 1000)

    this._currentBashBlock = {
      article,
      cmd,
      outputEl: article.querySelector('.cbx-bash-output'),
      outputLines: [],
      elapsedTimer,
    }
  }

  _appendToBashOutput(line) {
    if (!this._currentBashBlock) return
    this._currentBashBlock.outputLines.push(line)
    this._renderBashOutput()
    this._scrollBottom()
  }

  _renderBashOutput(showAll = false) {
    if (!this._currentBashBlock) return
    const bb = this._currentBashBlock
    const lines = bb.outputLines
    const text = lines.join('\n')
    const MAX_CHARS = 4000
    const MAX_LINES = 80
    const isTooLong = !showAll && (text.length > MAX_CHARS || lines.length > MAX_LINES)

    // Remove existing "Show all" button if any
    const existingBtn = bb.article.querySelector('.cbx-show-all-btn')
    if (existingBtn) existingBtn.remove()

    if (isTooLong) {
      // P4 fix: show the TAIL of the output (last N lines) instead of the head.
      // The most important info — errors, final results, exit diagnostics — is
      // almost always at the end. Showing the head buries the relevant part
      // and forces the user to expand. We keep a small head for context and
      // show the tail, with an expandable "Show all" button in between.
      const TAIL_LINES = Math.min(MAX_LINES, 60)
      const HEAD_LINES = Math.min(5, lines.length - TAIL_LINES)
      const head = HEAD_LINES > 0 ? lines.slice(0, HEAD_LINES) : []
      const tail = lines.slice(lines.length - TAIL_LINES)
      const hidden = lines.length - head.length - tail.length
      const headText = head.length ? (head.join('\n') + '\n') : ''
      const tailText = tail.join('\n').slice(-MAX_CHARS)
      bb.outputEl.textContent = headText +
        `… [${hidden} lines hidden — click "Show all" below]\n\n` +
        tailText
      // Add expandable "Show all" button
      const btn = document.createElement('button')
      btn.className = 'cbx-show-all-btn'
      btn.textContent = `Show all ${lines.length} lines`
      btn.addEventListener('click', (e) => {
        e.stopPropagation()
        bb._expanded = true
        this._renderBashOutput(true)
      })
      bb.outputEl.parentElement.appendChild(btn)
    } else {
      bb.outputEl.textContent = text
    }
  }

  _finalizeBashBlockWithExit(exitLine) {
    if (!this._currentBashBlock) return
    const { article, elapsedTimer } = this._currentBashBlock
    if (elapsedTimer) clearInterval(elapsedTimer)
    const statusEl = article.querySelector('.cbx-bash-status')

    const isError = /\u2717|[Ee]rror|exit\s+[1-9]/.test(exitLine)
    const exitCode = exitLine.match(/\d+/)?.[0] ?? '?'
    const isSuccess = !isError && (exitLine.includes('\u2713') || exitCode === '0')
    if (isError) {
      this._stats.errors++
      this._updateStatsBar()
    }

    if (statusEl) {
      statusEl.classList.remove('cbx-bash-running')
      if (isSuccess) {
        statusEl.className = 'cbx-bash-status cbx-bash-ok'
        statusEl.textContent = '✓ exit 0'
        // Auto-fold successful commands to save screen space (like claude tab)
        if (article.getAttribute('data-fold') === 'full') {
          article.setAttribute('data-fold', 'header')
        }
      } else {
        statusEl.className = 'cbx-bash-status cbx-bash-err'
        statusEl.textContent = `✗ exit ${exitCode}`
      }
    }

    this._currentBashBlock = null
    this._setThinking(false)
  }

  _finalizeCurrentBlock() {
    this._flushFileChangeGroup()
    if (!this._currentBashBlock) return
    const { article, elapsedTimer } = this._currentBashBlock
    if (elapsedTimer) clearInterval(elapsedTimer)
    const statusEl = article.querySelector('.cbx-bash-status')
    if (statusEl && statusEl.classList.contains('cbx-bash-running')) {
      statusEl.classList.remove('cbx-bash-running')
      statusEl.className = 'cbx-bash-status cbx-bash-done'
      statusEl.textContent = 'done'
    }
    this._currentBashBlock = null
  }

  _updateStatusBanner(text) {
    if (!this._statusBannerEl) {
      // Create banner
      const el = document.createElement('div')
      el.className = 'cbx-status-banner'
      this._scroll.appendChild(el)
      this._statusBannerEl = el
    }
    this._statusBannerEl.innerHTML =
      `<span class="cbx-status-spinner"></span>` +
      `<span class="cbx-status-text">${escHtml(text)}</span>`
    this._scrollBottom()
  }

  _addExitStatusBlock(line) {
    const isError = /\✗|[Ee]rror|exit\s+[1-9]/.test(line)
    const article = this._makeBlock('cbx-block-exit')
    article.innerHTML =
      `<span class="cbx-exit-badge ${isError ? 'cbx-exit-err' : 'cbx-exit-ok'}">` +
      `${escHtml(line)}` +
      `</span>`
    this._scroll.appendChild(article)
    this._scrollBottom()
  }

  _addPatchBlock(line) {
    const article = this._makeBlock('cbx-block-patch')
    article.setAttribute('data-fold', getFoldLevel())
    article.innerHTML =
      `<div class="cbx-patch-header">` +
      `<span class="cbx-patch-icon">✏</span>` +
      `<span class="cbx-patch-label">${escHtml(line)}</span>` +
      `</div>`
    article.addEventListener('click', () => {
      const cur = article.getAttribute('data-fold') || getFoldLevel()
      const idx = FOLD_LEVELS.indexOf(cur)
      const next = FOLD_LEVELS[(idx + 1) % FOLD_LEVELS.length]
      article.setAttribute('data-fold', next)
    })
    this._scroll.appendChild(article)
    this._scrollBottom()
  }

  /** Render a file change block from SDK file_change events. */
  _addFileChangeBlock(kind, filePath, change = null) {
    this._stats.fileChanges++
    const icon = kind === 'create' ? '+' : kind === 'delete' ? '−' : '✏'
    const kindLabel = kind === 'create' ? 'created' : kind === 'delete' ? 'deleted' : 'modified'
    const shortPath = filePath
      .replace(/^\/storage\/home\/[^/]+\//, '~/')
      .replace(/^\/home\/[^/]+\//, '~/')

    const article = this._makeBlock('cbx-block-filechange')
    const foldLevel = getFoldLevel()
    article.setAttribute('data-fold', foldLevel)

    let diffHtml = ''
    if (change && (change.old_content != null || change.new_content != null)) {
      diffHtml = this._buildSimpleDiff(change.old_content || '', change.new_content || '', kind)
    }

    article.innerHTML =
      `<div class="cbx-filechange-card">` +
      `<div class="cbx-filechange-header">` +
      `<span class="cbx-filechange-icon cbx-filechange-${kind}">${icon}</span>` +
      `<span class="cbx-filechange-path">${escHtml(shortPath)}</span>` +
      `<span class="cbx-filechange-kind">${kindLabel}</span>` +
      (diffHtml ? `<button class="cbx-fold-btn" type="button" title="Toggle fold" aria-label="Toggle fold"><svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg></button>` : '') +
      `</div>` +
      (diffHtml ? `<div class="cbx-filechange-diff">${diffHtml}</div>` : '') +
      `</div>`

    if (diffHtml) {
      const header = article.querySelector('.cbx-filechange-header')
      _attachFoldToggle(header, article)
      // Attach expand handlers for collapsed context sections
      const diffData = this._lastDiffData
      if (diffData) {
        article.querySelectorAll('.cbx-diff-expandable').forEach(el => {
          el.style.cursor = 'pointer'
          el.addEventListener('click', (e) => {
            e.stopPropagation()
            const start = parseInt(el.dataset.start, 10)
            const end = parseInt(el.dataset.end, 10)
            if (isNaN(start) || isNaN(end)) return
            const lines = []
            for (let k = start; k < end; k++) {
              const entry = diffData.diffResult[k]
              const ln = diffData.lineNums[k]
              if (!entry) continue
              const oldN = ln?.old != null ? ln.old : ''
              const newN = ln?.new != null ? ln.new : ''
              lines.push(`<div class="cbx-diff-line cbx-diff-equal"><span class="cbx-diff-lno">${oldN}</span><span class="cbx-diff-lno">${newN}</span><span class="cbx-diff-gutter"> </span><span class="cbx-diff-text">${escHtml(entry.line)}</span></div>`)
            }
            const frag = document.createRange().createContextualFragment(lines.join(''))
            el.parentNode.insertBefore(frag, el)
            el.remove()
          })
        })
        this._lastDiffData = null
      }
    }

    // File change grouping: buffer consecutive file changes and wrap in a group
    if (this._pendingFileChangeGroup) {
      this._pendingFileChangeGroup.items.push(article)
      this._scroll.appendChild(article)
      // Reset flush timer
      if (this._pendingFileChangeGroup.timer) clearTimeout(this._pendingFileChangeGroup.timer)
      this._pendingFileChangeGroup.timer = setTimeout(() => this._flushFileChangeGroup(), 300)
    } else {
      this._scroll.appendChild(article)
      this._pendingFileChangeGroup = { anchor: article, items: [article], timer: null }
      this._pendingFileChangeGroup.timer = setTimeout(() => this._flushFileChangeGroup(), 300)
    }
    this._scrollBottom()
  }

  _buildSimpleDiff(oldContent, newContent, kind) {
    if (kind === 'create') {
      const allLines = newContent.split('\n')
      const lines = allLines.slice(0, 200)
      return lines.map(l => `<div class="cbx-diff-line cbx-diff-added"><span class="cbx-diff-gutter">+</span><span class="cbx-diff-text">${escHtml(l)}</span></div>`).join('')
        + (allLines.length > 200 ? `<div class="cbx-diff-line cbx-diff-info"><span class="cbx-diff-gutter"> </span><span class="cbx-diff-text">… ${allLines.length - 200} more lines</span></div>` : '')
    }
    if (kind === 'delete') {
      const lines = oldContent.split('\n').slice(0, 200)
      return lines.map(l => `<div class="cbx-diff-line cbx-diff-removed"><span class="cbx-diff-gutter">-</span><span class="cbx-diff-text">${escHtml(l)}</span></div>`).join('')
    }
    // Modified: LCS-based diff with context collapse + word-level highlights
    const diffResult = _computeLineDiff(oldContent, newContent)
    const CTX = 3
    const show = new Uint8Array(diffResult.length)
    for (let i = 0; i < diffResult.length; i++) {
      if (diffResult[i].type !== 'equal') {
        for (let j = Math.max(0, i - CTX); j <= Math.min(diffResult.length - 1, i + CTX); j++) show[j] = 1
      }
    }
    // Track line numbers
    let oldLine = 1, newLine = 1
    const lineNums = diffResult.map(entry => {
      const r = { old: null, new: null }
      if (entry.type === 'equal') { r.old = oldLine++; r.new = newLine++ }
      else if (entry.type === 'removed') { r.old = oldLine++ }
      else if (entry.type === 'added') { r.new = newLine++ }
      return r
    })
    // Pre-compute word-level diffs for adjacent removed/added pairs
    const wordDiffs = new Map()
    for (let i = 0; i < diffResult.length - 1; i++) {
      if (diffResult[i].type === 'removed' && diffResult[i + 1].type === 'added') {
        const wd = _wordDiff(diffResult[i].line, diffResult[i + 1].line)
        if (wd) { wordDiffs.set(i, wd.oldHtml); wordDiffs.set(i + 1, wd.newHtml) }
      }
    }
    const result = []
    let rendered = 0
    let skippedStart = -1
    let skippedCount = 0
    const _flushSkipped = () => {
      if (skippedCount <= 0) return
      // data-start/data-end encode the range of hidden diff entries for expand
      result.push(
        `<div class="cbx-diff-line cbx-diff-collapse cbx-diff-expandable" ` +
        `data-start="${skippedStart}" data-end="${skippedStart + skippedCount}" ` +
        `title="Click to expand">` +
        `<span class="cbx-diff-lno"></span><span class="cbx-diff-lno"></span>` +
        `<span class="cbx-diff-gutter">\u22EF</span>` +
        `<span class="cbx-diff-text">${skippedCount} unchanged lines</span></div>`)
      skippedStart = -1
      skippedCount = 0
    }
    for (let i = 0; i < diffResult.length; i++) {
      if (rendered >= 200) {
        _flushSkipped()
        result.push(`<div class="cbx-diff-line cbx-diff-info"><span class="cbx-diff-lno"></span><span class="cbx-diff-lno"></span><span class="cbx-diff-gutter"> </span><span class="cbx-diff-text">\u2026 ${diffResult.length - i} more lines</span></div>`)
        break
      }
      if (!show[i]) {
        if (skippedCount === 0) skippedStart = i
        skippedCount++
        continue
      }
      _flushSkipped()
      const entry = diffResult[i]
      const ln = lineNums[i]
      const cls = entry.type === 'added' ? 'cbx-diff-added' : entry.type === 'removed' ? 'cbx-diff-removed' : 'cbx-diff-equal'
      const gutter = entry.type === 'added' ? '+' : entry.type === 'removed' ? '-' : ' '
      const oldN = ln.old != null ? ln.old : ''
      const newN = ln.new != null ? ln.new : ''
      // Use word-level highlight if available, otherwise plain escHtml
      const textHtml = wordDiffs.has(i) ? wordDiffs.get(i) : escHtml(entry.line)
      result.push(`<div class="cbx-diff-line ${cls}"><span class="cbx-diff-lno">${oldN}</span><span class="cbx-diff-lno">${newN}</span><span class="cbx-diff-gutter">${gutter}</span><span class="cbx-diff-text">${textHtml}</span></div>`)
      rendered++
    }
    _flushSkipped()
    // Store diffResult + lineNums on a closure for expand clicks
    this._lastDiffData = { diffResult, lineNums }
    return result.join('')
  }

  /** Render a visual turn separator with timestamp. */
  _addTurnSeparator() {
    this._stats.turns++
    this._updateStatsBar()
    const el = document.createElement('div')
    el.className = 'cbx-turn-sep'
    const now = new Date()
    const ts = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}:${String(now.getSeconds()).padStart(2, '0')}`
    el.innerHTML = `<span class="cbx-turn-ts">${ts}</span>`
    this._scroll.appendChild(el)
    this._scrollBottom()
  }

  _appendTextLine(line) {
    // Clear status banner since we got actual text
    if (this._statusBannerEl) {
      this._statusBannerEl.remove()
      this._statusBannerEl = null
    }

    // Check if last block is a text block we can append to
    const last = this._scroll.lastElementChild
    if (last && last.classList.contains('cbx-block-text') && !last.classList.contains('cbx-live')) {
      // Accumulate raw text and re-render as markdown
      last._rawText = (last._rawText || '') + '\n' + line
      const div = last.querySelector('.cbx-text-md') || last.querySelector('.cbx-text-pre')
      if (div) {
        const html = _renderCbxMarkdown(last._rawText, { streaming: true })
        if (html && div.classList.contains('cbx-text-md')) {
          div.innerHTML = html
          _highlightCodeBlocks(div)
        } else if (div.classList.contains('cbx-text-pre')) {
          div.textContent += '\n' + line
        }
      }
      this._scrollBottom()
      return
    }

    // Create new text block with markdown rendering
    const article = this._makeBlock('cbx-block-text')
    article._rawText = line
    const div = document.createElement('div')
    div.className = 'cbx-text-md'
    const html = _renderCbxMarkdown(line, { streaming: true })
    if (html) {
      div.innerHTML = html
      _highlightCodeBlocks(div)
      _attachCopyHandlers(div)
    } else {
      div.textContent = line
    }
    article.appendChild(div)
    this._scroll.appendChild(article)
    this._scrollBottom()
  }

  // ── Session info accumulator (codex startup banner) ──────────────────────────

  _accumulateSessionInfo(key, value) {
    if (!this._sessionInfoEl) {
      // Create the session info bar once
      const bar = document.createElement('div')
      bar.className = 'cbx-session-info'
      this._scroll.appendChild(bar)
      this._sessionInfoEl = bar
      this._sessionInfoData = {}
    }
    this._sessionInfoData[key] = value
    // Render compact: model / effort / directory / permissions
    const parts = []
    if (this._sessionInfoData.model) {
      // Trim the "/model to change" hint that codex appends after the model name
      const modelName = this._sessionInfoData.model.replace(/\s*\/model\s+to\s+change.*$/i, '').replace(/\s{2,}/g, ' ').trim()
      parts.push(`<span class="cbx-si-model">${escHtml(modelName)}</span>`)
    }
    if (this._sessionInfoData.effort) {
      parts.push(`<span class="cbx-si-effort">effort: ${escHtml(this._sessionInfoData.effort)}</span>`)
    }
    if (this._sessionInfoData.directory) {
      const dir = this._sessionInfoData.directory
        .replace(/^\/storage\/home\/[^/]+\//, '~/')
        .replace(/\/storage\/home\/[^/]+\//, '~/')
        .trim()
      parts.push(`<span class="cbx-si-dir">${escHtml(dir)}</span>`)
    }
    if (this._sessionInfoData.permissions) {
      const perm = this._sessionInfoData.permissions.trim()
      parts.push(`<span class="cbx-si-perm">${escHtml(perm)}</span>`)
    }
    const limits = this._sessionInfoData.limits
    if (limits && (limits.balance != null || limits.limitReached)) {
      const left = limits.balance != null ? `balance: ${limits.balance.toFixed(1)}${limits.unit || ''}` : 'limit reached'
      parts.push(`<span class="cbx-si-balance">${escHtml(left)}</span>`)
    }
    this._sessionInfoEl.innerHTML = parts.join('<span class="cbx-si-sep"> · </span>')
    this._scrollBottom()
  }

  // ── Utility blocks ────────────────────────────────────────────────────────────

  _makeBlock(extraClasses = '') {
    // Finalize auto-linking on previous text blocks before creating a new block
    this._finalizePreviousTextBlocks()
    const article = document.createElement('article')
    article.className = `cbx-block ${extraClasses}`.trim()
    // Timestamp badge
    const now = new Date()
    const ts = `${String(now.getHours()).padStart(2,'0')}:${String(now.getMinutes()).padStart(2,'0')}:${String(now.getSeconds()).padStart(2,'0')}`
    article.setAttribute('data-ts', ts)
    this._stats.blocks++
    this._updateStatsBar()
    return article
  }

  /** Apply auto-linking to text blocks that are no longer being appended to. */
  _finalizePreviousTextBlocks() {
    if (!this._scroll) return
    const last = this._scroll.lastElementChild
    if (last && last.classList.contains('cbx-block-text') && !last.classList.contains('cbx-live')
        && !last._linksAttached) {
      last._linksAttached = true
      const md = last.querySelector('.cbx-text-md')
      if (md) _attachPathAndUrlLinks(md)
    }
  }

  _addSystemBlock(msg, returnEl = false) {
    const isError = /\[Error|error|failed|lost/i.test(msg)
    const cls = isError ? 'cbx-block-system cbx-block-error' : 'cbx-block-system'
    if (isError) {
      this._stats.errors++
      this._updateStatsBar()
    }
    const article = this._makeBlock(cls)
    article.innerHTML = `<p class="cbx-system"><span class="cbx-system-text">${escHtml(msg)}</span></p>`
    this._scroll.appendChild(article)
    this._scrollBottom()
    if (returnEl) return article
  }

  _appendUserBlock(text) {
    const article = this._makeBlock('cbx-block-user')
    article.innerHTML = `<p class="cbx-user-prompt">&#10095; ${escHtml(text)}</p>`
    // P9 fix: make file paths and URLs in user messages clickable (matches
    // the claude tab's attachPathAndUrlHandlers behaviour).
    _attachPathAndUrlLinks(article)
    this._scroll.appendChild(article)
    this._scrollBottom()
  }

  // ── Codex SDK streaming text handlers ─────────────────────────────────────────
  // The SDK path sends agent_message text as incremental deltas instead of a
  // single completed blob. We render it into one live block that grows, then
  // freeze it when item.completed arrives.

  _handleCodexEvent(event) {
    if (!event) return

    // Enter SDK mode on first structured event — suppresses duplicate PTY text
    this._sdkMode = true

    // S5: forward todo_list events to the tasks panel
    _maybeDispatchTodoUpdate(event, this.tabId)

    switch (event.type) {
      case 'item.started':
        this._handleSdkItemStarted(event.item)
        break
      case 'item.completed':
        this._handleSdkItemCompleted(event.item)
        break
      case 'item.updated':
        // agent_message text updates are handled by codex-stream-text
        break
      case 'turn.completed':
        this._finalizeCurrentBlock()
        this._finalizeAgentMessage()
        this._removeThinkingBlock()
        this._setThinking(false)
        this._maybeAddUsageBlock(event)
        this._addTurnSeparator()
        // Dispatch turn-complete for notification system
        document.dispatchEvent(new CustomEvent('nanocode:turn-complete', {
          detail: { tabId: this.tabId },
        }))
        break
      case 'turn.failed':
        this._finalizeCurrentBlock()
        this._finalizeAgentMessage()
        this._removeThinkingBlock()
        this._setThinking(false)
        this._addSystemBlock(`[Error: ${event.error?.message || 'Codex turn failed'}]`)
        this._maybeAddUsageBlock(event)
        this._addTurnSeparator()
        break
      case 'error':
        this._addSystemBlock(`[Error: ${event.message || 'Codex stream error'}]`)
        break
      case 'turn.started':
        this._setThinking(true)
        break
      case 'rate_limit':
        this._handleRateLimit(event)
        break
      case 'thread.started':
        // informational — no visual rendering
        break
      case 'nanocode:session-info':
        // Driver surfaces the resolved model + reasoning effort for this turn
        // (the SDK's own events don't carry it). Accumulate into the codex
        // session-info header so the picker's selection is visibly effective on
        // the next turn. ``/null = follow config default (shown only if set).
        if (event.model) this._accumulateSessionInfo('model', event.model)
        if (event.effort) this._accumulateSessionInfo('effort', event.effort)
        break
      case 'nanocode:codex-team': // a turn on a ChatGPT team ended: codex-team-bar.js looks up what is left
        this.container.dispatchEvent(new CustomEvent('nanocode:codex-team'))
        break
      case 'nanocode:rate-limits':
        // Account balance after the turn (profiled tabs only).
        this._accumulateSessionInfo('limits', event)
        if (event.limitReached) this._addSystemBlock(`[Error: ${event.source || 'codex'} limit reached \u2014 ${event.reason || 'unknown'}]`)
        break
    }
  }

  /** Show a rate-limit warning with retry countdown (mirrors Claude tab). */
  _handleRateLimit(event) {
    const info = event.rate_limit_info || {}
    const msg = info.retryAfterMs
      ? `Rate limited \u2014 retry in ${(info.retryAfterMs / 1000).toFixed(0)}s`
      : 'Rate limit warning'
    this._addSystemBlock(`[${msg}]`)
  }

  _handleSdkItemStarted(item) {
    if (!item) return

    if (item.type === 'command_execution' && item.command) {
      this._finalizeCurrentBlock()
      this._finalizeAgentMessage()
      this._removeThinkingBlock()
      this._startBashBlock(item.command)
      // Track by item ID for completion matching
      if (item.id) this._sdkCommandBlocks.set(item.id, this._currentBashBlock)
      this._setThinking(true)
    }

    if (item.type === 'file_change') {
      this._finalizeCurrentBlock()
      this._finalizeAgentMessage()
      const changes = item.changes || []
      for (const c of changes) {
        this._addFileChangeBlock(c.kind || 'update', c.path || '', c)
      }
    }

    if (item.type === 'agent_message') {
      // Text will stream via codex-stream-text deltas
      this._setThinking(true)
      this._showThinkingBlock()
    }

    if (item.type === 'reasoning') {
      this._setThinking(true)
      this._showThinkingBlock()
    }

    if (item.type === 'mcp_tool_call') {
      this._finalizeCurrentBlock()
      this._finalizeAgentMessage()
      this._removeThinkingBlock()
      this._addMcpToolBlock(item)
      this._setThinking(true)
    }

    if (item.type === 'web_search') {
      this._finalizeCurrentBlock()
      this._finalizeAgentMessage()
      this._removeThinkingBlock()
      this._addSystemBlock(`\uD83C\uDF10 Web search: ${item.query || ''}`)
      this._setThinking(true)
    }
  }

  _handleSdkItemCompleted(item) {
    if (!item) return

    if (item.type === 'agent_message') {
      this._finalizeAgentMessage(item.id)
      return
    }

    if (item.type === 'command_execution') {
      // Restore the tracked bash block for this item ID
      const tracked = item.id ? this._sdkCommandBlocks.get(item.id) : null
      if (tracked) {
        this._currentBashBlock = tracked
        this._sdkCommandBlocks.delete(item.id)
      }

      if (this._currentBashBlock) {
        // Add command output — batch all lines then render once (not per-line)
        // P1 fix: strip ANSI escape codes from SDK aggregated_output — the
        // codex CLI wraps nested tool output in \x1b[0m sequences that would
        // otherwise leak as literal "[0m" text in the rendered block.
        if (item.aggregated_output) {
          const cleaned = stripAnsi(item.aggregated_output)
          const lines = cleaned.split('\n')
          for (const line of lines) {
            if (line) this._currentBashBlock.outputLines.push(line)
          }
          this._renderBashOutput()
        }
        // Render any inline images from command output content
        if (item.content) {
          const card = this._currentBashBlock.article.querySelector('.cbx-bash-card') || this._currentBashBlock.article
          this._renderImageContent(item.content, card)
        }
        // Finalize with exit code
        const code = item.exit_code
        if (code != null) {
          const exitLine = code === 0 ? '✓ exit 0' : `✗ exit ${code}`
          this._finalizeBashBlockWithExit(exitLine)
        } else {
          this._finalizeCurrentBlock()
        }
      }
      this._setThinking(false)
      return
    }

    if (item.type === 'file_change') {
      const changes = item.changes || []
      for (const c of changes) {
        this._addFileChangeBlock(c.kind || 'update', c.path || '', c)
      }
      return
    }

    if (item.type === 'reasoning') {
      this._removeThinkingBlock()
      // Show reasoning text as a collapsible thinking block
      if (item.text) {
        this._addReasoningBlock(item.text)
      }
      return
    }

    if (item.type === 'mcp_tool_call') {
      this._finalizeMcpToolBlock(item)
      this._setThinking(false)
      return
    }
  }

  _handleCodexStreamText(itemId, textDelta) {
    if (!itemId || typeof textDelta !== 'string') return
    this._appendAgentMessageDelta(itemId, textDelta)
  }

  _appendAgentMessageDelta(itemId, delta) {
    // If a different agent_message item started, freeze the previous one first.
    if (this._liveAgentBlock && this._liveAgentItemId !== itemId) {
      this._finalizeAgentMessage(this._liveAgentItemId)
    }

    // Remove thinking indicator once text starts streaming
    this._removeThinkingBlock()

    this._liveAgentItemId = itemId
    this._liveAgentText += delta

    if (!this._liveAgentBlock) {
      const article = this._makeBlock('cbx-block-text cbx-live')
      const div = document.createElement('div')
      div.className = 'cbx-text-md'
      article.appendChild(div)
      this._scroll.appendChild(article)
      this._liveAgentBlock = article
    }

    // Throttle markdown re-rendering to every 150ms during streaming
    if (!this._liveAgentRenderTimer) {
      this._liveAgentRenderTimer = setTimeout(() => {
        this._liveAgentRenderTimer = null
        this._renderLiveAgentMarkdown(true)
      }, 150)
    }
    this._scrollBottom()
  }

  _renderLiveAgentMarkdown(streaming) {
    if (!this._liveAgentBlock) return
    const div = this._liveAgentBlock.querySelector('.cbx-text-md')
    if (!div) return
    try {
      let html = _renderCbxMarkdown(this._liveAgentText, { streaming })
      if (streaming) html += '<span class="cbx-cursor"></span>'
      div.innerHTML = html
    } catch {
      div.textContent = this._liveAgentText
    }
  }

  _finalizeAgentMessage(itemId = null) {
    if (itemId && this._liveAgentItemId !== itemId) return
    if (!this._liveAgentBlock) {
      this._liveAgentItemId = null
      this._liveAgentText = ''
      return
    }
    // Clear any pending render timer and do a final render
    if (this._liveAgentRenderTimer) {
      clearTimeout(this._liveAgentRenderTimer)
      this._liveAgentRenderTimer = null
    }
    this._renderLiveAgentMarkdown(false)
    _attachCopyHandlers(this._liveAgentBlock)
    _highlightCodeBlocks(this._liveAgentBlock)
    _attachPathAndUrlLinks(this._liveAgentBlock)
    this._liveAgentBlock.classList.remove('cbx-live')
    this._liveAgentBlock = null
    this._liveAgentItemId = null
    this._liveAgentText = ''
  }

  _showThinkingBlock() {
    if (this._thinkingBlockEl) return
    this._thinkingStartTime = Date.now()
    const el = document.createElement('div')
    el.className = 'cbx-thinking-block'
    el.innerHTML =
      `<span class="cbx-thinking-dot"></span>` +
      `<span class="cbx-thinking-label">Thinking…</span>` +
      `<span class="cbx-thinking-elapsed"></span>`
    this._scroll.appendChild(el)
    this._thinkingBlockEl = el
    // Update elapsed timer every second
    this._thinkingTimer = setInterval(() => {
      if (!this._thinkingBlockEl) return
      const elapsed = ((Date.now() - this._thinkingStartTime) / 1000) | 0
      const elEl = this._thinkingBlockEl.querySelector('.cbx-thinking-elapsed')
      if (elEl) elEl.textContent = elapsed > 0 ? `${elapsed}s` : ''
    }, 1000)
    this._scrollBottom()
  }

  _removeThinkingBlock() {
    if (this._thinkingTimer) {
      clearInterval(this._thinkingTimer)
      this._thinkingTimer = null
    }
    if (!this._thinkingBlockEl) return
    this._thinkingBlockEl.remove()
    this._thinkingBlockEl = null
  }

  /** Render a reasoning (thinking) summary as a collapsible block. */
  _addReasoningBlock(text) {
    const article = this._makeBlock('cbx-block-reasoning')
    article.setAttribute('data-fold', 'header')
    // Extract first sentence or 120 chars for preview
    const firstSentence = text.match(/^[^.!?\n]+[.!?]?/)?.[0] || ''
    const preview = firstSentence.length > 120 ? firstSentence.slice(0, 120) + '\u2026' : firstSentence
    const elapsed = this._thinkingStartTime ? `${(((Date.now() - this._thinkingStartTime) / 1000) | 0)}s` : ''
    article.innerHTML =
      `<div class="cbx-reasoning-card">` +
      `<div class="cbx-reasoning-header">` +
      `<span class="cbx-reasoning-icon">\uD83D\uDCA1</span>` +
      `<span class="cbx-reasoning-label">Thinking</span>` +
      (elapsed ? `<span class="cbx-thinking-elapsed">${elapsed}</span>` : '') +
      `<span class="cbx-reasoning-preview">${escHtml(preview)}</span>` +
      `<button class="cbx-fold-btn" type="button" title="Toggle fold" aria-label="Toggle fold">` +
      `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>` +
      `</button>` +
      `</div>` +
      `<div class="cbx-reasoning-body"></div>` +
      `</div>`
    // Render body as markdown for better readability
    const bodyEl = article.querySelector('.cbx-reasoning-body')
    const html = _renderCbxMarkdown(text)
    if (html) {
      bodyEl.innerHTML = html
      _highlightCodeBlocks(bodyEl)
      _attachCopyHandlers(bodyEl)
    } else {
      bodyEl.textContent = text
    }
    const header = article.querySelector('.cbx-reasoning-header')
    _attachFoldToggle(header, article)
    this._scroll.appendChild(article)
    this._scrollBottom()
  }

  /** Render an MCP tool call block (started state). */
  _addMcpToolBlock(item) {
    const article = this._makeBlock('cbx-block-mcp')
    article.setAttribute('data-fold', getFoldLevel())
    const toolName = item.tool || 'tool'
    const serverName = item.server || ''
    article.innerHTML =
      `<div class="cbx-mcp-card">` +
      `<div class="cbx-mcp-header">` +
      `<span class="cbx-mcp-icon">\uD83D\uDD27</span>` +
      `<span class="cbx-mcp-tool">${escHtml(toolName)}</span>` +
      (serverName ? `<span class="cbx-mcp-server">${escHtml(serverName)}</span>` : '') +
      `<span class="cbx-bash-status cbx-bash-running">running\u2026</span>` +
      `<button class="cbx-fold-btn" type="button" title="Toggle fold" aria-label="Toggle fold">` +
      `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>` +
      `</button>` +
      `</div>` +
      `<pre class="cbx-mcp-body"></pre>` +
      `</div>`
    if (item.arguments) {
      try {
        article.querySelector('.cbx-mcp-body').textContent = typeof item.arguments === 'string' ? item.arguments : JSON.stringify(item.arguments, null, 2)
      } catch { /* ignore */ }
    }
    const header = article.querySelector('.cbx-mcp-header')
    _attachFoldToggle(header, article)
    this._scroll.appendChild(article)
    this._scrollBottom()
    // Track by item ID
    if (item.id) this._sdkCommandBlocks.set(item.id, { article, type: 'mcp' })
  }

  /** Finalize an MCP tool call block with result/error. */
  _finalizeMcpToolBlock(item) {
    const tracked = item.id ? this._sdkCommandBlocks.get(item.id) : null
    if (tracked && tracked.type === 'mcp') {
      this._sdkCommandBlocks.delete(item.id)
      const statusEl = tracked.article.querySelector('.cbx-bash-status')
      if (item.error) {
        if (statusEl) {
          statusEl.className = 'cbx-bash-status cbx-bash-err'
          statusEl.textContent = '\u2717 error'
        }
        const body = tracked.article.querySelector('.cbx-mcp-body')
        if (body) body.textContent += '\n\nError: ' + (item.error.message || JSON.stringify(item.error))
      } else {
        if (statusEl) {
          statusEl.className = 'cbx-bash-status cbx-bash-ok'
          statusEl.textContent = '\u2713 done'
        }
        // Render result as markdown if it looks like text, or show images
        const body = tracked.article.querySelector('.cbx-mcp-body')
        if (body && item.result) {
          const resultText = typeof item.result === 'string' ? item.result : JSON.stringify(item.result, null, 2)
          try {
            const html = _renderCbxMarkdown(resultText)
            if (html) {
              body.innerHTML = html
              _highlightCodeBlocks(body)
              _attachCopyHandlers(body)
            }
          } catch { /* keep existing textContent */ }
        }
        // Render images from result content array
        if (item.content || item.result?.content) {
          this._renderImageContent(item.content || item.result?.content, tracked.article.querySelector('.cbx-mcp-card') || tracked.article)
        }
        // Auto-fold on success
        tracked.article.setAttribute('data-fold', 'header')
      }
    }
  }

  /** Render a usage/token/cost block from turn.completed event (mirrors Claude tab). */
  _maybeAddUsageBlock(event) {
    if (!event) return
    const usage = event.usage
    if (!usage) return
    const parts = []
    if (usage.input_tokens != null) parts.push(`in ${usage.input_tokens.toLocaleString()}`)
    if (usage.output_tokens != null) parts.push(`out ${usage.output_tokens.toLocaleString()}`)
    // SDK uses cached_input_tokens; Claude uses cache_read_input_tokens — handle both
    const cached = usage.cached_input_tokens ?? usage.cache_read_input_tokens
    if (cached != null) parts.push(`cached ${cached.toLocaleString()}`)
    if (usage.reasoning_output_tokens != null) parts.push(`reasoning ${usage.reasoning_output_tokens.toLocaleString()}`)
    if (event.cost_usd != null) parts.push(`$${Number(event.cost_usd).toFixed(4)}`)
    if (parts.length) {
      const article = this._makeBlock('cbx-block-usage')
      article.innerHTML = `<p class="cbx-usage">${escHtml(parts.join(' \u00b7 '))}</p>`
      this._scroll.appendChild(article)
      this._scrollBottom()
    }
  }

  _updateStatsBar() {
    if (!this._statsBar) return
    const s = this._stats
    this._statsBar.innerHTML =
      `<span class="cbx-stats-item" title="Total blocks">\u25C8 ${s.blocks}</span>` +
      `<span class="cbx-stats-item" title="Commands">$ ${s.commands}</span>` +
      `<span class="cbx-stats-item" title="File changes">\u270F ${s.fileChanges}</span>` +
      `<span class="cbx-stats-item" title="Turns">\u21BB ${s.turns}</span>` +
      (s.errors ? `<span class="cbx-stats-item cbx-stats-error" title="Errors — click to jump" role="button">\u26A0 ${s.errors}</span>` : '') +
      `<button class="cbx-stats-search" type="button" title="Search blocks (Ctrl+G)" aria-label="Search blocks">\uD83D\uDD0D</button>`
    // Wire error jump
    const errEl = this._statsBar.querySelector('.cbx-stats-error')
    if (errEl) {
      errEl.addEventListener('click', () => this._jumpToLastError())
    }
    // Wire search button
    const searchBtn = this._statsBar.querySelector('.cbx-stats-search')
    if (searchBtn) {
      searchBtn.addEventListener('click', () => this._toggleSearch())
    }
  }

  // ── Search overlay ──────────────────────────────────────────────────────────

  _initSearchHandlers() {
    const input = this._searchOverlay.querySelector('.cbx-search-input')
    const prevBtn = this._searchOverlay.querySelector('.cbx-search-prev')
    const nextBtn = this._searchOverlay.querySelector('.cbx-search-next')
    const closeBtn = this._searchOverlay.querySelector('.cbx-search-close')
    let debounceTimer = null

    input.addEventListener('input', () => {
      clearTimeout(debounceTimer)
      debounceTimer = setTimeout(() => this._performSearch(input.value), 200)
    })
    input.addEventListener('keydown', (e) => {
      if (e.key === 'Enter') {
        e.preventDefault()
        e.shiftKey ? this._searchPrev() : this._searchNext()
      }
      if (e.key === 'Escape') {
        e.preventDefault()
        this._toggleSearch(false)
      }
    })
    prevBtn.addEventListener('click', () => this._searchPrev())
    nextBtn.addEventListener('click', () => this._searchNext())
    closeBtn.addEventListener('click', () => this._toggleSearch(false))
  }

  _toggleSearch(forceOpen) {
    const open = forceOpen != null ? forceOpen : !this._searchOpen
    this._searchOpen = open
    this._searchOverlay.style.display = open ? 'flex' : 'none'
    if (open) {
      const input = this._searchOverlay.querySelector('.cbx-search-input')
      input.focus()
      input.select()
    } else {
      this._clearSearchHighlights()
    }
  }

  _performSearch(query) {
    this._clearSearchHighlights()
    this._searchMatches = []
    this._searchIndex = -1
    const countEl = this._searchOverlay.querySelector('.cbx-search-count')

    if (!query || query.length < 2) {
      countEl.textContent = ''
      return
    }

    const lowerQ = query.toLowerCase()
    const blocks = this._scroll.querySelectorAll('.cbx-block')
    blocks.forEach((block) => {
      const text = block.textContent || ''
      if (text.toLowerCase().includes(lowerQ)) {
        this._searchMatches.push(block)
        block.classList.add('cbx-search-match')
      }
    })

    if (this._searchMatches.length) {
      this._searchIndex = 0
      this._highlightCurrentMatch()
      countEl.textContent = `1/${this._searchMatches.length}`
    } else {
      countEl.textContent = '0 results'
    }
  }

  _searchNext() {
    if (!this._searchMatches.length) return
    this._searchIndex = (this._searchIndex + 1) % this._searchMatches.length
    this._highlightCurrentMatch()
  }

  _searchPrev() {
    if (!this._searchMatches.length) return
    this._searchIndex = (this._searchIndex - 1 + this._searchMatches.length) % this._searchMatches.length
    this._highlightCurrentMatch()
  }

  _highlightCurrentMatch() {
    this._searchMatches.forEach(b => b.classList.remove('cbx-search-current'))
    const el = this._searchMatches[this._searchIndex]
    if (!el) return
    el.classList.add('cbx-search-current')
    el.scrollIntoView({ behavior: 'smooth', block: 'center' })
    const countEl = this._searchOverlay.querySelector('.cbx-search-count')
    countEl.textContent = `${this._searchIndex + 1}/${this._searchMatches.length}`
  }

  _clearSearchHighlights() {
    this._scroll.querySelectorAll('.cbx-search-match, .cbx-search-current').forEach(el => {
      el.classList.remove('cbx-search-match', 'cbx-search-current')
    })
    this._searchMatches = []
    this._searchIndex = -1
  }

  // ── Error jump ──────────────────────────────────────────────────────────────

  _jumpToLastError() {
    const errors = this._scroll.querySelectorAll('.cbx-block-error, .cbx-block-bash .cbx-bash-exit-fail')
    const last = errors.length ? errors[errors.length - 1] : null
    if (last) {
      const block = last.closest('.cbx-block') || last
      block.scrollIntoView({ behavior: 'smooth', block: 'center' })
      block.classList.add('cbx-search-current')
      setTimeout(() => block.classList.remove('cbx-search-current'), 2000)
    }
  }

  // ── File change grouping ────────────────────────────────────────────────────

  _flushFileChangeGroup() {
    const g = this._pendingFileChangeGroup
    if (!g) return
    this._pendingFileChangeGroup = null
    if (g.timer) clearTimeout(g.timer)

    if (g.items.length <= 1) {
      // Single file change — render normally (already appended)
      return
    }
    // Wrap multiple file changes in a collapsible group
    const wrapper = document.createElement('article')
    wrapper.className = 'cbx-block cbx-block-filegroup'
    wrapper.setAttribute('data-fold', 'header')
    const count = g.items.length
    const paths = g.items.map(i => i.querySelector('.cbx-filechange-path')?.textContent || '').filter(Boolean)
    const summary = paths.length <= 3 ? paths.join(', ') : `${paths.slice(0, 2).join(', ')} +${paths.length - 2} more`
    wrapper.innerHTML =
      `<div class="cbx-filegroup-header">` +
      `<span class="cbx-filegroup-icon">\uD83D\uDCC1</span>` +
      `<span class="cbx-filegroup-label">${count} files changed</span>` +
      `<span class="cbx-filegroup-summary">${escHtml(summary)}</span>` +
      `<button class="cbx-fold-btn" type="button" title="Toggle fold" aria-label="Toggle fold">` +
      `<svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5" stroke-linecap="round" stroke-linejoin="round"><polyline points="6 9 12 15 18 9"/></svg>` +
      `</button>` +
      `</div>` +
      `<div class="cbx-filegroup-body"></div>`
    const body = wrapper.querySelector('.cbx-filegroup-body')
    for (const item of g.items) {
      body.appendChild(item)
    }
    _attachFoldToggle(wrapper.querySelector('.cbx-filegroup-header'), wrapper)
    // Insert the group where the first file change was
    const firstParent = g.anchor
    if (firstParent && firstParent.parentNode === this._scroll) {
      this._scroll.replaceChild(wrapper, firstParent)
    } else {
      this._scroll.appendChild(wrapper)
    }
  }

  // ── Block navigation (Alt+↑/↓) ────────────────────────────────────────────

  _navigateBlocks(direction) {
    const blocks = [...this._scroll.querySelectorAll('.cbx-block')]
    if (!blocks.length) return

    // Find the block currently closest to the viewport top
    const scrollRect = this._scroll.getBoundingClientRect()
    const viewportMid = scrollRect.top + scrollRect.height * 0.3
    let currentIdx = 0
    for (let i = 0; i < blocks.length; i++) {
      if (blocks[i].getBoundingClientRect().top <= viewportMid) currentIdx = i
    }

    const targetIdx = Math.max(0, Math.min(blocks.length - 1, currentIdx + direction))
    const target = blocks[targetIdx]
    target.scrollIntoView({ behavior: 'smooth', block: 'start' })
    // Brief highlight to show which block was jumped to
    target.classList.add('cbx-nav-highlight')
    setTimeout(() => target.classList.remove('cbx-nav-highlight'), 800)
    // Focus the header if it has tabindex for keyboard-first UX
    const header = target.querySelector('[tabindex="0"]')
    if (header) header.focus({ preventScroll: true })
  }

  // ── Image rendering ──────────────────────────────────────────────────────────

  /** Render inline images from SDK item content (base64 or URL sources). */
  _renderImageContent(content, parentEl) {
    if (!Array.isArray(content)) return false
    let hasImages = false
    for (const part of content) {
      if (part.type === 'image' || part.type === 'image_url') {
        const wrap = document.createElement('div')
        wrap.className = 'cbx-inline-img-wrap'
        const img = document.createElement('img')
        img.className = 'cbx-inline-img'
        img.loading = 'lazy'
        img.alt = part.alt || 'Tool output image'
        if (part.source?.type === 'base64' && part.source.data) {
          img.src = `data:${part.source.media_type || 'image/png'};base64,${part.source.data}`
        } else if (part.image_url?.url) {
          img.src = part.image_url.url
        } else if (part.url) {
          img.src = part.url
        } else if (typeof part.data === 'string') {
          img.src = `data:${part.media_type || 'image/png'};base64,${part.data}`
        }
        if (img.src) {
          wrap.appendChild(img)
          parentEl.appendChild(wrap)
          hasImages = true
        }
      }
    }
    return hasImages
  }

  _scrollBottom({ force = false } = {}) {
    // Smart auto-scroll: if user has scrolled up to read, don't force-scroll
    if (!force && this._userScrolledUp) return
    requestAnimationFrame(() => {
      this._scroll.scrollTop = this._scroll.scrollHeight
      this._updateScrollBtn()
    })
  }
}
