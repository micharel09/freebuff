import { MAX_AGENT_STEPS_DEFAULT } from '@codebuff/common/constants/agents'
import { AGENT_MODE_TO_COST_MODE } from './utils/constants'

import { getAuthTokenDetails } from './utils/auth'
import { getCodebuffClient } from './utils/codebuff-client'
import { getAgentIdForMode } from './utils/freebuff-agent-selection'
import { logger } from './utils/logger'
import { loadAgentDefinitions } from './utils/local-agent-registry'
import { isSensitiveFile } from './utils/create-run-config'
import { releaseFreebuffSlot } from './utils/freebuff-session-api'
import { getFreebuffInstanceId } from './hooks/use-freebuff-session'
import { drainClientLogs } from './utils/log-shipper'

import type { AgentDefinition, RunState } from '@codebuff/sdk'
import type { PrintModeEvent } from '@codebuff/common/types/print-mode'
import type { FileFilter } from '@codebuff/sdk'

export type HeadlessOutputFormat = 'text' | 'json'

type RunHeadlessParams = {
  prompt: string
  outputFormat: HeadlessOutputFormat
  continueChat: boolean
  continueChatId?: string | null
}

/**
 * Establish a freebuff session (claiming a slot if none is active) so the
 * server admits chat requests. Returns true when a session is live.
 * Mirrors the TUI's admission gate without the React poll loop.
 */
async function ensureFreebuffSession(): Promise<boolean> {
  const { token } = getAuthTokenDetails()
  if (!token) {
    logger.error({}, 'Not authenticated. Run `freebuff login` first.')
    return false
  }

  const { callFreebuffSession } = await import('./utils/freebuff-session-api')
  const { useFreebuffSessionStore } = await import(
    './state/freebuff-session-store'
  )
  const { useFreebuffModelStore } = await import(
    './state/freebuff-model-store'
  )
  const { recordFreebuffInstanceOwner } = await import(
    './utils/freebuff-instance-owner'
  )
  const { getSelectedFreebuffModel } = await import(
    './state/freebuff-model-store'
  )

  const model = getSelectedFreebuffModel()

  // Probe existing session first: reuse an active slot instead of rotating it.
  try {
    const current = await callFreebuffSession('GET', token, {})
    if (current.status === 'active') {
      useFreebuffSessionStore.getState().setSession(current)
      useFreebuffModelStore.getState().setSelectedModel(current.model)
      recordFreebuffInstanceOwner(current.instanceId)
      return true
    }
    if (
      current.status === 'country_blocked' ||
      current.status === 'banned'
    ) {
      logger.error(
        {},
        `Freebuff session rejected: ${current.status}.`,
      )
      return false
    }
  } catch {
    // Fall through to POST; a failed probe shouldn't block a fresh claim.
  }

  // Claim a slot for the selected model.
  let session
  try {
    session = await callFreebuffSession('POST', token, { model })
  } catch (error) {
    logger.error(error, 'Failed to start a freebuff session.')
    return false
  }

  if (session.status === 'active') {
    useFreebuffSessionStore.getState().setSession(session)
    useFreebuffModelStore.getState().setSelectedModel(session.model)
    recordFreebuffInstanceOwner(session.instanceId)
    return true
  }

  if (session.status === 'model_locked') {
    // Another model holds the slot; release it and retry once.
    try {
      await callFreebuffSession('DELETE', token, {})
    } catch {
      // Best effort.
    }
    try {
      session = await callFreebuffSession('POST', token, { model })
    } catch (error) {
      logger.error(
        error,
        'Failed to start a freebuff session after releasing the locked slot.',
      )
      return false
    }
    if (session.status === 'active') {
      useFreebuffSessionStore.getState().setSession(session)
      useFreebuffModelStore.getState().setSelectedModel(session.model)
      recordFreebuffInstanceOwner(session.instanceId)
      return true
    }
  }

  if (session.status === 'country_blocked') {
    logger.error(
      {},
      `Freebuff is not available in your country${session.countryCode ? ` (${session.countryCode})` : ''}.`,
    )
    return false
  }

  logger.error(
    {},
    `Could not start a freebuff session: ${session.status}.`,
  )
  return false
}

/**
 * Run one prompt non-interactively and print the result to stdout.
 * Returns the process exit code.
 */
export async function runHeadless({
  prompt,
  outputFormat,
  continueChat,
  continueChatId,
}: RunHeadlessParams): Promise<number> {
  const { token } = getAuthTokenDetails()
  if (!token) {
    logger.error({}, 'Not authenticated. Run `freebuff login` first.')
    return 1
  }

  const ok = await ensureFreebuffSession()
  if (!ok) {
    return 1
  }

  const client = await getCodebuffClient()
  if (!client) {
    logger.error({}, 'Failed to initialize the CLI client.')
    return 1
  }

  const agentDefinitions = loadAgentDefinitions()
  const agentId = getAgentIdForMode('LITE')
  const agent: AgentDefinition | string =
    agentDefinitions.find((definition) => definition.id === agentId) ??
    agentId

  const writeText = (text: string) => {
    if (outputFormat === 'json') {
      process.stdout.write(JSON.stringify({ type: 'text', text }) + '\n')
    } else {
      process.stdout.write(text)
    }
  }

  const previousRunState = continueChat
    ? (await import('./utils/run-state-storage'))
        .loadMostRecentChatState(continueChatId ?? undefined)?.runState ?? null
    : null

  const abortController = new AbortController()
  const onSignal = () => abortController.abort()
  process.once('SIGINT', onSignal)

  const freebuffInstanceId = getFreebuffInstanceId()

  const runConfig = {
    logger,
    agent,
    prompt,
    previousRun: previousRunState ?? undefined,
    agentDefinitions,
    maxAgentSteps: MAX_AGENT_STEPS_DEFAULT,
    handleStreamChunk: (chunk: unknown) => {
      if (typeof chunk === 'string') {
        writeText(chunk)
      } else if (
        outputFormat === 'text' &&
        chunk &&
        typeof chunk === 'object' &&
        'type' in chunk &&
        chunk.type === 'subagent_chunk' &&
        'chunk' in chunk &&
        typeof chunk.chunk === 'string'
      ) {
        process.stdout.write(chunk.chunk)
      }
    },
    handleEvent: (event: PrintModeEvent) => {
      if (outputFormat === 'json') {
        // Root text streams as string chunks via handleStreamChunk; text
        // events would duplicate it. Emit everything else so json consumers
        // can follow the run (same set the TUI's event handler processes).
        if (event.type !== 'text') {
          process.stdout.write(JSON.stringify(event) + '\n')
        }
      }
    },
    signal: abortController.signal,
    costMode: AGENT_MODE_TO_COST_MODE['LITE'],
    extraCodebuffMetadata: freebuffInstanceId
      ? { freebuff_instance_id: freebuffInstanceId }
      : undefined,
    fileFilter: ((filePath: string) => {
      if (isSensitiveFile(filePath)) return { status: 'blocked' }
      return { status: 'allow' }
    }) satisfies FileFilter,
  }

  let runState: RunState
  try {
    runState = await client.run(runConfig)
  } catch (error) {
    process.removeListener('SIGINT', onSignal)
    logger.error(error, 'Headless run failed.')
    await releaseFreebuffSlot().catch(() => {})
    return 1
  }
  process.removeListener('SIGINT', onSignal)

  // Print the final structured output for json mode, and flush trailing text
  // (e.g. subagent text / tool results) in text mode.
  if (runState.output.type === 'error') {
    const message =
      runState.output.message ??
      'The agent returned an error without a message.'
    if (outputFormat === 'json') {
      process.stdout.write(JSON.stringify(runState.output) + '\n')
    } else {
      process.stderr.write(`Error: ${message}\n`)
    }
    await releaseFreebuffSlot().catch(() => {})
    return 1
  }

  if (outputFormat === 'json') {
    process.stdout.write(JSON.stringify(runState.output) + '\n')
  } else if (runState.output.type === 'structuredOutput') {
    process.stdout.write(
      runState.output.value
        ? JSON.stringify(runState.output.value, null, 2)
        : '',
    )
  }

  if (outputFormat === 'text') {
    process.stdout.write('\n')
  }

  await releaseFreebuffSlot().catch(() => {})
  await drainClientLogs().catch(() => {})
  return 0
}
