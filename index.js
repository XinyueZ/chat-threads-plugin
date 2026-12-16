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
export const API_DISCOVER_PATH = '/api/chat-threads/discover'
export const API_GRAPH_SUMMARIES_PATH = '/api/chat-threads/graph-summaries'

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

export function extractInheritedAnchor(events) {
  if (!Array.isArray(events) || events.length === 0) return null
  let seedIdx = -1
  for (let i = events.length - 1; i >= 0; i--) {
    const ev = events[i]
    if (ev?.type === 'session/end-seed' && ev.data?.inherited === true) {
      seedIdx = i
      break
    }
  }
  if (seedIdx <= 0) return null
  let anchorEv = null
  for (let j = seedIdx - 1; j >= 0; j--) {
    if (events[j]?.type === 'assistant/message' && getAssistantMessageId(events[j])) {
      anchorEv = events[j]
      break
    }
  }
  if (!anchorEv) return null
  const anchorMessageId = getAssistantMessageId(anchorEv)
  const anchorSeq = typeof anchorEv.seq === 'number' ? anchorEv.seq : null
  const anchorTurn = typeof anchorEv.data?.turn === 'number' ? anchorEv.data.turn : null
  const anchorText = extractAssistantText(anchorEv.data?.message?.content ?? anchorEv.data?.content)
  let newUserMessages = 0
  for (let k = seedIdx + 1; k < events.length; k++) {
    if (events[k]?.type === 'user/message') newUserMessages += 1
  }
  const newEventsAfterSeed = Math.max(0, events.length - seedIdx - 1)
  return {
    anchorMessageId,
    anchorSeq,
    anchorTurn,
    anchorText,
    newUserMessages,
    newEventsAfterSeed,
  }
}

export async function handleDiscoverRequest(ctx, body = {}) {
  const sessionQuery = ctx.get?.('sessionQuery') ?? ctx.sessionQuery
  if (!sessionQuery || typeof sessionQuery.listSessions !== 'function') {
    return { status: 503, payload: { ok: false, code: 'service-unavailable', message: 'sessionQuery.listSessions unavailable.' } }
  }

  const filterRootId = typeof body?.rootSessionId === 'string' && body.rootSessionId.trim()
    ? body.rootSessionId.trim()
    : null

  let records
  try {
    records = await sessionQuery.listSessions()
  } catch (error) {
    return {
      status: 500,
      payload: { ok: false, code: 'list-failed', message: error instanceof Error ? error.message : String(error) },
    }
  }

  const headerById = new Map()
  const sideRecords = []
  const childCountByParent = new Map()
  for (const rec of records || []) {
    const hdr = rec?.header
    if (!hdr?.id) continue
    headerById.set(hdr.id, hdr)
    if (hdr.origin === 'side' && typeof hdr.parentSession === 'string' && hdr.parentSession) {
      sideRecords.push(hdr)
      childCountByParent.set(hdr.parentSession, (childCountByParent.get(hdr.parentSession) || 0) + 1)
    }
  }

  const resolveLineageMeta = (hdr) => {
    const seen = new Set([hdr.id])
    let cursor = hdr.parentSession
    let depth = 0
    let rootId = null
    while (cursor && !seen.has(cursor)) {
      seen.add(cursor)
      const parentHdr = headerById.get(cursor)
      if (!parentHdr) return null
      depth += 1
      if (parentHdr.origin !== 'side' || !parentHdr.parentSession) {
        rootId = parentHdr.id
        break
      }
      cursor = parentHdr.parentSession
    }
    return rootId ? { rootSessionId: rootId, depth } : null
  }

  const rawDiscovered = []
  for (const hdr of sideRecords) {
    const lineageMeta = resolveLineageMeta(hdr)
    if (!lineageMeta) continue
    if (filterRootId && lineageMeta.rootSessionId !== filterRootId) continue
    let obs
    try {
      obs = await sessionQuery.observeSession(hdr.id)
      const anchor = extractInheritedAnchor(obs.events)
      if (!anchor || !anchor.anchorMessageId) continue
      rawDiscovered.push({
        threadSessionId: hdr.id,
        parentSessionId: hdr.parentSession,
        rootSessionId: lineageMeta.rootSessionId,
        depth: lineageMeta.depth,
        anchorMessageId: anchor.anchorMessageId,
        anchorSeq: anchor.anchorSeq,
        anchorTurn: anchor.anchorTurn,
        anchorText: anchor.anchorText,
        createdAt: typeof hdr.createdAt === 'number' && Number.isFinite(hdr.createdAt) ? hdr.createdAt : 0,
        hasChildren: (childCountByParent.get(hdr.id) || 0) > 0,
        newUserMessages: anchor.newUserMessages,
        newEventsAfterSeed: anchor.newEventsAfterSeed,
      })
    } catch {
      // Skip unreadable/corrupt sessions gracefully.
    } finally {
      disposeObservation(obs)
    }
  }

  // Deduplicate same (parentSessionId, anchorMessageId): prefer session with children, then more new messages, then newer.
  const byAnchor = new Map()
  const rankBetter = (candidate, current) => {
    if (candidate.hasChildren !== current.hasChildren) return candidate.hasChildren
    if (candidate.newUserMessages !== current.newUserMessages) return candidate.newUserMessages > current.newUserMessages
    if (candidate.newEventsAfterSeed !== current.newEventsAfterSeed) return candidate.newEventsAfterSeed > current.newEventsAfterSeed
    return candidate.createdAt > current.createdAt
  }
  for (const item of rawDiscovered) {
    const key = `${item.parentSessionId}::${item.anchorMessageId}`
    const prev = byAnchor.get(key)
    if (!prev || rankBetter(item, prev)) {
      byAnchor.set(key, item)
    }
  }

  // Sort parent-before-child (depth ascending, then createdAt ascending).
  const items = Array.from(byAnchor.values())
    .sort((a, b) => {
      if (a.depth !== b.depth) return a.depth - b.depth
      if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt
      return a.threadSessionId.localeCompare(b.threadSessionId)
    })
    .map(({ hasChildren: _h, newUserMessages: _u, newEventsAfterSeed: _e, ...clean }) => clean)

  return { status: 200, payload: { ok: true, items } }
}

function truncateText(text, maxLen) {
  if (typeof text !== 'string') return ''
  const cleaned = text.replace(/\s+/g, ' ').trim()
  if (cleaned.length <= maxLen) return cleaned
  return `${cleaned.slice(0, maxLen - 1).trimEnd()}…`
}

export function extractMainSummary(events) {
  if (!Array.isArray(events) || events.length === 0) return { firstPrompt: '', firstReply: '' }
  let firstPrompt = ''
  let firstReply = ''
  let seenFirstUser = false
  for (const ev of events) {
    if (ev?.type === 'user/message') {
      const srcKind = ev.data?.source?.kind
      if (srcKind === undefined || srcKind === 'user') {
        const txt = extractAssistantText(ev.data?.content)
        if (!seenFirstUser) {
          if (txt.trim()) {
            firstPrompt = truncateText(txt, 220)
            seenFirstUser = true
          }
        } else if (firstReply) {
          // Second user turn started and we already captured Turn 1 final AI reply.
          break
        }
      }
    } else if (ev?.type === 'assistant/message') {
      const txt = extractAssistantText(ev.data?.message?.content ?? ev.data?.content)
      // Keep updating through Turn 1 steps so the final substantive AI answer wins over short tool preambles.
      if (txt.trim()) firstReply = truncateText(txt, 680)
    } else if (ev?.type === 'turn/end' && seenFirstUser && firstReply) {
      break
    }
  }
  return { firstPrompt, firstReply }
}

export function extractSeedOriginTurn(events) {
  const empty = { originQuestion: '', originAnswer: '', originMessageId: null, originSeq: null, originTurn: null }
  if (!Array.isArray(events) || events.length === 0) return empty
  let seedIdx = -1
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]?.type === 'session/end-seed' && events[i].data?.inherited === true) {
      seedIdx = i
      break
    }
  }
  if (seedIdx <= 0) return empty
  let originAnswer = ''
  let originMessageId = null
  let originSeq = null
  let originTurn = null
  let answerIdx = seedIdx
  for (let j = seedIdx - 1; j >= 0; j--) {
    if (events[j]?.type === 'assistant/message') {
      const msgId = getAssistantMessageId(events[j])
      const txt = extractAssistantText(events[j].data?.message?.content ?? events[j].data?.content)
      if (txt.trim() || msgId) {
        originAnswer = truncateText(txt, 520)
        originMessageId = msgId
        originSeq = typeof events[j].seq === 'number' ? events[j].seq : null
        originTurn = typeof events[j].data?.turn === 'number' ? events[j].data.turn : null
        answerIdx = j
        break
      }
    }
  }
  let originQuestion = ''
  for (let k = answerIdx - 1; k >= 0; k--) {
    if (events[k]?.type === 'user/message') {
      const srcKind = events[k].data?.source?.kind
      if (srcKind === undefined || srcKind === 'user') {
        const txt = extractAssistantText(events[k].data?.content)
        if (txt.trim()) {
          originQuestion = truncateText(txt, 320)
          if (originSeq === null && typeof events[k].seq === 'number') originSeq = events[k].seq
          break
        }
      }
    }
  }
  return { originQuestion, originAnswer, originMessageId, originSeq, originTurn }
}

export function extractThreadFirstExchange(events) {
  if (!Array.isArray(events) || events.length === 0) return { firstQuestion: '', firstAnswer: '', replyCount: 0, charCount: 0 }
  let seedIdx = -1
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]?.type === 'session/end-seed' && events[i].data?.inherited === true) {
      seedIdx = i
      break
    }
  }
  const startIdx = seedIdx >= 0 ? seedIdx + 1 : 0
  let firstQuestion = ''
  let firstAnswer = ''
  let replyCount = 0
  let charCount = 0
  for (let i = startIdx; i < events.length; i++) {
    const ev = events[i]
    if (ev?.type === 'user/message') {
      const srcKind = ev.data?.source?.kind
      if (srcKind === undefined || srcKind === 'user') {
        replyCount += 1
        const txt = extractAssistantText(ev.data?.content)
        const trimmed = txt.trim()
        if (trimmed) {
          charCount += trimmed.length
          if (!firstQuestion) firstQuestion = truncateText(trimmed, 200)
        }
      }
    } else if (ev?.type === 'assistant/message') {
      const txt = extractAssistantText(ev.data?.message?.content ?? ev.data?.content)
      const trimmed = txt.trim()
      if (trimmed) {
        charCount += trimmed.length
        if (firstQuestion && !firstAnswer) firstAnswer = truncateText(trimmed, 260)
      }
    }
  }
  return { firstQuestion, firstAnswer, replyCount, charCount }
}

function eventForkFingerprint(ev) {
  if (!ev || typeof ev !== 'object') return ''
  const d = ev.data && typeof ev.data === 'object' ? ev.data : {}
  const mid = d.message?.id ?? d.messageId ?? ''
  return `${ev.seq ?? ''}|${ev.type ?? ''}|${ev.time ?? ''}|${mid}`
}

export function detectMainForkLinks(observedMains) {
  if (!Array.isArray(observedMains) || observedMains.length < 2) return []
  const prepared = observedMains.map((item) => {
    const events = Array.isArray(item.events) ? item.events : []
    let seedIdx = -1
    for (let i = events.length - 1; i >= 0; i--) {
      if (events[i]?.type === 'session/end-seed' && events[i].data?.inherited === true) {
        seedIdx = i
        break
      }
    }
    const sigs = events.map(eventForkFingerprint)
    return {
      id: item.id,
      createdAt: typeof item.createdAt === 'number' && Number.isFinite(item.createdAt) ? item.createdAt : 0,
      parentSession: typeof item.parentSession === 'string' && item.parentSession ? item.parentSession : null,
      seedIdx,
      sigs,
    }
  })

  const byId = new Map(prepared.map(p => [p.id, p]))
  const links = []

  for (const child of prepared) {
    if (child.parentSession && child.parentSession !== child.id && byId.has(child.parentSession)) {
      links.push({ parentId: child.parentSession, childId: child.id, sharedEvents: Math.max(0, child.seedIdx) })
      continue
    }
    if (child.seedIdx <= 0) continue
    const targetLen = child.seedIdx
    let bestParent = null
    let bestMatched = 0
    for (const cand of prepared) {
      if (cand.id === child.id) continue
      if (cand.createdAt > 0 && child.createdAt > 0 && cand.createdAt >= child.createdAt) continue
      if (cand.sigs.length < targetLen) continue
      // Fast-reject on first & last inherited event before checking exact prefix.
      if (cand.sigs[0] !== child.sigs[0] || cand.sigs[targetLen - 1] !== child.sigs[targetLen - 1]) continue
      let allMatch = true
      for (let i = 1; i < targetLen - 1; i++) {
        if (cand.sigs[i] !== child.sigs[i]) {
          allMatch = false
          break
        }
      }
      if (!allMatch) continue
      // Among exact full-prefix matches, prefer the closest ancestor (deepest seedIdx, else earliest created original).
      const candDepth = cand.seedIdx >= 0 ? cand.seedIdx : -1
      const bestDepth = bestParent ? (bestParent.seedIdx >= 0 ? bestParent.seedIdx : -1) : -2
      const isBetter = !bestParent
        || candDepth > bestDepth
        || (candDepth === bestDepth && cand.createdAt < bestParent.createdAt)
      if (isBetter) {
        bestParent = cand
        bestMatched = targetLen
      }
    }
    if (bestParent) {
      links.push({ parentId: bestParent.id, childId: child.id, sharedEvents: bestMatched })
    }
  }
  return links
}

export async function handleGraphSummariesRequest(ctx, body = {}) {
  const sessionQuery = ctx.get?.('sessionQuery') ?? ctx.sessionQuery
  if (!sessionQuery) {
    return { status: 503, payload: { ok: false, code: 'service-unavailable', message: 'sessionQuery unavailable.' } }
  }
  const mainSessionIds = Array.isArray(body?.mainSessionIds)
    ? Array.from(new Set(body.mainSessionIds.filter(id => typeof id === 'string' && id.trim()).map(id => id.trim()))).slice(0, 120)
    : []
  const threadSessionIds = Array.isArray(body?.threadSessionIds)
    ? Array.from(new Set(body.threadSessionIds.filter(id => typeof id === 'string' && id.trim()).map(id => id.trim()))).slice(0, 240)
    : []

  const mains = {}
  const threads = {}
  const observedMains = []

  for (const sid of mainSessionIds) {
    let obs
    try {
      obs = await sessionQuery.observeSession(sid)
      mains[sid] = extractMainSummary(obs.events)
      observedMains.push({
        id: sid,
        createdAt: obs.header?.createdAt ?? 0,
        parentSession: obs.header?.parentSession ?? null,
        events: obs.events,
      })
    } catch {
      mains[sid] = { firstPrompt: '', firstReply: '' }
    } finally {
      disposeObservation(obs)
    }
  }

  const observedById = new Map(observedMains.map(item => [item.id, item]))
  const forkLinks = detectMainForkLinks(observedMains).map((link) => {
    const childObs = observedById.get(link.childId)
    const origin = childObs ? extractSeedOriginTurn(childObs.events) : { originQuestion: '', originAnswer: '', originMessageId: null, originSeq: null, originTurn: null }
    return { ...link, ...origin }
  })

  for (const sid of threadSessionIds) {
    let obs
    try {
      obs = await sessionQuery.observeSession(sid)
      threads[sid] = {
        ...extractThreadFirstExchange(obs.events),
        ...extractSeedOriginTurn(obs.events),
      }
    } catch {
      threads[sid] = { firstQuestion: '', firstAnswer: '', replyCount: 0, charCount: 0, originQuestion: '', originAnswer: '' }
    } finally {
      disposeObservation(obs)
    }
  }

  return { status: 200, payload: { ok: true, mains, threads, forkLinks } }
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

    scope.effect(() => connection.fetch.register({
      path: API_DISCOVER_PATH,
      methods: ['POST', 'GET'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const body = request.method === 'POST' ? (await readJsonBody(request) || {}) : {}
        const { status, payload } = await handleDiscoverRequest(scope, body)
        return Response.json(payload, { status, headers: NO_STORE_HEADERS })
      },
    }), 'chat-threads: discover route')

    scope.effect(() => connection.fetch.register({
      path: API_GRAPH_SUMMARIES_PATH,
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async (request) => {
        const body = await readJsonBody(request) || {}
        const { status, payload } = await handleGraphSummariesRequest(scope, body)
        return Response.json(payload, { status, headers: NO_STORE_HEADERS })
      },
    }), 'chat-threads: graph summaries route')
  })
}
