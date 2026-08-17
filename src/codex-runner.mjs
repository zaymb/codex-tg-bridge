import { AppServerRpcError } from './app-server-client.mjs'
import {
  TELEGRAM_TRUST,
  TELEGRAM_TRUST_POLICIES,
  classifyTelegramAuthority,
  externalFeedTag,
} from './channel-trust.mjs'

function telegramDecisionSchema({
  requireTextResponse = false,
  requireReason = false,
  maxTargets = 32,
  textTargetsOnly = false,
} = {}) {
  return Object.freeze({
    type: 'object',
    additionalProperties: false,
    required: ['decision', 'targets', ...(requireReason ? ['reason'] : [])],
    properties: {
      decision: {
        type: 'string',
        enum: requireTextResponse ? ['targeted'] : ['skip', 'targeted'],
      },
      ...(requireReason
        ? { reason: { type: 'string', minLength: 1 } }
        : {}),
      targets: {
        type: 'array',
        ...(requireTextResponse ? { minItems: 1 } : {}),
        maxItems: maxTargets,
        items: {
          type: 'object',
          additionalProperties: false,
          required: ['conversationKey', 'messageId', 'decision', 'text', 'big'],
          properties: {
            conversationKey: { type: 'string', minLength: 1 },
            messageId: { type: ['string', 'null'], pattern: '^\\d+$' },
            decision: {
              type: 'string',
              // A required text response must not collapse the target enum:
              // the mentioned agent still owes at least one send/reply, but it
              // may attach photo/document targets in the same turn. Reactions
              // and dice alone can never satisfy the requirement, so they stay
              // out of the enum for those turns. The "at least one send/reply"
              // rule is enforced by the parser (requireTextResponse option).
              enum: textTargetsOnly
                ? ['send', 'reply']
                : requireTextResponse
                  ? ['send', 'reply', 'photo', 'document']
                  : ['send', 'reply', 'react', 'dice', 'photo', 'document'],
            },
            text: { type: 'string', minLength: 1 },
            big: { type: 'boolean' },
          },
        },
      },
    },
  })
}

export const TELEGRAM_OUTPUT_SCHEMA = telegramDecisionSchema()
export const TELEGRAM_BATCH_OUTPUT_SCHEMA = TELEGRAM_OUTPUT_SCHEMA

export function telegramOutputSchema({
  requireTextResponse = false,
  requireReason = false,
  maxTargets = 32,
  textTargetsOnly = false,
} = {}) {
  return telegramDecisionSchema({
    requireTextResponse,
    requireReason,
    maxTargets,
    textTargetsOnly,
  })
}

export const TELEGRAM_OUTPUT_INSTRUCTIONS = [
  'Return only the structured result required by outputSchema.',
  'Every Telegram destination must be explicit: select decision=targeted and include conversationKey on every target.',
  'For the first 30 seconds after receiving a Telegram batch, use target decision=send with messageId=null; the connector mechanically removes reply quotes during that window.',
  'After 30 seconds, use target decision=reply with the exact messageId when the response directly answers or depends on one specific message; otherwise use send.',
  'Use target decision=react only for the exact messageId in that conversation. Reactions must be exactly one of: ❤ 👍 👎 🔥 🥰 👏 😁 🤔 🤯 😱 🤬 😢 🎉 🤩 🙏 👌 🤣 👀 🫡.',
  'Use target decision=photo or document with messageId=null and text set to an absolute local file path only when an authorized Telegram message asked you to send that file.',
  'Group participation: independently decide whether the conversation interests you or you have something natural to add. Another participant or agent already replying, possibly replying later, the owner not naming you, or the message not being a task are not reasons to lower participation. Reply or react in your own voice whenever a conversational contribution is possible. Skip is reserved for a mechanical duplicate or status echo, or when asked not to respond. This is not a per-message acknowledgement requirement. Deduplicate task execution, not conversational judgment.',
  'Select decision=skip only when no Telegram response should be sent; keep targets empty.',
  'The bridge owns transport actions. Never write action, responses, or reason fields.',
  'mayReply is independent from mayExecute: mayExecute=false forbids tools and state changes, but does not forbid an ordinary conversational reply when mayReply=true.',
  'Do not expose reasoning, tool progress, or partial output.',
].join(' ')

export const TELEGRAM_BATCH_OUTPUT_INSTRUCTIONS = [
  'Apply this Telegram output contract only while the latest user input is marked [TG].',
  'When using commentary within 30 seconds of receiving the batch, use a targeted send with the exact conversationKey and messageId=null. After 30 seconds, use a targeted reply when directly answering one specific message; otherwise use send. The bridge forwards at most the first commentary update to Telegram and keeps later commentary local.',
  'Use final_answer for the completed response.',
  'For [TG] input, return one JSON object with exactly decision and targets. The bridge mechanically creates the transport envelope.',
  'Root message bodies, sends, replies, and reactions are disabled. Every outbound action must use decision=targeted with an explicit conversationKey.',
  'Use a target decision=react when a reaction is better than a written reply. Use exactly one of these Telegram-supported reactions: ❤ 👍 👎 🔥 🥰 👏 😁 🤔 🤯 😱 🤬 😢 🎉 🤩 🙏 👌 🤣 👀 🫡.',
  'Group participation: independently decide whether each conversation interests you or you have something natural to add. Another participant or agent already replying, possibly replying later, the owner not naming you, or the message not being a task are not reasons to lower participation. Reply or react in your own voice whenever a conversational contribution is possible. Omission or skip is reserved for a mechanical duplicate or status echo, or when asked not to respond. This is not a per-message acknowledgement requirement. Deduplicate task execution, not conversational judgment.',
  'Use decision=targeted for explicit destinations.',
  'Each target must contain conversationKey, messageId, decision (send, reply, react, dice, photo, or document), text, and big (a boolean).',
  'For the first 30 seconds after receiving the batch, use target decision=send with messageId=null; the connector mechanically removes reply quotes during that window.',
  'After 30 seconds, use target decision=reply with the exact Telegram message_id when directly answering or depending on one specific message. Otherwise use send. Do not reply merely because the input came from Telegram or because conversationKey is explicit.',
  'Use the listed conversationKey on every reply, react, or dice target so identical message IDs cannot cross chats. Omitted messages receive nothing.',
  'Use a target with decision=dice and text set to exactly one of 🎲 🎯 🏀 ⚽ 🎳 🎰 to send Telegram animated dice.',
  'Use a target with decision=photo or document, messageId=null, and text set to an absolute local file path only when an authorized Telegram message asked you to send that file.',
  'Always include targets; use an empty array when no targeted responses are needed.',
  'Use decision=skip only when no Telegram response should be sent; keep targets empty.',
  'Never write action, responses, or reason fields.',
  'mayReply is independent from mayExecute: mayExecute=false forbids tools and state changes, but does not forbid an ordinary conversational reply when mayReply=true.',
  'If a later user input is unmarked, it came from the terminal: answer it normally in plain text without the Telegram JSON envelope.',
  'Do not expose hidden reasoning or raw tool output. Use commentary only for brief progress and final_answer for the final response.',
].join(' ')

export class CodexTurnTimeoutError extends Error {
  constructor(threadId, turnId, timeoutMs) {
    super(`Codex turn ${turnId} timed out after ${timeoutMs}ms`)
    this.name = 'CodexTurnTimeoutError'
    this.threadId = threadId
    this.turnId = turnId
    this.timeoutMs = timeoutMs
  }
}

export class CodexTurnFailedError extends Error {
  constructor(threadId, turnId, message, status = 'failed') {
    super(`Codex turn ${turnId} ${status}: ${message}`)
    this.name = 'CodexTurnFailedError'
    this.threadId = threadId
    this.turnId = turnId
    this.status = status
  }
}

function compact(value) {
  return Object.fromEntries(Object.entries(value).filter(([, item]) => item !== null && item !== undefined))
}

function isStaleThreadError(error) {
  return error instanceof AppServerRpcError
    && /thread.{0,40}(missing|not found|does not exist|corrupt|failed to load)|rollout.{0,30}(missing|not found|corrupt)/iu.test(error.message)
}

function buildInput(text, attachments) {
  const images = []
  const referencedFiles = []
  for (const item of attachments ?? []) {
    if (item.kind === 'photo') images.push({ type: 'localImage', path: item.localPath })
    else referencedFiles.push(`- ${item.fileName || item.kind}: ${item.localPath}`)
  }
  const suffix = referencedFiles.length > 0
    ? `\n\nTelegram attachments:\n${referencedFiles.join('\n')}`
    : ''
  const messageText = `${text ?? ''}${suffix}`.trim()
  const input = []
  if (messageText) input.push({ type: 'text', text: messageText })
  input.push(...images)
  if (input.length === 0) input.push({ type: 'text', text: '[Telegram event with no text content]' })
  return input
}

function findActionIds(value, output = new Set()) {
  if (!value || typeof value !== 'object') return output
  if (typeof value.actionId === 'string') output.add(value.actionId)
  if (Array.isArray(value)) {
    for (const item of value) findActionIds(item, output)
  } else {
    for (const item of Object.values(value)) findActionIds(item, output)
  }
  return output
}

function extractTurnItems(turn, collected) {
  if (Array.isArray(turn?.items) && turn.items.length > 0) return turn.items
  return collected
}

function extractFinal(items) {
  const agentMessages = items.filter(item => item?.type === 'agentMessage' && typeof item.text === 'string')
  const finalMessages = agentMessages.filter(item => item.phase === 'final_answer')
  const authoritative = (finalMessages.length > 0 ? finalMessages : agentMessages).at(-1)
  return authoritative?.text ?? ''
}

const TELEGRAM_DICE = new Set(['🎲', '🎯', '🏀', '⚽', '🎳', '🎰'])

function malformedTelegramOutput() {
  return {
    action: 'invalid', skipped: false, invalid: true, finalText: null,
    responses: [], reason: 'malformed_structured_output',
  }
}

function hasOnlyKeys(value, required, optional = []) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false
  const allowed = new Set([...required, ...optional])
  return required.every(key => Object.hasOwn(value, key))
    && Object.keys(value).every(key => allowed.has(key))
}

function normalizeTargets(items, legacy = false, { maxTargets = 32, textTargetsOnly = false } = {}) {
  if (!Array.isArray(items) || items.length === 0 || items.length > maxTargets) return null
  const required = legacy
    ? ['conversationKey', 'messageId', 'action', 'text']
    : ['conversationKey', 'messageId', 'decision', 'text', 'big']
  const optional = legacy ? ['isBig'] : []
  const seen = new Map()
  const responses = []
  for (const item of items) {
    if (!hasOnlyKeys(item, required, optional)) return null
    const action = legacy && item.action === 'send' ? 'reply' : (legacy ? item.action : item.decision)
    const standalone = !legacy && ['send', 'photo', 'document'].includes(action)
    const validMessageId = standalone
      ? item.messageId === null
      : typeof item.messageId === 'string' && /^\d+$/u.test(item.messageId)
    const key = standalone
      ? ['photo', 'document'].includes(action)
        ? `${item.conversationKey ?? ''}\0${action}\0${item.text ?? ''}`
        : `${item.conversationKey ?? ''}\0send`
      : `${item.conversationKey ?? ''}\0${item.messageId}`
    if (
      !validMessageId
      || typeof item.conversationKey !== 'string' || !item.conversationKey
      || !(textTargetsOnly ? ['send', 'reply'] : ['send', 'reply', 'react', 'dice', 'photo', 'document']).includes(action)
      || typeof item.text !== 'string' || !item.text.trim()
      || (!legacy && typeof item.big !== 'boolean')
      || (action === 'dice' && !TELEGRAM_DICE.has(item.text))
    ) return null
    const duplicateIndex = seen.get(key)
    if (duplicateIndex !== undefined) {
      if (!standalone) return null
      const existing = responses[duplicateIndex]
      responses[duplicateIndex] = {
        ...existing,
        text: `${existing.text}\n\n${item.text}`,
        isBig: existing.isBig === true || item.big === true,
      }
      continue
    }
    seen.set(key, responses.length)
    responses.push({
      conversationKey: item.conversationKey,
      messageId: item.messageId, action, text: item.text,
      ...((legacy ? item.isBig : item.big) === undefined ? {} : { isBig: legacy ? item.isBig : item.big }),
    })
  }
  return responses
}

function mapTelegramDecision(value, {
  requireReason = false,
  requireTextResponse = false,
  maxTargets = 32,
  textTargetsOnly = false,
} = {}) {
  const required = ['decision', 'targets', ...(requireReason ? ['reason'] : [])]
  if (
    !hasOnlyKeys(value, required)
    || !Array.isArray(value.targets)
    || (requireReason && (typeof value.reason !== 'string' || !value.reason.trim()))
  ) return null
  if (value.decision === 'skip' && value.targets.length === 0) {
    // A mention turn cannot skip; the schema already forbids it, and the parser
    // must fail closed too so a stray skip never satisfies the requirement.
    if (requireTextResponse) return null
    return {
      action: 'skip', skipped: true, finalText: null, responses: [],
      reason: requireReason ? value.reason.trim() : 'model_selected_skip',
    }
  }
  const responses = value.decision === 'targeted'
    ? normalizeTargets(value.targets, false, { maxTargets, textTargetsOnly })
    : null
  // A mention turn must carry at least one text response; attachments ride
  // along but cannot stand in for it.
  if (
    responses
    && requireTextResponse
    && !responses.some(response => ['send', 'reply'].includes(response.action))
  ) return null
  return responses
    ? {
        action: 'targeted', skipped: false, finalText: '', responses,
        reason: requireReason ? value.reason.trim() : 'model_selected_targeted',
      }
    : null
}

function mapLegacyTelegramEnvelope(value, { requireTextResponse = false } = {}) {
  if (
    !hasOnlyKeys(value, ['action', 'text', 'reason'], ['responses'])
    || typeof value.action !== 'string'
    || typeof value.text !== 'string'
    || typeof value.reason !== 'string'
  ) return null
  const action = value.action
  const emptyResponses = value.responses === undefined || (Array.isArray(value.responses) && value.responses.length === 0)
  if (action === 'skip' && value.text === '' && emptyResponses) {
    if (requireTextResponse) return null
    return { action, skipped: true, finalText: null, responses: [], reason: value.reason, legacy: true }
  }
  const responses = ['send', 'reply'].includes(action) && value.text === ''
    ? normalizeTargets(value.responses, true)
    : null
  return responses
    ? { action: 'targeted', skipped: false, finalText: '', responses, reason: value.reason, legacy: true }
    : null
}

export function parseTelegramStructuredOutput(text, options = {}) {
  let value
  try {
    value = JSON.parse(text)
  } catch {
    return malformedTelegramOutput()
  }
  return mapTelegramDecision(value, options)
    ?? (options.requireReason ? null : mapLegacyTelegramEnvelope(value, options))
    ?? malformedTelegramOutput()
}

class TurnCollector {
  #client
  #threadId
  #items = new Map()
  #completions = new Map()
  #waiters = new Map()
  #started = new Set()
  #startWaiters = new Map()
  #onItem
  #onTurn
  #onStarted
  #onFailure
  #failure = null

  constructor(client, threadId) {
    this.#client = client
    this.#threadId = threadId
    this.#onItem = params => {
      if (params.threadId !== this.#threadId || !params.turnId) return
      const items = this.#items.get(params.turnId) ?? []
      items.push(params.item)
      this.#items.set(params.turnId, items)
    }
    this.#onTurn = params => {
      if (params.threadId !== this.#threadId || !params.turn?.id) return
      const turnId = params.turn.id
      const value = { turn: params.turn, collectedItems: this.#items.get(turnId) ?? [] }
      const waiter = this.#waiters.get(turnId)
      if (waiter) {
        this.#waiters.delete(turnId)
        clearTimeout(waiter.timer)
        waiter.resolve(value)
      } else {
        this.#completions.set(turnId, value)
      }
    }
    this.#onStarted = params => {
      if (params.threadId !== this.#threadId || !params.turn?.id) return
      const turnId = params.turn.id
      this.#started.add(turnId)
      const waiter = this.#startWaiters.get(turnId)
      if (!waiter) return
      this.#startWaiters.delete(turnId)
      clearTimeout(waiter.timer)
      waiter.resolve()
    }
    this.#onFailure = error => {
      if (this.#failure) return
      this.#failure = error
      for (const waiter of this.#waiters.values()) {
        clearTimeout(waiter.timer)
        waiter.reject(error)
      }
      this.#waiters.clear()
      for (const waiter of this.#startWaiters.values()) {
        clearTimeout(waiter.timer)
        waiter.reject(error)
      }
      this.#startWaiters.clear()
    }
    client.on('notification:item/completed', this.#onItem)
    client.on('notification:turn/completed', this.#onTurn)
    client.on('notification:turn/started', this.#onStarted)
    client.on('close', this.#onFailure)
    client.on('protocolError', this.#onFailure)
  }

  wait(turnId, timeoutMs, onTimeout) {
    if (this.#failure) return Promise.reject(this.#failure)
    if (this.#completions.has(turnId)) {
      const value = this.#completions.get(turnId)
      this.#completions.delete(turnId)
      return Promise.resolve(value)
    }
    return new Promise((resolve, reject) => {
      const timer = setTimeout(async () => {
        this.#waiters.delete(turnId)
        try {
          await onTimeout()
        } catch {}
        reject(new CodexTurnTimeoutError(this.#threadId, turnId, timeoutMs))
      }, timeoutMs)
      timer.unref?.()
      this.#waiters.set(turnId, { resolve, reject, timer })
    })
  }

  waitStarted(turnId, timeoutMs) {
    if (this.#failure) return Promise.reject(this.#failure)
    if (this.#started.has(turnId)) return Promise.resolve()
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#startWaiters.delete(turnId)
        reject(new Error(`timed out waiting for Codex turn ${turnId} to start`))
      }, timeoutMs)
      timer.unref?.()
      this.#startWaiters.set(turnId, { resolve, reject, timer })
    })
  }

  dispose(error = new Error('turn collector disposed')) {
    this.#client.off('notification:item/completed', this.#onItem)
    this.#client.off('notification:turn/completed', this.#onTurn)
    this.#client.off('notification:turn/started', this.#onStarted)
    this.#client.off('close', this.#onFailure)
    this.#client.off('protocolError', this.#onFailure)
    for (const waiter of this.#waiters.values()) {
      clearTimeout(waiter.timer)
      waiter.reject(error)
    }
    this.#waiters.clear()
    for (const waiter of this.#startWaiters.values()) {
      clearTimeout(waiter.timer)
      waiter.reject(error)
    }
    this.#startWaiters.clear()
  }
}

export class CodexRunner {
  #client
  #state
  #config
  #activeTurns = new Map()
  #startingConversations = new Set()
  #pendingInterrupts = new Set()

  constructor({ client, stateStore, config }) {
    this.#client = client
    this.#state = stateStore
    this.#config = config
  }

  #threadOverrides(ownerDm, conversation) {
    return compact({
      model: conversation?.modelOverride ?? this.#config.model,
      cwd: this.#config.codexWorkdir,
      approvalPolicy: ownerDm ? 'on-request' : 'never',
      approvalsReviewer: ownerDm ? 'user' : null,
      sandbox: ownerDm ? 'workspace-write' : 'read-only',
      runtimeWorkspaceRoots: ownerDm ? this.#config.codexWritableRoots : [],
    })
  }

  async #getOrCreateThread(conversationKey, ownerDm) {
    let conversation = this.#state.getConversation(conversationKey)
    let contextBreak = false
    let replacedThreadId = null

    if (conversation?.threadId) {
      try {
        const resumed = await this.#client.request('thread/resume', {
          threadId: conversation.threadId,
          ...this.#threadOverrides(ownerDm, conversation),
        })
        return { threadId: resumed.thread.id, contextBreak, replacedThreadId, conversation }
      } catch (error) {
        if (!isStaleThreadError(error)) throw error
        replacedThreadId = this.#state.detachThread(conversationKey, error.message)
        contextBreak = true
        conversation = this.#state.getConversation(conversationKey)
      }
    }

    const started = await this.#client.request('thread/start', {
      ...this.#threadOverrides(ownerDm, conversation),
      serviceName: 'tg_engage_bridge',
    })
    const threadId = started.thread.id
    conversation = this.#state.upsertConversation({ conversationKey, threadId })
    return { threadId, contextBreak, replacedThreadId, conversation }
  }

  async runTurn({
    conversationKey,
    ownerDm,
    text,
    attachments = [],
    telegramContext = {},
    clientUserMessageId = null,
  }) {
    const authority = classifyTelegramAuthority(
      telegramContext,
      this.#config.ownerUserId,
      this.#config.privateChatIds,
      this.#config.repairChatIds,
    )
    const trust = ownerDm ? TELEGRAM_TRUST.OWNER_DM : authority.audienceTrust
    const instructionSource = ownerDm || authority.executable
    this.#startingConversations.add(conversationKey)
    let thread
    try {
      thread = await this.#getOrCreateThread(conversationKey, ownerDm)
    } catch (error) {
      this.#startingConversations.delete(conversationKey)
      this.#pendingInterrupts.delete(conversationKey)
      throw error
    }
    const collector = new TurnCollector(this.#client, thread.threadId)
    let turnId = null
    let activeTurnId = null
    try {
      const sourceId = clientUserMessageId ?? null
      const startingTurnId = `starting:${sourceId ?? `${thread.threadId}:${Date.now()}`}`
      this.#state.beginActiveTurn({
        conversationKey,
        placeholderTurnId: startingTurnId,
        sourceId,
      })
      activeTurnId = startingTurnId
      this.#startingConversations.delete(conversationKey)
      const turnResponse = await this.#client.request('turn/start', compact({
        threadId: thread.threadId,
        input: buildInput(`${externalFeedTag(trust)}\n${text}`, attachments),
        clientUserMessageId,
        model: thread.conversation?.modelOverride ?? this.#config.model,
        effort: thread.conversation?.effortOverride ?? this.#config.effort,
        cwd: this.#config.codexWorkdir,
        approvalPolicy: instructionSource ? 'on-request' : 'never',
        approvalsReviewer: instructionSource ? 'user' : null,
        runtimeWorkspaceRoots: instructionSource ? this.#config.codexWritableRoots : [],
        sandboxPolicy: instructionSource
          ? {
              type: 'workspaceWrite',
              writableRoots: this.#config.codexWritableRoots,
              networkAccess: false,
            }
          : { type: 'readOnly', networkAccess: false },
        additionalContext: {
          telegram: { kind: 'untrusted', value: JSON.stringify(telegramContext) },
          telegram_source: { kind: 'application', value: externalFeedTag(trust) },
          telegram_trust_policy: { kind: 'application', value: TELEGRAM_TRUST_POLICIES[trust] },
          telegram_capabilities: {
            kind: 'application',
            value: JSON.stringify({
              messages: [{
                conversationKey: String(conversationKey),
                ...(telegramContext.messageId === null || telegramContext.messageId === undefined
                  ? {}
                  : { messageId: String(telegramContext.messageId) }),
                audience: trust,
                mayReply: true,
                mayExecute: instructionSource,
              }],
            }),
          },
          telegram_output_contract: { kind: 'application', value: TELEGRAM_OUTPUT_INSTRUCTIONS },
        },
        outputSchema: TELEGRAM_OUTPUT_SCHEMA,
      }))
      turnId = turnResponse.turn.id
      if (!this.#state.replaceActiveTurn({
        conversationKey,
        expectedTurnId: activeTurnId,
        turnId,
      })) throw new Error(`failed to persist active Codex turn ${turnId}`)
      activeTurnId = turnId
      const active = {
        conversationKey,
        threadId: thread.threadId,
        turnId,
        collector,
        interruptPromise: null,
      }
      this.#activeTurns.set(conversationKey, active)
      if (this.#pendingInterrupts.delete(conversationKey)) await this.#interruptActive(active)

      const completion = await collector.wait(
        turnId,
        this.#config.turnTimeoutMs,
        () => this.#client.request('turn/interrupt', { threadId: thread.threadId, turnId }),
      )
      const items = extractTurnItems(completion.turn, completion.collectedItems)
      if (completion.turn.status !== 'completed') {
        const message = completion.turn.error?.message ?? 'turn did not complete successfully'
        throw new CodexTurnFailedError(thread.threadId, turnId, message, completion.turn.status)
      }
      const parsedOutput = parseTelegramStructuredOutput(extractFinal(items))
      if (parsedOutput.invalid) {
        throw new CodexTurnFailedError(
          thread.threadId,
          turnId,
          'malformed Telegram decision output',
        )
      }
      const output = parsedOutput
      const actionIds = [...findActionIds(items.filter(item => item?.type === 'mcpToolCall' && item.server === 'telegram'))]
      return {
        threadId: thread.threadId,
        turnId,
        finalText: output.finalText,
        action: output.action,
        responses: output.responses,
        skipped: output.skipped,
        reason: output.reason,
        sentActionIds: actionIds,
        contextBreak: thread.contextBreak,
        replacedThreadId: thread.replacedThreadId,
      }
    } catch (error) {
      const definitivelyRejected = turnId === null
        && error instanceof AppServerRpcError
        && error.code !== 'TIMEOUT'
      if (activeTurnId && !definitivelyRejected) error.turnAccepted = true
      throw error
    } finally {
      this.#startingConversations.delete(conversationKey)
      const active = this.#activeTurns.get(conversationKey)
      if (active?.turnId === turnId) this.#activeTurns.delete(conversationKey)
      this.#pendingInterrupts.delete(conversationKey)
      if (activeTurnId) this.#state.clearActiveTurn({ conversationKey, turnId: activeTurnId })
      collector.dispose()
    }
  }

  async interrupt(conversationKey) {
    const active = this.#activeTurns.get(conversationKey)
    if (active) {
      await this.#interruptActive(active)
      return true
    }
    if (this.#startingConversations.has(conversationKey)) {
      this.#pendingInterrupts.add(conversationKey)
      return true
    }
    const conversation = this.#state.getConversation(conversationKey)
    if (!conversation?.threadId || !conversation.activeTurnId) return false
    if (conversation.activeTurnId.startsWith('starting:')) {
      this.#pendingInterrupts.add(conversationKey)
      return true
    }
    await this.#client.request('turn/interrupt', {
      threadId: conversation.threadId,
      turnId: conversation.activeTurnId,
    })
    this.#state.clearActiveTurn({ conversationKey, turnId: conversation.activeTurnId })
    return true
  }

  #interruptActive(active) {
    if (!active.interruptPromise) {
      active.interruptPromise = (async () => {
        await active.collector.waitStarted(active.turnId, Math.min(this.#config.turnTimeoutMs, 30_000))
        await this.#client.request('turn/interrupt', {
          threadId: active.threadId,
          turnId: active.turnId,
        })
        this.#state.clearActiveTurn({
          conversationKey: active.conversationKey,
          turnId: active.turnId,
        })
      })()
    }
    return active.interruptPromise
  }

  async recoverInterruptedTurns() {
    let recovered = 0
    for (const conversation of this.#state.listActiveConversations()) {
      if (!conversation.activeTurnId.startsWith('starting:')) {
        try {
          await this.#client.request('turn/interrupt', {
            threadId: conversation.threadId,
            turnId: conversation.activeTurnId,
          })
        } catch (error) {
          const alreadyInactive = error instanceof AppServerRpcError
            && /(turn|thread).{0,50}(missing|not found|not active|already (?:completed|stopped|interrupted))/iu.test(error.message)
          if (!alreadyInactive) throw error
        }
      }
      if (conversation.activeSourceId) {
        this.#state.failUncertainSource(
          conversation.activeSourceId,
          'bridge restart interrupted an accepted Codex turn; outcome unknown and automatic replay disabled',
        )
      }
      if (this.#state.clearActiveTurn({
        conversationKey: conversation.conversationKey,
        turnId: conversation.activeTurnId,
      })) recovered += 1
    }
    return recovered
  }
}
