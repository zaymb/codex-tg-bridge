import assert from 'node:assert/strict'
import test from 'node:test'

import {
  buildOwnerPrompt,
  OPUS41_MODEL,
  parseClaudeReceipt,
} from '../src/claude-opus41-runner.mjs'


test('builds an owner-only prompt in message order', () => {
  const prompt = buildOwnerPrompt([
    { payload: { text: 'first', telegramContext: { messageId: '1' } } },
    { payload: { text: 'second', telegramContext: { messageId: '2' } } },
  ])
  assert.match(prompt, /1\. \[message_id=1\] first/u)
  assert.match(prompt, /2\. \[message_id=2\] second/u)
  assert.ok(prompt.indexOf('first') < prompt.indexOf('second'))
})

test('accepts only a receipt that proves Opus 4.1 and contains a reply', () => {
  const parsed = parseClaudeReceipt(JSON.stringify({
    is_error: false,
    session_id: '11111111-1111-4111-8111-111111111111',
    result: 'hello',
    modelUsage: { [OPUS41_MODEL]: {} },
  }))
  assert.equal(parsed.text, 'hello')
})

test('rejects a Round receipt and a model mismatch', () => {
  assert.throws(() => parseClaudeReceipt(JSON.stringify({
    is_error: false,
    result: 'Round 7',
    modelUsage: { [OPUS41_MODEL]: {} },
  })), /Round receipt/u)
  assert.throws(() => parseClaudeReceipt(JSON.stringify({
    is_error: false,
    result: 'hello',
    modelUsage: { 'claude-opus-5': {} },
  })), /does not prove Opus 4\.1/u)
})
