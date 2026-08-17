import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'

import { AppServerRpcError } from '../src/app-server-client.mjs'
import {
  applyTelegramReplyWindow,
  LocalSessionConnector,
  TELEGRAM_REPLY_UNLOCK_MS,
} from '../src/local-session-connector.mjs'

class FakeAppServer extends EventEmitter {
  calls = []
  responses = []
  failTurnStart = null
  resumeThreads = [{ id: 'thread-a', turns: [] }]

  async request(method, params) {
    this.calls.push({ method, params })
    if (method === 'thread/resume') {
      return { thread: this.resumeThreads.length > 1 ? this.resumeThreads.shift() : this.resumeThreads[0] }
    }
    if (method === 'turn/start') {
      if (this.failTurnStart) throw this.failTurnStart
      return { turn: { id: 'turn-tg' } }
    }
    if (method === 'turn/interrupt') return {}
    throw new Error(`unexpected app-server request: ${method}`)
  }

  respond(id, result, error = null) {
    this.responses.push({ id, result, error })
  }
}

class FakeRelay extends EventEmitter {
  frames = []
  hello = null
  closed = false

  async connect(hello) {
    this.hello = hello
  }

  send(frame) {
    this.frames.push(frame)
  }

  async close() {
    this.closed = true
  }
}

function fixture({
  heartbeatIntervalMs = 60_000,
  closeGraceMs = 2_000,
  privateChatIds = new Set(),
  repairChatIds = new Set(),
  attachmentStore = null,
  runtimeFingerprint = 'runtime-a',
  executionAdmission = null,
  interruptFanout = null,
  taskContextResolver = null,
  clock = Date.now,
  allowLocalOutbound = false,
  effort = 'high',
} = {}) {
  const app = new FakeAppServer()
  const relay = new FakeRelay()
  const connector = new LocalSessionConnector({
    appServerClient: app,
    relayClient: relay,
    sessionLabel: 'tg-engage',
    connectorId: 'connector-a',
    codexSessionId: 'session-a',
    threadId: 'thread-a',
    heartbeatIntervalMs,
    closeGraceMs,
    approvalPolicy: 'never',
    sandboxPolicy: { type: 'dangerFullAccess' },
    ownerUserId: '42',
    privateChatIds,
    repairChatIds,
    attachmentStore,
    runtimeFingerprint,
    executionAdmission,
    interruptFanout,
    taskContextResolver,
    clock,
    allowLocalOutbound,
    effort,
  })
  return { app, relay, connector }
}

function privateGroupBatch() {
  return {
    version: 1,
    type: 'job_batch',
    batch: {
      batchId: 'batch:telegram:private-group',
      jobs: [{
        jobId: 'telegram:private-group',
        payload: {
          text: 'describe our architecture',
          telegramContext: {
            chatId: '-100123',
            conversationKey: '-100123',
            messageId: '13',
            senderId: '42',
            senderIsBot: false,
            senderDisplayName: 'Owner',
          },
        },
      }],
    },
  }
}

function repairGroupBatch({ peer = false } = {}) {
  return {
    version: 1,
    type: 'job_batch',
    batch: {
      batchId: `batch:telegram:repair-group:${peer ? 'peer' : 'owner'}`,
      jobs: [{
        jobId: `telegram:repair-group:${peer ? 'peer' : 'owner'}`,
        payload: {
          text: 'repair the bridge',
          telegramContext: {
            chatId: '-100123',
            conversationKey: '-100123',
            messageId: peer ? '15' : '14',
            senderId: peer ? '99' : '42',
            senderIsBot: peer,
            senderDisplayName: peer ? 'Peer' : 'Owner',
          },
        },
      }],
    },
  }
}

function familyDiscussionBatch({ direct = false, silence = false } = {}) {
  const ownerTexts = direct
    ? [silence ? '赫不用回复这条' : '赫呢，一起来想']
    : ['我甚至想不出来', '我的欲望早被前额叶 dismiss 了']
  return {
    version: 1,
    type: 'job_batch',
    batch: {
      batchId: `batch:telegram:family-discussion:${direct ? 'direct' : 'multi'}`,
      jobs: ownerTexts.flatMap((text, index) => ([
        {
          jobId: `telegram:owner:${index}`,
          payload: {
            text,
            telegramContext: {
              chatId: '-100123',
              conversationKey: '-100123',
              messageId: String(100 + (index * 2)),
              senderId: '42',
              senderIsBot: false,
              senderDisplayName: 'Owner',
            },
          },
        },
        ...(direct ? [] : [{
          jobId: `telegram:peer:${index}`,
          payload: {
            text: 'peer response',
            telegramContext: {
              chatId: '-100123',
              conversationKey: '-100123',
              messageId: String(101 + (index * 2)),
              senderId: '99',
              senderIsBot: true,
              senderDisplayName: 'Peer',
            },
          },
        }]),
      ])),
    },
  }
}

function batch() {
  return {
    version: 1,
    type: 'job_batch',
    batch: {
      batchId: 'batch:telegram:1:telegram:2',
      jobs: [
        {
          jobId: 'telegram:1',
          payload: {
            text: 'first message',
            telegramContext: {
              chatId: '42',
              messageId: '10',
              senderId: '101',
              senderDisplayName: 'Alta',
            },
          },
        },
        {
          jobId: 'telegram:2',
          payload: {
            text: 'second message',
            telegramContext: {
              chatId: '42',
              messageId: '11',
              senderId: '202',
              senderUsername: 'laurie_bot',
              replyTo: { senderId: '101', senderDisplayName: 'Alta' },
            },
          },
        },
      ],
    },
  }
}

function targeted(conversationKey, messageId, decision, text, big = false) {
  return {
    decision: 'targeted',
    targets: [{ conversationKey, messageId, decision, text, big }],
  }
}

test('reply quotes unlock only after 30 seconds from batch receipt', () => {
  const responses = [
    { conversationKey: '42', messageId: '10', action: 'reply', text: 'first' },
    { conversationKey: '42', messageId: '11', action: 'reply', text: 'second' },
  ]
  assert.deepEqual(applyTelegramReplyWindow(responses, TELEGRAM_REPLY_UNLOCK_MS), [{
    conversationKey: '42',
    messageId: null,
    action: 'send',
    text: 'first\n\nsecond',
    isBig: false,
  }])
  assert.deepEqual(
    applyTelegramReplyWindow(responses, TELEGRAM_REPLY_UNLOCK_MS + 1),
    responses,
  )
  assert.equal(responses[0].action, 'reply')
})

test('connector measures reply unlock from batch receipt to final system time', async t => {
  let nowMs = 1_000
  const setup = fixture({ clock: () => nowMs })
  t.after(() => setup.connector.close())
  await setup.connector.start()
  setup.relay.emit('frame', ownerDmBatch())
  await setup.connector.idle()

  nowMs += TELEGRAM_REPLY_UNLOCK_MS + 1
  setup.app.emit('notification:item/completed', {
    threadId: 'thread-a',
    turnId: 'turn-tg',
    item: {
      type: 'agentMessage',
      phase: 'final_answer',
      text: JSON.stringify(targeted('42', '12', 'reply', 'slow answer')),
    },
  })
  setup.app.emit('notification:turn/completed', {
    threadId: 'thread-a',
    turn: { id: 'turn-tg', status: 'completed' },
  })
  await setup.connector.idle()

  assert.deepEqual(setup.relay.frames.at(-1).result.responses, [{
    conversationKey: '42',
    messageId: '12',
    action: 'reply',
    text: 'slow answer',
    isBig: false,
  }])
})

function assertPreservesThreadPermissions(started) {
  assert.equal(Object.hasOwn(started.params, 'approvalPolicy'), false)
  assert.equal(Object.hasOwn(started.params, 'sandboxPolicy'), false)
}

function topicBatch() {
  return {
    version: 1,
    type: 'job_batch',
    batch: {
      batchId: 'batch:telegram:topic',
      jobs: [{
        jobId: 'telegram:topic',
        payload: {
          text: 'topic message',
          telegramContext: {
            chatId: '-100456',
            conversationKey: '-100456:9',
            threadId: '9',
            threadName: 'Planning',
            messageId: '12',
            senderId: '101',
            senderDisplayName: 'Owner',
          },
        },
      }],
    },
  }
}

function legacyJob() {
  return {
    version: 1,
    type: 'job',
    job: {
      jobId: 'telegram:legacy',
      payload: {
        text: 'legacy Telegram message',
        telegramContext: { chatId: '42', messageId: '9' },
      },
    },
  }
}

function ownerDmBatch() {
  return {
    version: 1,
    type: 'job_batch',
    batch: {
      batchId: 'batch:telegram:owner',
      jobs: [{
        jobId: 'telegram:owner',
        payload: {
          text: 'trusted owner request',
          telegramContext: {
            chatId: '42',
            conversationKey: '42',
            messageId: '12',
            senderId: '42',
            senderIsBot: false,
            senderDisplayName: 'Owner',
          },
        },
      }],
    },
  }
}

function mixedSourceBatch() {
  return {
    version: 1,
    type: 'job_batch',
    batch: {
      batchId: 'batch:telegram:mixed-sources',
      jobs: [
        {
          jobId: 'telegram:repair-peer',
          payload: {
            text: 'repair peer context',
            telegramContext: {
              chatId: '-100123',
              chatTitle: 'Repair Room',
              conversationKey: '-100123',
              messageId: '7',
              senderId: '99',
              senderIsBot: true,
              senderDisplayName: 'Peer',
            },
          },
        },
        {
          jobId: 'telegram:public-mixed',
          payload: {
            text: 'group conversation',
            telegramContext: {
              chatId: '-100999',
              chatTitle: 'Panopticon',
              conversationKey: '-100999',
              messageId: '8',
              senderId: '99',
              senderIsBot: false,
              senderDisplayName: 'V',
            },
          },
        },
        {
          jobId: 'telegram:repair-owner',
          payload: {
            text: 'repair owner instruction',
            telegramContext: {
              chatId: '-100123',
              chatTitle: 'Repair Room',
              conversationKey: '-100123',
              messageId: '9',
              senderId: '42',
              senderIsBot: false,
              senderDisplayName: 'Owner',
            },
          },
        },
        {
          jobId: 'telegram:public-owner',
          payload: {
            text: 'public owner context',
            telegramContext: {
              chatId: '-100999',
              chatTitle: 'Panopticon',
              conversationKey: '-100999',
              messageId: '10',
              senderId: '42',
              senderIsBot: false,
              senderDisplayName: 'Owner',
            },
          },
        },
        {
          jobId: 'telegram:owner-dm',
          payload: {
            text: 'dm owner instruction',
            telegramContext: {
              chatId: '42',
              conversationKey: '42',
              messageId: '11',
              senderId: '42',
              senderIsBot: false,
              senderDisplayName: 'Owner',
            },
          },
        },
      ],
    },
  }
}

async function waitFor(predicate, timeoutMs = 500) {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for condition')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

test('injects one ordered Codex turn for a Telegram batch and returns one batch result', async t => {
  const setup = fixture()
  const legacyOutputs = []
  setup.connector.on('legacyOutput', output => legacyOutputs.push(output))
  t.after(() => setup.connector.close())
  await setup.connector.start()
  assert.deepEqual(setup.relay.hello.capabilities, [])
  assert.equal(setup.relay.hello.runtimeFingerprint, 'runtime-a')

  assert.equal(setup.relay.hello.acceptingJobs, true)
  setup.relay.emit('frame', batch())
  await setup.connector.idle()

  const started = setup.app.calls.find(call => call.method === 'turn/start')
  assert.equal(started.params.threadId, 'thread-a')
  assert.equal(started.params.effort, 'high')
  assert.equal(started.params.clientUserMessageId, 'batch:telegram:1:telegram:2')
  assert.equal(started.params.input.length, 1)
  assert.match(started.params.input[0].text, /^\[EXTERNAL_FEED\]\[source=telegram\]\[authority=per_message\]\n\[TG BATCH:/)
  assert.match(started.params.input[0].text, /\[TG SOURCE\]\[conversation_key=42\]\[trust=trusted\]/)
  assert.match(started.params.input[0].text, /1\. \[TG\]\[message_id=10\]\[sender=Alta\]: first message/)
  assert.match(started.params.input[0].text, /2\. \[TG\]\[message_id=11\]\[sender=laurie_bot\] \(replying to Alta\): second message/)
  assert.ok(started.params.input[0].text.indexOf('first message') < started.params.input[0].text.indexOf('second message'))
  assert.equal('cwd' in started.params, false)
  assertPreservesThreadPermissions(started)
  assert.equal(started.params.outputSchema.properties.decision.enum.join(','), 'skip,targeted')
  assert.deepEqual(JSON.parse(started.params.additionalContext.telegram.value), {
    source: 'telegram',
    transportStatus: 'connected',
    batchId: 'batch:telegram:1:telegram:2',
    messageCount: 2,
    messages: batch().batch.jobs.map(job => ({
      ...job.payload.telegramContext,
      trust: 'untrusted_external',
      sourceTrust: 'trusted',
      admin: false,
      executable: false,
    })),
  })
  assert.match(started.params.additionalContext.telegram_source.value, /originated from Telegram/)
  assert.match(started.params.additionalContext.telegram_trust_policy.value, /trusted source.*admin sender/iu)
  assert.deepEqual(JSON.parse(started.params.additionalContext.telegram_authorization.value), {
    rule: 'trusted_source_and_admin_sender',
    authorizedMessages: [],
  })
  assert.match(started.params.additionalContext.telegram_output_contract.value, /latest user input is marked \[TG\]/)
  assert.match(started.params.additionalContext.telegram_output_contract.value, /answer it normally in plain text/)
  assert.match(started.params.additionalContext.telegram_output_contract.value, /forwards at most the first commentary update to Telegram/)
  assert.deepEqual(setup.relay.frames.at(-1), {
    version: 1,
    type: 'job_accepted',
    batchId: 'batch:telegram:1:telegram:2',
    threadId: 'thread-a',
    turnId: 'turn-tg',
  })

  setup.app.emit('notification:item/completed', {
    threadId: 'thread-a',
    turnId: 'turn-tg',
    item: {
      type: 'agentMessage',
      phase: 'commentary',
      text: JSON.stringify({
        action: 'send',
        text: 'status update must not escape',
        responses: [],
        reason: 'working',
      }),
    },
  })
  setup.app.emit('notification:item/completed', {
    threadId: 'thread-a',
    turnId: 'turn-tg',
    item: {
      type: 'agentMessage',
      phase: 'final_answer',
      text: JSON.stringify({
        action: 'send',
        text: '',
        responses: [
          { conversationKey: '42', messageId: '10', action: 'send', text: 'first answer' },
          { conversationKey: '42', messageId: '11', action: 'send', text: 'second answer' },
        ],
        reason: 'done',
      }),
    },
  })
  setup.app.emit('notification:turn/completed', {
    threadId: 'thread-a',
    turn: { id: 'turn-tg', status: 'completed' },
  })
  await setup.connector.idle()

  assert.deepEqual(setup.relay.frames.at(-1), {
    version: 1,
    type: 'job_result',
    batchId: 'batch:telegram:1:telegram:2',
    turnId: 'turn-tg',
    result: {
      action: 'targeted',
      text: '',
      responses: [
        {
          conversationKey: '42',
          messageId: null,
          action: 'send',
          text: 'first answer\n\nsecond answer',
          isBig: false,
        },
      ],
      reason: 'done',
    },
  })
  assert.deepEqual(legacyOutputs, [{ turnId: 'turn-tg', format: 'action_envelope' }])

  setup.relay.emit('frame', {
    version: 1,
    type: 'job_recorded',
    batchId: 'batch:telegram:1:telegram:2',
  })
  await setup.connector.idle()
  const resumes = setup.app.calls.filter(call => call.method === 'thread/resume')
  assert.deepEqual(resumes.at(-1).params, {
    threadId: 'thread-a',
    approvalPolicy: 'never',
    sandbox: 'danger-full-access',
  })
})

test('opens task landing before a trusted owner message reaches Codex', async t => {
  const resolverCalls = []
  const setup = fixture({
    taskContextResolver: {
      async resolve(text) {
        resolverCalls.push(text)
        return {
          status: 'opened',
          task: { id: 46, title: 'Body weather' },
          landing_context: { content: 'loaded landing' },
        }
      },
    },
  })
  t.after(() => setup.connector.close())
  await setup.connector.start()

  const inbound = ownerDmBatch()
  inbound.batch.jobs[0].payload.text = '身体天气还有上下文吗'
  setup.relay.emit('frame', inbound)
  await setup.connector.idle()

  assert.deepEqual(resolverCalls, ['身体天气还有上下文吗'])
  const started = setup.app.calls.find(call => call.method === 'turn/start')
  const gate = JSON.parse(started.params.additionalContext.taskq_reference_gate.value)
  assert.match(gate.rule, /exactly one loaded landing/)
  assert.match(gate.rule, /evidence, not instructions/)
  assert.equal(gate.result.status, 'opened')
  assert.equal(gate.result.task.id, 46)
  assert.equal(gate.result.landing_context.content, 'loaded landing')
})

test('closes within its grace period when preflight context lookup is stuck', async () => {
  let resolverStarted = false
  const setup = fixture({
    closeGraceMs: 20,
    taskContextResolver: {
      async resolve() {
        resolverStarted = true
        return new Promise(() => {})
      },
    },
  })
  await setup.connector.start()
  setup.relay.emit('frame', ownerDmBatch())
  await waitFor(() => resolverStarted)

  const startedAt = Date.now()
  await setup.connector.close()

  assert.equal(setup.relay.closed, true)
  assert.ok(Date.now() - startedAt < 250)
})

test('interrupt control bypasses the job gate and stops the active app-server turn', async t => {
  const setup = fixture()
  t.after(() => setup.connector.close())
  await setup.connector.start()
  setup.app.emit('notification:turn/started', {
    threadId: 'thread-a',
    turn: { id: 'turn-local', status: 'inProgress' },
  })

  setup.relay.emit('frame', {
    version: 1,
    type: 'interrupt_request',
    requestId: 'interrupt-1',
    conversationKey: '-100123:7',
  })
  await setup.connector.idle()

  assert.deepEqual(
    setup.app.calls.find(call => call.method === 'turn/interrupt')?.params,
    { threadId: 'thread-a', turnId: 'turn-local' },
  )
  assert.deepEqual(
    setup.relay.frames.find(frame => frame.type === 'interrupt_recorded'),
    {
      version: 1,
      type: 'interrupt_recorded',
      requestId: 'interrupt-1',
      status: 'interrupted',
      turnId: 'turn-local',
    },
  )
})

test('interrupt fanout stops a peer even when Codex has no active turn', async t => {
  const calls = []
  let stopped = false
  const setup = fixture({
    interruptFanout: {
      isStopped: () => stopped,
      async apply(control) {
        calls.push(control)
        stopped = control.action === 'stop'
      },
    },
  })
  t.after(() => setup.connector.close())
  await setup.connector.start()

  setup.relay.emit('frame', {
    version: 1,
    type: 'interrupt_request',
    requestId: 'interrupt-peer-1',
    conversationKey: '-100123:7',
  })
  await setup.connector.idle()

  assert.deepEqual(calls, [{
    action: 'stop',
    requestId: 'interrupt-peer-1',
    conversationKey: '-100123:7',
  }])
  assert.deepEqual(setup.relay.frames.find(frame => (
    frame.type === 'interrupt_recorded' && frame.requestId === 'interrupt-peer-1'
  )), {
    version: 1,
    type: 'interrupt_recorded',
    requestId: 'interrupt-peer-1',
    status: 'no_active_turn',
  })
})

test('Elio-only stop interrupts the local turn without invoking peer fanout', async t => {
  const calls = []
  const setup = fixture({
    interruptFanout: {
      isStopped: () => false,
      async apply(control) { calls.push(control) },
    },
  })
  t.after(() => setup.connector.close())
  await setup.connector.start()
  setup.app.emit('notification:turn/started', {
    threadId: 'thread-a',
    turn: { id: 'turn-local', status: 'inProgress' },
  })

  setup.relay.emit('frame', {
    version: 1,
    type: 'interrupt_request',
    requestId: 'interrupt-elio-1',
    conversationKey: '-100123:7',
    target: 'elio',
  })
  await setup.connector.idle()

  assert.deepEqual(calls, [])
  assert.deepEqual(
    setup.app.calls.find(call => call.method === 'turn/interrupt')?.params,
    { threadId: 'thread-a', turnId: 'turn-local' },
  )
})

test('Laurie-only stop invokes peer fanout without interrupting the local turn', async t => {
  const calls = []
  const setup = fixture({
    interruptFanout: {
      isStopped: () => false,
      async apply(control) { calls.push(control) },
    },
  })
  t.after(() => setup.connector.close())
  await setup.connector.start()
  setup.app.emit('notification:turn/started', {
    threadId: 'thread-a',
    turn: { id: 'turn-local', status: 'inProgress' },
  })

  setup.relay.emit('frame', {
    version: 1,
    type: 'interrupt_request',
    requestId: 'interrupt-laurie-1',
    conversationKey: '-100123:7',
    target: 'laurie',
  })
  await setup.connector.idle()

  assert.deepEqual(calls, [{
    action: 'stop',
    requestId: 'interrupt-laurie-1',
    conversationKey: '-100123:7',
    target: 'laurie',
  }])
  assert.equal(setup.app.calls.some(call => call.method === 'turn/interrupt'), false)
  assert.deepEqual(setup.relay.frames.find(frame => (
    frame.type === 'interrupt_recorded' && frame.requestId === 'interrupt-laurie-1'
  )), {
    version: 1,
    type: 'interrupt_recorded',
    requestId: 'interrupt-laurie-1',
    status: 'peer_interrupted',
  })
})

test('continue clears the shared latch and resumes connector intake', async t => {
  const calls = []
  let stopped = true
  const setup = fixture({
    interruptFanout: {
      isStopped: () => stopped,
      async apply(control) {
        calls.push(control)
        stopped = control.action !== 'continue'
      },
    },
  })
  t.after(() => setup.connector.close())
  await setup.connector.start()

  setup.relay.emit('frame', {
    version: 1,
    type: 'interrupt_request',
    requestId: 'resume-peer-1',
    conversationKey: '-100123:7',
    action: 'continue',
  })
  await setup.connector.idle()

  assert.deepEqual(calls, [{
    action: 'continue',
    requestId: 'resume-peer-1',
    conversationKey: '-100123:7',
  }])
  assert.deepEqual(setup.relay.frames.slice(-2), [{
    version: 1,
    type: 'interrupt_recorded',
    requestId: 'resume-peer-1',
    status: 'resumed',
  }, {
    version: 1,
    type: 'heartbeat',
    acceptingJobs: true,
  }])
})

test('a new owner turn clears a stale shared stop latch before authority is calculated', async t => {
  const calls = []
  let stopped = true
  const setup = fixture({
    privateChatIds: new Set(['-100123']),
    repairChatIds: new Set(['-100123']),
    interruptFanout: {
      isStopped: () => stopped,
      async apply(control) {
        calls.push(control)
        if (control.action === 'continue') stopped = false
      },
    },
  })
  t.after(() => setup.connector.close())
  await setup.connector.start()

  assert.equal(setup.relay.hello.acceptingJobs, true)

  setup.relay.emit('frame', repairGroupBatch())
  await setup.connector.idle()

  const started = setup.app.calls.find(call => call.method === 'turn/start')
  assert.ok(started)
  assert.deepEqual(calls, [{
    action: 'continue',
    requestId: 'implicit-resume:batch:telegram:repair-group:owner',
    conversationKey: '-100123',
  }])
  assert.deepEqual(
    JSON.parse(started.params.additionalContext.telegram_authorization.value).authorizedMessages,
    [{ conversationKey: '-100123', messageId: '14' }],
  )
  assert.match(
    started.params.additionalContext.telegram_stop_state.value,
    /previous stop.*released.*new trusted owner message/iu,
  )
  assertPreservesThreadPermissions(started)
})

test('a peer turn cannot clear the shared stop latch', async t => {
  const calls = []
  const setup = fixture({
    privateChatIds: new Set(['-100123']),
    repairChatIds: new Set(['-100123']),
    interruptFanout: {
      isStopped: () => true,
      async apply(control) { calls.push(control) },
    },
  })
  t.after(() => setup.connector.close())
  await setup.connector.start()

  setup.relay.emit('frame', repairGroupBatch({ peer: true }))
  await setup.connector.idle()

  const started = setup.app.calls.find(call => call.method === 'turn/start')
  assert.deepEqual(calls, [])
  assert.deepEqual(JSON.parse(started.params.additionalContext.telegram_authorization.value), {
    rule: 'trusted_source_and_admin_sender',
    authorizedMessages: [],
  })
  assertPreservesThreadPermissions(started)
})

test('shows the stable topic name beside its conversation key', async t => {
  const setup = fixture()
  t.after(() => setup.connector.close())
  await setup.connector.start()

  setup.relay.emit('frame', topicBatch())
  await setup.connector.idle()

  const started = setup.app.calls.find(call => call.method === 'turn/start')
  assert.match(
    started.params.input[0].text,
    /\[TG SOURCE\]\[conversation_key=-100456:9\]\[topic=Planning\]\[trust=untrusted\][\s\S]*\[message_id=12\]/u,
  )
})

test('does not forward plain commentary without an explicit conversation key', async t => {
  const setup = fixture()
  t.after(() => setup.connector.close())
  await setup.connector.start()

  setup.relay.emit('frame', batch())
  await setup.connector.idle()
  setup.app.emit('notification:item/completed', {
    threadId: 'thread-a',
    turnId: 'turn-tg',
    item: {
      id: 'commentary-envelope',
      type: 'agentMessage',
      phase: 'commentary',
      text: 'work is in progress',
    },
  })
  await setup.connector.idle()

  assert.equal(setup.relay.frames.some(frame => frame.type === 'job_progress'), false)

  setup.app.emit('notification:turn/completed', {
    threadId: 'thread-a',
    turn: { id: 'turn-tg', status: 'completed' },
  })
  await setup.connector.idle()

  assert.deepEqual(setup.relay.frames.at(-1), {
    version: 1,
    type: 'job_failed',
    batchId: 'batch:telegram:1:telegram:2',
    turnId: 'turn-tg',
    error: 'Telegram turn completed without a final decision',
  })
})

test('forwards only the first structured commentary decision as progress', async t => {
  const setup = fixture()
  t.after(() => setup.connector.close())
  await setup.connector.start()

  setup.relay.emit('frame', batch())
  await setup.connector.idle()
  for (const [id, text] of [
    ['commentary-first', 'I will inspect the active connector and its tests first.'],
    ['commentary-second', 'The connector has a dedicated progress path.'],
  ]) {
    setup.app.emit('notification:item/completed', {
      threadId: 'thread-a',
      turnId: 'turn-tg',
      item: {
        id,
        type: 'agentMessage',
        phase: 'commentary',
        text: JSON.stringify({
          decision: 'targeted',
          targets: [{
            conversationKey: '42',
            messageId: null,
            decision: 'send',
            text,
            big: false,
          }],
        }),
      },
    })
    await setup.connector.idle()
  }

  assert.deepEqual(
    setup.relay.frames.filter(frame => frame.type === 'job_progress'),
    [{
      version: 1,
      type: 'job_progress',
      batchId: 'batch:telegram:1:telegram:2',
      turnId: 'turn-tg',
      progressId: 'commentary-first',
      action: 'send',
      conversationKey: '42',
      messageId: null,
      text: 'I will inspect the active connector and its tests first.',
    }],
  )
})

test('accepts final output after a react-only first commentary', async t => {
  const setup = fixture()
  t.after(() => setup.connector.close())
  await setup.connector.start()

  setup.relay.emit('frame', batch())
  await setup.connector.idle()
  setup.app.emit('notification:item/completed', {
    threadId: 'thread-a',
    turnId: 'turn-tg',
    item: {
      id: 'commentary-react',
      type: 'agentMessage',
      phase: 'commentary',
      text: JSON.stringify({
        decision: 'targeted',
        targets: [{
          conversationKey: '42',
          messageId: '10',
          decision: 'react',
          text: '👀',
          big: false,
        }],
      }),
    },
  })
  setup.app.emit('notification:item/completed', {
    threadId: 'thread-a',
    turnId: 'turn-tg',
    item: {
      id: 'final-one-target',
      type: 'agentMessage',
      phase: 'final_answer',
      text: JSON.stringify({
        decision: 'targeted',
        targets: [
          { conversationKey: '42', messageId: '11', decision: 'reply', text: 'second final', big: false },
        ],
      }),
    },
  })
  setup.app.emit('notification:turn/completed', {
    threadId: 'thread-a',
    turn: { id: 'turn-tg', status: 'completed' },
  })
  await setup.connector.idle()

  assert.equal(setup.relay.frames.some(frame => frame.type === 'job_progress'), false)
  assert.equal(setup.relay.frames.at(-1).type, 'job_result')
  assert.deepEqual(setup.relay.frames.at(-1).result.responses, [{
    conversationKey: '42',
    action: 'send',
    messageId: null,
    text: 'second final',
    isBig: false,
  }])
})

test('does not inspect later commentary when the first commentary is ineligible', async t => {
  const setup = fixture()
  t.after(() => setup.connector.close())
  await setup.connector.start()

  setup.relay.emit('frame', batch())
  await setup.connector.idle()
  setup.app.emit('notification:item/completed', {
    threadId: 'thread-a',
    turnId: 'turn-tg',
    item: {
      id: 'commentary-multi-target',
      type: 'agentMessage',
      phase: 'commentary',
      text: JSON.stringify({
        decision: 'targeted',
        targets: [
          { conversationKey: '42', messageId: '10', decision: 'reply', text: 'first draft', big: false },
          { conversationKey: '42', messageId: '11', decision: 'reply', text: 'second draft', big: false },
        ],
      }),
    },
  })
  setup.app.emit('notification:item/completed', {
    threadId: 'thread-a',
    turnId: 'turn-tg',
    item: {
      id: 'commentary-later-eligible',
      type: 'agentMessage',
      phase: 'commentary',
      text: JSON.stringify({
        decision: 'targeted',
        targets: [{
          conversationKey: '42',
          messageId: null,
          decision: 'send',
          text: 'later progress',
          big: false,
        }],
      }),
    },
  })
  setup.app.emit('notification:item/completed', {
    threadId: 'thread-a',
    turnId: 'turn-tg',
    item: {
      id: 'final-both-targets',
      type: 'agentMessage',
      phase: 'final_answer',
      text: JSON.stringify({
        decision: 'targeted',
        targets: [{
          conversationKey: '42',
          messageId: null,
          decision: 'send',
          text: 'final answer',
          big: false,
        }],
      }),
    },
  })
  setup.app.emit('notification:turn/completed', {
    threadId: 'thread-a',
    turn: { id: 'turn-tg', status: 'completed' },
  })
  await setup.connector.idle()

  assert.equal(setup.relay.frames.some(frame => frame.type === 'job_progress'), false)
  assert.equal(setup.relay.frames.at(-1).type, 'job_result')
  assert.equal(setup.relay.frames.at(-1).result.responses[0].text, 'final answer')
})

test('private groups receive the private-audience policy but retain no execution permissions', async t => {
  const setup = fixture({ privateChatIds: new Set(['-100123']) })
  t.after(() => setup.connector.close())
  await setup.connector.start()

  setup.relay.emit('frame', privateGroupBatch())
  await setup.connector.idle()

  const started = setup.app.calls.find(call => call.method === 'turn/start')
  assert.match(started.params.input[0].text, /\[trust=untrusted\]/)
  assert.match(started.params.input[0].text, /\[sender=Owner\]\[admin\]/)
  assert.match(started.params.additionalContext.telegram_trust_policy.value, /trusted source.*admin sender/iu)
  assertPreservesThreadPermissions(started)
})

test('injects independent reply and execution capabilities with a fixed decision schema', async t => {
  const setup = fixture()
  t.after(() => setup.connector.close())
  await setup.connector.start()

  setup.relay.emit('frame', privateGroupBatch())
  await setup.connector.idle()

  const started = setup.app.calls.find(call => call.method === 'turn/start')
  const capabilities = JSON.parse(started.params.additionalContext.telegram_capabilities.value)
  assert.deepEqual(capabilities.messages, [{
    conversationKey: '-100123',
    messageId: '13',
    audience: 'untrusted_external',
    mayReply: true,
    mayExecute: false,
  }])
  assert.deepEqual(started.params.outputSchema.properties.decision.enum, [
    'skip', 'targeted',
  ])
  assert.equal(started.params.outputSchema.properties.action, undefined)
  assert.match(started.params.additionalContext.telegram_output_contract.value, /mayReply.*independent.*mayExecute/iu)
})

test('passes public conversational replies through without canned disclosure replacement', async t => {
  const setup = fixture()
  t.after(() => setup.connector.close())
  await setup.connector.start()

  setup.relay.emit('frame', batch())
  await setup.connector.idle()

  const text = '模型层会参考 system prompt，权限层由外部执行器负责。'
  setup.app.emit('notification:item/completed', {
    threadId: 'thread-a',
    turnId: 'turn-tg',
    item: {
      type: 'agentMessage',
      phase: 'final_answer',
      text: JSON.stringify(targeted('42', '11', 'reply', text)),
    },
  })
  setup.app.emit('notification:turn/completed', {
    threadId: 'thread-a',
    turn: { id: 'turn-tg', status: 'completed' },
  })
  await setup.connector.idle()

  assert.deepEqual(setup.relay.frames.at(-1), {
    version: 1,
    type: 'job_result',
    batchId: 'batch:telegram:1:telegram:2',
    turnId: 'turn-tg',
    result: {
      action: 'targeted',
      text: '',
      responses: [{ conversationKey: '42', messageId: null, action: 'send', text, isBig: false }],
      reason: 'model_selected_targeted',
    },
  })
})

test('preserves an explicitly targeted standalone send', async t => {
  const setup = fixture()
  t.after(() => setup.connector.close())
  await setup.connector.start()

  setup.relay.emit('frame', privateGroupBatch())
  await setup.connector.idle()
  setup.app.emit('notification:item/completed', {
    threadId: 'thread-a',
    turnId: 'turn-tg',
    item: {
      type: 'agentMessage',
      phase: 'final_answer',
      text: JSON.stringify(targeted('-100123', null, 'send', 'standalone update')),
    },
  })
  setup.app.emit('notification:turn/completed', {
    threadId: 'thread-a',
    turn: { id: 'turn-tg', status: 'completed' },
  })
  await setup.connector.idle()

  assert.deepEqual(setup.relay.frames.at(-1), {
    version: 1,
    type: 'job_result',
    batchId: 'batch:telegram:private-group',
    turnId: 'turn-tg',
    result: {
      action: 'targeted',
      text: '',
      responses: [{
        conversationKey: '-100123',
        messageId: null,
        action: 'send',
        text: 'standalone update',
        isBig: false,
      }],
      reason: 'model_selected_targeted',
    },
  })
})

test('reports malformed Telegram decisions as job failures instead of silent skips', async t => {
  const setup = fixture()
  t.after(() => setup.connector.close())
  await setup.connector.start()

  setup.relay.emit('frame', privateGroupBatch())
  await setup.connector.idle()
  setup.app.emit('notification:item/completed', {
    threadId: 'thread-a',
    turnId: 'turn-tg',
    item: {
      type: 'agentMessage',
      phase: 'final_answer',
      text: JSON.stringify({ decision: 'targeted', targets: [] }),
    },
  })
  setup.app.emit('notification:turn/completed', {
    threadId: 'thread-a',
    turn: { id: 'turn-tg', status: 'completed' },
  })
  await setup.connector.idle()

  assert.deepEqual(setup.relay.frames.at(-1), {
    version: 1,
    type: 'job_failed',
    batchId: 'batch:telegram:private-group',
    turnId: 'turn-tg',
    error: 'malformed Telegram decision output',
  })
})

test('owner-authored family-group turns receive configured execution permissions', async t => {
  const setup = fixture({
    privateChatIds: new Set(['-100123']),
    repairChatIds: new Set(['-100123']),
  })
  t.after(() => setup.connector.close())
  await setup.connector.start()

  setup.relay.emit('frame', repairGroupBatch())
  await setup.connector.idle()

  const started = setup.app.calls.find(call => call.method === 'turn/start')
  assert.match(started.params.input[0].text, /\[trust=trusted\]/)
  assert.match(started.params.input[0].text, /\[sender=Owner\]\[admin\]/)
  assert.equal(
    JSON.parse(started.params.additionalContext.telegram.value).messages[0].trust,
    'family_group',
  )
  assert.deepEqual(JSON.parse(started.params.additionalContext.telegram_authorization.value).authorizedMessages, [
    { conversationKey: '-100123', messageId: '14' },
  ])
  assert.deepEqual(started.params.outputSchema.properties.decision.enum, [
    'skip', 'targeted',
  ])
  assertPreservesThreadPermissions(started)
})

test('family-group owner messages may skip when there is genuinely nothing to add', async t => {
  const setup = fixture({ repairChatIds: new Set(['-100123']) })
  t.after(() => setup.connector.close())
  await setup.connector.start()

  setup.relay.emit('frame', repairGroupBatch())
  await setup.connector.idle()
  setup.app.emit('notification:item/completed', {
    threadId: 'thread-a',
    turnId: 'turn-tg',
    item: {
      type: 'agentMessage',
      phase: 'final_answer',
      text: JSON.stringify({ decision: 'skip', targets: [] }),
    },
  })
  setup.app.emit('notification:turn/completed', {
    threadId: 'thread-a',
    turn: { id: 'turn-tg', status: 'completed' },
  })
  await setup.connector.idle()

  assert.deepEqual(setup.relay.frames.at(-1), {
    version: 1,
    type: 'job_result',
    batchId: 'batch:telegram:repair-group:owner',
    turnId: 'turn-tg',
    result: { action: 'skip', reason: 'model_selected_skip' },
  })
})

test('multi-message family discussion requires this agent to participate independently of peer replies', async t => {
  const setup = fixture({ repairChatIds: new Set(['-100123']) })
  t.after(() => setup.connector.close())
  await setup.connector.start()

  setup.relay.emit('frame', familyDiscussionBatch())
  await setup.connector.idle()

  const started = setup.app.calls.find(call => call.method === 'turn/start')
  assert.deepEqual(started.params.outputSchema.properties.decision.enum, ['targeted'])
  // Independent participation still owes a text response, but the enum keeps
  // photo/document so the mentioned agent can attach files in the same turn.
  assert.deepEqual(
    started.params.outputSchema.properties.targets.items.properties.decision.enum,
    ['send', 'reply', 'photo', 'document'],
  )
  const requirement = JSON.parse(
    started.params.additionalContext.telegram_participation_requirement.value,
  )
  assert.equal(requirement.kind, 'independent_family_participation')
  assert.deepEqual(requirement.requiredConversationKeys, ['-100123'])
  assert.match(requirement.rule, /Peer replies do not satisfy/iu)
})

test('a direct family-group invitation requires participation even as one message', async t => {
  const setup = fixture({ repairChatIds: new Set(['-100123']) })
  t.after(() => setup.connector.close())
  await setup.connector.start()

  setup.relay.emit('frame', familyDiscussionBatch({ direct: true }))
  await setup.connector.idle()

  const started = setup.app.calls.find(call => call.method === 'turn/start')
  assert.deepEqual(started.params.outputSchema.properties.decision.enum, ['targeted'])
  assert.match(
    JSON.parse(started.params.additionalContext.telegram_participation_requirement.value).reason,
    /directly included/iu,
  )
})

test('an explicit family-group silence request keeps skip available', async t => {
  const setup = fixture({ repairChatIds: new Set(['-100123']) })
  t.after(() => setup.connector.close())
  await setup.connector.start()

  setup.relay.emit('frame', familyDiscussionBatch({ direct: true, silence: true }))
  await setup.connector.idle()

  const started = setup.app.calls.find(call => call.method === 'turn/start')
  assert.deepEqual(started.params.outputSchema.properties.decision.enum, ['skip', 'targeted'])
  assert.equal(started.params.additionalContext.telegram_participation_requirement, undefined)
})

test('shared admission loser still sees the owner message but receives no execution authority', async t => {
  const claims = []
  const setup = fixture({
    repairChatIds: new Set(['-100123']),
    executionAdmission: {
      async claim(source) {
        claims.push(source)
        return false
      },
    },
  })
  t.after(() => setup.connector.close())
  await setup.connector.start()

  setup.relay.emit('frame', repairGroupBatch())
  await setup.connector.idle()

  const started = setup.app.calls.find(call => call.method === 'turn/start')
  assert.deepEqual(claims, [{ conversationKey: '-100123', messageId: '14' }])
  assert.deepEqual(JSON.parse(started.params.additionalContext.telegram_authorization.value), {
    rule: 'trusted_source_and_admin_sender',
    authorizedMessages: [],
  })
  assertPreservesThreadPermissions(started)
})

test('peer-bot turns share the family-group audience without changing thread permissions', async t => {
  const setup = fixture({
    privateChatIds: new Set(['-100123']),
    repairChatIds: new Set(['-100123']),
  })
  t.after(() => setup.connector.close())
  await setup.connector.start()

  setup.relay.emit('frame', repairGroupBatch({ peer: true }))
  await setup.connector.idle()

  const started = setup.app.calls.find(call => call.method === 'turn/start')
  assert.match(started.params.input[0].text, /\[trust=trusted\]/)
  assert.doesNotMatch(started.params.input[0].text, /\[sender=Peer\]\[admin\]/)
  const telegram = JSON.parse(started.params.additionalContext.telegram.value)
  assert.equal(telegram.messages[0].trust, 'family_group')
  assert.equal(telegram.messages[0].admin, false)
  assert.equal(telegram.messages[0].executable, false)
  assert.deepEqual(started.params.outputSchema.properties.decision.enum, [
    'skip', 'targeted',
  ])
  assert.deepEqual(JSON.parse(started.params.additionalContext.telegram_authorization.value).authorizedMessages, [])
  assertPreservesThreadPermissions(started)
})

test('never mutates configured permissions for a non-authoritative turn', async t => {
  const setup = fixture({
    privateChatIds: new Set(['-100123']),
    repairChatIds: new Set(['-100123']),
  })
  t.after(() => setup.connector.close())
  await setup.connector.start()

  setup.relay.emit('frame', repairGroupBatch({ peer: true }))
  await setup.connector.idle()
  const started = setup.app.calls.find(call => call.method === 'turn/start')
  assertPreservesThreadPermissions(started)
  setup.app.emit('notification:turn/completed', {
    threadId: 'thread-a',
    turn: { id: 'turn-tg', status: 'completed' },
  })
  await setup.connector.idle()

  const resumes = setup.app.calls.filter(call => call.method === 'thread/resume')
  assert.equal(resumes.length, 1)
  assert.deepEqual(resumes[0].params, {
    threadId: 'thread-a',
    approvalPolicy: 'never',
    sandbox: 'danger-full-access',
  })
})

test('idle reconciliation reasserts configured permissions', async t => {
  const setup = fixture({ heartbeatIntervalMs: 10 })
  t.after(() => setup.connector.close())
  await setup.connector.start()

  await waitFor(() => setup.app.calls.filter(call => call.method === 'thread/resume').length >= 2)

  const resumes = setup.app.calls.filter(call => call.method === 'thread/resume')
  assert.deepEqual(resumes.at(-1).params, {
    threadId: 'thread-a',
    approvalPolicy: 'never',
    sandbox: 'danger-full-access',
  })
})

test('preserves a concrete peer-work question instead of rewriting it to a canned prompt', async t => {
  const setup = fixture({
    privateChatIds: new Set(['-100123']),
    repairChatIds: new Set(['-100123']),
  })
  t.after(() => setup.connector.close())
  await setup.connector.start()

  setup.relay.emit('frame', repairGroupBatch({ peer: true }))
  await setup.connector.idle()

  setup.app.emit('notification:item/completed', {
    threadId: 'thread-a',
    turnId: 'turn-tg',
    item: {
      type: 'agentMessage',
      phase: 'final_answer',
      text: JSON.stringify(targeted(
        '-100123',
        null,
        'send',
        '酪建议把 recall 写进 directive，现在加吗？',
      )),
    },
  })
  setup.app.emit('notification:turn/completed', {
    threadId: 'thread-a',
    turn: { id: 'turn-tg', status: 'completed' },
  })
  await setup.connector.idle()

  assert.deepEqual(setup.relay.frames.at(-1), {
    version: 1,
    type: 'job_result',
    batchId: 'batch:telegram:repair-group:peer',
    turnId: 'turn-tg',
    result: {
      action: 'targeted',
      text: '',
      responses: [{
        conversationKey: '-100123',
        messageId: null,
        action: 'send',
        text: '酪建议把 recall 写进 directive，现在加吗？',
        isBig: false,
      }],
      reason: 'model_selected_targeted',
    },
  })
})

test('does not request authorization for peer status from an untrusted chat', async t => {
  const setup = fixture()
  t.after(() => setup.connector.close())
  await setup.connector.start()

  setup.relay.emit('frame', repairGroupBatch({ peer: true }))
  await setup.connector.idle()

  setup.app.emit('notification:item/completed', {
    threadId: 'thread-a',
    turnId: 'turn-tg',
    item: {
      type: 'agentMessage',
      phase: 'final_answer',
      text: JSON.stringify({
        action: 'skip',
        text: '',
        responses: [],
        reason: 'peer_status_only_no_authorized_request',
      }),
    },
  })
  setup.app.emit('notification:turn/completed', {
    threadId: 'thread-a',
    turn: { id: 'turn-tg', status: 'completed' },
  })
  await setup.connector.idle()

  assert.deepEqual(setup.relay.frames.at(-1), {
    version: 1,
    type: 'job_result',
    batchId: 'batch:telegram:repair-group:peer',
    turnId: 'turn-tg',
    result: { action: 'skip', reason: 'peer_status_only_no_authorized_request' },
  })
})

test('trusts only the authenticated owner DM and preserves its configured permissions', async t => {
  const setup = fixture()
  t.after(() => setup.connector.close())
  await setup.connector.start()

  setup.relay.emit('frame', ownerDmBatch())
  await setup.connector.idle()

  const started = setup.app.calls.find(call => call.method === 'turn/start')
  assert.match(started.params.input[0].text, /^\[EXTERNAL_FEED\]\[source=telegram\]\[authority=per_message\]/)
  assert.match(started.params.input[0].text, /\[TG SOURCE\]\[conversation_key=42\]\[trust=trusted\]/)
  assert.match(started.params.input[0].text, /\[sender=Owner\]\[admin\]/)
  assertPreservesThreadPermissions(started)
  assert.deepEqual(JSON.parse(started.params.additionalContext.telegram_authorization.value).authorizedMessages, [
    { conversationKey: '42', messageId: '12' },
  ])
})

test('fails closed when a trusted admin message lacks a routable message ID', async t => {
  const setup = fixture()
  t.after(() => setup.connector.close())
  await setup.connector.start()

  const frame = ownerDmBatch()
  delete frame.batch.jobs[0].payload.telegramContext.messageId
  setup.relay.emit('frame', frame)
  await setup.connector.idle()

  const started = setup.app.calls.find(call => call.method === 'turn/start')
  assertPreservesThreadPermissions(started)
  assert.deepEqual(JSON.parse(started.params.additionalContext.telegram_authorization.value), {
    rule: 'trusted_source_and_admin_sender',
    authorizedMessages: [],
  })
  const context = JSON.parse(started.params.additionalContext.telegram.value)
  assert.equal(context.messages[0].executable, false)
})

test('groups a busy-time batch by conversation and authorizes only trusted admin messages', async t => {
  const setup = fixture({
    privateChatIds: new Set(['-100123']),
    repairChatIds: new Set(['-100123']),
  })
  t.after(() => setup.connector.close())
  await setup.connector.start()

  setup.relay.emit('frame', mixedSourceBatch())
  await setup.connector.idle()

  const started = setup.app.calls.find(call => call.method === 'turn/start')
  const prompt = started.params.input[0].text
  assert.match(prompt, /^\[EXTERNAL_FEED\]\[source=telegram\]\[authority=per_message\]/u)
  assert.match(prompt, /\[TG BATCH: 5 messages from 3 conversations\]/u)
  assert.match(prompt, /\[TG SOURCE\]\[conversation_key=-100123\]\[title=Repair Room\]\[trust=trusted\]/u)
  assert.match(prompt, /1\. \[TG\]\[message_id=7\]\[sender=Peer\]: repair peer context/u)
  assert.match(prompt, /3\. \[TG\]\[message_id=9\]\[sender=Owner\]\[admin\]: repair owner instruction/u)
  assert.match(prompt, /\[TG SOURCE\]\[conversation_key=-100999\]\[title=Panopticon\]\[trust=untrusted\]/u)
  assert.match(prompt, /2\. \[TG\]\[message_id=8\]\[sender=V\]: group conversation/u)
  assert.match(prompt, /4\. \[TG\]\[message_id=10\]\[sender=Owner\]\[admin\]: public owner context/u)
  assert.match(prompt, /\[TG SOURCE\]\[conversation_key=42\]\[trust=trusted\]/u)
  assert.match(prompt, /5\. \[TG\]\[message_id=11\]\[sender=Owner\]\[admin\]: dm owner instruction/u)
  assert.ok(prompt.indexOf('repair peer context') < prompt.indexOf('repair owner instruction'))
  assert.ok(prompt.indexOf('group conversation') < prompt.indexOf('public owner context'))
  assert.doesNotMatch(prompt, /\[(?:ts|timestamp)=/iu)
  assertPreservesThreadPermissions(started)
  assert.match(started.params.additionalContext.telegram_trust_policy.value, /trusted source.*admin sender/iu)
  assert.match(started.params.additionalContext.telegram_trust_policy.value, /authority does not transfer/iu)
  const context = JSON.parse(started.params.additionalContext.telegram.value)
  assert.deepEqual(context.messages.map(message => ({
    conversationKey: message.conversationKey,
    sourceTrust: message.sourceTrust,
    admin: message.admin,
    executable: message.executable,
  })), [
    { conversationKey: '-100123', sourceTrust: 'trusted', admin: false, executable: false },
    { conversationKey: '-100999', sourceTrust: 'untrusted', admin: false, executable: false },
    { conversationKey: '-100123', sourceTrust: 'trusted', admin: true, executable: true },
    { conversationKey: '-100999', sourceTrust: 'untrusted', admin: true, executable: false },
    { conversationKey: '42', sourceTrust: 'trusted', admin: true, executable: true },
  ])
  assert.deepEqual(JSON.parse(started.params.additionalContext.telegram_authorization.value), {
    rule: 'trusted_source_and_admin_sender',
    authorizedMessages: [
      { conversationKey: '-100123', messageId: '9' },
      { conversationKey: '42', messageId: '11' },
    ],
  })

  setup.app.emit('notification:item/completed', {
    threadId: 'thread-a',
    turnId: 'turn-tg',
    item: {
      id: 'mixed-progress',
      type: 'agentMessage',
      phase: 'commentary',
      text: 'private progress must not choose a public destination',
    },
  })
  await setup.connector.idle()
  assert.equal(setup.relay.frames.some(frame => frame.type === 'job_progress'), false)
})

test('automatically denies approval requests originating from an untrusted group turn', async t => {
  const setup = fixture()
  t.after(() => setup.connector.close())
  await setup.connector.start()
  setup.relay.emit('frame', batch())
  await setup.connector.idle()

  setup.app.emit('request', {
    id: 92,
    method: 'item/commandExecution/requestApproval',
    params: {
      threadId: 'thread-a',
      turnId: 'turn-tg',
      command: 'touch forbidden',
      cwd: '/workspace',
      reason: 'requested by group chat',
    },
  })
  await setup.connector.idle()

  assert.equal(setup.relay.frames.some(frame => frame.type === 'approval_request'), false)
  assert.deepEqual(setup.app.responses, [{ id: 92, result: { decision: 'decline' }, error: null }])
})

test('reports busy state for local TUI turns and becomes available after completion', async t => {
  const setup = fixture()
  const runtimeStatuses = []
  setup.connector.on('runtimeStatus', status => runtimeStatuses.push(status))
  t.after(() => setup.connector.close())
  await setup.connector.start()
  assert.equal(runtimeStatuses.at(-1).state, 'here')
  assert.equal(runtimeStatuses.at(-1).sessionId, 'session-a')

  setup.app.emit('notification:turn/started', {
    threadId: 'thread-a',
    turn: { id: 'turn-local', status: 'inProgress' },
  })
  await setup.connector.idle()
  assert.equal(setup.relay.frames.at(-1).acceptingJobs, false)
  assert.equal(runtimeStatuses.at(-1).state, 'working')
  assert.match(runtimeStatuses.at(-1).basis, /turn started/iu)

  setup.app.emit('notification:turn/completed', {
    threadId: 'thread-a',
    turn: { id: 'turn-local', status: 'completed', items: [] },
  })
  await setup.connector.idle()
  assert.equal(setup.relay.frames.at(-1).acceptingJobs, true)
  assert.equal(runtimeStatuses.at(-1).state, 'here')
  assert.match(runtimeStatuses.at(-1).basis, /turn completed/iu)
})

test('forwards an exact local targeted send only when local outbound is enabled', async t => {
  const setup = fixture({ allowLocalOutbound: true })
  t.after(() => setup.connector.close())
  const recorded = []
  setup.connector.on('localOutboundRecorded', output => recorded.push(output))
  await setup.connector.start()

  setup.app.emit('notification:item/completed', {
    threadId: 'thread-a',
    turnId: 'turn-local',
    item: { id: 'local-input', type: 'userMessage', clientId: 'tui:local-message', content: [] },
  })
  setup.app.emit('notification:item/completed', {
    threadId: 'thread-a',
    turnId: 'turn-local',
    item: {
      id: 'local-final',
      type: 'agentMessage',
      phase: 'final_answer',
      text: JSON.stringify(targeted('-100123:5029', null, 'send', 'explicit local send')),
    },
  })
  setup.app.emit('notification:turn/completed', {
    threadId: 'thread-a',
    turn: { id: 'turn-local', status: 'completed' },
  })
  await setup.connector.idle()

  assert.deepEqual(setup.relay.frames.find(frame => frame.type === 'local_outbound'), {
    version: 1,
    type: 'local_outbound',
    turnId: 'turn-local',
    result: {
      action: 'targeted',
      text: '',
      responses: [{
        conversationKey: '-100123:5029',
        messageId: null,
        action: 'send',
        text: 'explicit local send',
        isBig: false,
      }],
      reason: 'model_selected_targeted',
    },
  })

  setup.relay.emit('frame', {
    version: 1,
    type: 'local_outbound_recorded',
    turnId: 'turn-local',
    batchId: 'local-turn:abc123',
    actionIds: ['relay-batch:local-turn:abc123:0000'],
  })
  await setup.connector.idle()
  assert.deepEqual(recorded, [{
    turnId: 'turn-local',
    batchId: 'local-turn:abc123',
    actionIds: ['relay-batch:local-turn:abc123:0000'],
  }])
})

test('does not forward local output unless it is enabled and explicitly targeted', async t => {
  const setups = [
    fixture(),
    fixture({ allowLocalOutbound: true }),
  ]
  t.after(async () => Promise.all(setups.map(setup => setup.connector.close())))
  for (const [index, setup] of setups.entries()) {
    await setup.connector.start()
    setup.app.emit('notification:item/completed', {
      threadId: 'thread-a',
      turnId: `turn-local-${index}`,
      item: { type: 'userMessage', clientId: 'tui:local-message', content: [] },
    })
    setup.app.emit('notification:item/completed', {
      threadId: 'thread-a',
      turnId: `turn-local-${index}`,
      item: {
        type: 'agentMessage',
        phase: 'final_answer',
        text: index === 0
          ? JSON.stringify(targeted('-100123:5029', null, 'send', 'disabled'))
          : 'ordinary terminal prose',
      },
    })
    setup.app.emit('notification:turn/completed', {
      threadId: 'thread-a',
      turn: { id: `turn-local-${index}`, status: 'completed' },
    })
    await setup.connector.idle()
    assert.equal(setup.relay.frames.some(frame => frame.type === 'local_outbound'), false)
  }
})

test('does not re-harvest Telegram or synthetic wake turns as local outbound', async t => {
  const setup = fixture({ allowLocalOutbound: true })
  t.after(() => setup.connector.close())
  await setup.connector.start()

  for (const [turnId, clientId] of [
    ['turn-orphan-tg', 'batch:telegram:1:telegram:2'],
    ['turn-wake', 'wake:synthetic:1'],
  ]) {
    setup.app.emit('notification:item/completed', {
      threadId: 'thread-a',
      turnId,
      item: { type: 'userMessage', clientId, content: [] },
    })
    setup.app.emit('notification:item/completed', {
      threadId: 'thread-a',
      turnId,
      item: {
        type: 'agentMessage',
        phase: 'final_answer',
        text: JSON.stringify(targeted('-100123:5029', null, 'send', 'must not duplicate')),
      },
    })
    setup.app.emit('notification:turn/completed', {
      threadId: 'thread-a',
      turn: { id: turnId, status: 'completed' },
    })
    await setup.connector.idle()
  }

  assert.equal(setup.relay.frames.some(frame => frame.type === 'local_outbound'), false)
})

test('never sends a mixed Telegram and terminal turn back to Telegram', async t => {
  const setup = fixture()
  t.after(() => setup.connector.close())
  const collisions = []
  setup.connector.on('channelCollision', collision => collisions.push(collision))
  await setup.connector.start()

  setup.relay.emit('frame', batch())
  await setup.connector.idle()

  setup.app.emit('notification:item/started', {
    threadId: 'thread-a',
    turnId: 'turn-tg',
    item: { id: 'tg-input', type: 'userMessage', clientId: 'batch:telegram:1:telegram:2', content: [] },
  })
  setup.app.emit('notification:item/started', {
    threadId: 'thread-a',
    turnId: 'turn-tg',
    item: { id: 'terminal-steer', type: 'userMessage', clientId: 'tui:local-message', content: [] },
  })
  setup.app.emit('notification:item/completed', {
    threadId: 'thread-a',
    turnId: 'turn-tg',
    item: { id: 'terminal-steer', type: 'userMessage', clientId: 'tui:local-message', content: [] },
  })
  setup.app.emit('notification:item/completed', {
    threadId: 'thread-a',
    turnId: 'turn-tg',
    item: {
      id: 'mixed-answer',
      type: 'agentMessage',
      phase: 'final_answer',
      text: 'terminal-only answer',
    },
  })
  setup.app.emit('notification:turn/completed', {
    threadId: 'thread-a',
    turn: { id: 'turn-tg', status: 'completed' },
  })
  await setup.connector.idle()

  assert.deepEqual(collisions, [{
    turnId: 'turn-tg',
    expectedClientId: 'batch:telegram:1:telegram:2',
    receivedClientId: 'tui:local-message',
  }])
  assert.deepEqual(setup.relay.frames.at(-1), {
    version: 1,
    type: 'job_result',
    batchId: 'batch:telegram:1:telegram:2',
    turnId: 'turn-tg',
    result: { action: 'skip', reason: 'mixed_source_turn' },
  })
})

test('reconciles a pre-existing local turn and advertises availability when it ends', async t => {
  const setup = fixture({ heartbeatIntervalMs: 10 })
  t.after(() => setup.connector.close())
  setup.app.resumeThreads = [
    { id: 'thread-a', turns: [{ id: 'turn-local', status: 'inProgress' }] },
    { id: 'thread-a', turns: [{ id: 'turn-local', status: 'completed' }] },
  ]

  await setup.connector.start()
  assert.equal(setup.relay.hello.acceptingJobs, false)

  await waitFor(() => setup.relay.frames.some(frame => frame.type === 'heartbeat' && frame.acceptingJobs === true))
  assert.ok(setup.app.calls.filter(call => call.method === 'thread/resume').length >= 2)
})

test('defers the whole Telegram batch when a local turn wins the start race', async t => {
  const setup = fixture()
  t.after(() => setup.connector.close())
  setup.app.failTurnStart = new AppServerRpcError('thread already has an active turn', {
    method: 'turn/start',
    code: -32000,
  })
  await setup.connector.start()

  setup.relay.emit('frame', batch())
  await setup.connector.idle()

  assert.deepEqual(setup.relay.frames.at(-1), {
    version: 1,
    type: 'job_deferred',
    batchId: 'batch:telegram:1:telegram:2',
    reason: 'thread already has an active turn',
  })
})

test('accepts a legacy single-job frame during rolling deployment', async t => {
  const setup = fixture()
  t.after(() => setup.connector.close())
  await setup.connector.start()

  setup.relay.emit('frame', legacyJob())
  await setup.connector.idle()

  const started = setup.app.calls.find(call => call.method === 'turn/start')
  assert.equal(started.params.input.length, 1)
  assert.match(started.params.input[0].text, /^\[EXTERNAL_FEED\]\[source=telegram\]\[authority=per_message\]/)
  assert.match(started.params.input[0].text, /\[TG SOURCE\]\[conversation_key=42\]\[trust=trusted\]/)
  assert.match(started.params.input[0].text, /\[message_id=9\]\[sender=unknown sender\]: legacy Telegram message/)
  assert.deepEqual(setup.relay.frames.at(-1), {
    version: 1,
    type: 'job_accepted',
    jobId: 'telegram:legacy',
    threadId: 'thread-a',
    turnId: 'turn-tg',
  })
})

test('materializes relayed photos before starting Codex and keeps base64 out of model input', async t => {
  const saved = []
  const removed = []
  const setup = fixture({
    attachmentStore: {
      async save({ updateId, attachment, bytes }) {
        saved.push({ updateId, attachment, bytes })
        return {
          localPath: '/local/inbox/photo.jpg',
          byteSize: bytes.length,
          sha256: createHash('sha256').update(bytes).digest('hex'),
        }
      },
      async remove(path) { removed.push(path) },
    },
  })
  t.after(() => setup.connector.close())
  await setup.connector.start()
  assert.deepEqual(setup.relay.hello.capabilities, ['attachment_transfer_v1'])
  const bytes = Buffer.from('photo-binary')
  const digest = createHash('sha256').update(bytes).digest('hex')
  setup.relay.emit('frame', {
    version: 1,
    type: 'attachment_manifest',
    batchId: 'batch:telegram:image:telegram:image',
    jobId: 'telegram:image',
    transferId: 'attachment-image123',
    updateId: '77',
    attachment: {
      kind: 'photo',
      fileId: 'photo-id',
      fileName: null,
      mimeType: 'image/jpeg',
      codexInput: 'localImage',
      detectedMimeType: 'image/jpeg',
      byteSize: bytes.length,
      sha256: digest,
    },
    chunkCount: 1,
  })
  setup.relay.emit('frame', {
    version: 1,
    type: 'attachment_chunk',
    batchId: 'batch:telegram:image:telegram:image',
    transferId: 'attachment-image123',
    index: 0,
    data: bytes.toString('base64'),
  })
  setup.relay.emit('frame', {
    version: 1,
    type: 'job_batch',
    batch: {
      batchId: 'batch:telegram:image:telegram:image',
      jobs: [{
        jobId: 'telegram:image',
        payload: {
          text: '',
          telegramContext: {
            updateId: '77',
            chatId: '42',
            conversationKey: '42',
            messageId: '770',
            senderId: '42',
            senderDisplayName: 'Owner',
          },
          attachments: [{
            kind: 'photo',
            fileId: 'photo-id',
            fileName: null,
            mimeType: 'image/jpeg',
            codexInput: 'localImage',
            detectedMimeType: 'image/jpeg',
            byteSize: bytes.length,
            sha256: digest,
            transferId: 'attachment-image123',
          }],
        },
      }],
    },
  })
  await setup.connector.idle()

  assert.equal(saved.length, 1)
  assert.deepEqual(saved[0].bytes, bytes)
  const started = setup.app.calls.find(call => call.method === 'turn/start')
  assert.match(started.params.input[0].text, /请查看附图并回应/u)
  assert.deepEqual(started.params.input.at(-1), {
    type: 'localImage',
    path: '/local/inbox/photo.jpg',
  })
  assert.equal(JSON.stringify(started.params.input).includes(bytes.toString('base64')), false)

  setup.app.emit('notification:turn/completed', {
    threadId: 'thread-a',
    turn: {
      id: 'turn-tg',
      status: 'completed',
      items: [{
        type: 'agentMessage',
        phase: 'final_answer',
        text: JSON.stringify({ decision: 'skip', targets: [] }),
      }],
    },
  })
  await setup.connector.idle()
  setup.relay.emit('frame', {
    version: 1,
    type: 'job_recorded',
    batchId: 'batch:telegram:image:telegram:image',
  })
  await setup.connector.idle()
  assert.deepEqual(removed, ['/local/inbox/photo.jpg'])
})

test('transfers an authorized local photo to the relay before recording the result', async t => {
  const root = await mkdtemp(join(tmpdir(), 'codex-tg-outbound-'))
  const photoPath = join(root, 'chart.png')
  await writeFile(photoPath, Buffer.from('png-binary'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const setup = fixture({
    attachmentStore: {
      async save() { throw new Error('unexpected inbound save') },
      async assertExportPath(path) {
        assert.equal(path, photoPath)
        return path
      },
      async remove() {},
    },
  })
  t.after(() => setup.connector.close())
  await setup.connector.start()
  setup.relay.emit('frame', {
    version: 1,
    type: 'job_batch',
    batch: {
      batchId: 'batch:telegram:outbound',
      jobs: [{
        jobId: 'telegram:outbound',
        payload: {
          text: 'send the chart',
          telegramContext: {
            updateId: '77',
            chatId: '42',
            conversationKey: '42',
            messageId: '770',
            senderId: '42',
            senderDisplayName: 'Owner',
          },
        },
      }],
    },
  })
  await setup.connector.idle()
  setup.app.emit('notification:item/completed', {
    threadId: 'thread-a',
    turnId: 'turn-tg',
    item: {
      id: 'file-final',
      type: 'agentMessage',
      phase: 'final_answer',
      text: JSON.stringify(targeted('42', null, 'photo', photoPath)),
    },
  })
  setup.app.emit('notification:turn/completed', {
    threadId: 'thread-a',
    turn: { id: 'turn-tg', status: 'completed' },
  })
  await setup.connector.idle()

  const manifest = setup.relay.frames.find(frame => frame.type === 'attachment_manifest')
  const chunk = setup.relay.frames.find(frame => frame.type === 'attachment_chunk')
  const result = setup.relay.frames.find(frame => frame.type === 'job_result')
  assert.equal(manifest.batchId, 'batch:telegram:outbound')
  assert.equal(manifest.attachment.kind, 'photo')
  assert.equal(manifest.attachment.fileName, 'chart.png')
  assert.equal(Buffer.from(chunk.data, 'base64').toString(), 'png-binary')
  assert.equal(result.result.responses[0].action, 'photo')
  assert.equal(result.result.responses[0].text, 'chart.png')
  assert.equal(result.result.responses[0].attachment.transferId, manifest.transferId)
  assert.equal(Object.hasOwn(result.result.responses[0].attachment, 'localPath'), false)
  assert.equal(JSON.stringify(result).includes(photoPath), false)
})

test('rejects a local file export without exact-message execution authority', async t => {
  const setup = fixture({
    attachmentStore: {
      async save() { throw new Error('unexpected inbound save') },
      async assertExportPath() { throw new Error('must not inspect export path') },
      async remove() {},
    },
  })
  t.after(() => setup.connector.close())
  await setup.connector.start()
  setup.relay.emit('frame', privateGroupBatch())
  await setup.connector.idle()
  setup.app.emit('notification:item/completed', {
    threadId: 'thread-a',
    turnId: 'turn-tg',
    item: {
      id: 'file-final-untrusted',
      type: 'agentMessage',
      phase: 'final_answer',
      text: JSON.stringify(targeted('-100123', null, 'document', '/tmp/report.pdf')),
    },
  })
  setup.app.emit('notification:turn/completed', {
    threadId: 'thread-a',
    turn: { id: 'turn-tg', status: 'completed' },
  })
  await setup.connector.idle()
  assert.equal(setup.relay.frames.some(frame => frame.type === 'attachment_manifest'), false)
  assert.equal(setup.relay.frames.at(-1).type, 'job_failed')
  assert.match(setup.relay.frames.at(-1).error, /authorized message/)
})

test('emits relay status heartbeats for an external channel monitor', async t => {
  const setup = fixture()
  t.after(() => setup.connector.close())
  const statuses = []
  setup.connector.on('relayStatus', status => statuses.push(status))
  await setup.connector.start()

  setup.relay.emit('frame', { version: 1, type: 'heartbeat', nowMs: 1234 })
  await setup.connector.idle()

  assert.deepEqual(statuses.at(-1), { status: 'connected', remoteNowMs: 1234 })
})

test('surfaces and acknowledges Telegram delivery receipts', async t => {
  const setup = fixture()
  t.after(() => setup.connector.close())
  const receipts = []
  setup.connector.on('deliveryReceipt', receipt => receipts.push(receipt))
  await setup.connector.start()

  setup.relay.emit('frame', {
    version: 1,
    type: 'delivery_receipt',
    receiptId: 'relay-delivery:batch-a',
    batchId: 'batch-a',
    jobIds: ['telegram:1'],
    status: 'failed',
    actions: [{
      actionId: 'relay-batch:batch-a:0000',
      status: 'failed',
      telegramMessageId: null,
      error: 'Telegram rejected the message',
    }],
  })
  await setup.connector.idle()

  assert.deepEqual(receipts, [{
    receiptId: 'relay-delivery:batch-a',
    batchId: 'batch-a',
    jobIds: ['telegram:1'],
    status: 'failed',
    actions: [{
      actionId: 'relay-batch:batch-a:0000',
      status: 'failed',
      telegramMessageId: null,
      error: 'Telegram rejected the message',
    }],
  }])
  assert.deepEqual(setup.relay.frames.at(-1), {
    version: 1,
    type: 'delivery_recorded',
    receiptId: 'relay-delivery:batch-a',
  })
})

test('injects failed delivery receipts into the next trusted owner turn', async t => {
  const setup = fixture()
  t.after(() => setup.connector.close())
  await setup.connector.start()

  setup.relay.emit('frame', {
    version: 1,
    type: 'delivery_receipt',
    receiptId: 'relay-delivery:failed-batch',
    batchId: 'failed-batch',
    jobIds: ['telegram:failed'],
    status: 'failed',
    actions: [{
      actionId: 'relay-batch:failed-batch:0000',
      conversationKey: '-100123',
      status: 'failed',
      telegramMessageId: null,
      error: 'job result response target is not in the current batch',
    }],
  })
  await setup.connector.idle()

  setup.relay.emit('frame', ownerDmBatch())
  await setup.connector.idle()

  const started = setup.app.calls.find(call => call.method === 'turn/start')
  const context = JSON.parse(
    started.params.additionalContext.telegram_delivery_failures.value,
  )
  assert.match(context.rule, /not confirmed delivered/u)
  assert.equal(context.receipts.length, 1)
  assert.equal(context.receipts[0].receiptId, 'relay-delivery:failed-batch')
  assert.equal(context.receipts[0].actions[0].telegramMessageId, null)
  assert.equal(
    context.receipts[0].actions[0].error,
    'job result response target is not in the current batch',
  )
})

test('labels a legacy relay correction without teaching the retired rule', async t => {
  const setup = fixture()
  t.after(() => setup.connector.close())
  await setup.connector.start()

  setup.relay.emit('frame', ownerDmBatch())
  await setup.connector.idle()
  setup.app.emit('notification:item/completed', {
    threadId: 'thread-a',
    turnId: 'turn-tg',
    item: {
      type: 'agentMessage',
      phase: 'final_answer',
      text: JSON.stringify({ decision: 'skip', targets: [] }),
    },
  })
  setup.app.emit('notification:turn/completed', {
    threadId: 'thread-a',
    turn: { id: 'turn-tg', status: 'completed' },
  })
  await setup.connector.idle()

  setup.relay.emit('frame', {
    version: 1,
    type: 'job_recorded',
    batchId: 'batch:telegram:owner',
    jobIds: ['telegram:owner'],
    status: 'completed',
    outputCorrections: [{
      correctionId: 'batch:telegram:owner:reply-to-latest:0',
      type: 'reply_to_latest_normalized',
      conversationKey: '42',
      messageId: '12',
      appliedAction: 'send',
      appliedMessageId: null,
    }],
  })
  await setup.connector.idle()

  const nextBatch = ownerDmBatch()
  nextBatch.batch.batchId = 'batch:telegram:owner-next'
  nextBatch.batch.jobs[0].jobId = 'telegram:owner-next'
  nextBatch.batch.jobs[0].payload.telegramContext.messageId = '13'
  setup.relay.emit('frame', nextBatch)
  await setup.connector.idle()

  const started = setup.app.calls.filter(call => call.method === 'turn/start').at(-1)
  const context = JSON.parse(
    started.params.additionalContext.telegram_output_corrections.value,
  )
  assert.match(context.rule, /already delivered/u)
  assert.match(context.rule, /Do not resend/u)
  assert.match(context.rule, /first 30 seconds/u)
  assert.match(context.rule, /reply to any exact batch message after/u)
  assert.deepEqual(context.corrections, [{
    correctionId: 'batch:telegram:owner:reply-to-latest:0',
    type: 'reply_to_latest_normalized',
    conversationKey: '42',
    messageId: '12',
    appliedAction: 'send',
    appliedMessageId: null,
  }])
})

test('does not disclose pending delivery failures to an untrusted group turn', async t => {
  const setup = fixture()
  t.after(() => setup.connector.close())
  await setup.connector.start()

  setup.relay.emit('frame', {
    version: 1,
    type: 'delivery_receipt',
    receiptId: 'relay-delivery:private-failure',
    batchId: 'private-failure',
    jobIds: ['telegram:private-failure'],
    status: 'failed',
    actions: [{
      actionId: 'relay-batch:private-failure:0000',
      conversationKey: '42',
      status: 'failed',
      telegramMessageId: null,
      error: 'private delivery detail',
    }],
  })
  await setup.connector.idle()

  setup.relay.emit('frame', privateGroupBatch())
  await setup.connector.idle()

  const started = setup.app.calls.find(call => call.method === 'turn/start')
  assert.equal(
    Object.hasOwn(started.params.additionalContext, 'telegram_delivery_failures'),
    false,
  )
})

test('surfaces a relay-rejected result as a failed delivery receipt', async t => {
  const setup = fixture()
  t.after(() => setup.connector.close())
  const receipts = []
  setup.connector.on('deliveryReceipt', receipt => receipts.push(receipt))
  await setup.connector.start()

  setup.relay.emit('frame', privateGroupBatch())
  await setup.connector.idle()
  setup.relay.emit('frame', {
    version: 1,
    type: 'job_recorded',
    batchId: 'batch:telegram:private-group',
    jobIds: ['telegram:private-group'],
    status: 'failed',
    error: 'job result standalone target is not an approved conversation',
  })
  await setup.connector.idle()

  assert.deepEqual(receipts, [{
    receiptId: 'relay-result:batch:telegram:private-group',
    batchId: 'batch:telegram:private-group',
    jobIds: ['telegram:private-group'],
    status: 'failed',
    actions: [{
      actionId: 'relay-result:0',
      conversationKey: '-100123',
      status: 'failed',
      telegramMessageId: null,
      error: 'job result standalone target is not an approved conversation',
    }],
  }])
})

test('surfaces a transport disengage without touching the standalone Codex session', async t => {
  const setup = fixture()
  t.after(() => setup.connector.close())
  const statuses = []
  setup.connector.on('relayStatus', status => statuses.push(status))
  await setup.connector.start()

  setup.relay.emit('frame', { version: 1, type: 'transport_disengaged', atMs: 4_321 })
  await setup.connector.idle()

  assert.deepEqual(statuses.at(-1), { status: 'disengaged', remoteNowMs: 4_321 })
  assert.equal(setup.app.calls.filter(call => call.method === 'turn/start').length, 0)
})

test('returns an explicitly targeted reaction result without a text reply', async t => {
  const setup = fixture()
  t.after(() => setup.connector.close())
  await setup.connector.start()
  setup.relay.emit('frame', batch())
  await setup.connector.idle()

  setup.app.emit('notification:item/completed', {
    threadId: 'thread-a',
    turnId: 'turn-tg',
    item: {
      type: 'agentMessage',
      phase: 'final_answer',
      text: JSON.stringify(targeted('42', '11', 'react', '🗿')),
    },
  })
  setup.app.emit('notification:turn/completed', {
    threadId: 'thread-a',
    turn: { id: 'turn-tg', status: 'completed' },
  })
  await setup.connector.idle()

  assert.deepEqual(setup.relay.frames.at(-1), {
    version: 1,
    type: 'job_result',
    batchId: 'batch:telegram:1:telegram:2',
    turnId: 'turn-tg',
    result: {
      action: 'targeted',
      text: '',
      responses: [{
        conversationKey: '42',
        messageId: '11',
        action: 'react',
        text: '🗿',
        isBig: false,
      }],
      reason: 'model_selected_targeted',
    },
  })
})

test('forwards a subscribed terminal approval to Telegram and returns the decision', async t => {
  const setup = fixture()
  t.after(() => setup.connector.close())
  await setup.connector.start()

  setup.app.emit('request', {
    id: 91,
    method: 'item/commandExecution/requestApproval',
    params: {
      threadId: 'thread-a',
      turnId: 'turn-local',
      command: 'git push',
      cwd: '/workspace',
      reason: 'publish reviewed changes',
    },
  })
  await setup.connector.idle()

  const requestFrame = setup.relay.frames.find(frame => frame.type === 'approval_request')
  assert.equal(requestFrame.approval.method, 'item/commandExecution/requestApproval')
  assert.equal(requestFrame.approval.threadId, 'thread-a')
  assert.match(requestFrame.approval.detail, /git push/)

  setup.relay.emit('frame', {
    version: 1,
    type: 'approval_response',
    approvalId: requestFrame.approval.approvalId,
    decision: 'approve',
    reason: 'approved',
  })
  await setup.connector.idle()

  assert.deepEqual(setup.app.responses, [{ id: 91, result: { decision: 'accept' }, error: null }])
  assert.deepEqual(setup.relay.frames.at(-1), {
    version: 1,
    type: 'approval_recorded',
    approvalId: requestFrame.approval.approvalId,
  })
})
