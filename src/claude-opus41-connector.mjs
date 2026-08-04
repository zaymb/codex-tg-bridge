#!/usr/bin/env node

import { randomUUID } from 'node:crypto'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { dirname } from 'node:path'

import { loadTransportConfig } from './config.mjs'
import { isMainModule } from './main-module.mjs'
import { ProcessRelayClient } from './process-relay-client.mjs'
import { RELAY_PROTOCOL_VERSION } from './relay-protocol.mjs'
import { RELAY_RUNTIME_FINGERPRINT } from './runtime-fingerprint.mjs'
import { createTransportRuntime } from './transport-runtime.mjs'
import { readApiKey, runClaudeTurn } from './claude-opus41-runner.mjs'


function required(env, name) {
  const value = env[name]?.trim()
  if (!value) throw new Error(`${name} is required`)
  return value
}

async function readSessionState(path) {
  try {
    const parsed = JSON.parse(await readFile(path, 'utf8'))
    if (typeof parsed.sessionId === 'string' && /^[0-9a-f-]{36}$/u.test(parsed.sessionId)) {
      return { sessionId: parsed.sessionId, initialized: parsed.initialized === true }
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  return { sessionId: randomUUID(), initialized: false }
}

async function saveSessionState(path, state) {
  await mkdir(dirname(path), { recursive: true })
  await writeFile(path, `${JSON.stringify(state, null, 2)}\n`, { mode: 0o600 })
}

function inbound(frame) {
  if (frame.type === 'job_batch' && frame.batch?.batchId && frame.batch.jobs?.length) {
    return { batchId: frame.batch.batchId, jobs: frame.batch.jobs }
  }
  if (frame.type === 'job' && frame.job?.jobId) {
    return { batchId: frame.job.jobId, jobs: [frame.job], legacy: true }
  }
  return null
}

function batchFrame(current, type, fields = {}) {
  return current.legacy
    ? { version: RELAY_PROTOCOL_VERSION, type, jobId: current.jobs[0].jobId, ...fields }
    : { version: RELAY_PROTOCOL_VERSION, type, batchId: current.batchId, ...fields }
}

export async function main(env = process.env) {
  const transportConfig = loadTransportConfig(env)
  const relayNode = required(env, 'OPUS41_RELAY_NODE')
  const relayScript = required(env, 'OPUS41_RELAY_SCRIPT')
  const runtimePath = required(env, 'OPUS41_RUNTIME')
  const systemPrompt = required(env, 'OPUS41_SYSTEM_PROMPT')
  const memoryPython = required(env, 'OPUS41_MEMORY_PYTHON')
  const memoryServer = required(env, 'OPUS41_MEMORY_SERVER')
  const statePath = required(env, 'OPUS41_SESSION_STATE')
  const home = required(env, 'OPUS41_HOME')
  const workdir = required(env, 'OPUS41_WORKDIR')
  const connectorId = randomUUID()
  const state = await readSessionState(statePath)
  const apiKey = await readApiKey()
  const controller = new AbortController()
  const relay = new ProcessRelayClient({
    command: relayNode,
    args: [relayScript],
    env,
  })
  const transport = await createTransportRuntime({ config: transportConfig })
  let current = null
  let claudeChildActive = false
  let currentTurnAbort = null
  let chain = Promise.resolve()

  const sendHeartbeat = () => relay.send({
    version: RELAY_PROTOCOL_VERSION,
    type: 'heartbeat',
    acceptingJobs: current === null,
  })

  const handleFrame = async frame => {
    if (!frame || frame.version !== RELAY_PROTOCOL_VERSION) {
      throw new Error('unsupported relay protocol version')
    }
    if (frame.type === 'ready' || frame.type === 'heartbeat') return
    if (frame.type === 'delivery_receipt') {
      relay.send({
        version: RELAY_PROTOCOL_VERSION,
        type: 'delivery_recorded',
        receiptId: frame.receiptId,
      })
      return
    }
    if (frame.type === 'interrupt_request') {
      currentTurnAbort?.abort()
      relay.send({
        version: RELAY_PROTOCOL_VERSION,
        type: 'interrupt_recorded',
        requestId: frame.requestId,
        status: claudeChildActive ? 'interrupt_pending' : 'idle',
      })
      return
    }
    if (frame.type === 'job_recorded') {
      current = null
      sendHeartbeat()
      return
    }
    if (frame.type === 'error') throw new Error(`relay error: ${frame.message}`)
    const received = inbound(frame)
    if (!received) return
    if (current) throw new Error('received a second Telegram batch while busy')
    current = received
    const turnId = randomUUID()
    relay.send(batchFrame(current, 'job_accepted', {
      threadId: state.sessionId,
      turnId,
    }))
    claudeChildActive = true
    currentTurnAbort = new AbortController()
    try {
      const result = await runClaudeTurn({
        jobs: current.jobs,
        sessionId: state.sessionId,
        initialized: state.initialized,
        apiKey,
        runtimePath,
        baseSystemPromptPath: systemPrompt,
        memoryPython,
        memoryServer,
        home,
        cwd: workdir,
        signal: currentTurnAbort.signal,
      })
      state.initialized = true
      await saveSessionState(statePath, state)
      const conversationKey = String(current.jobs.at(-1).conversationKey)
      relay.send(batchFrame(current, 'job_result', {
        turnId,
        result: {
          action: 'targeted',
          text: '',
          responses: [{
            action: 'send',
            conversationKey,
            messageId: null,
            text: result.text,
            isBig: false,
          }],
        },
      }))
    } catch (error) {
      relay.send(batchFrame(current, 'job_failed', {
        turnId,
        error: error.message,
      }))
    } finally {
      claudeChildActive = false
      currentTurnAbort = null
    }
  }

  relay.on('frame', frame => {
    chain = chain.then(() => handleFrame(frame)).catch(error => controller.abort(error))
  })
  relay.on('error', error => controller.abort(error))

  await relay.connect({
    version: RELAY_PROTOCOL_VERSION,
    type: 'hello',
    sessionLabel: transportConfig.sessionLabel,
    runtimeFingerprint: RELAY_RUNTIME_FINGERPRINT,
    connectorId,
    codexSessionId: state.sessionId,
    acceptingJobs: true,
    capabilities: [],
  })
  const heartbeat = setInterval(sendHeartbeat, 5_000)
  heartbeat.unref?.()
  const stop = () => controller.abort()
  process.once('SIGINT', stop)
  process.once('SIGTERM', stop)
  console.log(JSON.stringify({
    level: 'info',
    event: 'opus41_telegram_ready',
    sessionId: state.sessionId,
  }))
  try {
    await transport.run({ signal: controller.signal })
    if (controller.signal.reason instanceof Error) throw controller.signal.reason
  } finally {
    clearInterval(heartbeat)
    process.off('SIGINT', stop)
    process.off('SIGTERM', stop)
    controller.abort()
    await Promise.allSettled([chain, relay.close()])
    transport.close()
  }
}

if (isMainModule(import.meta.url)) {
  try {
    await main()
  } catch (error) {
    console.error(JSON.stringify({
      level: 'error',
      event: 'opus41_telegram_fatal',
      error: { name: error.name, message: error.message },
    }))
    process.exitCode = 1
  }
}
