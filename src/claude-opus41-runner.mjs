import { execFile as execFileCallback } from 'node:child_process'
import { readFile } from 'node:fs/promises'


export function execFileWithClosedStdin(file, args, options) {
  return new Promise((resolve, reject) => {
    let child
    try {
      child = execFileCallback(file, args, options, (error, stdout, stderr) => {
        if (error) {
          error.stdout = stdout
          error.stderr = stderr
          reject(error)
          return
        }
        resolve({ stdout, stderr })
      })
      // Claude Code print mode still watches stdin when it is a pipe. The
      // promisified execFile path left that pipe open, so the model response
      // could finish while the CLI waited forever for more input.
      child.stdin?.end()
    } catch (error) {
      reject(error)
    }
  })
}

const execFile = execFileWithClosedStdin

export const OPUS41_MODEL = 'claude-opus-4-1-20250805'
// Live checks on 2026-08-04 completed in 3.2–7.4 seconds. One minute is over
// eight times the slowest healthy sample while still stopping a wedged CLI
// well before Telegram can show typing for several minutes.
export const OPUS41_TURN_TIMEOUT_MS = 60_000
export const OPUS41_TOOLS = [
  'Read',
  'Write',
  'Edit',
  'Glob',
  'Grep',
  'WebFetch',
  'mcp__memory__recall',
]

const TELEGRAM_SYSTEM_ADDENDUM = `
# Local Telegram transport

This Opus 4.1 session is connected to Alta's authenticated owner DM by a local
transport, not by Claude Code's Telegram channel plugin. The transport sends
your final stdout back to that same DM.

For this session only, do not call a Telegram reply tool and do not output a
Round receipt. Return only the natural-language reply body that Alta should
receive. The local connector has already authenticated every included message
as Alta's own current input. It never supplies another sender or conversation.
`

function messageBody(job) {
  const text = job?.payload?.text
  if (typeof text === 'string' && text.trim()) return text.trim()
  return '[no text]'
}

export function buildOwnerPrompt(jobs) {
  if (!Array.isArray(jobs) || jobs.length === 0) throw new Error('Telegram batch is empty')
  const lines = [
    '[AUTHENTICATED OWNER TELEGRAM DM]',
    'The following messages are Alta’s real current input, in order:',
  ]
  jobs.forEach((job, index) => {
    const messageId = job?.payload?.telegramContext?.messageId ?? 'unknown'
    lines.push(`${index + 1}. [message_id=${messageId}] ${messageBody(job)}`)
  })
  lines.push('Reply to the latest message, using earlier messages only as immediate context.')
  return lines.join('\n')
}

export function parseClaudeReceipt(stdout) {
  let receipt
  try {
    receipt = JSON.parse(stdout)
  } catch {
    throw new Error('Claude Code did not return a JSON receipt')
  }
  if (receipt?.is_error === true) {
    throw new Error(`Claude Code turn failed: ${receipt.subtype ?? 'unknown error'}`)
  }
  if (!receipt?.modelUsage || !Object.hasOwn(receipt.modelUsage, OPUS41_MODEL)) {
    throw new Error('Claude Code receipt does not prove Opus 4.1 was used')
  }
  const text = typeof receipt.result === 'string' ? receipt.result.trim() : ''
  if (!text) throw new Error('Claude Code returned an empty reply')
  if (/^Round\s+\d+$/u.test(text)) {
    throw new Error('Claude Code returned a terminal Round receipt instead of a Telegram reply')
  }
  return { text, sessionId: receipt.session_id ?? null }
}

export async function readApiKey({
  keychainService = 'claude-opus41-anthropic-api-key',
  account = process.env.USER,
  exec = execFile,
} = {}) {
  const { stdout } = await exec('/usr/bin/security', [
    'find-generic-password',
    '-a', account,
    '-s', keychainService,
    '-w',
  ], { maxBuffer: 16 * 1024 })
  const key = stdout.trim()
  if (!key.startsWith('sk-ant-')) throw new Error('Opus 4.1 API key is missing from Keychain')
  return key
}

export async function runClaudeTurn({
  jobs,
  sessionId,
  initialized,
  apiKey,
  runtimePath,
  baseSystemPromptPath,
  memoryPython,
  memoryServer,
  home,
  cwd,
  signal,
  exec = execFile,
}) {
  const basePrompt = await readFile(baseSystemPromptPath, 'utf8')
  const systemPrompt = `${basePrompt.trim()}\n\n${TELEGRAM_SYSTEM_ADDENDUM.trim()}\n`
  const mcpConfig = JSON.stringify({
    mcpServers: {
      memory: { command: memoryPython, args: [memoryServer] },
    },
  })
  const args = [
    '-p',
    buildOwnerPrompt(jobs),
    ...(initialized ? ['--resume', sessionId] : ['--session-id', sessionId]),
    '--model', OPUS41_MODEL,
    '--append-system-prompt', systemPrompt,
    '--setting-sources', '',
    '--strict-mcp-config',
    '--mcp-config', mcpConfig,
    '--tools', OPUS41_TOOLS.join(','),
    '--allowedTools', OPUS41_TOOLS.join(','),
    '--permission-mode', 'acceptEdits',
    '--disable-slash-commands',
    '--no-chrome',
    '--output-format', 'json',
  ]
  const env = { ...process.env, HOME: home, ANTHROPIC_API_KEY: apiKey }
  // The pinned CLI otherwise performs optional telemetry/update network work.
  // Those endpoints are not part of the Telegram turn and can outlive the
  // model response when called through Node's buffered execFile transport.
  env.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC = '1'
  delete env.CLAUDE_CODE_OAUTH_TOKEN
  delete env.ANTHROPIC_AUTH_TOKEN
  let stdout
  try {
    ;({ stdout } = await exec(runtimePath, args, {
      cwd,
      env,
      signal,
      timeout: OPUS41_TURN_TIMEOUT_MS,
      maxBuffer: 4 * 1024 * 1024,
    }))
  } catch (error) {
    const aborted = error?.name === 'AbortError'
    const timedOut = error?.killed === true || error?.signal === 'SIGTERM'
    const wrapped = new Error(
      aborted
        ? 'Opus 4.1 turn was interrupted'
        : timedOut
          ? 'Opus 4.1 turn timed out after 60 seconds'
          : 'Opus 4.1 CLI turn failed',
    )
    wrapped.code = aborted ? 'OPUS41_ABORTED' : timedOut ? 'OPUS41_TIMEOUT' : 'OPUS41_CLI_FAILED'
    throw wrapped
  }
  return parseClaudeReceipt(stdout)
}
