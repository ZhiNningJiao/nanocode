/** Moving a claude tab to another login: the account changes, the tab's model and the conversation do not. */
import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, utimesSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SWITCH_DEFAULT, copyTranscriptToTeam, moveSessionToTeam } from '../../terminal/team-failover.js'
import { claudeModelPickerList } from '../../public/js/claude-model-list.js'

describe('moving a tab to another login', () => {
  it('a picked model and effort stay; a tab that picked none gets the default', () => {
    const picked = { claudeModelOverride: 'claude-haiku-4-5', claudeEffortOverride: 'low' }
    assert.equal(moveSessionToTeam(picked, '/home/me/.claude-b'), 'claude-haiku-4-5')
    assert.deepEqual(picked, { claudeModelOverride: 'claude-haiku-4-5', claudeEffortOverride: 'low', claudeConfigDir: '/home/me/.claude-b', explicitSessionId: true })
    const none = {}
    moveSessionToTeam(none, '/home/me/.claude-b')
    assert.deepEqual([none.claudeModelOverride, none.claudeEffortOverride], [SWITCH_DEFAULT.model, SWITCH_DEFAULT.effort])
  })

  it('the conversation goes along; one that went on over there is not overwritten', async () => {
    const root = mkdtempSync(join(tmpdir(), 'team-move-'))
    try {
      const cwd = '/work/demo', [a, b] = ['a', 'b'].map((t) => join(root, t))
      const file = (team) => join(team, 'projects', '-work-demo', 's1.jsonl')
      mkdirSync(join(a, 'projects', '-work-demo'), { recursive: true })
      writeFileSync(file(a), 'one\n')
      assert.equal(await copyTranscriptToTeam('s1', cwd, a, b), true)
      assert.equal(readFileSync(file(b), 'utf8'), 'one\n')
      writeFileSync(file(b), 'one\ntwo\n'); utimesSync(file(a), 1, 1)
      assert.equal(await copyTranscriptToTeam('s1', cwd, a, b), true)
      assert.equal(readFileSync(file(b), 'utf8'), 'one\ntwo\n')
      writeFileSync(file(b), 'on'); // newer, but cut off
      await copyTranscriptToTeam('s1', cwd, a, b)
      assert.equal(readFileSync(file(b), 'utf8'), 'one\n')
      assert.equal(await copyTranscriptToTeam('missing', cwd, a, b), false)
    } finally { rmSync(root, { recursive: true, force: true }) }
  })
})

it('the model picker shows the live list, and a fixed one when there is none', () => {
  const live = claudeModelPickerList({ models: [{ value: 'claude-x', displayName: 'X' }] }).map((m) => m.id)
  assert.deepEqual([live.includes('claude-x'), live.at(-1)], [true, ''])
  assert.equal(new Set(live).size, live.length)
  assert.ok(claudeModelPickerList(null).length > 2)
  assert.deepEqual(claudeModelPickerList({ fallback: true, models: [{ value: 'claude-x' }] }), claudeModelPickerList(null))
})
