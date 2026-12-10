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
