/**
 * Host half of @deepseek-ai/dsh-client-chat-threads.
 *
 * Registers lightweight JSON HTTP routes on `ctx.connection.fetch` so the Web client can:
 *   1. Fork any main OR side-conversation session at an exact AI reply boundary into a new
 *      `origin: "side"` session (enabling arbitrary-depth recursive threads while staying
 *      hidden from the left workspace sidebar).
 *   2. Validate client-stored thread records against live/persisted Host sessions and verify
 *      that each anchor AI reply still exists (for clean reinstall "对号入座").
 *   3. Read the authoritative full text of an anchor AI reply on demand.
 */

import { randomUUID } from 'node:crypto'

export const name = 'chat-threads'

export const API_FORK_PATH = '/api/chat-threads/fork'
export const API_VALIDATE_PATH = '/api/chat-threads/validate'
export const API_ANCHOR_PATH = '/api/chat-threads/anchor'

const NO_STORE_HEADERS = { 'cache-control': 'no-store' }

export function extractAssistantText(content) {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return ''
  const parts = []
  for (const part of content) {
    if (!part || typeof part !== 'object') continue
    if (part.type === 'text' && typeof part.text === 'string' && part.text.trim()) {
      parts.push(part.text)
    }
  }
  return parts.join('\n')
}

export function getAssistantMessageId(ev) {
  if (!ev || ev.type !== 'assistant/message') return null
  const id = ev.data?.message?.id ?? ev.data?.messageId
  return typeof id === 'string' && id.trim() ? id.trim() : null
}

export function findAnchorBoundary(events, { anchorMessageId, atSeq } = {}) {
  if (!Array.isArray(events) || events.length === 0) return null
  let matchIdx = -1

  if (typeof anchorMessageId === 'string' && anchorMessageId.trim()) {
    const targetId = anchorMessageId.trim()
    for (let i = events.length - 1; i >= 0; i--) {
      if (getAssistantMessageId(events[i]) === targetId) {
        matchIdx = i
        break
      }
    }
  }

  if (matchIdx === -1 && typeof atSeq === 'number' && Number.isInteger(atSeq) && atSeq >= 0) {
    if (events[atSeq]?.seq === atSeq) {
      matchIdx = atSeq
    } else {
      matchIdx = events.findIndex(ev => ev?.seq === atSeq)
    }
  }

  if (matchIdx < 0 || !events[matchIdx]) return null
  const matched = events[matchIdx]
  const anchorSeq = matched.seq
  if (typeof anchorSeq !== 'number' || !Number.isInteger(anchorSeq) || anchorSeq < 0) return null

  let boundarySeq = anchorSeq
  if (matched.type === 'assistant/message') {
    const nextEv = events[matchIdx + 1]
    if (nextEv && nextEv.type === 'turn/end' && typeof nextEv.seq === 'number') {
      boundarySeq = nextEv.seq
    }
  }

  const resolvedMessageId = getAssistantMessageId(matched) ?? (typeof anchorMessageId === 'string' ? anchorMessageId.trim() : null)
  const anchorText = matched.type === 'assistant/message'
    ? extractAssistantText(matched.data?.message?.content ?? matched.data?.content)
    : ''

  return {
    boundarySeq,
    anchorSeq,
    anchorMessageId: resolvedMessageId,
    anchorText,
  }
}

function disposeObservation(obs) {
  if (!obs || typeof obs !== 'object') return
  try {
    if (typeof obs[Symbol.dispose] === 'function') {
      obs[Symbol.dispose]()
    } else if (typeof obs.dispose === 'function') {
      obs.dispose()
    }
  } catch {
    // Best-effort lease release.
  }
}

async function resolveForkWorkspace(ctx, sourceHeader) {
  const registry = ctx.get?.('workspaceRegistry') ?? ctx.workspaceRegistry
  if (!registry || typeof registry.list !== 'function') return undefined
  const workspaces = registry.list()
  if (!Array.isArray(workspaces) || workspaces.length === 0) return undefined
  const direct = workspaces.find(ws => Array.isArray(ws.sessionIds) && ws.sessionIds.includes(sourceHeader.id))
  if (direct !== undefined || !sourceHeader.parentSession) return direct
  const sessionQuery = ctx.get?.('sessionQuery') ?? ctx.sessionQuery
  if (!sessionQuery || typeof sessionQuery.traceSession !== 'function') return undefined
  try {
    const lineage = await sessionQuery.traceSession(sourceHeader.id)
    const ancestors = Array.isArray(lineage?.ancestors) ? lineage.ancestors : []
    for (const ancestor of ancestors) {
      const ancestorId = ancestor?.header?.id
      if (!ancestorId) continue
      const found = workspaces.find(ws => Array.isArray(ws.sessionIds) && ws.sessionIds.includes(ancestorId))
      if (found !== undefined) return found
    }
  } catch {
    // Fall through if lineage cannot be traced.
  }
  return undefined
}

async function composeAgentSetup(ctx, observation) {
  const presets = ctx.get?.('agentPresets') ?? ctx.agentPresets
  const requestedPreset = observation?.projections?.values?.agentPreset ?? observation?.header?.agentPreset
  if (!presets || typeof presets.resolve !== 'function' || typeof presets.mount !== 'function') {
    return { agentPreset: undefined, setup: undefined }
  }
  const resolved = await presets.resolve(requestedPreset)
  const resolvedId = resolved?.id
  if (!resolvedId) return { agentPreset: undefined, setup: undefined }
  return {
    agentPreset: resolvedId,
    setup: async (agentCtx) => {
      await presets.mount(agentCtx, resolvedId)
    },
  }
}

function buildAgentOptions(ctx) {
  const defaults = ctx.get?.('agentDefaultModel') ?? ctx.agentDefaultModel
  if (!defaults || typeof defaults.currentSelection !== 'function') return {}
  const snap = defaults.currentSelection() || {}
  return {
    provider: snap.provider,
    model: snap.model,
    ...(snap.reasoningEffort !== undefined ? { reasoningEffort: snap.reasoningEffort } : {}),
  }
}

export async function handleForkRequest(ctx, body) {
  const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : ''
  if (!sessionId) {
    return { status: 400, payload: { ok: false, code: 'bad-request', message: 'Missing sessionId.' } }
  }
  const anchorMessageId = typeof body?.anchorMessageId === 'string' ? body.anchorMessageId.trim() : undefined
  const atSeq = typeof body?.atSeq === 'number' && Number.isInteger(body.atSeq) && body.atSeq >= 0 ? body.atSeq : undefined
  if (!anchorMessageId && atSeq === undefined) {
    return { status: 400, payload: { ok: false, code: 'bad-request', message: 'Either anchorMessageId or atSeq is required.' } }
  }

  const sessionQuery = ctx.get?.('sessionQuery') ?? ctx.sessionQuery
  const agents = ctx.get?.('agents') ?? ctx.agents
  if (!sessionQuery || !agents) {
    return { status: 503, payload: { ok: false, code: 'service-unavailable', message: 'Session services are not ready.' } }
  }

  let observed
  try {
    observed = await sessionQuery.observeSession(sessionId)
  } catch (error) {
    const isNotFound = error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND'
    return {
      status: isNotFound ? 404 : 500,
      payload: {
        ok: false,
        code: isNotFound ? 'session-not-found' : 'observe-failed',
        message: error instanceof Error ? error.message : String(error),
      },
    }
  }

  try {
    if (observed.header?.origin === 'subagent') {
      return {
        status: 400,
        payload: { ok: false, code: 'subagent-forbidden', message: 'Cannot open a thread from a subagent session.' },
      }
    }

    const anchor = findAnchorBoundary(observed.events, { anchorMessageId, atSeq })
    if (!anchor) {
      return {
        status: 404,
        payload: { ok: false, code: 'anchor-not-found', message: 'Anchor AI reply not found in source session.' },
      }
    }

    const workspace = await resolveForkWorkspace(ctx, observed.header)
    const composition = await composeAgentSetup(ctx, observed)
    const childId = `session-${randomUUID()}`
    const meta = {
      origin: 'side',
      parentSession: sessionId,
      ...(composition.agentPreset ? { agentPreset: composition.agentPreset } : {}),
    }

    const childData = await observed.data.fork(childId, {
      at: anchor.boundarySeq,
      meta,
    })

    const createOpts = {
      mode: 'create',
      agentOptions: buildAgentOptions(ctx),
      ...(composition.setup ? { setup: composition.setup } : {}),
    }
    await agents.createFromData(childData, createOpts)

    if (workspace && typeof workspace.attachSession === 'function') {
      try {
        await workspace.attachSession(childId)
      } catch {
        // Non-fatal: thread session is still live and usable.
      }
    }

    return {
      status: 200,
      payload: {
        ok: true,
        sessionId: childId,
        boundarySeq: anchor.boundarySeq,
        anchorSeq: anchor.anchorSeq,
        anchorMessageId: anchor.anchorMessageId,
        anchorText: anchor.anchorText,
      },
    }
  } catch (error) {
    return {
      status: 500,
      payload: {
        ok: false,
        code: 'fork-failed',
        message: error instanceof Error ? error.message : String(error),
      },
    }
  } finally {
    disposeObservation(observed)
  }
}

export async function handleValidateRequest(ctx, body) {
  const items = Array.isArray(body?.items) ? body.items : []
  const sessionQuery = ctx.get?.('sessionQuery') ?? ctx.sessionQuery
  if (!sessionQuery) {
    return { status: 503, payload: { ok: false, code: 'service-unavailable', message: 'sessionQuery unavailable.' } }
  }

  const cache = new Map()
  const observeCached = async (sid) => {
    if (!sid || typeof sid !== 'string') return { exists: false, obs: null }
    if (cache.has(sid)) return cache.get(sid)
    try {
      const obs = await sessionQuery.observeSession(sid)
      const entry = { exists: true, obs }
      cache.set(sid, entry)
      return entry
    } catch (error) {
      const isNotFound = error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND'
      const entry = { exists: false, uncertain: !isNotFound, obs: null }
      cache.set(sid, entry)
      return entry
    }
  }

  const results = {}
  try {
    for (const item of items) {
      const id = typeof item?.id === 'string' ? item.id : ''
      if (!id) continue
      const parentCheck = await observeCached(item.parentSessionId)
      if (parentCheck.uncertain) {
        results[id] = { valid: true, uncertain: true }
        continue
      }
      if (!parentCheck.exists) {
        results[id] = { valid: false, reason: 'parent-missing' }
        continue
      }

      const threadCheck = await observeCached(item.threadSessionId)
      if (threadCheck.uncertain) {
        results[id] = { valid: true, uncertain: true }
        continue
      }
      if (!threadCheck.exists) {
        results[id] = { valid: false, reason: 'thread-session-missing' }
        continue
      }

      const anchor = findAnchorBoundary(parentCheck.obs.events, {
        anchorMessageId: item.anchorMessageId,
        atSeq: item.anchorSeq,
      })
      if (!anchor) {
        results[id] = { valid: false, reason: 'anchor-missing' }
        continue
      }

      results[id] = {
        valid: true,
        anchorSeq: anchor.anchorSeq,
        anchorText: anchor.anchorText,
      }
    }
    return { status: 200, payload: { ok: true, results } }
  } finally {
    for (const entry of cache.values()) {
      disposeObservation(entry.obs)
    }
    cache.clear()
  }
}

export async function handleAnchorRequest(ctx, body) {
  const sessionId = typeof body?.sessionId === 'string' ? body.sessionId.trim() : ''
  const anchorMessageId = typeof body?.anchorMessageId === 'string' ? body.anchorMessageId.trim() : undefined
  const atSeq = typeof body?.atSeq === 'number' && Number.isInteger(body.atSeq) ? body.atSeq : undefined
  if (!sessionId || (!anchorMessageId && atSeq === undefined)) {
    return { status: 400, payload: { ok: false, code: 'bad-request', message: 'Missing sessionId or anchor identifier.' } }
  }
  const sessionQuery = ctx.get?.('sessionQuery') ?? ctx.sessionQuery
  if (!sessionQuery) {
    return { status: 503, payload: { ok: false, code: 'service-unavailable', message: 'sessionQuery unavailable.' } }
  }
  let observed
  try {
    observed = await sessionQuery.observeSession(sessionId)
  } catch (error) {
    const isNotFound = error?.code === 'SESSION_QUERY_SESSION_NOT_FOUND'
    return { status: isNotFound ? 404 : 500, payload: { ok: false, exists: false } }
  }
  try {
    const anchor = findAnchorBoundary(observed.events, { anchorMessageId, atSeq })
    if (!anchor) {
      return { status: 404, payload: { ok: true, exists: false } }
    }
    return {
      status: 200,
      payload: {
        ok: true,
        exists: true,
        anchorSeq: anchor.anchorSeq,
        anchorMessageId: anchor.anchorMessageId,
        anchorText: anchor.anchorText,
      },
    }
  } finally {
    disposeObservation(observed)
  }
}

async function readJsonBody(request) {
  try {
    return await request.json()
  } catch {
    return null
  }
}

export function apply(ctx) {
  ctx.inject(['connection', 'sessionQuery', 'agents'], (scope) => {
    const connection = scope.connection
    if (!connection?.fetch?.register) return

    scope.effect(() => connection.fetch.register({
      path: API_FORK_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const body = await readJsonBody(request)
        if (!body || typeof body !== 'object') {
          return Response.json({ ok: false, code: 'bad-request', message: 'Invalid JSON body.' }, { status: 400, headers: NO_STORE_HEADERS })
        }
        const { status, payload } = await handleForkRequest(scope, body)
        return Response.json(payload, { status, headers: NO_STORE_HEADERS })
      },
    }), 'chat-threads: fork route')

    scope.effect(() => connection.fetch.register({
      path: API_VALIDATE_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const body = await readJsonBody(request)
        if (!body || typeof body !== 'object') {
          return Response.json({ ok: false, code: 'bad-request', message: 'Invalid JSON body.' }, { status: 400, headers: NO_STORE_HEADERS })
        }
        const { status, payload } = await handleValidateRequest(scope, body)
        return Response.json(payload, { status, headers: NO_STORE_HEADERS })
      },
    }), 'chat-threads: validate route')

    scope.effect(() => connection.fetch.register({
      path: API_ANCHOR_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const body = await readJsonBody(request)
        if (!body || typeof body !== 'object') {
          return Response.json({ ok: false, code: 'bad-request', message: 'Invalid JSON body.' }, { status: 400, headers: NO_STORE_HEADERS })
        }
        const { status, payload } = await handleAnchorRequest(scope, body)
        return Response.json(payload, { status, headers: NO_STORE_HEADERS })
      },
    }), 'chat-threads: anchor route')
  })
}
