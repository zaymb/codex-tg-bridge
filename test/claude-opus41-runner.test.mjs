import assert from 'node:assert/strict'
import { chmod, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import {
  buildOwnerPrompt,
  execFileWithClosedStdin,
  OPUS41_MODEL,
  OPUS41_TURN_TIMEOUT_MS,
  parseClaudeReceipt,
  runClaudeTurn,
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

test('bounds a healthy CLI turn to the measured one-minute ceiling', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'opus41-runner-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const promptPath = join(dir, 'prompt.md')
  await writeFile(promptPath, 'owner prompt\n')
  let observedArgs
  let observedOptions
  const result = await runClaudeTurn({
    jobs: [{ payload: { text: 'hello', telegramContext: { messageId: '1' } } }],
    sessionId: '11111111-1111-4111-8111-111111111111',
    initialized: false,
    apiKey: 'sk-ant-test',
    runtimePath: '/tmp/claude',
    baseSystemPromptPath: promptPath,
    memoryPython: '/tmp/python',
    memoryServer: '/tmp/memory.py',
    cwd: dir,
    exec: async (_path, args, options) => {
      observedArgs = args
      observedOptions = options
      return {
        stdout: JSON.stringify({
          is_error: false,
          result: 'hello',
          modelUsage: { [OPUS41_MODEL]: {} },
        }),
      }
    },
  })
  assert.equal(result.text, 'hello')
  assert.equal(observedOptions.timeout, OPUS41_TURN_TIMEOUT_MS)
  assert.equal(observedOptions.cwd, dir)
  assert.equal(observedOptions.env.HOME, process.env.HOME)
  assert.equal(observedOptions.env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, '1')
  assert.equal(observedOptions.env.CLAUDE_CODE_SIMPLE_SYSTEM_PROMPT, '1')
  assert.ok(observedArgs.includes('--permission-mode'))
  assert.ok(observedArgs.includes('acceptEdits'))
  assert.ok(observedArgs.includes('--system-prompt'))
  assert.equal(observedArgs.includes('--append-system-prompt'), false)
  const toolsIndex = observedArgs.indexOf('--tools')
  assert.equal(
    observedArgs[toolsIndex + 1],
    'Read,Write,Edit,Glob,Grep,WebFetch,mcp__memory__recall',
  )
})

test('sanitizes a timed-out CLI failure instead of persisting its command', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'opus41-runner-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const promptPath = join(dir, 'prompt.md')
  await writeFile(promptPath, 'private prompt\n')
  const failure = new Error('Command failed with private prompt and Telegram text')
  failure.killed = true
  failure.signal = 'SIGTERM'
  await assert.rejects(
    runClaudeTurn({
      jobs: [{ payload: { text: 'secret text', telegramContext: { messageId: '1' } } }],
      sessionId: '11111111-1111-4111-8111-111111111111',
      initialized: false,
      apiKey: 'sk-ant-test',
      runtimePath: '/tmp/claude',
      baseSystemPromptPath: promptPath,
      memoryPython: '/tmp/python',
      memoryServer: '/tmp/memory.py',
      cwd: dir,
      exec: async () => { throw failure },
    }),
    error => {
      assert.equal(error.code, 'OPUS41_TIMEOUT')
      assert.equal(error.message, 'Opus 4.1 turn timed out after 60 seconds')
      assert.doesNotMatch(error.message, /private prompt|secret text/u)
      return true
    },
  )
})

test('closes child stdin so print-mode runtimes do not wait forever', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'opus41-stdin-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const runtime = join(dir, 'stdin-probe.mjs')
  await writeFile(runtime, [
    '#!/usr/bin/env node',
    "process.stdin.resume()",
    "process.stdin.on('end', () => console.log('stdin-closed'))",
    '',
  ].join('\n'))
  await chmod(runtime, 0o755)
  const result = await execFileWithClosedStdin(runtime, [], {
    timeout: 1_000,
    maxBuffer: 16 * 1024,
  })
  assert.equal(result.stdout.trim(), 'stdin-closed')
})
