/**
 * The claude model picker's list.
 *
 * Prefers the SDK's live supportedModels() (GET /api/claude/models); FALLBACK is
 * for when that probe fails. The live list is as old as the installed SDK, so
 * PINNED is added to it when missing — it can always be picked. The "(CLI
 * default)" entry (id '') clears the tab's override.
 *
 * Pure by design (no DOM): mirrors model-badge.js.
 */
const PINNED = { id: 'claude-opus-5-6', label: 'Claude Opus 5.6', hint: 'What every team runs on' }

const FALLBACK = [
  PINNED,
  { id: 'claude-fable-5',    label: 'Claude Fable 5',    hint: 'Latest · recommended' },
  { id: 'claude-opus-4-8',   label: 'Claude Opus 4.8',   hint: 'Powerful · complex tasks' },
  { id: 'claude-sonnet-4-6', label: 'Claude Sonnet 4.6', hint: 'Balanced' },
  { id: 'claude-haiku-4-5',  label: 'Claude Haiku 4.5',  hint: 'Fast · lightweight' },
  { id: '',                  label: '(CLI default)',     hint: 'Use whatever claude CLI defaults to' },
]

/** @param cache  the /api/claude/models response, or null when it was unreachable */
export function claudeModelPickerList(cache) {
  if (!cache || cache.fallback || !cache.models?.length) return FALLBACK.slice()
  const live = cache.models.map((m) => ({ id: m.value, label: m.displayName || m.value, hint: m.description || '' }))
  return [
    ...(live.some((m) => m.id === PINNED.id) ? [] : [PINNED]),
    ...live,
    { id: '', label: '(CLI default)', hint: 'Use the SDK default model (no override)' },
  ]
}
