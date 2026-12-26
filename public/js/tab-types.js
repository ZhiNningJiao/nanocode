/**
 * Which tab types the "+" menu offers (a per-browser setting). Its own module
 * so the settings page can read / write it without pulling the whole
 * workspace (tab-manager → terminal-pane → xterm) onto the cockpit page.
 */
const DEFAULT_ENABLED_TYPES = ['bash', 'claude', 'codex', 'agent', 'opencode', 'meshy-aigw', 'fable5', 'tmux', 'gemini']
const ENABLED_TYPES_KEY = 'nanocodeEnabledTabTypes'
const GEMINI_ASKED_KEY = 'nanocodeTabTypesKnowGemini' // a list saved before gemini existed does not mean "no gemini"

export function getEnabledTabTypes() {
  try {
    const stored = localStorage.getItem(ENABLED_TYPES_KEY)
    if (!stored) return DEFAULT_ENABLED_TYPES
    const parsed = JSON.parse(stored)
    if (!Array.isArray(parsed) || parsed.length === 0) return DEFAULT_ENABLED_TYPES
    return localStorage.getItem(GEMINI_ASKED_KEY) ? parsed : [...parsed, 'gemini']
  } catch { return DEFAULT_ENABLED_TYPES }
}

export function setEnabledTabTypes(types) {
  try { localStorage.setItem(ENABLED_TYPES_KEY, JSON.stringify(types)); localStorage.setItem(GEMINI_ASKED_KEY, '1') } catch {}
}
