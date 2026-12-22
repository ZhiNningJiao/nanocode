/**
 * codex-profile.js — named run profiles for codex tabs.
 *
 * A codex tab may carry `codexProfile: '<name>'` (set when the tab is created).
 * The name points into the `codex_run_profiles` setting:
 *
 *   { "<name>": {
 *       "codexPath":   "/abs/codex",          // the codex program to run
 *       "codexHome":   "/abs/codex_home",     // CODEX_HOME: login, config, sessions
 *       "sandbox":     "read-only",           // read-only | workspace-write | danger-full-access
 *       "model":       "…",  "effort": "…",   // optional; the tab's own override still wins
 *       "pathPrepend": ["/abs/node/bin"],     // optional; put in front of PATH
 *       "env":         { "HTTPS_PROXY": "…", "OPENAI_API_KEY": null },  // optional; null = unset
 *       "replyDir":    "/abs/dir"             // optional; each turn's reply is appended to <dir>/<YYYY-MM-DD>.md
 *   } }
 *
 * A profile that is missing or malformed THROWS: a tab that was meant to run
 * read-only must never fall back to the global (full-access) defaults.
 */

import { isAbsolute, delimiter } from 'node:path'

export const CODEX_PROFILES_SETTING = 'codex_run_profiles'

const SANDBOXES = new Set(['read-only', 'workspace-write', 'danger-full-access'])
const KEYS = new Set(['codexPath', 'codexHome', 'sandbox', 'model', 'effort', 'pathPrepend', 'env', 'replyDir'])

const isObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v)

export function resolveCodexProfile(store, name) {
  const bad = (why) => new Error(`codex run profile '${name}': ${why}`)
  const all = store.getSetting(CODEX_PROFILES_SETTING)
  if (!isObject(all) || !Object.prototype.hasOwnProperty.call(all, name)) {
    throw bad(`not found in the ${CODEX_PROFILES_SETTING} setting`)
  }
  const p = all[name]
  if (!isObject(p)) throw bad('must be an object')
  const unknown = Object.keys(p).filter((k) => !KEYS.has(k))
  if (unknown.length) throw bad(`unknown field ${unknown.join(', ')}`)

  const absolute = (v) => typeof v === 'string' && isAbsolute(v)
  for (const k of ['codexPath', 'codexHome']) {
    if (!absolute(p[k])) throw bad(`${k} must be an absolute path`)
  }
  if (!SANDBOXES.has(p.sandbox)) throw bad(`sandbox must be one of ${[...SANDBOXES].join(', ')}`)
  for (const k of ['model', 'effort']) {
    if (p[k] !== undefined && (typeof p[k] !== 'string' || !p[k])) throw bad(`${k} must be a non-empty string`)
  }
  if (p.replyDir !== undefined && !absolute(p.replyDir)) throw bad('replyDir must be an absolute path')
  const pathPrepend = p.pathPrepend ?? []
  if (!Array.isArray(pathPrepend) || !pathPrepend.every(absolute)) throw bad('pathPrepend must be a list of absolute paths')
  const env = p.env ?? {}
  if (!isObject(env) || !Object.values(env).every((v) => v === null || typeof v === 'string')) {
    throw bad('env values must be strings, or null to unset')
  }
  for (const k of ['CODEX_HOME', 'PATH']) {
    if (Object.prototype.hasOwnProperty.call(env, k)) throw bad(`set ${k} with ${k === 'PATH' ? 'pathPrepend' : 'codexHome'}, not env`)
  }
  return {
    name,
    codexPath: p.codexPath,
    codexHome: p.codexHome,
    sandbox: p.sandbox,
    model: p.model || '',
    effort: p.effort || '',
    pathPrepend,
    env,
    replyDir: p.replyDir || '',
  }
}

/** The complete child environment: the SDK's `env` REPLACES process.env, so start from all of it. */
export function codexProfileEnv(profile, base = process.env) {
  const env = {}
  for (const [k, v] of Object.entries({ ...base, ...profile.env })) {
    if (v !== undefined && v !== null) env[k] = v
  }
  env.CODEX_HOME = profile.codexHome
  env.PATH = [...profile.pathPrepend, base.PATH].filter(Boolean).join(delimiter)
  return env
}
