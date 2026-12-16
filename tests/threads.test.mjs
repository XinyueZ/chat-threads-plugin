import test from 'node:test'
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import vm from 'node:vm'
import {
  findAnchorBoundary,
  handleForkRequest,
  handleValidateRequest,
  handleAnchorRequest,
  extractInheritedAnchor,
  handleDiscoverRequest,
  extractMainSummary,
  extractThreadFirstExchange,
  detectMainForkLinks,
  handleGraphSummariesRequest,
} from '../index.js'

const __dirname = dirname(fileURLToPath(import.meta.url))

function loadClientInternals() {
  const source = readFileSync(join(__dirname, '..', 'client.js'), 'utf8')
  let registered = null
  const prevWindow = globalThis.window
  globalThis.window = {
    __ModuleLoader__: {
      load(def) { registered = def },
    },
  }
  try {
    vm.runInThisContext(source)
  } finally {
    if (prevWindow === undefined) delete globalThis.window
    else globalThis.window = prevWindow
  }
  assert.ok(registered, 'client.js should register via __ModuleLoader__.load')
  const fakeReact = {
    Fragment: Symbol.for('react.fragment'),
    createElement: () => null,
    memo: fn => fn,
    useCallback: fn => fn,
    useEffect: () => {},
    useMemo: fn => fn(),
    useRef: v => ({ current: v }),
    useState: v => [typeof v === 'function' ? v() : v, () => {}],
    useSyncExternalStore: (_sub, get) => get(),
  }
  const fakeReactDom = { createPortal: (node) => node }
  // DSH __ModuleLoader__ invokes factory(require) with 1 arg and consumes its return value.
  const exportsObj = registered.factory((mod) => {
    if (mod === 'react') return fakeReact
    if (mod === 'react-dom') return fakeReactDom
    throw new Error(`Unexpected require: ${mod}`)
  })
  assert.equal(typeof exportsObj?.apply, 'function', 'factory(require) must return { apply, ... }')
  return exportsObj.__test
}

function createMemoryStorage() {
  const map = new Map()
  return {
    getItem(k) { return map.has(k) ? map.get(k) : null },
    setItem(k, v) { map.set(k, String(v)) },
    removeItem(k) { map.delete(k) },
    dump() { return Object.fromEntries(map.entries()) },
  }
}

test('client store: recursive subtree counts match A -> T -> B -> F -> C -> J (A=3, B=2, C=1)', () => {
  const { createThreadsStore, getLineage, computeNextLabelAndColor } = loadClientInternals()
  const storage = createMemoryStorage()
  const store = createThreadsStore(storage)

  // Main session reply A opens thread T
  const metaT = computeNextLabelAndColor(store.getSnapshot(), 'main-1', null)
  assert.equal(metaT.label, 'T1')
  const thrT = store.add({
    id: 'thr-T', rootSessionId: 'main-1', parentSessionId: 'main-1', parentThreadId: null,
    anchorMessageId: 'msg-A', threadSessionId: 'sess-T', ...metaT, createdAt: 100,
  })
  assert.equal(store.getSubtreeCount('main-1', 'msg-A'), 1)

  // Inside T, reply B opens thread F
  const metaF = computeNextLabelAndColor(store.getSnapshot(), 'main-1', thrT)
  assert.equal(metaF.label, 'T1.1')
  assert.notEqual(metaF.colorIndex, thrT.colorIndex)
  const thrF = store.add({
    id: 'thr-F', rootSessionId: 'main-1', parentSessionId: 'sess-T', parentThreadId: thrT.id,
    anchorMessageId: 'msg-B', threadSessionId: 'sess-F', ...metaF, createdAt: 200,
  })
  assert.equal(store.getSubtreeCount('main-1', 'msg-A'), 2)
  assert.equal(store.getSubtreeCount('sess-T', 'msg-B'), 1)

  // Inside F, reply C opens thread J
  const metaJ = computeNextLabelAndColor(store.getSnapshot(), 'main-1', thrF)
  assert.equal(metaJ.label, 'T1.1.1')
  assert.notEqual(metaJ.colorIndex, thrF.colorIndex)
  const thrJ = store.add({
    id: 'thr-J', rootSessionId: 'main-1', parentSessionId: 'sess-F', parentThreadId: thrF.id,
    anchorMessageId: 'msg-C', threadSessionId: 'sess-J', ...metaJ, createdAt: 300,
  })

  // Exact counts requested by user: A=3, B=2, C=1
  assert.equal(store.getSubtreeCount('main-1', 'msg-A'), 3)
  assert.equal(store.getSubtreeCount('sess-T', 'msg-B'), 2)
  assert.equal(store.getSubtreeCount('sess-F', 'msg-C'), 1)
  assert.equal(store.getSubtreeCount('sess-J', 'msg-none'), 0)

  // Lineage order is root -> leaf
  const lineageJ = getLineage(store.getSnapshot(), thrJ.id)
  assert.deepEqual(lineageJ.map(x => x.label), ['T1', 'T1.1', 'T1.1.1'])

  // Second branch inside T (reply B2 -> F2)
  const metaF2 = computeNextLabelAndColor(store.getSnapshot(), 'main-1', thrT)
  assert.equal(metaF2.label, 'T1.2')
  store.add({
    id: 'thr-F2', rootSessionId: 'main-1', parentSessionId: 'sess-T', parentThreadId: thrT.id,
    anchorMessageId: 'msg-B2', threadSessionId: 'sess-F2', ...metaF2, createdAt: 400,
  })
  assert.equal(store.getSubtreeCount('main-1', 'msg-A'), 4)
  assert.equal(store.getSubtreeCount('sess-T', 'msg-B'), 2)
  assert.equal(store.getSubtreeCount('sess-T', 'msg-B2'), 1)
})

test('client store: enforces 1 direct thread per AI reply and supports cascade delete + reinstall reload', () => {
  const { createThreadsStore } = loadClientInternals()
  const storage = createMemoryStorage()
  const store = createThreadsStore(storage)

  const first = store.add({
    id: 'thr-1', rootSessionId: 'main-1', parentSessionId: 'main-1', parentThreadId: null,
    anchorMessageId: 'msg-1', threadSessionId: 'sess-1', label: 'T1', colorIndex: 0, depth: 1, createdAt: 10,
  })
  const duplicate = store.add({
    id: 'thr-dup', rootSessionId: 'main-1', parentSessionId: 'main-1', parentThreadId: null,
    anchorMessageId: 'msg-1', threadSessionId: 'sess-dup', label: 'T2', colorIndex: 1, depth: 1, createdAt: 20,
  })
  assert.equal(duplicate.id, first.id)
  assert.equal(store.getSnapshot().items.length, 1)

  // Add nested child, simulate uninstall + reinstall by creating a fresh store over same storage
  store.add({
    id: 'thr-1-1', rootSessionId: 'main-1', parentSessionId: 'sess-1', parentThreadId: 'thr-1',
    anchorMessageId: 'msg-2', threadSessionId: 'sess-1-1', label: 'T1.1', colorIndex: 1, depth: 2, createdAt: 30,
  })
  const reinstalled = createThreadsStore(storage)
  assert.equal(reinstalled.getSubtreeCount('main-1', 'msg-1'), 2)
  assert.equal(reinstalled.getSubtreeCount('sess-1', 'msg-2'), 1)

  // Cascade delete removes parent and child together
  const removed = reinstalled.removeCascade('thr-1')
  assert.deepEqual(removed.sort(), ['thr-1', 'thr-1-1'])
  assert.equal(reinstalled.getSnapshot().items.length, 0)
})

test('client store: pruneInvalid cascades to orphaned descendants', () => {
  const { createThreadsStore } = loadClientInternals()
  const storage = createMemoryStorage()
  const store = createThreadsStore(storage)

  store.add({
    id: 'thr-A', rootSessionId: 'main-1', parentSessionId: 'main-1', parentThreadId: null,
    anchorMessageId: 'msg-A', threadSessionId: 'sess-A', label: 'T1', colorIndex: 0, depth: 1, createdAt: 1,
  })
  store.add({
    id: 'thr-B', rootSessionId: 'main-1', parentSessionId: 'sess-A', parentThreadId: 'thr-A',
    anchorMessageId: 'msg-B', threadSessionId: 'sess-B', label: 'T1.1', colorIndex: 1, depth: 2, createdAt: 2,
  })
  store.add({
    id: 'thr-keep', rootSessionId: 'main-1', parentSessionId: 'main-1', parentThreadId: null,
    anchorMessageId: 'msg-K', threadSessionId: 'sess-K', label: 'T2', colorIndex: 2, depth: 1, createdAt: 3,
  })

  const pruned = store.pruneInvalid(['thr-A'])
  assert.deepEqual(pruned.sort(), ['thr-A', 'thr-B'])
  assert.deepEqual(store.getSnapshot().items.map(x => x.id), ['thr-keep'])
})

test('client store: customColor persists in localStorage and overrides default palette', () => {
  const { createThreadsStore, normalizeHexColor, resolveThreadPalette } = loadClientInternals()
  assert.equal(normalizeHexColor('#abc'), '#AABBCC')
  assert.equal(normalizeHexColor('#14b8a6'), '#14B8A6')
  assert.equal(normalizeHexColor('invalid'), null)

  const storage = createMemoryStorage()
  const store = createThreadsStore(storage)
  const thr = store.add({
    id: 'thr-c1', rootSessionId: 'main-1', parentSessionId: 'main-1', parentThreadId: null,
    anchorMessageId: 'msg-c1', threadSessionId: 'sess-c1', label: 'T1', colorIndex: 0, depth: 1, createdAt: 10,
  })
  assert.equal(thr.customColor, null)
  assert.equal(resolveThreadPalette(thr).bright, '#3B82F6')

  store.update('thr-c1', { customColor: '#14b8a6' })
  const reloaded = createThreadsStore(storage)
  const updated = reloaded.getSnapshot().byId.get('thr-c1')
  assert.equal(updated.customColor, '#14B8A6')
  assert.equal(resolveThreadPalette(updated).bright, '#14B8A6')

  reloaded.update('thr-c1', { customColor: null })
  assert.equal(reloaded.getSnapshot().byId.get('thr-c1').customColor, null)
  assert.equal(resolveThreadPalette(reloaded.getSnapshot().byId.get('thr-c1')).bright, '#3B82F6')
})

test('dots rail helpers: chronological top-to-bottom sorting and 5-dot sliding pagination', () => {
  const { createThreadsStore, getDirectThreadsForSession, paginateThreadDots } = loadClientInternals()
  const store = createThreadsStore(createMemoryStorage())

  // Insert 12 direct threads in main-1 out of seq order + 1 nested thread in sess-1
  const seqs = [30, 10, 50, 20, 40, 80, 60, 70, 90, 110, 100, 120]
  seqs.forEach((seq, idx) => {
    store.add({
      id: `thr-${idx + 1}`, rootSessionId: 'main-1', parentSessionId: 'main-1', parentThreadId: null,
      anchorMessageId: `msg-${idx + 1}`, anchorSeq: seq, threadSessionId: `sess-${idx + 1}`,
      label: `T${idx + 1}`, colorIndex: idx % 8, depth: 1, createdAt: 1000 + idx,
    })
  })
  store.add({
    id: 'thr-nested', rootSessionId: 'main-1', parentSessionId: 'sess-1', parentThreadId: 'thr-1',
    anchorMessageId: 'msg-n1', anchorSeq: 5, threadSessionId: 'sess-n1', label: 'T1.1', colorIndex: 2, depth: 2, createdAt: 2000,
  })

  // Main stream lists only its 12 direct threads sorted ascending by anchorSeq
  const mainList = getDirectThreadsForSession(store.getSnapshot(), 'main-1')
  assert.equal(mainList.length, 12)
  assert.deepEqual(mainList.map(x => x.anchorSeq), [10, 20, 30, 40, 50, 60, 70, 80, 90, 100, 110, 120])

  // Thread sess-1 lists only its own 1 direct nested thread
  const subList = getDirectThreadsForSession(store.getSnapshot(), 'sess-1')
  assert.equal(subList.length, 1)
  assert.equal(subList[0].id, 'thr-nested')

  // Page 0: first 5 dots (seqs 10..50), hasPrev=false, hasNext=true, remainingBelow=7
  const p0 = paginateThreadDots(mainList, 0, 5)
  assert.equal(p0.totalPages, 3)
  assert.deepEqual(p0.items.map(x => x.anchorSeq), [10, 20, 30, 40, 50])
  assert.equal(p0.hasPrev, false)
  assert.equal(p0.hasNext, true)
  assert.equal(p0.remainingBelow, 7)

  // Page 1: next 5 dots (seqs 60..100), hasPrev=true, hasNext=true
  const p1 = paginateThreadDots(mainList, 1, 5)
  assert.deepEqual(p1.items.map(x => x.anchorSeq), [60, 70, 80, 90, 100])
  assert.equal(p1.hasPrev, true)
  assert.equal(p1.hasNext, true)
  assert.equal(p1.remainingAbove, 5)
  assert.equal(p1.remainingBelow, 2)

  // Page 2: final 2 dots (seqs 110, 120), hasPrev=true, hasNext=false
  const p2 = paginateThreadDots(mainList, 2, 5)
  assert.deepEqual(p2.items.map(x => x.anchorSeq), [110, 120])
  assert.equal(p2.hasPrev, true)
  assert.equal(p2.hasNext, false)
  assert.equal(p2.remainingBelow, 0)
})

test('panel width clamping: allows wide viewport resizing and falls back safely', () => {
  const { clampPanelWidth, DEFAULT_PANEL_WIDTH, MIN_PANEL_WIDTH } = loadClientInternals()
  assert.equal(clampPanelWidth(100, 1440), MIN_PANEL_WIDTH)
  assert.equal(clampPanelWidth(920, 1440), 920)
  assert.equal(clampPanelWidth(2500, 1440), Math.round(1440 * 0.92))
  assert.equal(clampPanelWidth(900, 800), 900)
  assert.equal(clampPanelWidth('bad', 1440), DEFAULT_PANEL_WIDTH)
})

test('golden ratio default layout: 61.8% Main : 38.2% Threads equally divided with 280px floor', () => {
  const { computeGoldenLayout, MIN_PANEL_WIDTH, GOLDEN_MAJOR } = loadClientInternals()

  // 1 panel on 1400px workspace: exact 61.8% Main + 38.2% Thread (sums to 1400px)
  const one = computeGoldenLayout(1400, 1)
  assert.equal(one.mainWidth, Math.round(1400 * GOLDEN_MAJOR))
  assert.equal(one.mainWidth + one.panelWidth, 1400)

  // 2 panels on wide 2000px workspace: Main ≈ 1236px, Threads budget = 764px -> 382px each (exact equal split)
  const twoWide = computeGoldenLayout(2000, 2)
  assert.equal(twoWide.mainWidth, Math.round(2000 * GOLDEN_MAJOR))
  assert.equal(twoWide.panelWidth, Math.floor((2000 - twoWide.mainWidth) / 2))
  assert.ok(twoWide.panelWidth > MIN_PANEL_WIDTH)

  // 3 panels on 1200px workspace: budget 458 / 3 = 152 < 280 -> floors at MIN_PANEL_WIDTH (280px) each
  const three = computeGoldenLayout(1200, 3)
  assert.equal(three.mainWidth, Math.round(1200 * GOLDEN_MAJOR))
  assert.equal(three.panelWidth, MIN_PANEL_WIDTH)
})

test('openPanelsStore: Option B independent columns appended right and closed individually', () => {
  const { createOpenPanelsStore } = loadClientInternals()
  const storage = createMemoryStorage()
  const panels = createOpenPanelsStore(storage)

  panels.open('main-1', 'thr-T1')
  panels.open('main-1', 'thr-T1-1')
  panels.open('main-1', 'thr-T2')
  assert.deepEqual(panels.getSnapshot().byRoot['main-1'], ['thr-T1', 'thr-T1-1', 'thr-T2'])

  // Closing parent thr-T1 keeps child thr-T1-1 and sibling thr-T2 open!
  panels.close('main-1', 'thr-T1')
  assert.deepEqual(panels.getSnapshot().byRoot['main-1'], ['thr-T1-1', 'thr-T2'])

  // Re-opening already open panel does not duplicate, bumps focusSignal
  const prevSeq = panels.getSnapshot().focusSignal.seq
  panels.open('main-1', 'thr-T2')
  assert.deepEqual(panels.getSnapshot().byRoot['main-1'], ['thr-T1-1', 'thr-T2'])
  assert.equal(panels.getSnapshot().focusSignal.seq, prevSeq + 1)
  assert.equal(panels.getSnapshot().focusSignal.threadId, 'thr-T2')

  // openChain sets exact left-to-right lineage order (Main | Parent... | Target) and focuses Target
  panels.openChain('main-1', ['thr-T1', 'thr-T1-1', 'thr-T1-1-1'])
  assert.deepEqual(panels.getSnapshot().byRoot['main-1'], ['thr-T1', 'thr-T1-1', 'thr-T1-1-1'])
  assert.equal(panels.getSnapshot().focusSignal.threadId, 'thr-T1-1-1')
})

test('host findAnchorBoundary: aligns completed turn/end and cuts cleanly mid-turn', () => {
  const events = [
    { seq: 0, type: 'session/start', data: {} },
    { seq: 1, type: 'user/message', data: { content: 'hi' } },
    { seq: 2, type: 'assistant/message', data: { message: { id: 'm1', content: [{ type: 'text', text: 'step 1' }] } } },
    { seq: 3, type: 'tool/call', data: {} },
    { seq: 4, type: 'assistant/message', data: { message: { id: 'm2', content: [{ type: 'text', text: 'final answer' }] } } },
    { seq: 5, type: 'turn/end', data: {} },
    { seq: 6, type: 'user/message', data: { content: 'later question' } },
  ]

  // Intermediate reply cuts right at seq 2 (does NOT include tool call or m2)
  const mid = findAnchorBoundary(events, { anchorMessageId: 'm1' })
  assert.equal(mid.anchorSeq, 2)
  assert.equal(mid.boundarySeq, 2)
  assert.equal(mid.anchorText, 'step 1')

  // Final reply before turn/end advances cleanly to seq 5 (excludes seq 6)
  const end = findAnchorBoundary(events, { anchorMessageId: 'm2' })
  assert.equal(end.anchorSeq, 4)
  assert.equal(end.boundarySeq, 5)
  assert.equal(end.anchorText, 'final answer')
})

test('host handleForkRequest: forks both main AND nested side sessions, refuses subagent', async () => {
  let disposedCount = 0
  const forkCalls = []
  const createdAgents = []
  const attachedToWorkspace = []

  const sessionsMap = {
    'main-1': {
      header: { id: 'main-1', origin: undefined },
      projections: { values: { agentPreset: 'default' } },
      events: [
        { seq: 0, type: 'user/message', data: { content: 'q1' } },
        { seq: 1, type: 'assistant/message', data: { message: { id: 'm-main', content: 'Main reply' } } },
        { seq: 2, type: 'turn/end', data: {} },
      ],
    },
    'side-1': {
      header: { id: 'side-1', origin: 'side', parentSession: 'main-1' },
      projections: { values: { agentPreset: 'default' } },
      events: [
        { seq: 0, type: 'user/message', data: { content: 'q1' } },
        { seq: 1, type: 'assistant/message', data: { message: { id: 'm-main', content: 'Main reply' } } },
        { seq: 2, type: 'session/end-seed', data: { inherited: true } },
        { seq: 3, type: 'user/message', data: { content: 'thread q' } },
        { seq: 4, type: 'assistant/message', data: { message: { id: 'm-side', content: 'Nested reply' } } },
        { seq: 5, type: 'turn/end', data: {} },
      ],
    },
    'sub-1': {
      header: { id: 'sub-1', origin: 'subagent', parentSession: 'main-1' },
      events: [
        { seq: 0, type: 'assistant/message', data: { message: { id: 'm-sub', content: 'Sub' } } },
      ],
    },
  }

  const mockCtx = {
    get(key) { return this[key] },
    sessionQuery: {
      async observeSession(id) {
        const rec = sessionsMap[id]
        if (!rec) {
          const err = new Error('not found'); err.code = 'SESSION_QUERY_SESSION_NOT_FOUND'; throw err
        }
        return {
          ...rec,
          data: {
            async fork(childId, opts) {
              forkCalls.push({ sourceId: id, childId, opts })
              return { childId, opts }
            },
          },
          [Symbol.dispose]() { disposedCount += 1 },
        }
      },
      async traceSession(id) {
        if (id === 'side-1') return { ancestors: [{ header: { id: 'main-1' } }] }
        return { ancestors: [] }
      },
    },
    agents: {
      async createFromData(data, opts) { createdAgents.push({ data, opts }) },
    },
    agentDefaultModel: {
      currentSelection() { return { provider: 'deepseek', model: 'deepseek-chat' } },
    },
    workspaceRegistry: {
      list() {
        return [{
          id: 'ws-1',
          sessionIds: ['main-1'],
          async attachSession(sid) { attachedToWorkspace.push(sid) },
        }]
      },
    },
  }

  // 1. Fork from main session
  const r1 = await handleForkRequest(mockCtx, { sessionId: 'main-1', anchorMessageId: 'm-main' })
  assert.equal(r1.status, 200)
  assert.equal(r1.payload.ok, true)
  assert.equal(r1.payload.anchorText, 'Main reply')
  assert.equal(r1.payload.boundarySeq, 2)
  assert.equal(forkCalls[0].opts.meta.origin, 'side')
  assert.equal(forkCalls[0].opts.meta.parentSession, 'main-1')

  // 2. Fork from nested side session (recursive thread!)
  const r2 = await handleForkRequest(mockCtx, { sessionId: 'side-1', anchorMessageId: 'm-side' })
  assert.equal(r2.status, 200)
  assert.equal(r2.payload.ok, true)
  assert.equal(r2.payload.anchorText, 'Nested reply')
  assert.equal(r2.payload.boundarySeq, 5)
  assert.equal(forkCalls[1].opts.meta.origin, 'side')
  assert.equal(forkCalls[1].opts.meta.parentSession, 'side-1')
  assert.equal(attachedToWorkspace.length, 2)

  // 3. Subagent is refused
  const r3 = await handleForkRequest(mockCtx, { sessionId: 'sub-1', anchorMessageId: 'm-sub' })
  assert.equal(r3.status, 400)
  assert.equal(r3.payload.code, 'subagent-forbidden')

  // All 3 observations disposed cleanly
  assert.equal(disposedCount, 3)
})

test('host handleDiscoverRequest & client mergeDiscoveredThreads: recovers nested tree, prefers richer duplicate, respects tombstones', async () => {
  let disposed = 0
  const records = [
    { header: { id: 'main-1', createdAt: 100 } },
    { header: { id: 'side-empty-dup', origin: 'side', parentSession: 'main-1', createdAt: 200 } },
    { header: { id: 'side-rich', origin: 'side', parentSession: 'main-1', createdAt: 210 } },
    { header: { id: 'side-nested', origin: 'side', parentSession: 'side-rich', createdAt: 300 } },
    { header: { id: 'side-deleted', origin: 'side', parentSession: 'main-1', createdAt: 250 } },
  ]
  const eventsById = {
    'side-empty-dup': [
      { seq: 5, type: 'assistant/message', data: { turn: 2, message: { id: 'm-A', content: 'Answer A' } } },
      { seq: 6, type: 'session/end-seed', data: { inherited: true } },
    ],
    'side-rich': [
      { seq: 5, type: 'assistant/message', data: { turn: 2, message: { id: 'm-A', content: 'Answer A' } } },
      { seq: 6, type: 'session/end-seed', data: { inherited: true } },
      { seq: 7, type: 'user/message', data: { content: 'follow up' } },
      { seq: 8, type: 'assistant/message', data: { turn: 3, message: { id: 'm-B', content: 'Answer B' } } },
    ],
    'side-nested': [
      { seq: 8, type: 'assistant/message', data: { turn: 3, message: { id: 'm-B', content: 'Answer B' } } },
      { seq: 9, type: 'session/end-seed', data: { inherited: true } },
      { seq: 10, type: 'user/message', data: { content: 'deep dive' } },
    ],
    'side-deleted': [
      { seq: 12, type: 'assistant/message', data: { turn: 4, message: { id: 'm-D', content: 'Answer D' } } },
      { seq: 13, type: 'session/end-seed', data: { inherited: true } },
    ],
  }
  const mockCtx = {
    get(k) { return this[k] },
    sessionQuery: {
      async listSessions() { return records },
      async observeSession(id) {
        return { header: records.find(r => r.header.id === id).header, events: eventsById[id], [Symbol.dispose]() { disposed += 1 } }
      },
    },
  }

  const res = await handleDiscoverRequest(mockCtx, {})
  assert.equal(res.status, 200)
  assert.equal(res.payload.ok, true)
  assert.equal(disposed, 4)
  assert.deepEqual(res.payload.items.map(x => x.threadSessionId), ['side-rich', 'side-deleted', 'side-nested'])

  const { createThreadsStore, mergeDiscoveredThreads } = loadClientInternals()
  const store = createThreadsStore(createMemoryStorage())
  const count = mergeDiscoveredThreads(store, res.payload.items, new Set(['side-deleted']))
  assert.equal(count, 2)
  assert.equal(store.getSubtreeCount('main-1', 'm-A'), 2)
  assert.equal(store.getSubtreeCount('side-rich', 'm-B'), 1)
  assert.equal(store.getByAnchor('main-1', 'm-D'), undefined)
})

test('graph helpers: workspace filtering excludes archived/side/subagent and keeps 0-thread mains; radial layout expands & collapses cleanly', () => {
  const { createThreadsStore, selectWorkspaceMainSessions, computeInitialGraphLayout } = loadClientInternals()
  const workspacesSnap = {
    archivedSessionIds: ['main-archived'],
    items: [
      { workspaceId: 'ws-1', sessionIds: ['main-cur', 'main-other', 'main-archived', 'side-1', 'sub-1', 'main-blank'] },
      { workspaceId: 'ws-2', sessionIds: ['other-ws-main'] },
    ],
  }
  const sessionsSnap = {
    byId: {
      'main-cur': { id: 'main-cur', displayTitle: 'Current Main', updatedAt: 100 },
      'main-other': { id: 'main-other', displayTitle: 'Other Main (0 threads)', updatedAt: 200 },
      'main-archived': { id: 'main-archived', displayTitle: 'Archived Main', updatedAt: 300 },
      'side-1': { id: 'side-1', origin: 'side', displayTitle: 'Side Thread', updatedAt: 400 },
      'sub-1': { id: 'sub-1', origin: 'subagent', displayTitle: 'Subagent', updatedAt: 500 },
      'main-blank': { id: 'main-blank', displayTitle: 'Blank', blank: true, updatedAt: 600 },
      'other-ws-main': { id: 'other-ws-main', displayTitle: 'Outside WS', updatedAt: 700 },
    },
  }

  const mains = selectWorkspaceMainSessions(workspacesSnap, sessionsSnap, 'main-cur')
  assert.deepEqual(mains.map(m => m.id), ['main-cur', 'main-other'])
  assert.equal(mains[0].isCurrent, true)
  assert.equal(mains[1].isCurrent, false)

  const store = createThreadsStore(createMemoryStorage())
  store.add({
    id: 'thr-1', rootSessionId: 'main-cur', parentSessionId: 'main-cur', parentThreadId: null,
    anchorMessageId: 'm1', anchorSeq: 10, threadSessionId: 'side-1', label: 'T1', colorIndex: 0, depth: 1, createdAt: 10,
  })
  store.add({
    id: 'thr-1-1', rootSessionId: 'main-cur', parentSessionId: 'side-1', parentThreadId: 'thr-1',
    anchorMessageId: 'm2', anchorSeq: 20, threadSessionId: 'side-2', label: 'T1.1', colorIndex: 1, depth: 2, createdAt: 20,
  })

  const expandedPos = computeInitialGraphLayout(mains, store.getSnapshot(), new Set(['main-cur']))
  assert.ok(expandedPos['main:main-cur'])
  assert.ok(expandedPos['main:main-other'])
  assert.ok(expandedPos['thread:thr-1'])
  assert.ok(expandedPos['thread:thr-1-1'])

  const collapsedPos = computeInitialGraphLayout(mains, store.getSnapshot(), new Set())
  assert.ok(collapsedPos['main:main-cur'])
  assert.equal(collapsedPos['thread:thr-1'], undefined)
  assert.equal(collapsedPos['thread:thr-1-1'], undefined)
})

test('graph magnetic repulsion: separates overlapping cards/dots/favs to zero overlap and keeps pinned dragged node fixed', () => {
  const { stepMagneticRepulsion, resolveMagneticLayout } = loadClientInternals()

  // 1. Overlapping main card, thread dot, and favorite card at identical origin resolve cleanly apart
  const initial = {
    'main:m1': { x: 0, y: 0 },
    'thread:t1': { x: 10, y: 5 },
    'fav:f1': { x: -5, y: 8 },
  }
  const keys = ['main:m1', 'thread:t1', 'fav:f1']
  const settled = resolveMagneticLayout(initial, keys, { dotSizeMap: { 'thread:t1': 44 }, maxIterations: 60 })
  // Verify no pair remains overlapping
  const checkStep = stepMagneticRepulsion(settled, keys, { dotSizeMap: { 'thread:t1': 44 }, strength: 0.5 })
  assert.ok(checkStep.maxDelta < 1, `expected nodes cleanly separated (<1px rounding), got maxDelta=${checkStep.maxDelta}`)

  // 2. Pinned dragged node stays fixed while neighbor slides away like same-pole magnets
  const dragState = {
    'thread:dragged': { x: 100, y: 100 },
    'thread:neighbor': { x: 112, y: 100 },
  }
  const afterPush = stepMagneticRepulsion(dragState, ['thread:dragged', 'thread:neighbor'], {
    pinnedKeys: new Set(['thread:dragged']),
    strength: 0.5,
  })
  assert.deepEqual(afterPush.positions['thread:dragged'], { x: 100, y: 100 })
  assert.ok(afterPush.positions['thread:neighbor'].x > 112)
})

test('graph dot sizing: strictly turn-dominated (10 tiny turns > 9 huge turns), text breaks ties within same turn', () => {
  const { computeGraphDotSize } = loadClientInternals()
  assert.equal(computeGraphDotSize(0, 0), 24)

  // Same turn count: larger text yields larger dot
  const t3Short = computeGraphDotSize(3, 80)
  const t3Long = computeGraphDotSize(3, 50000)
  assert.ok(t3Long > t3Short, `expected ${t3Long} > ${t3Short}`)

  // Strict turn dominance: 10 turns with minimal text MUST beat 9 turns with massive text
  const t9Massive = computeGraphDotSize(9, 10_000_000)
  const t10Tiny = computeGraphDotSize(10, 10)
  assert.ok(t10Tiny > t9Massive, `expected 10 tiny turns (${t10Tiny}) > 9 massive turns (${t9Massive})`)

  // Also check 2 tiny turns > 1 massive turn
  assert.ok(computeGraphDotSize(2, 5) > computeGraphDotSize(1, 10_000_000))

  // Upper bound stays clamped at 56px
  assert.equal(computeGraphDotSize(100, 500_000), 56)
})

test('graph state persistence: saves and restores per-workspace node positions, zoom/pan view, and collapsed roots', () => {
  const { readGraphWorkspaceState, writeGraphWorkspaceState } = loadClientInternals()
  const storage = createMemoryStorage()

  const empty = readGraphWorkspaceState(storage, 'ws-1')
  assert.deepEqual(empty.positions, {})
  assert.equal(empty.view, null)
  assert.deepEqual(empty.collapsedRoots, [])

  writeGraphWorkspaceState(storage, 'ws-1', {
    positions: { 'main:m1': { x: 120.4, y: -45.6 }, 'thread:t1': { x: 310, y: 80 } },
    view: { x: 420, y: 180, scale: 1.35 },
    collapsedRoots: ['m2'],
  })
  writeGraphWorkspaceState(storage, 'ws-2', {
    positions: { 'main:m9': { x: 10, y: 20 } },
    view: { x: 50, y: 60, scale: 0.75 },
    collapsedRoots: [],
  })

  const ws1 = readGraphWorkspaceState(storage, 'ws-1')
  assert.deepEqual(ws1.positions['main:m1'], { x: 120, y: -46 })
  assert.deepEqual(ws1.positions['thread:t1'], { x: 310, y: 80 })
  assert.deepEqual(ws1.view, { x: 420, y: 180, scale: 1.35 })
  assert.deepEqual(ws1.collapsedRoots, ['m2'])

  const ws2 = readGraphWorkspaceState(storage, 'ws-2')
  assert.deepEqual(ws2.view, { x: 50, y: 60, scale: 0.75 })
})

test('graph favorites integration: links bookmarks to main, forked-main, and thread nodes; respects showFavorites toggle and persistence', () => {
  const {
    createThreadsStore,
    readFavoritesFromStorage,
    attachWorkspaceFavorites,
    computeInitialGraphLayout,
    readGraphWorkspaceState,
    writeGraphWorkspaceState,
  } = loadClientInternals()

  const storage = createMemoryStorage()
  storage.setItem('dsh:chat-favorites:v1', JSON.stringify({
    version: 1,
    items: [
      { id: 'main-1::m1', sessionId: 'main-1', messageId: 'm1', snippet: 'Main reply summary', userPrompt: 'Main prompt', createdAt: 10 },
      { id: 'side-1::m2', sessionId: 'side-1', messageId: 'm2', snippet: 'Thread reply summary', userPrompt: 'Thread prompt', createdAt: 20 },
      { id: 'other-ws::m9', sessionId: 'other-ws', messageId: 'm9', snippet: 'Other ws', userPrompt: 'Ignored', createdAt: 30 },
    ],
  }))

  const favs = readFavoritesFromStorage(storage)
  assert.equal(favs.length, 3)

  const store = createThreadsStore(storage)
  store.add({
    id: 'thr-1', rootSessionId: 'main-1', parentSessionId: 'main-1', parentThreadId: null,
    anchorMessageId: 'm-anchor', anchorSeq: 5, threadSessionId: 'side-1', label: 'T1', colorIndex: 0, depth: 1, createdAt: 10,
  })

  const mains = [{ id: 'main-1', title: 'Main 1', isCurrent: true }]
  const attached = attachWorkspaceFavorites(favs, mains, store.getSnapshot())
  assert.equal(attached.length, 2)
  const mainFav = attached.find(f => f.id === 'main-1::m1')
  const thrFav = attached.find(f => f.id === 'side-1::m2')
  assert.equal(mainFav.parentKind, 'main')
  assert.equal(mainFav.parentKey, 'main:main-1')
  assert.equal(thrFav.parentKind, 'thread')
  assert.equal(thrFav.parentKey, 'thread:thr-1')
  assert.equal(thrFav.rootSessionId, 'main-1')

  const layoutShown = computeInitialGraphLayout(mains, store.getSnapshot(), new Set(['main-1']), attached, true)
  assert.ok(layoutShown['fav:main-1::m1'])
  assert.ok(layoutShown['fav:side-1::m2'])

  const layoutHidden = computeInitialGraphLayout(mains, store.getSnapshot(), new Set(['main-1']), attached, false)
  assert.equal(layoutHidden['fav:main-1::m1'], undefined)
  assert.equal(layoutHidden['fav:side-1::m2'], undefined)

  writeGraphWorkspaceState(storage, 'ws-1', { positions: {}, view: null, collapsedRoots: [], showFavorites: false })
  assert.equal(readGraphWorkspaceState(storage, 'ws-1').showFavorites, false)
})

test('host handleGraphSummariesRequest: extracts main intro and thread first Q/A strictly after session/end-seed', async () => {
  let disposed = 0
  const eventsMap = {
    'main-1': [
      { seq: 0, type: 'session/start', data: {} },
      { seq: 1, type: 'user/message', data: { content: 'Build a thread graph view' } },
      { seq: 2, type: 'assistant/message', data: { message: { id: 'm0', content: 'Let me inspect files first.' } } },
      { seq: 3, type: 'tool/call', data: {} },
      { seq: 4, type: 'assistant/message', data: { message: { id: 'm1', content: 'Here is the complete Graph View architecture and full implementation plan.' } } },
      { seq: 5, type: 'turn/end', data: {} },
      { seq: 6, type: 'user/message', data: { content: 'Second turn question' } },
      { seq: 7, type: 'assistant/message', data: { message: { id: 'm2', content: 'Second turn reply should not overwrite Turn 1.' } } },
    ],
    'side-1': [
      { seq: 1, type: 'user/message', data: { content: 'Old inherited prompt' } },
      { seq: 2, type: 'assistant/message', data: { message: { id: 'm1', content: 'Old inherited answer' } } },
      { seq: 3, type: 'session/end-seed', data: { inherited: true } },
      { seq: 4, type: 'user/message', data: { content: 'How should drag physics work?' } },
      { seq: 5, type: 'assistant/message', data: { message: { id: 'm2', content: 'Drag main cards with followers and dots freely.' } } },
    ],
    'side-empty': [
      { seq: 1, type: 'user/message', data: { content: 'Old inherited prompt' } },
      { seq: 2, type: 'session/end-seed', data: { inherited: true } },
    ],
  }
  const mockCtx = {
    get(k) { return this[k] },
    sessionQuery: {
      async observeSession(id) {
        return { header: { id }, events: eventsMap[id], [Symbol.dispose]() { disposed += 1 } }
      },
    },
  }

  const res = await handleGraphSummariesRequest(mockCtx, {
    mainSessionIds: ['main-1'],
    threadSessionIds: ['side-1', 'side-empty'],
  })
  assert.equal(res.status, 200)
  assert.equal(res.payload.ok, true)
  assert.equal(res.payload.mains['main-1'].firstPrompt, 'Build a thread graph view')
  assert.equal(res.payload.mains['main-1'].firstReply, 'Here is the complete Graph View architecture and full implementation plan.')
  assert.equal(res.payload.threads['side-1'].firstQuestion, 'How should drag physics work?')
  assert.equal(res.payload.threads['side-1'].firstAnswer, 'Drag main cards with followers and dots freely.')
  assert.equal(res.payload.threads['side-1'].originQuestion, 'Old inherited prompt')
  assert.equal(res.payload.threads['side-1'].originAnswer, 'Old inherited answer')
  assert.equal(res.payload.threads['side-1'].originMessageId, 'm1')
  assert.equal(res.payload.threads['side-1'].originSeq, 2)
  assert.equal(res.payload.threads['side-1'].replyCount, 1)
  assert.ok(res.payload.threads['side-1'].charCount > 50)
  assert.equal(res.payload.threads['side-empty'].charCount, 0)
  assert.equal(res.payload.threads['side-empty'].firstQuestion, '')
  assert.equal(res.payload.threads['side-empty'].replyCount, 0)
  assert.equal(disposed, 3)
})

test('host detectMainForkLinks: detects direct and chained main-to-main forks by exact inherited prefix', () => {
  const shared1 = [
    { seq: 0, type: 'session/start', time: 100, data: {} },
    { seq: 1, type: 'user/message', time: 101, data: { content: 'hi' } },
    { seq: 2, type: 'assistant/message', time: 102, data: { message: { id: 'm1', content: 'hello' } } },
  ]
  const mainA = {
    id: 'main-A', createdAt: 100, events: [...shared1, { seq: 3, type: 'user/message', time: 120, data: { content: 'later in A' } }],
  }
  const mainB = {
    id: 'main-B', createdAt: 200, events: [...shared1, { seq: 3, type: 'session/end-seed', time: 200, data: { inherited: true } }, { seq: 4, type: 'user/message', time: 210, data: { content: 'branch B' } }],
  }
  const mainC = {
    id: 'main-C', createdAt: 300, events: [...mainB.events, { seq: 5, type: 'session/end-seed', time: 300, data: { inherited: true } }, { seq: 6, type: 'user/message', time: 310, data: { content: 'branch C from B' } }],
  }
  const mainUnrelated = {
    id: 'main-X', createdAt: 150, events: [{ seq: 0, type: 'session/start', time: 150, data: {} }],
  }
  const links = detectMainForkLinks([mainA, mainB, mainC, mainUnrelated])
  assert.deepEqual(links, [
    { parentId: 'main-A', childId: 'main-B', sharedEvents: 3 },
    { parentId: 'main-B', childId: 'main-C', sharedEvents: 5 },
  ])
})

test('host handleValidateRequest & handleAnchorRequest: verify parent, thread, and anchor existence', async () => {
  let disposed = 0
  const existing = {
    'main-1': [
      { seq: 1, type: 'assistant/message', data: { message: { id: 'm1', content: 'Hello world' } } },
    ],
    'thr-sess-1': [
      { seq: 0, type: 'session/end-seed', data: { inherited: true } },
    ],
  }
  const mockCtx = {
    get(k) { return this[k] },
    sessionQuery: {
      async observeSession(id) {
        if (!existing[id]) {
          const err = new Error('missing'); err.code = 'SESSION_QUERY_SESSION_NOT_FOUND'; throw err
        }
        return { header: { id }, events: existing[id], [Symbol.dispose]() { disposed += 1 } }
      },
    },
  }

  const val = await handleValidateRequest(mockCtx, {
    items: [
      { id: 'ok', parentSessionId: 'main-1', threadSessionId: 'thr-sess-1', anchorMessageId: 'm1' },
      { id: 'bad-anchor', parentSessionId: 'main-1', threadSessionId: 'thr-sess-1', anchorMessageId: 'deleted-msg' },
      { id: 'bad-thread', parentSessionId: 'main-1', threadSessionId: 'missing-sess', anchorMessageId: 'm1' },
      { id: 'bad-parent', parentSessionId: 'missing-parent', threadSessionId: 'thr-sess-1', anchorMessageId: 'm1' },
    ],
  })
  assert.equal(val.status, 200)
  assert.equal(val.payload.results.ok.valid, true)
  assert.equal(val.payload.results.ok.anchorText, 'Hello world')
  assert.equal(val.payload.results['bad-anchor'].valid, false)
  assert.equal(val.payload.results['bad-anchor'].reason, 'anchor-missing')
  assert.equal(val.payload.results['bad-thread'].valid, false)
  assert.equal(val.payload.results['bad-thread'].reason, 'thread-session-missing')
  assert.equal(val.payload.results['bad-parent'].valid, false)
  assert.equal(val.payload.results['bad-parent'].reason, 'parent-missing')
  // Cached observation: main-1 + thr-sess-1 observed once each -> 2 disposes
  assert.equal(disposed, 2)

  const anc = await handleAnchorRequest(mockCtx, { sessionId: 'main-1', anchorMessageId: 'm1' })
  assert.equal(anc.status, 200)
  assert.equal(anc.payload.anchorText, 'Hello world')
  assert.equal(disposed, 3)
})
