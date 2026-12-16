/**
 * Browser client half of @deepseek-ai/dsh-client-chat-threads.
 *
 * Slack-like recursive thread mechanism for DeepSeek Harness Web UI:
 * - Adds a Thread button + subtree counter badge to `conversation.chat.assistant-actions`
 *   in both the main conversation and recursively inside every thread panel.
 * - Opens independent side-by-side thread panels appended to the right of the main
 *   conversation, each backed by a forked `origin: "side"` DSH session (hidden from the
 *   left sidebar) with exact recursive prefix context up to the anchor AI reply.
 * - Displays a Slack-style topic starter card (the anchor AI reply) above the folded
 *   native DSH conversation stream (only new messages inside the thread are shown).
 * - Renders vibrant color-coded lineage headers (Main › T1 › T1.1) so parent-child
 *   relationships across independent multi-column panels are unmistakable.
 * - Persists all thread records and anchor mappings in browser localStorage and validates
 *   anchor & session existence against the Host on load/reinstall ("对号入座").
 */

window.__ModuleLoader__.load({
  id: '@deepseek-ai/dsh-client-chat-threads',
  factory(require) {
    const React = require('react')
    const ReactDOM = require('react-dom')
    const {
      createElement: h,
      memo,
      useCallback,
      useEffect,
      useMemo,
      useRef,
      useState,
      useSyncExternalStore,
    } = React

    const NS = 'chatThreads'
    const STORAGE_KEY = 'dsh:chat-threads:v1'
    const OPEN_PANELS_KEY = 'dsh:chat-threads:open-panels:v1'
    const PANEL_WIDTH_KEY = 'dsh:chat-threads:panel-width:v1'
    const DELETED_THREADS_KEY = 'dsh:chat-threads:deleted:v1'
    const GRAPH_STATE_KEY = 'dsh:chat-threads:graph-state:v1'
    const FAVORITES_STORAGE_KEY = 'dsh:chat-favorites:v1'
    const FAV_ACCENT = '#F59E0B'
    const STYLE_ID = 'dsh-chat-threads-styles'
    const API_FORK_PATH = '/api/chat-threads/fork'
    const API_VALIDATE_PATH = '/api/chat-threads/validate'
    const API_ANCHOR_PATH = '/api/chat-threads/anchor'
    const API_DISCOVER_PATH = '/api/chat-threads/discover'
    const API_GRAPH_SUMMARIES_PATH = '/api/chat-threads/graph-summaries'
    const GRAPH_VIEW_ID = 'chat-threads-graph'
    const PANEL_CONV_SLOT = 'chatThreads.panel.conversation'
    const DEFAULT_PANEL_WIDTH = 440
    const MIN_PANEL_WIDTH = 280
    const MIN_MAIN_WIDTH = 360
    const MAX_PANEL_WIDTH_FALLBACK = 1600
    const GOLDEN_MAJOR = (Math.sqrt(5) - 1) / 2 // ≈ 0.618034 (Main conversation)
    const GOLDEN_MINOR = 1 - GOLDEN_MAJOR        // ≈ 0.381966 (All Thread panels combined)

    function getMaxPanelWidth(viewportWidth) {
      const vw = typeof viewportWidth === 'number' && Number.isFinite(viewportWidth) && viewportWidth > 0
        ? viewportWidth
        : (typeof window !== 'undefined' && Number.isFinite(window.innerWidth) ? window.innerWidth : MAX_PANEL_WIDTH_FALLBACK)
      return Math.max(960, Math.round(vw * 0.92))
    }

    function clampPanelWidth(rawWidth, viewportWidth) {
      const num = Number(rawWidth)
      if (!Number.isFinite(num)) return DEFAULT_PANEL_WIDTH
      return Math.max(MIN_PANEL_WIDTH, Math.min(getMaxPanelWidth(viewportWidth), Math.round(num)))
    }

    function computeGoldenLayout(containerWidth, panelCount) {
      const count = Math.max(1, Math.trunc(panelCount || 1))
      const totalW = typeof containerWidth === 'number' && Number.isFinite(containerWidth) && containerWidth > 0
        ? Math.floor(containerWidth)
        : 0
      if (totalW <= 0) {
        return { mainWidth: null, panelWidth: DEFAULT_PANEL_WIDTH }
      }
      const mainWidth = Math.max(MIN_MAIN_WIDTH, Math.round(totalW * GOLDEN_MAJOR))
      const threadBudget = Math.max(MIN_PANEL_WIDTH, totalW - mainWidth)
      const panelWidth = Math.max(MIN_PANEL_WIDTH, Math.floor(threadBudget / count))
      return { mainWidth, panelWidth }
    }
    const SNIPPET_MAX_CHARS = 96

    /* Vibrant, high-contrast lineage colors (crisp in both light & dark themes) */
    const COLOR_SWATCHES = [
      '#3B82F6', '#0EA5E9', '#06B6D4', '#14B8A6',
      '#10B981', '#22C55E', '#84CC16', '#EAB308',
      '#F59E0B', '#F97316', '#EF4444', '#F43F5E',
      '#EC4899', '#D946EF', '#8B5CF6', '#6366F1',
    ]

    function buildPaletteFromHex(hex, name = 'custom') {
      return {
        name,
        accent: hex,
        bright: hex,
        text: '#FFFFFF',
        soft: `color-mix(in srgb, ${hex} 14%, var(--dsw-alias-bg-base, #ffffff))`,
        border: `color-mix(in srgb, ${hex} 42%, transparent)`,
      }
    }

    /* Vibrant, high-contrast lineage colors (crisp in both light & dark themes) */
    const THREAD_PALETTE = [
      buildPaletteFromHex('#3B82F6', 'blue'),
      buildPaletteFromHex('#10B981', 'emerald'),
      buildPaletteFromHex('#F59E0B', 'amber'),
      buildPaletteFromHex('#F43F5E', 'rose'),
      buildPaletteFromHex('#8B5CF6', 'violet'),
      buildPaletteFromHex('#06B6D4', 'cyan'),
      buildPaletteFromHex('#F97316', 'orange'),
      buildPaletteFromHex('#D946EF', 'fuchsia'),
    ]

    const LOCALES = {
      zh: {
        'action.open': '打开 Thread',
        'action.start': '开启 Thread',
        'action.openWithCount': '打开 Thread（共 {n} 个线程）',
        'action.creating': '正在创建 Thread…',
        'action.failed': '创建 Thread 失败：{msg}',
        'panel.main': '主对话',
        'panel.starterLabel': '起始回答 · AI 回答',
        'panel.starterEmpty': '以该 AI 回答为起点展开 Thread 对话（已继承截至此处的完整上下文）',
        'panel.expand': '展开全文',
        'panel.collapse': '收起',
        'panel.jumpToAnchor': '点击跳转到启动该 Thread 的 AI 回答',
        'panel.close': '关闭面板（保留 Thread）',
        'panel.delete': '删除 Thread',
        'panel.deleteConfirm': '确认删除',
        'panel.deleteConfirmTitle': '再次点击确认删除该 Thread 及其所有子 Thread',
        'panel.subThreads': '当前 Thread 内包含 {n} 个嵌套子线程',
        'panel.focusMain': '回到主对话流',
        'panel.focusAncestor': '定位或打开 {label}',
        'panel.resize': '左右拖动自由调整宽度（双击恢复 61.8% : 38.2% 黄金分割）',
        'panel.loading': '正在加载 Thread 对话…',
        'panel.color': '自定义 Thread 颜色',
        'panel.colorCustom': '自定义',
        'panel.colorReset': '恢复默认',
        'rail.aria': 'Thread 快速跳转导航',
        'rail.prev': '上一页（前 {n} 个）',
        'rail.next': '下一页（后 {n} 个）',
        'rail.tipCount': '共 {n} 个线程',
        'rail.tipFallback': '点击跳转到该 AI 回答',
        'header.badge': 'Thread · {label}',
        'header.dockRight': '回到主对话并在右侧打开',
        'header.dockRightShort': '右侧展开',
        'graph.tabLabel': '图谱',
        'graph.expandAll': '全展开',
        'graph.collapseAll': '全收起',
        'graph.fitView': '适应画布',
        'graph.resetLayout': '重置排布',
        'graph.refresh': '刷新图谱数据',
        'graph.edgeThreadTitle': '派生 Thread 的问答',
        'graph.edgeForkTitle': '派生 Fork 对话的问答',
        'graph.edgeUserQ': '人类提问',
        'graph.edgeAiA': 'AI 回答',
        'graph.edgeEmpty': '暂无分叉点问答摘要',
        'graph.tipVolume': '{turns} 轮 · {chars} 字',
        'graph.statsWithFav': '{m} 个主对话 · {n} 个 Thread · {f} 条收藏',
        'graph.favToggle': '收藏',
        'graph.favToggleTitle': '显示或隐藏画布上的收藏品节点',
        'graph.favCount': '{n} 条收藏',
        'graph.favFallback': 'AI 回答收藏',
        'graph.favCardHint': '点击定位到该收藏的 AI 回答，拖拽可移动',
        'graph.edgeFavTitle': '收藏的 AI 回答',
        'graph.zoomIn': '放大',
        'graph.zoomOut': '缩小',
        'graph.stats': '{m} 个主对话 · {n} 个 Thread',
        'graph.current': '当前',
        'graph.noThreads': '暂无 Thread',
        'graph.threadCount': '{n} 个 Thread',
        'graph.noIntro': '暂无对话简介',
        'graph.cardPromptLabel': '提问',
        'graph.cardReplyLabel': '首个 AI 回答',
        'graph.openMain': '打开该主对话',
        'graph.cardToggleHint': '点击展开/收起 Threads，拖拽可移动节点',
        'graph.tipQ': '首个问题',
        'graph.tipA': 'AI 回答',
        'graph.tipEmpty': '该 Thread 尚未发起新提问',
        'graph.tipAnchor': '起始锚点',
        'graph.tipLoading': '正在加载摘要…',
        'graph.emptyWorkspace': '当前工作区暂无活跃主对话',
        'graph.dragHint': '拖拽画布平移 · 滚轮缩放 · 拖拽节点自由排布',
      },
      en: {
        'action.open': 'Open thread',
        'action.start': 'Start thread',
        'action.openWithCount': 'Open thread ({n} threads)',
        'action.creating': 'Creating thread…',
        'action.failed': 'Failed to create thread: {msg}',
        'panel.main': 'Main',
        'panel.starterLabel': 'Thread starter · AI reply',
        'panel.starterEmpty': 'Thread started from this AI reply (inherits full prefix context up to this point)',
        'panel.expand': 'Show full',
        'panel.collapse': 'Collapse',
        'panel.jumpToAnchor': 'Click to jump to the anchor AI reply',
        'panel.close': 'Close panel (keep thread)',
        'panel.delete': 'Delete thread',
        'panel.deleteConfirm': 'Confirm',
        'panel.deleteConfirmTitle': 'Click again to delete this thread and all nested threads',
        'panel.subThreads': 'Contains {n} nested thread(s) inside this thread',
        'panel.focusMain': 'Scroll to main conversation',
        'panel.focusAncestor': 'Focus or open {label}',
        'panel.resize': 'Drag to resize (double-click for 61.8% : 38.2% golden ratio)',
        'panel.loading': 'Loading thread conversation…',
        'panel.color': 'Customize thread color',
        'panel.colorCustom': 'Custom',
        'panel.colorReset': 'Reset',
        'rail.aria': 'Thread quick-jump rail',
        'rail.prev': 'Previous 5 ({n} above)',
        'rail.next': 'Next 5 ({n} more)',
        'rail.tipCount': '{n} thread(s)',
        'rail.tipFallback': 'Click to jump to this AI reply',
        'header.badge': 'Thread · {label}',
        'header.dockRight': 'Return to main stream and open in right panel',
        'header.dockRightShort': 'Dock right',
        'graph.tabLabel': 'Graph',
        'graph.expandAll': 'Expand all',
        'graph.collapseAll': 'Collapse all',
        'graph.fitView': 'Fit view',
        'graph.resetLayout': 'Reset layout',
        'graph.refresh': 'Refresh graph',
        'graph.edgeThreadTitle': 'Thread branch point',
        'graph.edgeForkTitle': 'Fork branch point',
        'graph.edgeUserQ': 'Human question',
        'graph.edgeAiA': 'AI reply',
        'graph.edgeEmpty': 'No branch-point Q&A available',
        'graph.tipVolume': '{turns} turn(s) · {chars} chars',
        'graph.statsWithFav': '{m} chats · {n} threads · {f} favs',
        'graph.favToggle': 'Favorites',
        'graph.favToggleTitle': 'Show or hide bookmarked reply nodes',
        'graph.favCount': '{n} fav(s)',
        'graph.favFallback': 'Bookmarked AI reply',
        'graph.favCardHint': 'Click to jump to this bookmarked reply, drag to move',
        'graph.edgeFavTitle': 'Bookmarked AI reply',
        'graph.zoomIn': 'Zoom in',
        'graph.zoomOut': 'Zoom out',
        'graph.stats': '{m} chats · {n} threads',
        'graph.current': 'Current',
        'graph.noThreads': 'No threads',
        'graph.threadCount': '{n} thread(s)',
        'graph.noIntro': 'No summary yet',
        'graph.cardPromptLabel': 'Prompt',
        'graph.cardReplyLabel': 'First AI reply',
        'graph.openMain': 'Open this conversation',
        'graph.cardToggleHint': 'Click to expand/collapse threads, drag to move',
        'graph.tipQ': 'First question',
        'graph.tipA': 'AI reply',
        'graph.tipEmpty': 'No follow-up question in this thread yet',
        'graph.tipAnchor': 'Starter reply',
        'graph.tipLoading': 'Loading summary…',
        'graph.emptyWorkspace': 'No active main conversations in this workspace',
        'graph.dragHint': 'Drag canvas to pan · Scroll to zoom · Drag any node freely',
      },
    }

    const STYLES = [
      /* Assistant reply Thread action button + vibrant subtree counter pill */
      `.dsh-thr-action { display: inline-flex; align-items: center; justify-content: center; gap: 4px; min-width: calc(28px + var(--dsh-content-font-delta, 0px)); height: calc(28px + var(--dsh-content-font-delta, 0px)); padding: 0 6px; border: none; border-radius: var(--dsw-radius-sm, 6px); background: transparent; color: var(--dsw-alias-label-tertiary); cursor: pointer; font: inherit; font-size: 12px; line-height: 1; transition: background-color 110ms ease, color 110ms ease, box-shadow 110ms ease; }`,
      `.dsh-thr-action svg { flex: none; width: calc(15px + var(--dsh-content-font-delta, 0px)); height: calc(15px + var(--dsh-content-font-delta, 0px)); }`,
      `@media (hover: hover) { .dsh-thr-action:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-secondary); } }`,
      `.dsh-thr-action[data-has-thread="true"] { color: var(--dsh-thr-accent, var(--dsw-alias-state-business-primary)); padding: 0 7px 0 6px; }`,
      `.dsh-thr-action[data-open="true"] { background: color-mix(in srgb, var(--dsh-thr-accent, #3B82F6) 16%, transparent); box-shadow: inset 0 0 0 1px color-mix(in srgb, var(--dsh-thr-accent, #3B82F6) 36%, transparent); }`,
      `@media (hover: hover) { .dsh-thr-action[data-has-thread="true"]:hover { background: color-mix(in srgb, var(--dsh-thr-accent, #3B82F6) 20%, transparent); color: var(--dsh-thr-accent, var(--dsw-alias-state-business-primary)); } }`,
      `.dsh-thr-action:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: -2px; }`,
      `.dsh-thr-action:disabled { opacity: 0.7; cursor: wait; }`,
      `.dsh-thr-action-count { display: inline-flex; align-items: center; justify-content: center; min-width: 16px; height: 16px; padding: 0 5px; border-radius: 999px; background: var(--dsh-thr-accent, #3B82F6); color: #FFFFFF; font-size: 11px; font-weight: 600; line-height: 1; font-variant-numeric: tabular-nums; }`,

      /* Horizontal multi-column workspace layout when one or more Thread Panels are open */
      `.dsh-threads-row-layout { flex-direction: row !important; align-items: stretch !important; overflow-x: auto !important; overflow-y: hidden !important; }`,
      `.dsh-threads-row-layout > [data-slot="main"] { flex: 1 0 460px !important; min-width: 420px !important; height: 100% !important; min-height: 0 !important; display: flex !important; flex-direction: column !important; }`,
      `.dsh-threads-row-layout[data-dsh-threads-golden="true"] > [data-slot="main"] { flex: 0 0 var(--dsh-thr-main-width, 61.8%) !important; width: var(--dsh-thr-main-width, 61.8%) !important; min-width: 360px !important; }`,
      `.dsh-threads-dock-host { flex: 0 0 auto; display: flex; flex-direction: row; align-items: stretch; height: 100%; min-height: 0; }`,
      `.dsh-threads-dock { display: flex; flex-direction: row; align-items: stretch; height: 100%; min-height: 0; }`,

      /* Individual Thread Panel */
      `.dsh-thr-panel { position: relative; flex: 0 0 auto; display: flex; flex-direction: column; height: 100%; min-height: 0; background: var(--dsw-alias-bg-base); border-left: 1px solid var(--dsw-alias-border-l2, rgba(128, 128, 128, 0.22)); box-sizing: border-box; overflow: hidden; }`,
      `.dsh-thr-panel-accent-bar { flex: none; height: 3px; width: 100%; background: var(--dsh-thr-accent, #3B82F6); }`,
      `@keyframes dsh-thr-flash { 0% { box-shadow: inset 0 0 0 3px var(--dsh-thr-accent, #3B82F6), 0 0 0 0 color-mix(in srgb, var(--dsh-thr-accent, #3B82F6) 55%, transparent); } 22% { box-shadow: inset 0 0 0 3px var(--dsh-thr-accent, #3B82F6), 0 0 28px color-mix(in srgb, var(--dsh-thr-accent, #3B82F6) 45%, transparent); } 75% { box-shadow: inset 0 0 0 2px color-mix(in srgb, var(--dsh-thr-accent, #3B82F6) 75%, transparent), 0 0 12px color-mix(in srgb, var(--dsh-thr-accent, #3B82F6) 22%, transparent); } 100% { box-shadow: inset 0 0 0 0 transparent, 0 0 0 0 transparent; } }`,
      `.dsh-thr-panel[data-flash="true"] { animation: dsh-thr-flash 1450ms ease-out; }`,

      /* Left & Right edge resize handles on every Thread Panel (generous 10px unclipped hit target) */
      `.dsh-thr-resize-handle { position: absolute; top: 0; bottom: 0; width: 10px; z-index: 15; cursor: col-resize; background: transparent; touch-action: none; user-select: none; }`,
      `.dsh-thr-resize-handle[data-side="left"] { left: 0; }`,
      `.dsh-thr-resize-handle[data-side="right"] { right: 0; }`,
      `.dsh-thr-resize-handle::after { content: ""; position: absolute; top: 0; bottom: 0; width: 3px; background: transparent; transition: background-color 120ms ease; }`,
      `.dsh-thr-resize-handle[data-side="left"]::after { left: 0; }`,
      `.dsh-thr-resize-handle[data-side="right"]::after { right: 0; }`,
      `.dsh-thr-resize-handle:hover::after, .dsh-thr-resize-handle[data-dragging="true"]::after { background: var(--dsh-thr-accent, #3B82F6); }`,
      `.dsh-thr-resize-badge { position: absolute; top: 50%; transform: translateY(-50%); z-index: 20; padding: 3px 8px; border-radius: 999px; background: var(--dsh-thr-accent, #3B82F6); color: #FFFFFF; font-size: 11px; font-weight: 700; font-variant-numeric: tabular-nums; box-shadow: 0 4px 14px rgba(0, 0, 0, 0.28); pointer-events: none; white-space: nowrap; }`,
      `.dsh-thr-resize-badge[data-side="left"] { left: 10px; }`,
      `.dsh-thr-resize-badge[data-side="right"] { right: 10px; }`,
      `.dsh-thr-panel .dsh-thr-rail-host { right: 14px; }`,

      /* Vibrant color-coded panel header */
      `.dsh-thr-header { flex: none; display: flex; flex-direction: column; gap: 5px; padding: 9px 12px 9px 14px; background: var(--dsh-thr-soft); border-bottom: 1px solid var(--dsh-thr-border); min-width: 0; }`,
      `.dsh-thr-header-top { display: flex; align-items: center; gap: 6px; min-width: 0; }`,
      `.dsh-thr-breadcrumbs { flex: 1; min-width: 0; display: flex; align-items: center; gap: 4px; flex-wrap: nowrap; overflow-x: auto; scrollbar-width: none; }`,
      `.dsh-thr-breadcrumbs::-webkit-scrollbar { display: none; }`,
      `.dsh-thr-crumb-main { flex: none; display: inline-flex; align-items: center; height: 21px; padding: 0 7px; border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.28)); border-radius: 999px; background: var(--dsw-alias-bg-base); color: var(--dsw-alias-label-secondary); font: inherit; font-size: 11px; font-weight: 600; cursor: pointer; white-space: nowrap; transition: background-color 100ms ease, color 100ms ease; }`,
      `@media (hover: hover) { .dsh-thr-crumb-main:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); } }`,
      `.dsh-thr-crumb-sep { flex: none; color: var(--dsw-alias-label-tertiary); font-size: 11px; user-select: none; }`,
      `.dsh-thr-crumb-pill { flex: none; display: inline-flex; align-items: center; gap: 4px; height: 21px; padding: 0 8px; border: 1.5px solid var(--pill-accent); border-radius: 999px; background: color-mix(in srgb, var(--pill-accent) 16%, var(--dsw-alias-bg-base)); color: var(--pill-accent); font: inherit; font-size: 11px; font-weight: 700; letter-spacing: 0.01em; cursor: pointer; white-space: nowrap; transition: filter 100ms ease, transform 100ms ease; }`,
      `@media (hover: hover) { .dsh-thr-crumb-pill:hover { filter: brightness(1.08); } }`,
      `.dsh-thr-crumb-pill[data-current="true"] { background: var(--pill-accent); color: #FFFFFF; border-color: var(--pill-accent); cursor: default; box-shadow: 0 1px 4px color-mix(in srgb, var(--pill-accent) 35%, transparent); }`,
      `.dsh-thr-header-actions { flex: none; display: flex; align-items: center; gap: 3px; }`,
      `.dsh-thr-subcount { flex: none; display: inline-flex; align-items: center; height: 20px; padding: 0 6px; border-radius: 999px; background: color-mix(in srgb, var(--dsh-thr-accent) 18%, transparent); color: var(--dsh-thr-accent); font-size: 11px; font-weight: 600; font-variant-numeric: tabular-nums; white-space: nowrap; cursor: help; }`,
      `@keyframes dsh-thr-tip-in { from { opacity: 0; transform: translate(-50%, 4px); } to { opacity: 1; transform: translate(-50%, 0); } }`,
      `.dsh-thr-tooltip { position: fixed; z-index: 10010; transform: translate(-50%, 0); max-width: 240px; padding: 6px 10px; border-radius: var(--dsw-radius-sm, 7px); background: var(--dsw-alias-bg-layer-2, #18181b); color: var(--dsw-alias-label-primary, #f4f4f5); border: 1px solid color-mix(in srgb, var(--dsh-thr-tip-accent, #3B82F6) 45%, var(--dsw-alias-border-l2, rgba(128,128,128,0.3))); box-shadow: 0 6px 20px rgba(0, 0, 0, 0.28); font-size: 12px; line-height: 1.4; white-space: nowrap; pointer-events: none; animation: dsh-thr-tip-in 130ms ease-out; }`,
      `.dsh-thr-icon-btn { display: inline-flex; align-items: center; justify-content: center; width: 26px; height: 26px; padding: 0; border: none; border-radius: var(--dsw-radius-sm, 6px); background: transparent; color: var(--dsw-alias-label-secondary); cursor: pointer; transition: background-color 100ms ease, color 100ms ease; }`,
      `@media (hover: hover) { .dsh-thr-icon-btn:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); } }`,
      `.dsh-thr-icon-btn:focus-visible, .dsh-thr-delete-confirm:focus-visible, .dsh-thr-starter-toggle:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: -2px; }`,
      `.dsh-thr-delete-confirm { display: inline-flex; align-items: center; height: 24px; padding: 0 8px; border: none; border-radius: var(--dsw-radius-sm, 6px); background: #DC2626; color: #FFFFFF; font: inherit; font-size: 11px; font-weight: 600; cursor: pointer; white-space: nowrap; }`,
      `@media (hover: hover) { .dsh-thr-delete-confirm:hover { background: #B91C1C; } }`,
      `.dsh-thr-header-title { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12px; line-height: 17px; color: var(--dsw-alias-label-secondary); cursor: pointer; border-radius: var(--dsw-radius-xs, 4px); transition: color 100ms ease; }`,
      `@media (hover: hover) { .dsh-thr-header-title:hover { color: var(--dsw-alias-label-primary); text-decoration: underline; text-underline-offset: 2px; } }`,

      /* Slack-style Thread Starter (Anchor AI Reply) card — click anywhere except Expand/Collapse to jump to anchor */
      `.dsh-thr-starter { flex: none; margin: 10px 12px 2px 12px; padding: 9px 11px 9px 12px; border-radius: var(--dsw-radius-md, 10px); border: 1px solid var(--dsh-thr-border); border-left: 3.5px solid var(--dsh-thr-accent); background: var(--dsh-thr-soft); display: flex; flex-direction: column; gap: 5px; min-width: 0; cursor: pointer; transition: filter 110ms ease, box-shadow 110ms ease, border-color 110ms ease; }`,
      `@media (hover: hover) { .dsh-thr-starter:hover { border-color: var(--dsh-thr-accent); box-shadow: 0 2px 8px color-mix(in srgb, var(--dsh-thr-accent) 18%, transparent); } }`,
      `@keyframes dsh-thr-jump-pulse { 0% { background-color: transparent; box-shadow: 0 0 0 0 transparent; } 16% { background-color: color-mix(in srgb, var(--dsh-thr-jump-accent, #3B82F6) 24%, transparent); box-shadow: 0 0 0 2px var(--dsh-thr-jump-accent, #3B82F6), 0 0 0 7px color-mix(in srgb, var(--dsh-thr-jump-accent, #3B82F6) 22%, transparent); } 70% { background-color: color-mix(in srgb, var(--dsh-thr-jump-accent, #3B82F6) 14%, transparent); box-shadow: 0 0 0 1.5px color-mix(in srgb, var(--dsh-thr-jump-accent, #3B82F6) 72%, transparent), 0 0 0 6px color-mix(in srgb, var(--dsh-thr-jump-accent, #3B82F6) 14%, transparent); } 100% { background-color: transparent; box-shadow: 0 0 0 0 transparent; } }`,
      `.dsh-thr-jump-highlight { border-radius: var(--dsw-radius-md, 10px); animation: dsh-thr-jump-pulse 1950ms ease-out; }`,
      `.dsh-thr-starter-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }`,
      `.dsh-thr-starter-badge { display: inline-flex; align-items: center; gap: 5px; font-size: 11px; font-weight: 600; color: var(--dsh-thr-accent); letter-spacing: 0.01em; }`,
      `.dsh-thr-starter-toggle { border: none; background: transparent; padding: 1px 6px; border-radius: var(--dsw-radius-xs, 4px); color: var(--dsh-thr-accent); font: inherit; font-size: 11px; font-weight: 600; cursor: pointer; }`,
      `@media (hover: hover) { .dsh-thr-starter-toggle:hover { background: color-mix(in srgb, var(--dsh-thr-accent) 14%, transparent); } }`,
      `.dsh-thr-starter-body { font-size: 13px; line-height: 1.5; color: var(--dsw-alias-label-primary); white-space: pre-wrap; word-break: break-word; overflow: hidden; }`,
      `.dsh-thr-starter-body[data-clamped="true"] { display: -webkit-box; -webkit-line-clamp: 4; -webkit-box-orient: vertical; }`,
      `.dsh-thr-starter-body[data-expanded="true"] { max-height: 36vh; overflow-y: auto; overscroll-behavior: contain; }`,

      /* Embedded native DSH conversation host inside Thread Panel */
      `.dsh-thr-conv-host { flex: 1; min-height: 0; min-width: 0; display: flex; flex-direction: column; position: relative; overflow: hidden; }`,
      `.dsh-thr-conv-host > [data-slot="chatThreads.panel.conversation"] { flex: 1; min-height: 0; min-width: 0; display: flex; flex-direction: column; }`,
      `.dsh-thr-conv-host [data-chat-flow-kind="inherited-history"] { display: none !important; }`,
      `.dsh-thr-loading { flex: 1; display: flex; align-items: center; justify-content: center; gap: 8px; color: var(--dsw-alias-label-tertiary); font-size: 13px; }`,

      /* Main conversation header tint & vibrant breadcrumb highlight when viewing a Thread full-screen (e.g. jumped from Favorites) */
      `[data-dsh-thread-header="true"] { background: linear-gradient(180deg, var(--dsh-thr-header-soft) 0%, transparent 100%) !important; box-shadow: inset 0 3px 0 0 var(--dsh-thr-header-accent) !important; border-bottom-color: var(--dsh-thr-header-border) !important; }`,
      `[data-dsh-thread-crumb="current"] { background: var(--dsh-thr-crumb-accent) !important; color: #FFFFFF !important; font-weight: 600 !important; border-radius: 999px !important; padding: 3px 11px !important; box-shadow: 0 1px 6px color-mix(in srgb, var(--dsh-thr-crumb-accent) 42%, transparent); }`,
      `[data-dsh-thread-crumb="ancestor"] { background: color-mix(in srgb, var(--dsh-thr-crumb-accent) 20%, transparent) !important; color: var(--dsh-thr-crumb-accent) !important; font-weight: 600 !important; border-radius: 999px !important; padding: 3px 10px !important; box-shadow: inset 0 0 0 1.5px color-mix(in srgb, var(--dsh-thr-crumb-accent) 55%, transparent); }`,
      `.dsh-thr-main-indicator { display: inline-flex; align-items: center; gap: 6px; flex: none; }`,
      `.dsh-thr-main-badge { display: inline-flex; align-items: center; gap: 4px; height: 22px; padding: 0 9px; border-radius: 999px; background: var(--dsh-thr-accent); color: #FFFFFF; font-size: 11px; font-weight: 700; letter-spacing: 0.01em; white-space: nowrap; box-shadow: 0 1px 5px color-mix(in srgb, var(--dsh-thr-accent) 38%, transparent); }`,
      `.dsh-thr-main-dock-btn { display: inline-flex; align-items: center; gap: 4px; height: 22px; padding: 0 8px; border: 1px solid var(--dsh-thr-border); border-radius: 999px; background: var(--dsh-thr-soft); color: var(--dsh-thr-accent); font: inherit; font-size: 11px; font-weight: 600; cursor: pointer; white-space: nowrap; transition: filter 110ms ease, background-color 110ms ease; }`,
      `@media (hover: hover) { .dsh-thr-main-dock-btn:hover { background: color-mix(in srgb, var(--dsh-thr-accent) 24%, var(--dsw-alias-bg-base)); filter: brightness(1.06); } }`,
      `.dsh-thr-main-dock-btn:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: -2px; }`,

      /* Title-bar Color Palette trigger & portalled popover */
      `.dsh-thr-color-btn { display: inline-flex; align-items: center; justify-content: center; width: 26px; height: 26px; padding: 0; border: none; border-radius: var(--dsw-radius-sm, 6px); background: transparent; cursor: pointer; transition: background-color 100ms ease, transform 100ms ease; }`,
      `@media (hover: hover) { .dsh-thr-color-btn:hover { background: var(--dsw-alias-interactive-bg-hover); } }`,
      `.dsh-thr-color-btn:focus-visible { outline: var(--dsw-focus-ring-width, 2px) solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: -2px; }`,
      `.dsh-thr-color-dot { width: 14px; height: 14px; border-radius: 999px; background: var(--dsh-thr-accent, #3B82F6); box-shadow: 0 0 0 2px var(--dsw-alias-bg-base, #fff), 0 0 0 3.2px color-mix(in srgb, var(--dsh-thr-accent, #3B82F6) 55%, transparent); }`,
      `.dsh-thr-color-popover { position: fixed; z-index: 10000; width: 196px; padding: 10px; border-radius: var(--dsw-radius-md, 10px); background: var(--dsw-alias-bg-layer-2, var(--dsw-alias-bg-base, #1f2937)); border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.28)); box-shadow: 0 10px 28px rgba(0, 0, 0, 0.28); display: flex; flex-direction: column; gap: 9px; box-sizing: border-box; }`,
      `.dsh-thr-color-grid { display: grid; grid-template-columns: repeat(4, 1fr); gap: 7px; justify-items: center; }`,
      `.dsh-thr-swatch { width: 24px; height: 24px; padding: 0; border: 2px solid transparent; border-radius: 999px; cursor: pointer; display: inline-flex; align-items: center; justify-content: center; transition: transform 100ms ease, box-shadow 100ms ease; }`,
      `@media (hover: hover) { .dsh-thr-swatch:hover { transform: scale(1.14); } }`,
      `.dsh-thr-swatch[data-selected="true"] { box-shadow: 0 0 0 2px var(--dsw-alias-bg-base, #1f2937), 0 0 0 4px var(--swatch-color); transform: scale(1.08); }`,
      `.dsh-thr-color-footer { display: flex; align-items: center; justify-content: space-between; gap: 6px; padding-top: 7px; border-top: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.2)); }`,
      `.dsh-thr-color-custom { display: inline-flex; align-items: center; gap: 6px; font-size: 11px; font-weight: 600; color: var(--dsw-alias-label-secondary); cursor: pointer; }`,
      `.dsh-thr-color-input { width: 22px; height: 22px; padding: 0; border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.3)); border-radius: 6px; background: transparent; cursor: pointer; }`,
      `.dsh-thr-color-hex { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 11px; color: var(--dsw-alias-label-tertiary); text-transform: uppercase; }`,
      `.dsh-thr-color-reset { border: none; background: transparent; padding: 2px 6px; border-radius: var(--dsw-radius-xs, 4px); color: var(--dsw-alias-label-tertiary); font: inherit; font-size: 11px; cursor: pointer; }`,
      `@media (hover: hover) { .dsh-thr-color-reset:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); } }`,

      /* Apple-style floating vertical traffic-light pill (right-center-aligned in Main & every Thread panel) */
      `.dsh-thr-rail-host { position: absolute; right: 12px; top: 46%; transform: translateY(-50%); z-index: 8; pointer-events: none; }`,
      `.dsh-thr-rail { pointer-events: auto; display: flex; flex-direction: column; align-items: center; gap: 7px; padding: 8px 6px; border-radius: 999px; background: color-mix(in srgb, var(--dsw-alias-bg-layer-2, #1c1c1e) 78%, transparent); -webkit-backdrop-filter: blur(14px) saturate(1.4); backdrop-filter: blur(14px) saturate(1.4); border: 1px solid color-mix(in srgb, var(--dsw-alias-border-l2, rgba(128,128,128,0.28)) 90%, transparent); box-shadow: 0 6px 22px rgba(0, 0, 0, 0.16), inset 0 0.5px 0 rgba(255, 255, 255, 0.18); box-sizing: border-box; }`,
      `.dsh-thr-rail-dots { display: flex; flex-direction: column; align-items: center; gap: 7px; }`,
      `.dsh-thr-rail-dot { position: relative; width: 18px; height: 18px; padding: 0; border: none; border-radius: 999px; background: var(--dot-color, #3B82F6); color: #FFFFFF; font: inherit; font-size: 10px; font-weight: 700; line-height: 1; font-variant-numeric: tabular-nums; display: inline-flex; align-items: center; justify-content: center; cursor: pointer; box-shadow: inset 0 1px 1px rgba(255, 255, 255, 0.36), 0 1px 4px color-mix(in srgb, var(--dot-color, #3B82F6) 46%, transparent); transition: transform 140ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow 140ms ease; }`,
      `@media (hover: hover) { .dsh-thr-rail-dot:hover { transform: scale(1.22); box-shadow: inset 0 1px 1px rgba(255, 255, 255, 0.45), 0 0 0 3px color-mix(in srgb, var(--dot-color, #3B82F6) 28%, transparent), 0 2px 8px color-mix(in srgb, var(--dot-color, #3B82F6) 52%, transparent); } }`,
      `.dsh-thr-rail-dot:active { transform: scale(0.94); }`,
      `.dsh-thr-rail-dot:focus-visible, .dsh-thr-rail-nav:focus-visible { outline: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: 2px; }`,
      `.dsh-thr-rail-nav { width: 20px; height: 18px; padding: 0; border: none; border-radius: 999px; background: transparent; color: var(--dsw-alias-label-secondary); display: inline-flex; align-items: center; justify-content: center; cursor: pointer; transition: background-color 110ms ease, color 110ms ease, opacity 110ms ease; }`,
      `@media (hover: hover) { .dsh-thr-rail-nav:hover:not(:disabled) { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); } }`,
      `.dsh-thr-rail-nav:disabled { opacity: 0.28; cursor: default; }`,
      `@keyframes dsh-thr-rail-tip-in { from { opacity: 0; transform: translate(-100%, -50%) translateX(5px); } to { opacity: 1; transform: translate(-100%, -50%) translateX(0); } }`,
      `.dsh-thr-rail-tooltip { position: fixed; z-index: 10020; transform: translate(-100%, -50%); width: 236px; max-width: calc(100vw - 56px); padding: 8px 10px; border-radius: var(--dsw-radius-md, 10px); background: color-mix(in srgb, var(--dsw-alias-bg-layer-2, #18181b) 94%, transparent); -webkit-backdrop-filter: blur(14px); backdrop-filter: blur(14px); color: var(--dsw-alias-label-primary, #f4f4f5); border: 1px solid color-mix(in srgb, var(--tip-color, #3B82F6) 48%, var(--dsw-alias-border-l2, rgba(128,128,128,0.28))); box-shadow: 0 8px 24px rgba(0, 0, 0, 0.26); pointer-events: none; display: flex; flex-direction: column; gap: 5px; box-sizing: border-box; animation: dsh-thr-rail-tip-in 130ms ease-out; }`,
      `.dsh-thr-rail-tip-head { display: flex; align-items: center; justify-content: space-between; gap: 6px; }`,
      `.dsh-thr-rail-tip-label { display: inline-flex; align-items: center; height: 19px; padding: 0 7px; border-radius: 999px; background: var(--tip-color, #3B82F6); color: #FFFFFF; font-size: 11px; font-weight: 700; letter-spacing: 0.01em; }`,
      `.dsh-thr-rail-tip-count { font-size: 11px; font-weight: 600; color: var(--tip-color, #3B82F6); font-variant-numeric: tabular-nums; white-space: nowrap; }`,
      `.dsh-thr-rail-tip-snippet { font-size: 12px; line-height: 1.42; color: var(--dsw-alias-label-secondary, #d4d4d8); display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; word-break: break-word; }`,

      /* Obsidian-style Thread Graph Tab (conversation.view, full-bleed canvas) */
      `[data-conversation-scroll]:has([data-dsh-thread-graph-root]) > [data-composer-seat] { display: none !important; }`,
      `[data-conversation-content]:has([data-dsh-thread-graph-root]) > .dsh-thr-rail-host { display: none !important; }`,
      `.dsh-thr-graph-root { position: relative; width: 100%; height: 100%; min-height: 0; overflow: hidden; user-select: none; touch-action: none; background-color: var(--dsw-alias-bg-base); background-image: radial-gradient(color-mix(in srgb, var(--dsw-alias-border-l3, rgba(128,128,128,0.3)) 72%, transparent) 1.1px, transparent 1.1px); background-size: 24px 24px; cursor: grab; }`,
      `.dsh-thr-graph-root[data-panning="true"] { cursor: grabbing; }`,
      `.dsh-thr-graph-stage { position: absolute; inset: 0; transform-origin: 0 0; will-change: transform; }`,
      `.dsh-thr-graph-edges { position: absolute; inset: 0; overflow: visible; pointer-events: none; }`,
      `@keyframes dsh-thr-edge-flow { from { stroke-dashoffset: 24; } to { stroke-dashoffset: 0; } }`,
      `.dsh-thr-graph-edge-base { fill: none; stroke-width: 1.6; stroke-linecap: round; opacity: 0.28; transition: opacity 140ms ease, stroke-width 140ms ease; }`,
      `.dsh-thr-graph-edge-base[data-highlighted="true"] { opacity: 0.55; stroke-width: 2.2; }`,
      `.dsh-thr-graph-edge-base[data-dimmed="true"] { opacity: 0.08; }`,
      `.dsh-thr-graph-edge { fill: none; stroke-width: 2.1; stroke-linecap: round; stroke-dasharray: 6 18; opacity: 0.78; animation: dsh-thr-edge-flow 2600ms linear infinite; transition: opacity 140ms ease, stroke-width 140ms ease; }`,
      `.dsh-thr-graph-edge[data-running="true"] { animation-duration: 1100ms; opacity: 0.96; stroke-width: 2.5; }`,
      `.dsh-thr-graph-edge[data-highlighted="true"] { opacity: 1; stroke-width: 2.9; animation-duration: 1300ms; }`,
      `.dsh-thr-graph-edge[data-dimmed="true"] { opacity: 0.12; }`,
      /* Animated dot-segment-dot (• —— •) connector for main-to-main Fork relationships */
      `@keyframes dsh-thr-fork-flow { from { stroke-dashoffset: 52; } to { stroke-dashoffset: 0; } }`,
      `.dsh-thr-graph-fork-track { fill: none; stroke: #38BDF8; stroke-width: 1.5; opacity: 0.22; }`,
      `.dsh-thr-graph-fork-edge { fill: none; stroke: #38BDF8; stroke-width: 2.6; stroke-linecap: round; stroke-dasharray: 1 7 18 7 1 18; opacity: 0.92; animation: dsh-thr-fork-flow 1650ms linear infinite; transition: opacity 140ms ease; }`,
      `.dsh-thr-graph-fork-edge[data-dimmed="true"], .dsh-thr-graph-fork-track[data-dimmed="true"] { opacity: 0.12; }`,
      `.dsh-thr-graph-fork-badge { font-size: 9.5px; font-weight: 700; fill: #38BDF8; letter-spacing: 0.04em; opacity: 0.85; pointer-events: none; }`,
      `.dsh-thr-graph-edge-hit { fill: none; stroke: transparent; stroke-width: 18; stroke-linecap: round; pointer-events: stroke; cursor: pointer; }`,
      `.dsh-thr-graph-fork-edge[data-highlighted="true"] { opacity: 1; stroke-width: 3.4; }`,
      /* Interactive rounded-rectangle edge preview card with smooth fade-in / fade-out */
      `.dsh-thr-etip { position: fixed; z-index: 10035; width: 340px; max-width: calc(100vw - 24px); padding: 11px 13px; border-radius: 14px; background: color-mix(in srgb, var(--dsw-alias-bg-layer-2, #18181b) 96%, transparent); -webkit-backdrop-filter: blur(18px) saturate(1.3); backdrop-filter: blur(18px) saturate(1.3); border: 1.5px solid color-mix(in srgb, var(--edge-color, #38BDF8) 58%, var(--dsw-alias-border-l2, rgba(128,128,128,0.3))); box-shadow: 0 14px 36px rgba(0, 0, 0, 0.34); color: var(--dsw-alias-label-primary); pointer-events: auto; display: flex; flex-direction: column; gap: 8px; box-sizing: border-box; transform: translate(-50%, 6px); opacity: 0; transition: opacity 200ms ease, transform 200ms cubic-bezier(0.22, 1, 0.36, 1); }`,
      `.dsh-thr-etip[data-visible="true"] { opacity: 1; transform: translate(-50%, 0); }`,
      `.dsh-thr-etip-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; padding-bottom: 6px; border-bottom: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.22)); }`,
      `.dsh-thr-etip-pill { display: inline-flex; align-items: center; gap: 5px; height: 20px; padding: 0 8px; border-radius: 999px; background: var(--edge-color, #38BDF8); color: #FFFFFF; font-size: 11px; font-weight: 700; white-space: nowrap; }`,
      `.dsh-thr-etip-sub { font-size: 11px; font-weight: 600; color: var(--dsw-alias-label-tertiary); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }`,
      `.dsh-thr-etip-body { display: flex; flex-direction: column; gap: 8px; max-height: 240px; overflow-y: auto; overscroll-behavior: contain; padding-right: 2px; }`,
      `.dsh-thr-etip-sec { display: flex; flex-direction: column; gap: 3px; }`,
      `.dsh-thr-etip-k { font-size: 10px; font-weight: 700; letter-spacing: 0.03em; text-transform: uppercase; color: var(--edge-color, #38BDF8); }`,
      `.dsh-thr-etip-q { font-size: 12px; line-height: 1.46; color: var(--dsw-alias-label-primary); background: color-mix(in srgb, var(--edge-color, #38BDF8) 10%, var(--dsw-alias-bg-base, transparent)); padding: 6px 8px; border-radius: 8px; white-space: pre-wrap; word-break: break-word; }`,
      `.dsh-thr-etip-a { font-size: 12px; line-height: 1.5; color: var(--dsw-alias-label-secondary); white-space: pre-wrap; word-break: break-word; }`,

      /* Graph floating toolbar (top-right) & subtle hint (bottom-left) */
      `.dsh-thr-graph-toolbar { position: absolute; top: 14px; right: 16px; z-index: 12; display: flex; align-items: center; gap: 6px; padding: 5px 8px; border-radius: 999px; background: color-mix(in srgb, var(--dsw-alias-bg-layer-2, #1c1c1e) 82%, transparent); -webkit-backdrop-filter: blur(14px) saturate(1.3); backdrop-filter: blur(14px) saturate(1.3); border: 1px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.26)); box-shadow: 0 6px 20px rgba(0,0,0,0.16); }`,
      `.dsh-thr-graph-stat { padding: 0 8px 0 6px; font-size: 12px; font-weight: 600; color: var(--dsw-alias-label-secondary); white-space: nowrap; font-variant-numeric: tabular-nums; border-right: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.22)); }`,
      `.dsh-thr-graph-btn { display: inline-flex; align-items: center; justify-content: center; gap: 5px; height: 26px; padding: 0 10px; border: none; border-radius: 999px; background: transparent; color: var(--dsw-alias-label-primary); font: inherit; font-size: 12px; font-weight: 600; cursor: pointer; white-space: nowrap; transition: background-color 110ms ease, color 110ms ease; }`,
      `.dsh-thr-graph-btn-icon { width: 26px; padding: 0; }`,
      `@media (hover: hover) { .dsh-thr-graph-btn:hover { background: var(--dsw-alias-interactive-bg-hover); } }`,
      `.dsh-thr-graph-btn[data-fav-active="true"] { background: color-mix(in srgb, #F59E0B 18%, transparent); color: #F59E0B; }`,
      `.dsh-thr-graph-btn:focus-visible { outline: 2px solid var(--dsw-focus-ring-color, var(--dsw-alias-state-business-primary)); outline-offset: -2px; }`,
      `.dsh-thr-graph-zoom-val { min-width: 38px; text-align: center; font-size: 11px; font-weight: 600; color: var(--dsw-alias-label-tertiary); font-variant-numeric: tabular-nums; }`,
      `.dsh-thr-graph-hint { position: absolute; left: 16px; bottom: 14px; z-index: 10; padding: 5px 11px; border-radius: 999px; background: color-mix(in srgb, var(--dsw-alias-bg-layer-2, #1c1c1e) 72%, transparent); -webkit-backdrop-filter: blur(10px); backdrop-filter: blur(10px); border: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.2)); font-size: 11px; color: var(--dsw-alias-label-tertiary); pointer-events: none; }`,
      `.dsh-thr-graph-empty { position: absolute; inset: 0; display: flex; align-items: center; justify-content: center; color: var(--dsw-alias-label-tertiary); font-size: 14px; }`,

      /* Main conversation rounded-rectangle center card node (Row 1: Title, Row 2: User prompt, Row 3: First AI reply) */
      `.dsh-thr-gcard { position: absolute; width: 292px; min-height: 120px; padding: 12px 14px; border-radius: 14px; background: var(--dsw-alias-bg-layer-1, #1f2937); border: 1.5px solid var(--dsw-alias-border-l2, rgba(128,128,128,0.3)); box-shadow: 0 6px 20px rgba(0, 0, 0, 0.14); color: var(--dsw-alias-label-primary); display: flex; flex-direction: column; gap: 7px; box-sizing: border-box; cursor: grab; transform: translate(-50%, -50%); transition: box-shadow 140ms ease, border-color 140ms ease, opacity 140ms ease; }`,
      `.dsh-thr-gcard:active { cursor: grabbing; }`,
      `@media (hover: hover) { .dsh-thr-gcard:hover { border-color: var(--dsw-alias-state-business-primary, #3B82F6); box-shadow: 0 10px 26px rgba(0, 0, 0, 0.2); } }`,
      `.dsh-thr-gcard[data-current="true"] { border-color: var(--dsw-alias-state-business-primary, #3B82F6); box-shadow: 0 0 0 2px color-mix(in srgb, var(--dsw-alias-state-business-primary, #3B82F6) 24%, transparent), 0 8px 24px rgba(0, 0, 0, 0.18); }`,
      `.dsh-thr-gcard[data-highlighted="true"] { border-color: var(--dsh-thr-gcard-accent, #3B82F6); box-shadow: 0 0 0 2.5px color-mix(in srgb, var(--dsh-thr-gcard-accent, #3B82F6) 36%, transparent), 0 10px 26px rgba(0, 0, 0, 0.22); }`,
      `.dsh-thr-gcard[data-dimmed="true"] { opacity: 0.28; }`,
      `.dsh-thr-gcard-head { display: flex; align-items: center; gap: 6px; min-width: 0; }`,
      `.dsh-thr-gcard-title { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 13px; font-weight: 700; line-height: 18px; color: var(--dsw-alias-label-primary); }`,
      `.dsh-thr-gcard-cur { flex: none; padding: 1px 6px; border-radius: 999px; background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #3B82F6) 18%, transparent); color: var(--dsw-alias-state-business-primary, #3B82F6); font-size: 10px; font-weight: 700; line-height: 15px; }`,
      `.dsh-thr-gcard-open { flex: none; width: 20px; height: 20px; padding: 0; border: none; border-radius: 6px; background: transparent; color: var(--dsw-alias-label-tertiary); display: inline-flex; align-items: center; justify-content: center; cursor: pointer; opacity: 0.6; transition: opacity 100ms ease, background-color 100ms ease, color 100ms ease; }`,
      `@media (hover: hover) { .dsh-thr-gcard:hover .dsh-thr-gcard-open { opacity: 1; } .dsh-thr-gcard-open:hover { background: var(--dsw-alias-interactive-bg-hover); color: var(--dsw-alias-label-primary); } }`,
      `.dsh-thr-gcard-prompt { font-size: 11.5px; line-height: 1.42; color: var(--dsw-alias-label-primary); background: color-mix(in srgb, var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.16)) 75%, transparent); padding: 5px 8px; border-radius: 8px; display: -webkit-box; -webkit-line-clamp: 2; -webkit-box-orient: vertical; overflow: hidden; word-break: break-word; }`,
      `.dsh-thr-gcard-reply { font-size: 11.5px; line-height: 1.48; color: var(--dsw-alias-label-secondary); padding-top: 6px; border-top: 1px solid var(--dsw-alias-border-l1, rgba(128,128,128,0.18)); display: -webkit-box; -webkit-line-clamp: 6; -webkit-box-orient: vertical; overflow: hidden; word-break: break-word; }`,
      `.dsh-thr-gcard-empty { font-size: 11.5px; line-height: 1.4; color: var(--dsw-alias-label-tertiary); font-style: italic; }`,
      `.dsh-thr-gcard-foot { display: flex; align-items: center; justify-content: space-between; gap: 6px; margin-top: 2px; }`,
      `.dsh-thr-gcard-pill { display: inline-flex; align-items: center; gap: 4px; padding: 1px 7px; border-radius: 999px; background: var(--dsw-alias-bg-layer-2, rgba(128,128,128,0.14)); color: var(--dsw-alias-label-secondary); font-size: 10.5px; font-weight: 600; font-variant-numeric: tabular-nums; }`,
      `.dsh-thr-gcard-pill[data-has="true"] { background: color-mix(in srgb, var(--dsw-alias-state-business-primary, #3B82F6) 15%, transparent); color: var(--dsw-alias-state-business-primary, #3B82F6); }`,

      /* Favorite bookmark rounded-rectangle card node (2-line layout matching sidebar Favorites) */
      `.dsh-thr-gfav { position: absolute; width: 214px; padding: 8px 11px; border-radius: 12px; background: color-mix(in srgb, #F59E0B 9%, var(--dsw-alias-bg-layer-1, #1f2937)); border: 1.5px solid color-mix(in srgb, #F59E0B 48%, var(--dsw-alias-border-l2, rgba(128,128,128,0.28))); box-shadow: 0 5px 16px rgba(0, 0, 0, 0.16); color: var(--dsw-alias-label-primary); display: flex; flex-direction: column; gap: 3px; box-sizing: border-box; cursor: grab; transform: translate(-50%, -50%); transition: box-shadow 140ms ease, border-color 140ms ease, transform 140ms ease, opacity 140ms ease; }`,
      `.dsh-thr-gfav:active { cursor: grabbing; }`,
      `@media (hover: hover) { .dsh-thr-gfav:hover { border-color: #F59E0B; box-shadow: 0 0 0 2.5px color-mix(in srgb, #F59E0B 26%, transparent), 0 8px 22px rgba(0, 0, 0, 0.22); } }`,
      `.dsh-thr-gfav[data-highlighted="true"] { border-color: #F59E0B; box-shadow: 0 0 0 2.5px color-mix(in srgb, #F59E0B 34%, transparent), 0 8px 22px rgba(0, 0, 0, 0.24); }`,
      `.dsh-thr-gfav[data-dimmed="true"] { opacity: 0.22; }`,
      `.dsh-thr-gfav-line1 { display: flex; align-items: center; gap: 6px; min-width: 0; }`,
      `.dsh-thr-gfav-icon { flex: none; display: inline-flex; align-items: center; justify-content: center; color: #F59E0B; }`,
      `.dsh-thr-gfav-snippet { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 12.5px; font-weight: 600; line-height: 18px; color: var(--dsw-alias-label-primary); }`,
      `.dsh-thr-gfav-prompt { min-width: 0; padding-left: 19px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 11px; line-height: 16px; color: var(--dsw-alias-label-tertiary); }`,
      `.dsh-thr-gcard-fav-pill { display: inline-flex; align-items: center; gap: 3px; padding: 1px 7px; border-radius: 999px; background: color-mix(in srgb, #F59E0B 16%, transparent); color: #F59E0B; font-size: 10.5px; font-weight: 600; font-variant-numeric: tabular-nums; }`,

      /* Thread dot node (exact same color & subtree count as floating dots pill) */
      `.dsh-thr-gdot-wrap { position: absolute; transform: translate(-50%, -50%); display: flex; flex-direction: column; align-items: center; gap: 3px; cursor: grab; transition: opacity 140ms ease; }`,
      `.dsh-thr-gdot-wrap:active { cursor: grabbing; }`,
      `.dsh-thr-gdot-wrap[data-dimmed="true"] { opacity: 0.22; }`,
      `.dsh-thr-gdot { width: 24px; height: 24px; border-radius: 999px; border: 2px solid color-mix(in srgb, #FFFFFF 70%, var(--dot-color)); background: var(--dot-color, #3B82F6); color: #FFFFFF; font-size: 11px; font-weight: 800; font-variant-numeric: tabular-nums; display: inline-flex; align-items: center; justify-content: center; box-shadow: inset 0 1.5px 2px rgba(255,255,255,0.34), 0 3px 12px color-mix(in srgb, var(--dot-color, #3B82F6) 46%, transparent); transition: width 240ms cubic-bezier(0.22, 1, 0.36, 1), height 240ms cubic-bezier(0.22, 1, 0.36, 1), font-size 240ms ease, transform 140ms cubic-bezier(0.22, 1, 0.36, 1), box-shadow 140ms ease; }`,
      `.dsh-thr-gdot[data-nested="true"] { width: 28px; height: 28px; font-size: 11px; }`,
      `@media (hover: hover) { .dsh-thr-gdot-wrap:hover .dsh-thr-gdot { transform: scale(1.16); box-shadow: inset 0 1.5px 2px rgba(255,255,255,0.45), 0 0 0 5px color-mix(in srgb, var(--dot-color, #3B82F6) 28%, transparent), 0 4px 16px color-mix(in srgb, var(--dot-color, #3B82F6) 56%, transparent); } }`,
      `.dsh-thr-gdot-wrap[data-highlighted="true"] .dsh-thr-gdot { box-shadow: inset 0 1.5px 2px rgba(255,255,255,0.45), 0 0 0 4px color-mix(in srgb, var(--dot-color, #3B82F6) 32%, transparent), 0 4px 14px color-mix(in srgb, var(--dot-color, #3B82F6) 55%, transparent); }`,
      `.dsh-thr-gdot-label { padding: 1px 6px; border-radius: 999px; background: color-mix(in srgb, var(--dsw-alias-bg-base, #111827) 84%, transparent); border: 1px solid color-mix(in srgb, var(--dot-color, #3B82F6) 38%, transparent); color: var(--dsw-alias-label-secondary); font-size: 10px; font-weight: 700; line-height: 14px; white-space: nowrap; pointer-events: none; }`,

      /* Hover Q&A preview card for Thread dots in Graph view */
      `@keyframes dsh-thr-gtip-in { from { opacity: 0; transform: translate(-50%, 6px); } to { opacity: 1; transform: translate(-50%, 0); } }`,
      `.dsh-thr-gtip { position: fixed; z-index: 10030; width: 310px; max-width: calc(100vw - 24px); padding: 10px 12px; border-radius: 12px; background: color-mix(in srgb, var(--dsw-alias-bg-layer-2, #18181b) 95%, transparent); -webkit-backdrop-filter: blur(16px); backdrop-filter: blur(16px); border: 1px solid color-mix(in srgb, var(--tip-color, #3B82F6) 52%, var(--dsw-alias-border-l2, rgba(128,128,128,0.28))); box-shadow: 0 12px 32px rgba(0, 0, 0, 0.32); pointer-events: none; display: flex; flex-direction: column; gap: 7px; box-sizing: border-box; transform: translate(-50%, 0); animation: dsh-thr-gtip-in 130ms ease-out; }`,
      `.dsh-thr-gtip-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; }`,
      `.dsh-thr-gtip-sec { display: flex; flex-direction: column; gap: 2px; }`,
      `.dsh-thr-gtip-k { font-size: 10px; font-weight: 700; text-transform: uppercase; letter-spacing: 0.03em; color: var(--tip-color, #3B82F6); }`,
      `.dsh-thr-gtip-v { font-size: 12px; line-height: 1.44; color: var(--dsw-alias-label-primary); display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; word-break: break-word; }`,
      `.dsh-thr-gtip-muted { font-size: 11.5px; line-height: 1.4; color: var(--dsw-alias-label-tertiary); font-style: italic; }`,

      /* Inline toast notice for rare fork errors */
      `.dsh-thr-toast { position: fixed; right: 20px; bottom: 20px; z-index: 9999; max-width: 360px; padding: 10px 14px; border-radius: var(--dsw-radius-md, 10px); background: var(--dsw-alias-bg-layer-2, #1f2937); color: var(--dsw-alias-label-primary, #ffffff); border: 1px solid var(--dsw-alias-border-l2, rgba(255,255,255,0.16)); box-shadow: 0 8px 24px rgba(0,0,0,0.22); font-size: 13px; line-height: 1.4; pointer-events: auto; }`,

      /* Rotating dotted ring indicator when a Thread AI is actively answering */
      `@keyframes dsh-thr-spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }`,
      `@keyframes dsh-thr-dot-ring-orbit { from { transform: translate(-50%, -50%) rotate(0deg); } to { transform: translate(-50%, -50%) rotate(360deg); } }`,
      `.dsh-thr-spinner { animation: dsh-thr-spin 800ms linear infinite; }`,
      `.dsh-thr-dot-ring-inline { flex: none; display: inline-block; animation: dsh-thr-spin 2200ms linear infinite; }`,
      `.dsh-thr-dot-ring-orbit { position: absolute; left: 50%; top: 50%; pointer-events: none; animation: dsh-thr-dot-ring-orbit 2400ms linear infinite; }`,
      `.dsh-thr-gdot-shell { position: relative; display: inline-flex; align-items: center; justify-content: center; }`,
      `.dsh-thr-rail-dot-shell { position: relative; display: inline-flex; align-items: center; justify-content: center; }`,
      `@media (prefers-reduced-motion: reduce) { .dsh-thr-action, .dsh-thr-crumb-main, .dsh-thr-crumb-pill, .dsh-thr-icon-btn, .dsh-thr-resize-handle { transition: none; } .dsh-thr-spinner, .dsh-thr-dot-ring-inline, .dsh-thr-dot-ring-orbit, .dsh-thr-graph-edge, .dsh-thr-graph-fork-edge, .dsh-thr-panel[data-flash="true"] { animation: none; } }`,
    ].join('\n')

    function normalizeHexColor(value) {
      if (typeof value !== 'string') return null
      const trimmed = value.trim()
      if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) return trimmed.toUpperCase()
      if (/^#[0-9a-fA-F]{3}$/.test(trimmed)) {
        const r = trimmed[1], g = trimmed[2], b = trimmed[3]
        return `#${r}${r}${g}${g}${b}${b}`.toUpperCase()
      }
      return null
    }

    function getPaletteEntry(colorIndex) {
      const idx = typeof colorIndex === 'number' && Number.isFinite(colorIndex)
        ? ((Math.trunc(colorIndex) % THREAD_PALETTE.length) + THREAD_PALETTE.length) % THREAD_PALETTE.length
        : 0
      return THREAD_PALETTE[idx]
    }

    function resolveThreadPalette(thread) {
      if (!thread) return THREAD_PALETTE[0]
      const custom = normalizeHexColor(thread.customColor)
      if (custom) return buildPaletteFromHex(custom, 'custom')
      return getPaletteEntry(thread.colorIndex)
    }

    function makeAnchorKey(parentSessionId, anchorMessageId) {
      return `${parentSessionId}::${anchorMessageId}`
    }

    function cleanSnippet(rawText, maxChars = SNIPPET_MAX_CHARS) {
      if (typeof rawText !== 'string') return ''
      const cleaned = rawText
        .replace(/```[\s\S]*?```/g, (block) => {
          const inner = block.replace(/^```[^\n]*\n?/, '').replace(/```$/, '').trim()
          return inner ? ` ${inner} ` : ' '
        })
        .replace(/!\[([^\]]*)\]\([^)]*\)/g, '$1')
        .replace(/\[([^\]]+)\]\([^)]*\)/g, '$1')
        .replace(/`([^`]+)`/g, '$1')
        .replace(/^[\s>*-]+/gm, '')
        .replace(/^#{1,6}\s+/gm, '')
        .replace(/(\*\*|__|\*|_)(.*?)\1/g, '$2')
        .replace(/\s+/g, ' ')
        .trim()
      if (!cleaned) return ''
      if (cleaned.length <= maxChars) return cleaned
      return `${cleaned.slice(0, maxChars - 1).trimEnd()}…`
    }

    function safeStorageGet(storage, key) {
      try { return storage ? storage.getItem(key) : null } catch { return null }
    }

    function safeStorageSet(storage, key, value) {
      try { if (storage) storage.setItem(key, value) } catch {}
    }

    function safeStorageRemove(storage, key) {
      try { if (storage) storage.removeItem(key) } catch {}
    }

    function generateThreadId() {
      if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
        return `thr-${crypto.randomUUID()}`
      }
      return `thr-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
    }

    function normalizeThread(raw) {
      if (!raw || typeof raw !== 'object') return null
      const id = typeof raw.id === 'string' ? raw.id.trim() : ''
      const rootSessionId = typeof raw.rootSessionId === 'string' ? raw.rootSessionId.trim() : ''
      const parentSessionId = typeof raw.parentSessionId === 'string' ? raw.parentSessionId.trim() : ''
      const anchorMessageId = typeof raw.anchorMessageId === 'string' ? raw.anchorMessageId.trim() : ''
      const threadSessionId = typeof raw.threadSessionId === 'string' ? raw.threadSessionId.trim() : ''
      if (!id || !rootSessionId || !parentSessionId || !anchorMessageId || !threadSessionId) return null
      const parentThreadId = typeof raw.parentThreadId === 'string' && raw.parentThreadId.trim() ? raw.parentThreadId.trim() : null
      const anchorSeq = typeof raw.anchorSeq === 'number' && Number.isFinite(raw.anchorSeq) ? raw.anchorSeq : null
      const anchorTurn = typeof raw.anchorTurn === 'number' && Number.isFinite(raw.anchorTurn) ? raw.anchorTurn : null
      const anchorText = typeof raw.anchorText === 'string' ? raw.anchorText : ''
      const anchorSnippet = typeof raw.anchorSnippet === 'string' && raw.anchorSnippet.trim() ? raw.anchorSnippet.trim() : cleanSnippet(anchorText)
      const label = typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : 'T1'
      const colorIndex = typeof raw.colorIndex === 'number' && Number.isFinite(raw.colorIndex) ? Math.trunc(raw.colorIndex) : 0
      const customColor = normalizeHexColor(raw.customColor)
      const depth = typeof raw.depth === 'number' && Number.isInteger(raw.depth) && raw.depth >= 1 ? raw.depth : (parentThreadId ? 2 : 1)
      const createdAt = typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt) ? raw.createdAt : 0
      return {
        id,
        rootSessionId,
        parentSessionId,
        parentThreadId,
        anchorMessageId,
        anchorSeq,
        anchorTurn,
        anchorText,
        anchorSnippet,
        threadSessionId,
        label,
        colorIndex,
        customColor,
        depth,
        createdAt,
      }
    }

    function buildThreadsIndex(rawItems) {
      const byId = new Map()
      const byAnchor = new Map()
      const byThreadSessionId = new Map()

      for (const raw of rawItems) {
        const item = normalizeThread(raw)
        if (!item) continue
        const anchorKey = makeAnchorKey(item.parentSessionId, item.anchorMessageId)
        const existingAnchor = byAnchor.get(anchorKey)
        if (existingAnchor && existingAnchor.id !== item.id) {
          // Keep earliest-created canonical thread for one AI reply (1 thread per reply).
          if (item.createdAt >= existingAnchor.createdAt) continue
          byId.delete(existingAnchor.id)
          byThreadSessionId.delete(existingAnchor.threadSessionId)
        }
        byId.set(item.id, item)
        byAnchor.set(anchorKey, item)
        byThreadSessionId.set(item.threadSessionId, item)
      }

      const items = Array.from(byId.values()).sort((a, b) => {
        if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt
        return a.id.localeCompare(b.id)
      })

      const childrenByParentId = new Map()
      for (const item of items) {
        if (!item.parentThreadId || !byId.has(item.parentThreadId)) continue
        let list = childrenByParentId.get(item.parentThreadId)
        if (!list) {
          list = []
          childrenByParentId.set(item.parentThreadId, list)
        }
        list.push(item)
      }

      /* Recursive subtree count: 1 (self) + sum(descendant subtree counts) */
      const subtreeCountById = new Map()
      const computeSubtreeCount = (id, visiting) => {
        if (subtreeCountById.has(id)) return subtreeCountById.get(id)
        if (visiting.has(id)) return 1
        visiting.add(id)
        let total = 1
        const children = childrenByParentId.get(id) || []
        for (const child of children) {
          total += computeSubtreeCount(child.id, visiting)
        }
        visiting.delete(id)
        subtreeCountById.set(id, total)
        return total
      }
      for (const item of items) {
        computeSubtreeCount(item.id, new Set())
      }

      return {
        items,
        byId,
        byAnchor,
        byThreadSessionId,
        childrenByParentId,
        subtreeCountById,
      }
    }

    const RAIL_PAGE_SIZE = 5

    function getDirectThreadsForSession(snapshot, sessionId) {
      if (!snapshot || !sessionId || !Array.isArray(snapshot.items)) return []
      const list = snapshot.items.filter(it => it.parentSessionId === sessionId)
      list.sort((a, b) => {
        const aSeq = typeof a.anchorSeq === 'number' && Number.isFinite(a.anchorSeq) ? a.anchorSeq : null
        const bSeq = typeof b.anchorSeq === 'number' && Number.isFinite(b.anchorSeq) ? b.anchorSeq : null
        if (aSeq !== null && bSeq !== null && aSeq !== bSeq) return aSeq - bSeq
        const aTurn = typeof a.anchorTurn === 'number' && Number.isFinite(a.anchorTurn) ? a.anchorTurn : null
        const bTurn = typeof b.anchorTurn === 'number' && Number.isFinite(b.anchorTurn) ? b.anchorTurn : null
        if (aTurn !== null && bTurn !== null && aTurn !== bTurn) return aTurn - bTurn
        if (a.createdAt !== b.createdAt) return a.createdAt - b.createdAt
        return a.id.localeCompare(b.id)
      })
      return list
    }

    function paginateThreadDots(list, page, pageSize = RAIL_PAGE_SIZE) {
      const total = Array.isArray(list) ? list.length : 0
      const size = Math.max(1, pageSize)
      const totalPages = Math.max(1, Math.ceil(total / size))
      const safePage = Math.max(0, Math.min(Math.trunc(page || 0), totalPages - 1))
      const start = safePage * size
      const end = Math.min(total, start + size)
      return {
        items: total > 0 ? list.slice(start, end) : [],
        page: safePage,
        totalPages,
        hasPrev: safePage > 0,
        hasNext: safePage < totalPages - 1,
        remainingAbove: start,
        remainingBelow: Math.max(0, total - end),
      }
    }

    function readAllGraphStates(storage) {
      const raw = safeStorageGet(storage, GRAPH_STATE_KEY)
      if (!raw) return {}
      try {
        const parsed = JSON.parse(raw)
        return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
      } catch {
        return {}
      }
    }

    function readGraphWorkspaceState(storage, workspaceKey) {
      if (!workspaceKey) return { positions: {}, view: null, collapsedRoots: [] }
      const all = readAllGraphStates(storage)
      const entry = all[workspaceKey]
      if (!entry || typeof entry !== 'object') return { positions: {}, view: null, collapsedRoots: [] }
      const positions = {}
      if (entry.positions && typeof entry.positions === 'object') {
        for (const [k, pt] of Object.entries(entry.positions)) {
          if (pt && typeof pt.x === 'number' && Number.isFinite(pt.x) && typeof pt.y === 'number' && Number.isFinite(pt.y)) {
            positions[k] = { x: Math.round(pt.x), y: Math.round(pt.y) }
          }
        }
      }
      let view = null
      if (entry.view && typeof entry.view === 'object') {
        const { x, y, scale } = entry.view
        if (typeof x === 'number' && Number.isFinite(x) && typeof y === 'number' && Number.isFinite(y) && typeof scale === 'number' && Number.isFinite(scale) && scale > 0) {
          view = { x: Math.round(x), y: Math.round(y), scale: Math.max(0.25, Math.min(2.4, Number(scale.toFixed(3)))) }
        }
      }
      const collapsedRoots = Array.isArray(entry.collapsedRoots)
        ? Array.from(new Set(entry.collapsedRoots.filter(id => typeof id === 'string' && id.trim())))
        : []
      const showFavorites = typeof entry.showFavorites === 'boolean' ? entry.showFavorites : true
      return { positions, view, collapsedRoots, showFavorites }
    }

    function writeGraphWorkspaceState(storage, workspaceKey, state) {
      if (!storage || !workspaceKey || !state) return
      const all = readAllGraphStates(storage)
      all[workspaceKey] = {
        positions: state.positions || {},
        view: state.view || null,
        collapsedRoots: Array.isArray(state.collapsedRoots) ? state.collapsedRoots : [],
        showFavorites: typeof state.showFavorites === 'boolean' ? state.showFavorites : true,
        updatedAt: Date.now(),
      }
      safeStorageSet(storage, GRAPH_STATE_KEY, JSON.stringify(all))
    }

    function readFavoritesFromStorage(storage) {
      const raw = safeStorageGet(storage, FAVORITES_STORAGE_KEY)
      if (!raw) return []
      try {
        const parsed = JSON.parse(raw)
        const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.items) ? parsed.items : [])
        const out = []
        const seen = new Set()
        for (const item of list) {
          if (!item || typeof item !== 'object') continue
          const sessionId = typeof item.sessionId === 'string' ? item.sessionId.trim() : ''
          const messageId = typeof item.messageId === 'string' ? item.messageId.trim() : ''
          if (!sessionId || !messageId) continue
          const id = (typeof item.id === 'string' && item.id.trim()) ? item.id.trim() : `${sessionId}::${messageId}`
          if (seen.has(id)) continue
          seen.add(id)
          out.push({
            id,
            sessionId,
            messageId,
            turn: typeof item.turn === 'number' && Number.isFinite(item.turn) ? item.turn : null,
            turnStartSeq: typeof item.turnStartSeq === 'number' && Number.isFinite(item.turnStartSeq) ? item.turnStartSeq : null,
            messageSeq: typeof item.messageSeq === 'number' && Number.isFinite(item.messageSeq) ? item.messageSeq : null,
            snippet: typeof item.snippet === 'string' ? item.snippet.trim() : '',
            userPrompt: typeof item.userPrompt === 'string' ? item.userPrompt.trim() : '',
            createdAt: typeof item.createdAt === 'number' && Number.isFinite(item.createdAt) ? item.createdAt : 0,
          })
        }
        out.sort((a, b) => {
          const aSeq = a.messageSeq ?? a.createdAt
          const bSeq = b.messageSeq ?? b.createdAt
          if (aSeq !== bSeq) return aSeq - bSeq
          return a.id.localeCompare(b.id)
        })
        return out
      } catch {
        return []
      }
    }

    function createFavoritesMirrorStore(storage) {
      const listeners = new Set()
      let items = readFavoritesFromStorage(storage)
      let rawCache = safeStorageGet(storage, FAVORITES_STORAGE_KEY)
      return {
        getSnapshot() { return items },
        subscribe(listener) {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
        reloadFromStorage() {
          const nextRaw = safeStorageGet(storage, FAVORITES_STORAGE_KEY)
          if (nextRaw === rawCache) return
          rawCache = nextRaw
          items = readFavoritesFromStorage(storage)
          for (const listener of Array.from(listeners)) {
            try { listener() } catch {}
          }
        },
      }
    }

    function attachWorkspaceFavorites(favItems, mains, threadsSnap) {
      if (!Array.isArray(favItems) || favItems.length === 0) return []
      const mainSet = new Set(mains.map(m => m.id))
      const attached = []
      for (const fav of favItems) {
        if (!fav || !fav.sessionId) continue
        const thr = threadsSnap?.byThreadSessionId?.get(fav.sessionId)
        if (thr && mainSet.has(thr.rootSessionId)) {
          attached.push({
            ...fav,
            parentKind: 'thread',
            parentKey: `thread:${thr.id}`,
            parentThread: thr,
            rootSessionId: thr.rootSessionId,
          })
          continue
        }
        if (mainSet.has(fav.sessionId)) {
          attached.push({
            ...fav,
            parentKind: 'main',
            parentKey: `main:${fav.sessionId}`,
            parentThread: null,
            rootSessionId: fav.sessionId,
          })
        }
      }
      return attached
    }

    const GRAPH_DOT_MIN_SIZE = 24
    const GRAPH_DOT_MAX_SIZE = 56

    /**
     * Compute Graph thread dot diameter (24px..56px) from its own internal chat volume.
     * Strictly turn-dominated: text bonus is bounded strictly below 1 turn (0 .. <0.7),
     * so a thread with more turns is ALWAYS larger than a thread with fewer turns regardless of text length.
     */
    function computeGraphDotSize(replyCount, charCount) {
      const turns = Math.max(0, Math.floor(Number(replyCount) || 0))
      const chars = Math.max(0, Number(charCount) || 0)
      if (turns === 0 && chars === 0) return GRAPH_DOT_MIN_SIZE
      const textBonus = chars > 0 ? 0.7 * (chars / (chars + 3500)) : 0
      const effective = turns + textBonus
      const norm = Math.min(1, Math.log1p(effective) / Math.log1p(36))
      return Number((GRAPH_DOT_MIN_SIZE + norm * (GRAPH_DOT_MAX_SIZE - GRAPH_DOT_MIN_SIZE)).toFixed(1))
    }

    function formatCompactChars(n) {
      const num = Math.max(0, Math.round(Number(n) || 0))
      if (num >= 10000) return `${(num / 1000).toFixed(0)}k`
      if (num >= 1000) return `${(num / 1000).toFixed(1)}k`
      return String(num)
    }

    function selectWorkspaceMainSessions(workspacesSnap, sessionsSnap, currentRootSessionId) {
      const byId = sessionsSnap?.byId || {}
      const archivedSet = new Set(Array.isArray(workspacesSnap?.archivedSessionIds) ? workspacesSnap.archivedSessionIds : [])
      const items = Array.isArray(workspacesSnap?.items) ? workspacesSnap.items : []
      const ownerWs = currentRootSessionId
        ? items.find(ws => Array.isArray(ws?.sessionIds) && ws.sessionIds.includes(currentRootSessionId))
        : items[0]
      const rawIds = ownerWs && Array.isArray(ownerWs.sessionIds)
        ? ownerWs.sessionIds
        : (currentRootSessionId ? [currentRootSessionId] : [])
      const seen = new Set()
      const result = []
      for (const sid of rawIds) {
        if (typeof sid !== 'string' || !sid || seen.has(sid)) continue
        seen.add(sid)
        if (archivedSet.has(sid)) continue
        const summary = byId[sid]
        if (summary && (summary.origin === 'side' || summary.origin === 'subagent')) continue
        if (summary?.blank === true && sid !== currentRootSessionId) continue
        result.push({
          id: sid,
          title: (summary?.title || summary?.displayTitle || sid).trim() || sid,
          updatedAt: typeof summary?.updatedAt === 'number' ? summary.updatedAt : 0,
          isCurrent: sid === currentRootSessionId,
        })
      }
      // Ensure currentRootSessionId is present if not archived
      if (currentRootSessionId && !seen.has(currentRootSessionId) && !archivedSet.has(currentRootSessionId)) {
        const summary = byId[currentRootSessionId]
        if (!summary || (summary.origin !== 'side' && summary.origin !== 'subagent')) {
          result.unshift({
            id: currentRootSessionId,
            title: (summary?.title || summary?.displayTitle || currentRootSessionId).trim() || currentRootSessionId,
            updatedAt: typeof summary?.updatedAt === 'number' ? summary.updatedAt : Date.now(),
            isCurrent: true,
          })
        }
      }
      result.sort((a, b) => {
        if (a.isCurrent !== b.isCurrent) return a.isCurrent ? -1 : 1
        if (b.updatedAt !== a.updatedAt) return b.updatedAt - a.updatedAt
        return a.id.localeCompare(b.id)
      })
      return result
    }

    function computeInitialGraphLayout(mains, threadsSnap, expandedRoots, workspaceFavs = [], showFavorites = true) {
      const positions = {}
      const cols = Math.max(1, Math.min(3, Math.ceil(Math.sqrt(Math.max(1, mains.length)))))
      const favsByParentKey = new Map()
      if (showFavorites && Array.isArray(workspaceFavs)) {
        for (const fav of workspaceFavs) {
          let bucket = favsByParentKey.get(fav.parentKey)
          if (!bucket) {
            bucket = []
            favsByParentKey.set(fav.parentKey, bucket)
          }
          bucket.push(fav)
        }
      }

      const clusters = mains.map((main) => {
        const rootThreads = threadsSnap.items.filter(it => it.rootSessionId === main.id)
        const direct = getDirectThreadsForSession(threadsSnap, main.id)
        const directFavs = favsByParentKey.get(`main:${main.id}`) || []
        const hasAnyFavs = showFavorites && Array.isArray(workspaceFavs) && workspaceFavs.some(f => f.rootSessionId === main.id)
        const expanded = expandedRoots.has(main.id) && (direct.length > 0 || hasAnyFavs)
        let maxDepth = 0
        if (expanded) {
          for (const thr of rootThreads) maxDepth = Math.max(maxDepth, thr.depth || 1)
          if (hasAnyFavs) maxDepth = Math.max(maxDepth, 1) + 0.55
        }
        const orbitCount = direct.length + directFavs.length
        const radius = expanded ? (212 + Math.max(0, maxDepth - 1) * 102 + Math.min(96, orbitCount * 11)) : 168
        return { main, rootThreads, direct, directFavs, expanded, radius }
      })

      const maxRadius = clusters.reduce((m, c) => Math.max(m, c.radius), 190)
      const cellW = Math.max(420, Math.round(maxRadius * 2.22))
      const cellH = Math.max(330, Math.round(maxRadius * 1.98))

      const placeAttachedFavs = (parentKey, parentX, parentY, baseAngle, dist) => {
        const favs = favsByParentKey.get(parentKey) || []
        const fn = favs.length
        if (fn === 0) return
        const spread = Math.min(Math.PI * 0.9, Math.max(0.5, (fn - 1) * 0.44))
        for (let i = 0; i < fn; i++) {
          const ang = fn === 1 ? baseAngle : baseAngle - spread / 2 + (i * spread) / (fn - 1)
          positions[`fav:${favs[i].id}`] = {
            x: Math.round(parentX + Math.cos(ang) * dist),
            y: Math.round(parentY + Math.sin(ang) * dist),
          }
        }
      }

      const placeSubtree = (parentNodeId, parentX, parentY, children, baseAngle, spreadAngle, dist, depth) => {
        const n = children.length
        if (n === 0) return
        for (let i = 0; i < n; i++) {
          const child = children[i]
          const angle = depth === 1
            ? (-Math.PI / 2) + (i * (2 * Math.PI)) / n
            : (n === 1 ? baseAngle : baseAngle - spreadAngle / 2 + (i * spreadAngle) / (n - 1))
          const x = Math.round(parentX + Math.cos(angle) * dist)
          const y = Math.round(parentY + Math.sin(angle) * dist)
          const childKey = `thread:${child.id}`
          positions[childKey] = { x, y }
          const grandChildren = (threadsSnap.childrenByParentId.get(child.id) || [])
            .slice()
            .sort((a, b) => (a.anchorSeq ?? a.createdAt) - (b.anchorSeq ?? b.createdAt))
          if (grandChildren.length > 0) {
            const childSpread = Math.min(Math.PI * 0.85, Math.max(0.55, (grandChildren.length - 1) * 0.45))
            placeSubtree(childKey, x, y, grandChildren, angle, childSpread, 102, depth + 1)
          }
          // Place favorites attached to this thread outward along a slightly offset radial direction.
          const favOffsetAngle = grandChildren.length > 0 ? angle + 0.58 : angle
          placeAttachedFavs(childKey, x, y, favOffsetAngle, 148)
        }
      }

      clusters.forEach((cluster, index) => {
        const row = Math.floor(index / cols)
        const col = index % cols
        const cx = Math.round(col * cellW)
        const cy = Math.round(row * cellH)
        const mainKey = `main:${cluster.main.id}`
        positions[mainKey] = { x: cx, y: cy }
        if (cluster.expanded) {
          const r1 = cluster.direct.length <= 4 ? 210 : Math.min(272, 198 + cluster.direct.length * 11)
          if (cluster.direct.length > 0) {
            placeSubtree(mainKey, cx, cy, cluster.direct, 0, Math.PI * 2, r1, 1)
          }
          // Place direct main-chat favorites around the main card (staggered between thread spokes).
          const directFavs = cluster.directFavs
          if (directFavs.length > 0) {
            const favRadius = cluster.direct.length > 0 ? Math.max(238, r1 + 32) : 220
            const phaseOffset = cluster.direct.length > 0 ? (Math.PI / cluster.direct.length) : (-Math.PI / 4)
            for (let i = 0; i < directFavs.length; i++) {
              const ang = (-Math.PI / 2) + phaseOffset + (i * (2 * Math.PI)) / directFavs.length
              positions[`fav:${directFavs[i].id}`] = {
                x: Math.round(cx + Math.cos(ang) * favRadius),
                y: Math.round(cy + Math.sin(ang) * favRadius),
              }
            }
          }
        }
      })

      const allKeys = Object.keys(positions)
      return resolveMagneticLayout(positions, allKeys, { maxIterations: 28 })
    }

    const MAGNET_GAP = 18

    function getGraphNodeFootprint(key, dotSizeMap = {}) {
      if (key.startsWith('main:')) return { shape: 'box', hw: 152, hh: 108 }
      if (key.startsWith('fav:')) return { shape: 'box', hw: 112, hh: 34 }
      const d = typeof dotSizeMap[key] === 'number' && Number.isFinite(dotSizeMap[key]) ? dotSizeMap[key] : 30
      const r = d / 2 + 18
      return { shape: 'circle', r, hw: r, hh: r }
    }

    /**
     * One damped step of magnetic same-pole repulsion across all visible graph nodes (edges excluded).
     * Nodes in `pinnedKeys` stay fixed under the user's pointer while neighbors smoothly glide away.
     */
    function stepMagneticRepulsion(positions, activeKeys, { dotSizeMap = {}, pinnedKeys = null, strength = 0.42 } = {}) {
      if (!positions || !Array.isArray(activeKeys) || activeKeys.length < 2) {
        return { positions, maxDelta: 0, moved: false }
      }
      const pinned = pinnedKeys instanceof Set ? pinnedKeys : new Set()
      const keys = activeKeys.filter(k => positions[k])
      const n = keys.length
      if (n < 2) return { positions, maxDelta: 0, moved: false }

      const footprints = keys.map(k => getGraphNodeFootprint(k, dotSizeMap))
      const dispX = new Float64Array(n)
      const dispY = new Float64Array(n)

      for (let i = 0; i < n; i++) {
        const ki = keys[i]
        const pi = positions[ki]
        const fi = footprints[i]
        const pinI = pinned.has(ki)
        for (let j = i + 1; j < n; j++) {
          const kj = keys[j]
          const pj = positions[kj]
          const fj = footprints[j]
          const pinJ = pinned.has(kj)
          if (pinI && pinJ) continue

          let dx = pj.x - pi.x
          let dy = pj.y - pi.y
          if (dx === 0 && dy === 0) {
            const seedAngle = ((i * 7 + j * 13) % 360) * (Math.PI / 180)
            dx = Math.cos(seedAngle) * 0.5
            dy = Math.sin(seedAngle) * 0.5
          }

          let pushX = 0
          let pushY = 0

          if (fi.shape === 'circle' && fj.shape === 'circle') {
            const minDist = fi.r + fj.r + MAGNET_GAP
            const dist = Math.hypot(dx, dy) || 0.001
            if (dist < minDist) {
              const overlap = minDist - dist
              const mag = overlap * strength
              pushX = (dx / dist) * mag
              pushY = (dy / dist) * mag
            }
          } else {
            const reqX = fi.hw + fj.hw + MAGNET_GAP
            const reqY = fi.hh + fj.hh + MAGNET_GAP
            const ox = reqX - Math.abs(dx)
            const oy = reqY - Math.abs(dy)
            if (ox > 0 && oy > 0) {
              const sx = dx >= 0 ? 1 : -1
              const sy = dy >= 0 ? 1 : -1
              const dist = Math.hypot(dx, dy) || 0.001
              // Push primarily along minimum-penetration axis plus gentle radial glide like real magnets.
              if (ox < oy) {
                pushX = sx * ox * strength
                pushY = (dy / dist) * Math.min(ox, oy) * strength * 0.22
              } else {
                pushY = sy * oy * strength
                pushX = (dx / dist) * Math.min(ox, oy) * strength * 0.22
              }
            }
          }

          if (pushX === 0 && pushY === 0) continue
          if (pinI) {
            dispX[j] += pushX
            dispY[j] += pushY
          } else if (pinJ) {
            dispX[i] -= pushX
            dispY[i] -= pushY
          } else {
            dispX[i] -= pushX * 0.5
            dispY[i] -= pushY * 0.5
            dispX[j] += pushX * 0.5
            dispY[j] += pushY * 0.5
          }
        }
      }

      let maxDelta = 0
      let moved = false
      const next = { ...positions }
      for (let i = 0; i < n; i++) {
        const stepX = Math.max(-42, Math.min(42, dispX[i]))
        const stepY = Math.max(-42, Math.min(42, dispY[i]))
        const mag = Math.hypot(stepX, stepY)
        if (mag > 0.15) {
          const k = keys[i]
          next[k] = { x: positions[k].x + stepX, y: positions[k].y + stepY }
          if (mag > maxDelta) maxDelta = mag
          moved = true
        }
      }
      return { positions: moved ? next : positions, maxDelta, moved }
    }

    function resolveMagneticLayout(positions, activeKeys, { dotSizeMap = {}, maxIterations = 32 } = {}) {
      let cur = positions
      for (let iter = 0; iter < maxIterations; iter++) {
        const res = stepMagneticRepulsion(cur, activeKeys, { dotSizeMap, strength: 0.58 })
        cur = res.positions
        if (!res.moved || res.maxDelta < 0.08) break
      }
      const rounded = { ...cur }
      for (const k of activeKeys) {
        if (rounded[k]) rounded[k] = { x: Math.round(rounded[k].x), y: Math.round(rounded[k].y) }
      }
      return rounded
    }

    function getLineage(snapshot, threadId) {
      const chain = []
      const seen = new Set()
      let cursor = snapshot.byId.get(threadId)
      while (cursor && !seen.has(cursor.id)) {
        seen.add(cursor.id)
        chain.unshift(cursor)
        cursor = cursor.parentThreadId ? snapshot.byId.get(cursor.parentThreadId) : undefined
      }
      return chain
    }

    function computeNextLabelAndColor(snapshot, rootSessionId, parentThread) {
      if (!parentThread) {
        const rootSiblings = snapshot.items.filter(it => it.rootSessionId === rootSessionId && it.parentThreadId === null)
        const usedLabels = new Set(rootSiblings.map(it => it.label))
        let n = 1
        while (usedLabels.has(`T${n}`)) n += 1
        const colorIndex = (n - 1) % THREAD_PALETTE.length
        return { label: `T${n}`, colorIndex, depth: 1 }
      }
      const siblings = snapshot.childrenByParentId.get(parentThread.id) || []
      const usedLabels = new Set(siblings.map(it => it.label))
      let n = 1
      while (usedLabels.has(`${parentThread.label}.${n}`)) n += 1
      // Pick a bright color clearly distinct from the parent.
      const offset = 1 + ((n - 1) % (THREAD_PALETTE.length - 1))
      const colorIndex = (parentThread.colorIndex + offset) % THREAD_PALETTE.length
      return {
        label: `${parentThread.label}.${n}`,
        colorIndex,
        depth: parentThread.depth + 1,
      }
    }

    function collectDescendantIds(snapshot, rootIds) {
      const removed = new Set()
      const queue = []
      for (const id of rootIds) {
        if (snapshot.byId.has(id) && !removed.has(id)) {
          removed.add(id)
          queue.push(id)
        }
      }
      while (queue.length > 0) {
        const current = queue.shift()
        const children = snapshot.childrenByParentId.get(current) || []
        for (const child of children) {
          if (!removed.has(child.id)) {
            removed.add(child.id)
            queue.push(child.id)
          }
        }
      }
      return removed
    }

    function readDeletedSessionIds(storage) {
      const raw = safeStorageGet(storage, DELETED_THREADS_KEY)
      if (!raw) return new Set()
      try {
        const parsed = JSON.parse(raw)
        if (!Array.isArray(parsed)) return new Set()
        return new Set(parsed.filter(id => typeof id === 'string' && id.trim()))
      } catch {
        return new Set()
      }
    }

    function addDeletedSessionIds(storage, sessionIds) {
      if (!Array.isArray(sessionIds) || sessionIds.length === 0) return
      const set = readDeletedSessionIds(storage)
      let changed = false
      for (const sid of sessionIds) {
        if (typeof sid === 'string' && sid.trim() && !set.has(sid.trim())) {
          set.add(sid.trim())
          changed = true
        }
      }
      if (changed) safeStorageSet(storage, DELETED_THREADS_KEY, JSON.stringify(Array.from(set)))
    }

    function mergeDiscoveredThreads(threadsStore, discoveredItems, deletedSessionIds = new Set()) {
      if (!Array.isArray(discoveredItems) || discoveredItems.length === 0) return 0
      let restored = 0
      // Process parent-before-child so nested threads resolve parentThreadId cleanly.
      const ordered = [...discoveredItems].sort((a, b) => {
        const ad = typeof a.depth === 'number' ? a.depth : 1
        const bd = typeof b.depth === 'number' ? b.depth : 1
        if (ad !== bd) return ad - bd
        return (a.createdAt || 0) - (b.createdAt || 0)
      })
      for (const item of ordered) {
        if (!item || !item.threadSessionId || !item.parentSessionId || !item.anchorMessageId) continue
        if (deletedSessionIds.has(item.threadSessionId)) continue
        const snap = threadsStore.getSnapshot()
        const existingBySession = snap.byThreadSessionId.get(item.threadSessionId)
        if (existingBySession) {
          if (!existingBySession.anchorText && item.anchorText) {
            threadsStore.update(existingBySession.id, {
              anchorText: item.anchorText,
              anchorSnippet: cleanSnippet(item.anchorText),
            })
          }
          continue
        }
        if (snap.byAnchor.has(makeAnchorKey(item.parentSessionId, item.anchorMessageId))) continue
        const parentThread = snap.byThreadSessionId.get(item.parentSessionId) || null
        // Skip nested thread whose parent was explicitly deleted or absent.
        if ((item.depth || 1) > 1 && !parentThread) continue
        const rootSessionId = parentThread ? parentThread.rootSessionId : (item.rootSessionId || item.parentSessionId)
        const { label, colorIndex, depth } = computeNextLabelAndColor(snap, rootSessionId, parentThread)
        const anchorText = typeof item.anchorText === 'string' ? item.anchorText : ''
        const created = threadsStore.add({
          id: generateThreadId(),
          rootSessionId,
          parentSessionId: item.parentSessionId,
          parentThreadId: parentThread ? parentThread.id : null,
          anchorMessageId: item.anchorMessageId,
          anchorSeq: typeof item.anchorSeq === 'number' ? item.anchorSeq : null,
          anchorTurn: typeof item.anchorTurn === 'number' ? item.anchorTurn : null,
          anchorText,
          anchorSnippet: cleanSnippet(anchorText),
          threadSessionId: item.threadSessionId,
          label,
          colorIndex,
          depth,
          createdAt: typeof item.createdAt === 'number' && item.createdAt > 0 ? item.createdAt : Date.now(),
        })
        if (created) restored += 1
      }
      return restored
    }

    function createThreadsStore(storage) {
      const listeners = new Set()

      function readFromStorage() {
        const raw = safeStorageGet(storage, STORAGE_KEY)
        if (!raw) return buildThreadsIndex([])
        try {
          const parsed = JSON.parse(raw)
          const list = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.items) ? parsed.items : [])
          return buildThreadsIndex(list)
        } catch {
          return buildThreadsIndex([])
        }
      }

      let snapshot = readFromStorage()

      function emit() {
        for (const listener of Array.from(listeners)) {
          try { listener() } catch {}
        }
      }

      function commit(nextItems, persist = true) {
        snapshot = buildThreadsIndex(nextItems)
        if (persist) {
          safeStorageSet(storage, STORAGE_KEY, JSON.stringify({ version: 1, items: snapshot.items }))
        }
        emit()
      }

      return {
        getSnapshot() { return snapshot },
        subscribe(listener) {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
        getByAnchor(parentSessionId, anchorMessageId) {
          return snapshot.byAnchor.get(makeAnchorKey(parentSessionId, anchorMessageId))
        },
        getSubtreeCount(parentSessionId, anchorMessageId) {
          const thr = snapshot.byAnchor.get(makeAnchorKey(parentSessionId, anchorMessageId))
          return thr ? (snapshot.subtreeCountById.get(thr.id) || 1) : 0
        },
        add(entry) {
          const normalized = normalizeThread({ ...entry, createdAt: entry.createdAt ?? Date.now() })
          if (!normalized) return null
          const existing = snapshot.byAnchor.get(makeAnchorKey(normalized.parentSessionId, normalized.anchorMessageId))
          if (existing) return existing
          commit([...snapshot.items, normalized], true)
          return snapshot.byId.get(normalized.id) || normalized
        },
        update(threadId, patch) {
          const existing = snapshot.byId.get(threadId)
          if (!existing) return false
          const next = normalizeThread({ ...existing, ...patch, id: existing.id })
          if (!next) return false
          commit(snapshot.items.map(it => (it.id === threadId ? next : it)), true)
          return true
        },
        removeCascade(threadId) {
          const removed = collectDescendantIds(snapshot, [threadId])
          if (removed.size === 0) return []
          commit(snapshot.items.filter(it => !removed.has(it.id)), true)
          return Array.from(removed)
        },
        pruneInvalid(invalidIds) {
          const removed = collectDescendantIds(snapshot, invalidIds)
          // Also drop any orphan whose parentThreadId is missing from remaining items.
          let changed = true
          while (changed) {
            changed = false
            for (const item of snapshot.items) {
              if (removed.has(item.id)) continue
              if (item.parentThreadId && (!snapshot.byId.has(item.parentThreadId) || removed.has(item.parentThreadId))) {
                removed.add(item.id)
                changed = true
              }
            }
          }
          if (removed.size === 0) return []
          commit(snapshot.items.filter(it => !removed.has(it.id)), true)
          return Array.from(removed)
        },
        reloadFromStorage() {
          snapshot = readFromStorage()
          emit()
        },
      }
    }

    function createOpenPanelsStore(storage) {
      const listeners = new Set()

      function readFromStorage() {
        const raw = safeStorageGet(storage, OPEN_PANELS_KEY)
        if (!raw) return {}
        try {
          const parsed = JSON.parse(raw)
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {}
          const cleaned = {}
          for (const [rootId, ids] of Object.entries(parsed)) {
            if (typeof rootId !== 'string' || !rootId.trim() || !Array.isArray(ids)) continue
            const unique = []
            const seen = new Set()
            for (const id of ids) {
              if (typeof id === 'string' && id.trim() && !seen.has(id)) {
                seen.add(id)
                unique.push(id)
              }
            }
            if (unique.length > 0) cleaned[rootId] = unique
          }
          return cleaned
        } catch {
          return {}
        }
      }

      let byRoot = readFromStorage()
      let focusSignal = { threadId: null, seq: 0 }
      let snapshot = { byRoot, focusSignal }

      function commit(nextByRoot, nextFocus, persist = true) {
        byRoot = nextByRoot
        if (nextFocus) focusSignal = nextFocus
        snapshot = { byRoot, focusSignal }
        if (persist) safeStorageSet(storage, OPEN_PANELS_KEY, JSON.stringify(byRoot))
        for (const listener of Array.from(listeners)) {
          try { listener() } catch {}
        }
      }

      return {
        getSnapshot() { return snapshot },
        subscribe(listener) {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
        open(rootSessionId, threadId) {
          if (!rootSessionId || !threadId) return
          const current = byRoot[rootSessionId] || []
          const nextFocus = { threadId, seq: focusSignal.seq + 1 }
          if (current.includes(threadId)) {
            commit(byRoot, nextFocus, false)
            return
          }
          commit({ ...byRoot, [rootSessionId]: [...current, threadId] }, nextFocus, true)
        },
        openChain(rootSessionId, orderedThreadIds) {
          if (!rootSessionId || !Array.isArray(orderedThreadIds)) return
          const unique = []
          const seen = new Set()
          for (const id of orderedThreadIds) {
            if (typeof id === 'string' && id.trim() && !seen.has(id.trim())) {
              seen.add(id.trim())
              unique.push(id.trim())
            }
          }
          if (unique.length === 0) return
          const lastId = unique[unique.length - 1]
          const nextFocus = { threadId: lastId, seq: focusSignal.seq + 1 }
          commit({ ...byRoot, [rootSessionId]: unique }, nextFocus, true)
        },
        close(rootSessionId, threadId) {
          const current = byRoot[rootSessionId]
          if (!current || !current.includes(threadId)) return
          const filtered = current.filter(id => id !== threadId)
          const next = { ...byRoot }
          if (filtered.length > 0) next[rootSessionId] = filtered
          else delete next[rootSessionId]
          commit(next, null, true)
        },
        pruneRemoved(removedIds) {
          if (!Array.isArray(removedIds) || removedIds.length === 0) return
          const drop = new Set(removedIds)
          let changed = false
          const next = {}
          for (const [rootId, ids] of Object.entries(byRoot)) {
            const filtered = ids.filter(id => !drop.has(id))
            if (filtered.length !== ids.length) changed = true
            if (filtered.length > 0) next[rootId] = filtered
          }
          if (changed) commit(next, null, true)
        },
        reloadFromStorage() {
          commit(readFromStorage(), null, false)
        },
      }
    }

    function createSimpleStore(initial) {
      let value = initial
      const listeners = new Set()
      return {
        getSnapshot() { return value },
        set(next) {
          if (Object.is(next, value)) return
          value = next
          for (const listener of Array.from(listeners)) {
            try { listener() } catch {}
          }
        },
        subscribe(listener) {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
      }
    }

    const NOOP_SUBSCRIBE = () => () => {}

    function useObservable(source, selector) {
      const subscribe = useCallback((listener) => {
        if (!source || typeof source.subscribe !== 'function') return NOOP_SUBSCRIBE()
        return source.subscribe(listener)
      }, [source])
      const getSnapshot = () => {
        const snap = source && typeof source.getSnapshot === 'function' ? source.getSnapshot() : undefined
        return selector ? selector(snap) : snap
      }
      if (typeof useSyncExternalStore === 'function') {
        return useSyncExternalStore(subscribe, getSnapshot, getSnapshot)
      }
      const currentValue = getSnapshot()
      const [state, setState] = useState(currentValue)
      const selectorRef = useRef(selector)
      selectorRef.current = selector
      useEffect(() => {
        const sync = () => {
          const snap = source && typeof source.getSnapshot === 'function' ? source.getSnapshot() : undefined
          const next = selectorRef.current ? selectorRef.current(snap) : snap
          setState(prev => (Object.is(prev, next) ? prev : next))
        }
        sync()
        return subscribe(sync)
      }, [source, subscribe])
      return Object.is(state, currentValue) ? state : currentValue
    }

    function extractBlocksText(blocks) {
      if (!Array.isArray(blocks)) return ''
      const parts = []
      for (const block of blocks) {
        if (!block || typeof block !== 'object') continue
        if (block.kind === 'text' && typeof block.text === 'string' && block.text.trim()) {
          parts.push(block.text)
        }
      }
      return parts.join('\n')
    }

    function extractEventContentText(content) {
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

    function extractAnchorInfo(ctx, sessionId, messageId, buttonEl) {
      let turn = null
      let messageSeq = null
      let rawText = ''

      try {
        const convBinding = ctx.get('uiConversation')?.binding(sessionId)
        const chatSnap = convBinding?.target('chat')?.getSnapshot()
        if (chatSnap && chatSnap.nodes) {
          for (const node of chatSnap.nodes.values()) {
            if (node?.kind === 'turn-tail' && node.data?.closing?.finalNode?.messageId === messageId) {
              turn = typeof node.data.turn === 'number' ? node.data.turn : null
              messageSeq = typeof node.data.closing.finalNode.seq === 'number' ? node.data.closing.finalNode.seq : null
              rawText = extractBlocksText(node.data.closing.blocks)
              break
            }
          }
          if (!rawText || messageSeq === null) {
            for (const node of chatSnap.nodes.values()) {
              if (node?.kind === 'assistant-step' && node.data?.finalNode?.messageId === messageId) {
                if (turn === null && typeof node.data.turn === 'number') turn = node.data.turn
                if (messageSeq === null && typeof node.data.finalNode.seq === 'number') messageSeq = node.data.finalNode.seq
                if (!rawText) rawText = extractBlocksText(node.data.blocks)
                break
              }
            }
          }
        }
      } catch {
        // Fall through to eventSource / DOM.
      }

      if (!rawText || messageSeq === null) {
        try {
          const sessionBinding = ctx.get('sessions')?.binding(sessionId)
          const entries = sessionBinding?.eventSource?.getSnapshot()?.entries
          if (Array.isArray(entries)) {
            for (let i = entries.length - 1; i >= 0; i--) {
              const ev = entries[i]?.event
              if (ev?.type === 'assistant/message') {
                const evMsgId = ev.data?.message?.id ?? ev.data?.messageId
                if (evMsgId === messageId) {
                  if (turn === null && typeof ev.data?.turn === 'number') turn = ev.data.turn
                  if (messageSeq === null && typeof ev.seq === 'number') messageSeq = ev.seq
                  if (!rawText) rawText = extractEventContentText(ev.data?.message?.content ?? ev.data?.content)
                  break
                }
              }
            }
          }
        } catch {
          // Fall through to DOM.
        }
      }

      if (buttonEl && !rawText) {
        const tailRow = buttonEl.closest('[data-chat-flow-kind="turn-tail"]') || buttonEl.closest('[data-turn-tail]')
        if (tailRow) {
          let cursor = tailRow.previousElementSibling
          while (cursor) {
            if (
              cursor.dataset?.chatFlowKind === 'assistant-step'
              && cursor.dataset?.chatGroupPart !== 'reasoning'
              && !cursor.hidden
              && cursor.dataset?.turnProcessHidden !== 'true'
            ) {
              rawText = (cursor.textContent || '').trim()
              break
            }
            cursor = cursor.previousElementSibling
          }
        }
      }

      return {
        turn,
        messageSeq,
        rawText,
        snippet: cleanSnippet(rawText),
      }
    }

    /* Self-contained SVG icons */
    function ThreadIcon({ size = 15 }) {
      return h('svg', {
        viewBox: '0 0 16 16',
        width: size,
        height: size,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.4,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
        h('path', { d: 'M2.5 3.75C2.5 2.7835 3.2835 2 4.25 2H11.75C12.7165 2 13.5 2.7835 13.5 3.75V8.75C13.5 9.7165 12.7165 10.5 11.75 10.5H7.25L4.5 13V10.5H4.25C3.2835 10.5 2.5 9.7165 2.5 8.75V3.75Z' }),
        h('path', { d: 'M5.5 5.25H10.5M5.5 7.5H8.75' }),
      )
    }

    function CloseIcon({ size = 13 }) {
      return h('svg', {
        viewBox: '0 0 12 12',
        width: size,
        height: size,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.5,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      }, h('path', { d: 'M3 3L9 9M9 3L3 9' }))
    }

    function TrashIcon({ size = 13 }) {
      return h('svg', {
        viewBox: '0 0 16 16',
        width: size,
        height: size,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.4,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      },
        h('path', { d: 'M3 4.5H13M6 4.5V3.25C6 2.83579 6.33579 2.5 6.75 2.5H9.25C9.66421 2.5 10 2.83579 10 3.25V4.5M4.5 4.5L5.1 12.6C5.15 13.15 5.6 13.5 6.15 13.5H9.85C10.4 13.5 10.85 13.15 10.9 12.6L11.5 4.5' }),
      )
    }

    function SpinnerIcon({ size = 14 }) {
      return h('svg', {
        className: 'dsh-thr-spinner',
        viewBox: '0 0 16 16',
        width: size,
        height: size,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.8,
        strokeLinecap: 'round',
        'aria-hidden': 'true',
      }, h('path', { d: 'M8 2.25A5.75 5.75 0 1 1 2.25 8' }))
    }

    function BookmarkIcon({ size = 13 }) {
      return h('svg', {
        viewBox: '0 0 16 16',
        width: size,
        height: size,
        fill: 'currentColor',
        'aria-hidden': 'true',
      }, h('path', {
        d: 'M3.5 2.75C3.5 2.05964 4.05964 1.5 4.75 1.5H11.25C11.9404 1.5 12.5 2.05964 12.5 2.75V13.65C12.5 14.236 11.841 14.581 11.358 14.248L8.284 12.126C8.113 12.008 7.887 12.008 7.716 12.126L4.642 14.248C4.159 14.581 3.5 14.236 3.5 13.65V2.75Z',
      }))
    }

    /* Crisp rotating ring of evenly spaced dots around an actively-answering Thread */
    function RotatingDotRing({ size = 44, dotCount = 10, dotRadius = 1.65, color = 'currentColor', orbit = true }) {
      const cx = size / 2
      const cy = size / 2
      const r = size / 2 - dotRadius - 1
      const dots = []
      for (let i = 0; i < dotCount; i++) {
        const angle = (i * 2 * Math.PI) / dotCount
        const x = cx + Math.cos(angle) * r
        const y = cy + Math.sin(angle) * r
        const opacity = Number((0.28 + 0.72 * ((i + 1) / dotCount)).toFixed(2))
        dots.push(h('circle', {
          key: i,
          cx: x.toFixed(2),
          cy: y.toFixed(2),
          r: dotRadius,
          fill: color,
          opacity,
        }))
      }
      return h('svg', {
        className: orbit ? 'dsh-thr-dot-ring-orbit' : 'dsh-thr-dot-ring-inline',
        viewBox: `0 0 ${size} ${size}`,
        width: size,
        height: size,
        'aria-hidden': 'true',
      }, dots)
    }

    function isThreadOrDescendantRunning(threadsSnap, sessionsById, rootThreadId) {
      if (!threadsSnap || !sessionsById || !rootThreadId) return false
      const ids = collectDescendantIds(threadsSnap, [rootThreadId])
      for (const id of ids) {
        const thr = threadsSnap.byId.get(id)
        if (thr && sessionsById[thr.threadSessionId]?.running === true) return true
      }
      return false
    }

    /* Assistant message action button (in both main conversation & nested thread panels) */
    const AssistantThreadButton = memo(function AssistantThreadButton({
      messageId,
      sessionId,
      threadsStore,
      openPanelsStore,
      creatingStore,
      sessionsListSource,
      onOpenOrCreate,
      t,
    }) {
      const anchorKey = makeAnchorKey(sessionId, messageId)
      const thread = useObservable(threadsStore, snap => snap.byAnchor.get(anchorKey))
      const count = useObservable(threadsStore, (snap) => {
        const thr = snap.byAnchor.get(anchorKey)
        return thr ? (snap.subtreeCountById.get(thr.id) || 1) : 0
      })
      const isOpen = useObservable(openPanelsStore, (snap) => {
        if (!thread) return false
        const openList = snap.byRoot[thread.rootSessionId]
        return Array.isArray(openList) && openList.includes(thread.id)
      })
      const isCreating = useObservable(creatingStore, set => set.has(anchorKey))
      const sessionsById = useObservable(sessionsListSource, snap => snap?.byId)
      const threadsSnap = useObservable(threadsStore)
      const isRunning = thread ? isThreadOrDescendantRunning(threadsSnap, sessionsById, thread.id) : false
      const btnRef = useRef(null)

      const handleClick = useCallback(() => {
        onOpenOrCreate(sessionId, messageId, btnRef.current)
      }, [onOpenOrCreate, sessionId, messageId])

      const palette = thread ? resolveThreadPalette(thread) : null
      const title = isCreating
        ? t('action.creating')
        : (count > 0
          ? t('action.openWithCount', { n: count })
          : t('action.start'))

      return h('button', {
        ref: btnRef,
        type: 'button',
        className: 'dsh-thr-action',
        title,
        'aria-label': title,
        'aria-pressed': isOpen || undefined,
        disabled: isCreating,
        'data-has-thread': count > 0 ? 'true' : undefined,
        'data-open': isOpen ? 'true' : undefined,
        'data-dsh-thread-session-id': sessionId,
        'data-dsh-thread-message-id': messageId,
        style: palette ? { '--dsh-thr-accent': palette.bright } : undefined,
        onClick: handleClick,
      },
        isCreating
          ? h(SpinnerIcon, { size: 14 })
          : (isRunning ? h(RotatingDotRing, { size: 15, dotCount: 8, dotRadius: 1.25, color: palette ? palette.bright : 'currentColor', orbit: false }) : h(ThreadIcon, { size: 15 })),
        count > 0 ? h('span', { className: 'dsh-thr-action-count' }, String(count)) : null,
      )
    })

    /* Fixed Chat view adapter for embedded Thread Conversation */
    function FixedChatConversationView(props) {
      return props.renderSlot('conversation.session', { view: 'chat' })
    }

    const THREAD_CONTENT_SLOTS = { views: FixedChatConversationView }

    /* Strict-session child slot component rendering native DSH conversation.content */
    function ThreadConversationBody({ renderFactorySlot, openWorkspace }) {
      return renderFactorySlot('conversation.content', {
        variant: 'embedded',
        phase: 'active',
        hero: false,
        onWorkspaceSelected: openWorkspace,
      }, {
        slots: THREAD_CONTENT_SLOTS,
      })
    }

    function cssEscape(value) {
      if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') {
        return CSS.escape(String(value))
      }
      return String(value).replace(/(["\\])/g, '\\$1')
    }

    function sleep(ms) {
      return new Promise(resolve => setTimeout(resolve, ms))
    }

    function nextAnimationFrame() {
      return new Promise((resolve) => {
        if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => resolve())
        else setTimeout(resolve, 16)
      })
    }

    function findAssistantReplyElement(tailRow, turn) {
      if (!tailRow) return null
      let cursor = tailRow.previousElementSibling
      while (cursor) {
        const cursorTurn = cursor.dataset?.chatTurn
        if (turn != null && cursorTurn !== undefined && Number(cursorTurn) !== Number(turn)) {
          break
        }
        if (
          cursor.dataset?.chatFlowKind === 'assistant-step'
          && cursor.dataset?.chatGroupPart !== 'reasoning'
          && !cursor.hidden
          && cursor.dataset?.turnProcessHidden !== 'true'
        ) {
          return cursor
        }
        cursor = cursor.previousElementSibling
      }
      return tailRow
    }

    function findUserPromptElement(tailRow, turn) {
      if (!tailRow) return null
      let cursor = tailRow.previousElementSibling
      let fallbackSteering = null
      while (cursor) {
        const kind = cursor.dataset?.chatFlowKind
        const cursorTurn = cursor.dataset?.chatTurn
        if (turn != null && cursorTurn !== undefined && Number(cursorTurn) !== Number(turn)) {
          break
        }
        if (kind === 'user' && !cursor.hidden) return cursor
        if (kind === 'steering' && !cursor.hidden && !fallbackSteering) fallbackSteering = cursor
        cursor = cursor.previousElementSibling
      }
      if (fallbackSteering) return fallbackSteering
      // Fallback: nearest preceding user/steering element regardless of turn attribute.
      cursor = tailRow.previousElementSibling
      while (cursor) {
        const kind = cursor.dataset?.chatFlowKind
        if ((kind === 'user' || kind === 'steering') && !cursor.hidden) return cursor
        cursor = cursor.previousElementSibling
      }
      return null
    }

    function findAnchorMarkerInDom(parentSessionId, anchorMessageId, parentThreadId, anchorTurn) {
      if (typeof document === 'undefined') return null
      const exactSelector = `[data-dsh-thread-session-id="${cssEscape(parentSessionId)}"][data-dsh-thread-message-id="${cssEscape(anchorMessageId)}"]`
      let container = null
      if (parentThreadId) {
        container = document.querySelector(`[data-dsh-thread-panel-id="${cssEscape(parentThreadId)}"]`)
      } else {
        const mainSlot = document.querySelector('[data-slot="main"]')
        container = mainSlot?.querySelector(`[data-conversation-session="${cssEscape(parentSessionId)}"]`) || mainSlot
      }
      if (container) {
        const exact = container.querySelector(exactSelector)
        if (exact) return exact
        if (anchorTurn != null) {
          const tail = container.querySelector(`[data-turn-tail="${cssEscape(String(anchorTurn))}"]`)
          if (tail) return tail
        }
        return null
      }
      return document.querySelector(exactSelector)
    }

    function scrollAndHighlightAnchor(targetEl, accentColor, { alignTo = 'top', extraHighlightEls = [] } = {}) {
      if (!targetEl) return () => {}
      const scroller = targetEl.closest('[data-conversation-scroll]')
      const reducedMotion = typeof window !== 'undefined'
        && typeof window.matchMedia === 'function'
        && window.matchMedia('(prefers-reduced-motion: reduce)').matches
      const useSmooth = !reducedMotion

      const computeDesiredTop = () => {
        if (!scroller || !scroller.isConnected || !targetEl.isConnected) return null
        const scrollerRect = scroller.getBoundingClientRect()
        const targetRect = targetEl.getBoundingClientRect()
        const maxTop = Math.max(0, scroller.scrollHeight - scroller.clientHeight)
        let rawTop
        if (alignTo === 'bottom') {
          const composerSeat = scroller.querySelector(':scope > [data-composer-seat]') || scroller.querySelector('[data-composer-seat]')
          const composerH = composerSeat ? Math.round(composerSeat.getBoundingClientRect().height) : 140
          const visibleBand = Math.max(120, scroller.clientHeight - composerH)
          const targetBottomInScroll = scroller.scrollTop + (targetRect.bottom - scrollerRect.top)
          rawTop = targetBottomInScroll - (visibleBand - 28)
        } else {
          rawTop = scroller.scrollTop + (targetRect.top - scrollerRect.top) - 24
        }
        return Math.max(0, Math.min(rawTop, maxTop))
      }

      const align = (smooth) => {
        if (!targetEl.isConnected) return
        const clamped = computeDesiredTop()
        if (clamped !== null && scroller && scroller.isConnected) {
          if (typeof scroller.scrollTo === 'function') {
            scroller.scrollTo({ top: clamped, behavior: smooth ? 'smooth' : 'auto' })
          } else {
            scroller.scrollTop = clamped
          }
        } else if (typeof targetEl.scrollIntoView === 'function') {
          targetEl.scrollIntoView({ block: alignTo === 'bottom' ? 'end' : 'start', behavior: smooth ? 'smooth' : 'auto' })
        }
      }

      let userInteracted = false
      const markInteracted = () => { userInteracted = true }
      const intentEvents = ['wheel', 'pointerdown', 'touchstart', 'keydown']
      if (scroller) {
        for (const ev of intentEvents) scroller.addEventListener(ev, markInteracted, { passive: true, capture: true })
      }

      align(useSmooth)
      const driftTimer = setTimeout(() => {
        if (userInteracted || !targetEl.isConnected || !scroller || !scroller.isConnected) return
        const desired = computeDesiredTop()
        if (desired !== null && Math.abs(scroller.scrollTop - desired) > 48) align(false)
      }, useSmooth ? 480 : 200)

      const highlightSet = new Set([targetEl])
      for (const extra of extraHighlightEls) {
        if (extra && extra.isConnected) highlightSet.add(extra)
      }
      const highlightEls = Array.from(highlightSet)
      for (const el of highlightEls) {
        if (accentColor && el.style) el.style.setProperty('--dsh-thr-jump-accent', accentColor)
        el.classList.remove('dsh-thr-jump-highlight')
        void el.offsetWidth
        el.classList.add('dsh-thr-jump-highlight')
      }

      const cleanup = () => {
        clearTimeout(driftTimer)
        clearTimeout(highlightTimer)
        for (const el of highlightEls) {
          el.classList.remove('dsh-thr-jump-highlight')
          if (el.style) el.style.removeProperty('--dsh-thr-jump-accent')
        }
        if (scroller) {
          for (const ev of intentEvents) scroller.removeEventListener(ev, markInteracted, true)
        }
      }
      const highlightTimer = setTimeout(cleanup, 2000)
      return cleanup
    }

    function ChevronUpIcon({ size = 12 }) {
      return h('svg', {
        viewBox: '0 0 12 12',
        width: size,
        height: size,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.7,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      }, h('path', { d: 'M2.75 7.5L6 4.25L9.25 7.5' }))
    }

    function ChevronDownIcon({ size = 12 }) {
      return h('svg', {
        viewBox: '0 0 12 12',
        width: size,
        height: size,
        fill: 'none',
        stroke: 'currentColor',
        strokeWidth: 1.7,
        strokeLinecap: 'round',
        strokeLinejoin: 'round',
        'aria-hidden': 'true',
      }, h('path', { d: 'M2.75 4.5L6 7.75L9.25 4.5' }))
    }

    /* Apple-style floating vertical traffic-light pill for jumping to threaded AI replies */
    const ThreadDotsRail = memo(function ThreadDotsRail({
      sessionId,
      containerPanelId,
      threadsStore,
      sessionsListSource,
      onJumpToReply,
      t,
    }) {
      const threadsSnap = useObservable(threadsStore)
      const sessionsById = useObservable(sessionsListSource, snap => snap?.byId)
      const directThreads = useMemo(
        () => getDirectThreadsForSession(threadsSnap, sessionId),
        [threadsSnap, sessionId],
      )
      const [page, setPage] = useState(0)
      const [hovered, setHovered] = useState(null)

      const pageInfo = useMemo(
        () => paginateThreadDots(directThreads, page, RAIL_PAGE_SIZE),
        [directThreads, page],
      )

      useEffect(() => {
        setPage(0)
        setHovered(null)
      }, [sessionId])

      useEffect(() => {
        if (page !== pageInfo.page) setPage(pageInfo.page)
      }, [page, pageInfo.page])

      const handleEnterDot = useCallback((thr, count, hex, event) => {
        const rect = event.currentTarget?.getBoundingClientRect?.()
        if (!rect) return
        const top = Math.max(36, Math.min(rect.top + rect.height / 2, (typeof window !== 'undefined' ? window.innerHeight : 800) - 44))
        const left = Math.max(252, rect.left - 12)
        setHovered({ thread: thr, count, hex, top: Math.round(top), left: Math.round(left) })
      }, [])

      const handleLeaveDot = useCallback(() => { setHovered(null) }, [])

      if (directThreads.length === 0) return null

      const tooltipNode = (hovered && typeof document !== 'undefined' && typeof ReactDOM?.createPortal === 'function')
        ? ReactDOM.createPortal(
            h('div', {
              className: 'dsh-thr-rail-tooltip',
              role: 'tooltip',
              style: {
                top: `${hovered.top}px`,
                left: `${hovered.left}px`,
                '--tip-color': hovered.hex,
              },
            },
              h('div', { className: 'dsh-thr-rail-tip-head' },
                h('span', { className: 'dsh-thr-rail-tip-label' }, hovered.thread.label),
                h('span', { className: 'dsh-thr-rail-tip-count' }, t('rail.tipCount', { n: hovered.count })),
              ),
              h('div', { className: 'dsh-thr-rail-tip-snippet' }, hovered.thread.anchorSnippet || t('rail.tipFallback')),
            ),
            document.body,
          )
        : null

      const showPager = pageInfo.totalPages > 1

      return h('div', {
        className: 'dsh-thr-rail-host',
        'data-dsh-thread-rail-session': sessionId,
      },
        h('nav', {
          className: 'dsh-thr-rail',
          'aria-label': t('rail.aria'),
        },
          showPager
            ? h('button', {
                type: 'button',
                className: 'dsh-thr-rail-nav',
                disabled: !pageInfo.hasPrev,
                title: pageInfo.hasPrev ? t('rail.prev', { n: pageInfo.remainingAbove }) : undefined,
                'aria-label': t('rail.prev', { n: pageInfo.remainingAbove }),
                onClick: () => { setHovered(null); setPage(p => Math.max(0, p - 1)) },
              }, h(ChevronUpIcon, { size: 12 }))
            : null,
          h('div', { className: 'dsh-thr-rail-dots' },
            pageInfo.items.map((thr) => {
              const pal = resolveThreadPalette(thr)
              const count = threadsSnap.subtreeCountById.get(thr.id) || 1
              const isRunning = Boolean(sessionsById?.[thr.threadSessionId]?.running)
              return h('span', { key: thr.id, className: 'dsh-thr-rail-dot-shell' },
                isRunning
                  ? h(RotatingDotRing, { size: 26, dotCount: 10, dotRadius: 1.25, color: pal.bright, orbit: true })
                  : null,
                h('button', {
                  type: 'button',
                  className: 'dsh-thr-rail-dot',
                  'aria-label': `${thr.label} (${count}) ${thr.anchorSnippet || ''}`.trim(),
                  'data-dsh-rail-dot-thread': thr.id,
                  'data-running': isRunning ? 'true' : undefined,
                  style: { '--dot-color': pal.bright },
                  onMouseEnter: e => handleEnterDot(thr, count, pal.bright, e),
                  onMouseLeave: handleLeaveDot,
                  onFocus: e => handleEnterDot(thr, count, pal.bright, e),
                  onBlur: handleLeaveDot,
                  onClick: () => onJumpToReply(thr, containerPanelId),
                }, String(count)),
              )
            }),
          ),
          showPager
            ? h('button', {
                type: 'button',
                className: 'dsh-thr-rail-nav',
                disabled: !pageInfo.hasNext,
                title: pageInfo.hasNext ? t('rail.next', { n: pageInfo.remainingBelow }) : undefined,
                'aria-label': t('rail.next', { n: pageInfo.remainingBelow }),
                onClick: () => { setHovered(null); setPage(p => Math.min(pageInfo.totalPages - 1, p + 1)) },
              }, h(ChevronDownIcon, { size: 12 }))
            : null,
        ),
        tooltipNode,
      )
    })

    /* +N nested-thread badge with instant portalled floating tooltip */
    const SubCountBadge = memo(function SubCountBadge({ count, accentHex, label }) {
      const [visible, setVisible] = useState(false)
      const [pos, setPos] = useState({ top: 0, left: 0 })
      const badgeRef = useRef(null)

      const show = useCallback(() => {
        const el = badgeRef.current
        if (el && typeof window !== 'undefined') {
          const rect = el.getBoundingClientRect()
          const halfW = 120
          const rawLeft = rect.left + rect.width / 2
          const left = Math.max(halfW + 8, Math.min(rawLeft, window.innerWidth - halfW - 8))
          const top = rect.bottom + 8
          setPos({ top: Math.round(top), left: Math.round(left) })
        }
        setVisible(true)
      }, [])

      const hide = useCallback(() => { setVisible(false) }, [])

      const tip = (visible && typeof document !== 'undefined' && typeof ReactDOM?.createPortal === 'function')
        ? ReactDOM.createPortal(
            h('div', {
              className: 'dsh-thr-tooltip',
              role: 'tooltip',
              style: {
                top: `${pos.top}px`,
                left: `${pos.left}px`,
                '--dsh-thr-tip-accent': accentHex,
              },
            }, label),
            document.body,
          )
        : null

      return h(React.Fragment, null,
        h('span', {
          ref: badgeRef,
          className: 'dsh-thr-subcount',
          tabIndex: 0,
          'aria-label': label,
          onMouseEnter: show,
          onMouseLeave: hide,
          onFocus: show,
          onBlur: hide,
        }, `+${count}`),
        tip,
      )
    })

    /* Compact portalled Color Palette Picker mounted in the Thread Panel title header */
    const ThreadColorPicker = memo(function ThreadColorPicker({ thread, activeHex, onChangeColor, t }) {
      const [open, setOpen] = useState(false)
      const [pos, setPos] = useState({ top: 0, left: 0 })
      const btnRef = useRef(null)
      const popRef = useRef(null)

      const updatePosition = useCallback(() => {
        const btn = btnRef.current
        if (!btn || typeof window === 'undefined') return
        const rect = btn.getBoundingClientRect()
        const popW = 196
        const popH = 188
        const left = Math.max(8, Math.min(rect.right - popW, window.innerWidth - popW - 8))
        const top = rect.bottom + 6 + popH > window.innerHeight
          ? Math.max(8, rect.top - popH - 6)
          : rect.bottom + 6
        setPos({ top: Math.round(top), left: Math.round(left) })
      }, [])

      useEffect(() => {
        if (!open) return
        updatePosition()
        const onPointerDown = (e) => {
          if (btnRef.current?.contains(e.target) || popRef.current?.contains(e.target)) return
          setOpen(false)
        }
        const onKeyDown = (e) => {
          if (e.key === 'Escape') setOpen(false)
        }
        window.addEventListener('pointerdown', onPointerDown, true)
        window.addEventListener('keydown', onKeyDown)
        window.addEventListener('resize', updatePosition)
        return () => {
          window.removeEventListener('pointerdown', onPointerDown, true)
          window.removeEventListener('keydown', onKeyDown)
          window.removeEventListener('resize', updatePosition)
        }
      }, [open, updatePosition])

      const currentHex = (normalizeHexColor(activeHex) || '#3B82F6').toUpperCase()
      const popover = (open && typeof document !== 'undefined' && typeof ReactDOM?.createPortal === 'function')
        ? ReactDOM.createPortal(
            h('div', {
              ref: popRef,
              className: 'dsh-thr-color-popover',
              role: 'dialog',
              'aria-label': t('panel.color'),
              style: { top: `${pos.top}px`, left: `${pos.left}px` },
            },
              h('div', { className: 'dsh-thr-color-grid' },
                COLOR_SWATCHES.map((hex) => {
                  const selected = currentHex === hex.toUpperCase()
                  return h('button', {
                    key: hex,
                    type: 'button',
                    className: 'dsh-thr-swatch',
                    title: hex,
                    'aria-label': hex,
                    'aria-pressed': selected,
                    'data-selected': selected ? 'true' : undefined,
                    style: { backgroundColor: hex, '--swatch-color': hex },
                    onClick: () => {
                      onChangeColor(thread, hex)
                      setOpen(false)
                    },
                  })
                }),
              ),
              h('div', { className: 'dsh-thr-color-footer' },
                h('label', { className: 'dsh-thr-color-custom' },
                  h('input', {
                    type: 'color',
                    className: 'dsh-thr-color-input',
                    value: currentHex.toLowerCase(),
                    onChange: (e) => { onChangeColor(thread, e.target.value) },
                  }),
                  h('span', { className: 'dsh-thr-color-hex' }, currentHex),
                ),
                thread.customColor
                  ? h('button', {
                      type: 'button',
                      className: 'dsh-thr-color-reset',
                      onClick: () => {
                        onChangeColor(thread, null)
                        setOpen(false)
                      },
                    }, t('panel.colorReset'))
                  : null,
              ),
            ),
            document.body,
          )
        : null

      return h(React.Fragment, null,
        h('button', {
          ref: btnRef,
          type: 'button',
          className: 'dsh-thr-color-btn',
          title: t('panel.color'),
          'aria-label': t('panel.color'),
          'aria-expanded': open,
          'aria-haspopup': 'dialog',
          onClick: () => setOpen(v => !v),
        }, h('span', { className: 'dsh-thr-color-dot', style: { '--dsh-thr-accent': currentHex } })),
        popover,
      )
    })

    /* Individual right-side Thread Panel */
    const ThreadPanel = memo(function ThreadPanel({
      thread,
      lineage,
      nestedCount,
      ctx,
      SessionProvider,
      renderSlot,
      width,
      onResizeWidth,
      onFocusMain,
      onFocusThread,
      threadsStore,
      onJumpToAnchor,
      onJumpToReplyInPlace,
      onChangeColor,
      onClose,
      onDelete,
      flashSeq,
      onBackfillAnchor,
      t,
    }) {
      const [reference, setReference] = useState(null)
      const [starterExpanded, setStarterExpanded] = useState(false)
      const [confirmDelete, setConfirmDelete] = useState(false)
      const [flashing, setFlashing] = useState(false)
      const [draggingSide, setDraggingSide] = useState(null)
      const panelRef = useRef(null)
      const dragCleanupRef = useRef(null)

      useEffect(() => () => { dragCleanupRef.current?.() }, [])
      const backfilledRef = useRef(false)

      const palette = resolveThreadPalette(thread)
      const sessionsListSource = ctx.get('sessions')?.list
      const isRunning = useObservable(sessionsListSource, snap => Boolean(snap?.byId?.[thread.threadSessionId]?.running))

      /* Retain the forked thread SessionReference and fold inherited history */
      useEffect(() => {
        const sessions = ctx.get('sessions')
        if (!sessions || typeof sessions.retain !== 'function') return
        let disposed = false
        let ref = null
        try {
          ref = sessions.retain(thread.threadSessionId, {
            source: 'chatThreads',
            facets: { conversation: true },
          })
        } catch {
          return
        }
        setReference(ref)

        const applyFold = () => {
          try {
            const uiConv = ctx.get('uiConversation')
            const convBinding = uiConv?.binding(ref.binding) ?? uiConv?.binding(thread.threadSessionId)
            if (convBinding && typeof convBinding.setInheritedHistoryFolded === 'function') {
              convBinding.setInheritedHistoryFolded(true)
            }
          } catch {
            // Ignore if binding not ready yet; retried on ref.ready.
          }
        }

        applyFold()
        if (ref.ready && typeof ref.ready.then === 'function') {
          ref.ready.then(() => {
            if (!disposed) applyFold()
          }).catch(() => {})
        }

        return () => {
          disposed = true
          setReference(null)
          try { ref?.release() } catch {}
        }
      }, [ctx, thread.threadSessionId])

      /* Backfill full anchor AI reply text from Host if missing */
      useEffect(() => {
        if (thread.anchorText || backfilledRef.current) return
        backfilledRef.current = true
        onBackfillAnchor(thread)
      }, [thread, onBackfillAnchor])

      /* Highlight pulse when focused */
      useEffect(() => {
        if (!flashSeq) return
        setFlashing(true)
        const timer = setTimeout(() => setFlashing(false), 1500)
        return () => clearTimeout(timer)
      }, [flashSeq])

      /* Auto-reset delete confirmation after 3.5s */
      useEffect(() => {
        if (!confirmDelete) return
        const timer = setTimeout(() => setConfirmDelete(false), 3500)
        return () => clearTimeout(timer)
      }, [confirmDelete])

      /* Left & Right edge drag resize (synchronized globally across all open Thread Panels) */
      const startEdgeResize = useCallback((side, event) => {
        if (event.button !== 0) return
        event.preventDefault()
        event.stopPropagation()
        dragCleanupRef.current?.()
        const handleEl = event.currentTarget
        const pointerId = event.pointerId
        const startX = event.clientX
        const startWidth = panelRef.current?.getBoundingClientRect?.().width || width
        const prevCursor = typeof document !== 'undefined' ? document.body.style.cursor : ''
        const prevSelect = typeof document !== 'undefined' ? document.body.style.userSelect : ''
        if (typeof document !== 'undefined') {
          document.body.style.cursor = 'col-resize'
          document.body.style.userSelect = 'none'
        }
        setDraggingSide(side)
        try { handleEl.setPointerCapture(pointerId) } catch {}

        let rafId = null
        let latestX = startX
        const applyWidth = (clientX) => {
          const dx = side === 'left' ? (startX - clientX) : (clientX - startX)
          onResizeWidth(clampPanelWidth(startWidth + dx))
        }
        const onMove = (e) => {
          if (e.pointerId !== undefined && e.pointerId !== pointerId) return
          latestX = e.clientX
          if (typeof requestAnimationFrame === 'function') {
            if (rafId === null) {
              rafId = requestAnimationFrame(() => {
                rafId = null
                applyWidth(latestX)
              })
            }
          } else {
            applyWidth(latestX)
          }
        }
        const finish = () => {
          if (rafId !== null && typeof cancelAnimationFrame === 'function') {
            cancelAnimationFrame(rafId)
            rafId = null
          }
          setDraggingSide(null)
          if (typeof document !== 'undefined') {
            document.body.style.cursor = prevCursor
            document.body.style.userSelect = prevSelect
          }
          try { if (handleEl.hasPointerCapture?.(pointerId)) handleEl.releasePointerCapture(pointerId) } catch {}
          window.removeEventListener('pointermove', onMove, true)
          window.removeEventListener('pointerup', finish, true)
          window.removeEventListener('pointercancel', finish, true)
          dragCleanupRef.current = null
        }
        dragCleanupRef.current = finish
        window.addEventListener('pointermove', onMove, true)
        window.addEventListener('pointerup', finish, true)
        window.addEventListener('pointercancel', finish, true)
      }, [width, onResizeWidth])

      const handleResetWidth = useCallback((event) => {
        event.preventDefault()
        event.stopPropagation()
        onResizeWidth(null)
      }, [onResizeWidth])

      const starterText = thread.anchorText || thread.anchorSnippet || ''
      const needsExpandToggle = starterText.length > 220 || starterText.split('\n').length > 4
      const panelStyle = {
        width: `${width}px`,
        '--dsh-thr-accent': palette.bright,
        '--dsh-thr-soft': palette.soft,
        '--dsh-thr-border': palette.border,
      }

      return h('section', {
        ref: panelRef,
        className: 'dsh-thr-panel',
        'aria-label': `${thread.label} ${thread.anchorSnippet || ''}`.trim(),
        'data-dsh-thread-panel-id': thread.id,
        'data-dsh-thread-session': thread.threadSessionId,
        'data-flash': flashing ? 'true' : undefined,
        style: panelStyle,
      },
        h('div', {
          className: 'dsh-thr-resize-handle',
          'data-side': 'left',
          title: t('panel.resize'),
          'data-dragging': draggingSide === 'left' ? 'true' : undefined,
          onPointerDown: e => startEdgeResize('left', e),
          onDoubleClick: handleResetWidth,
        }),
        h('div', {
          className: 'dsh-thr-resize-handle',
          'data-side': 'right',
          title: t('panel.resize'),
          'data-dragging': draggingSide === 'right' ? 'true' : undefined,
          onPointerDown: e => startEdgeResize('right', e),
          onDoubleClick: handleResetWidth,
        }),
        draggingSide
          ? h('div', { className: 'dsh-thr-resize-badge', 'data-side': draggingSide }, `${width}px`)
          : null,
        h('div', { className: 'dsh-thr-panel-accent-bar', 'aria-hidden': 'true' }),
        h('header', { className: 'dsh-thr-header' },
          h('div', { className: 'dsh-thr-header-top' },
            h('nav', { className: 'dsh-thr-breadcrumbs', 'aria-label': 'Thread lineage' },
              h('button', {
                type: 'button',
                className: 'dsh-thr-crumb-main',
                title: t('panel.focusMain'),
                onClick: onFocusMain,
              }, t('panel.main')),
              lineage.map((node) => {
                const nodePalette = resolveThreadPalette(node)
                const isCurrent = node.id === thread.id
                return h(React.Fragment, { key: node.id },
                  h('span', { className: 'dsh-thr-crumb-sep', 'aria-hidden': 'true' }, '›'),
                  h('button', {
                    type: 'button',
                    className: 'dsh-thr-crumb-pill',
                    'data-current': isCurrent ? 'true' : undefined,
                    style: { '--pill-accent': nodePalette.bright },
                    title: isCurrent ? (node.anchorSnippet || node.label) : t('panel.focusAncestor', { label: node.label }),
                    onClick: isCurrent ? undefined : () => onFocusThread(node),
                  },
                    isCurrent && isRunning
                      ? h(RotatingDotRing, { size: 12, dotCount: 8, dotRadius: 1.05, color: '#FFFFFF', orbit: false })
                      : null,
                    node.label,
                  ),
                )
              }),
            ),
            h('div', { className: 'dsh-thr-header-actions' },
              nestedCount > 0
                ? h(SubCountBadge, {
                    count: nestedCount,
                    accentHex: palette.bright,
                    label: t('panel.subThreads', { n: nestedCount }),
                  })
                : null,
              h(ThreadColorPicker, {
                thread,
                activeHex: palette.bright,
                onChangeColor,
                t,
              }),
              confirmDelete
                ? h('button', {
                    type: 'button',
                    className: 'dsh-thr-delete-confirm',
                    title: t('panel.deleteConfirmTitle'),
                    onClick: () => { setConfirmDelete(false); onDelete(thread) },
                  }, t('panel.deleteConfirm'))
                : h('button', {
                    type: 'button',
                    className: 'dsh-thr-icon-btn',
                    title: t('panel.delete'),
                    'aria-label': t('panel.delete'),
                    onClick: () => setConfirmDelete(true),
                  }, h(TrashIcon, { size: 13 })),
              h('button', {
                type: 'button',
                className: 'dsh-thr-icon-btn',
                title: t('panel.close'),
                'aria-label': t('panel.close'),
                onClick: () => onClose(thread),
              }, h(CloseIcon, { size: 13 })),
            ),
          ),
          thread.anchorSnippet
            ? h('div', {
                className: 'dsh-thr-header-title',
                title: `${thread.anchorSnippet}\n${t('panel.jumpToAnchor')}`,
                onClick: () => onJumpToAnchor(thread),
              }, thread.anchorSnippet)
            : null,
        ),
        h('div', {
          className: 'dsh-thr-starter',
          title: t('panel.jumpToAnchor'),
          onClick: (event) => {
            if (event.target?.closest?.('.dsh-thr-starter-toggle')) return
            const sel = typeof window !== 'undefined' && window.getSelection ? window.getSelection().toString().trim() : ''
            if (sel) return
            onJumpToAnchor(thread)
          },
        },
          h('div', { className: 'dsh-thr-starter-head' },
            h('span', { className: 'dsh-thr-starter-badge' },
              h(ThreadIcon, { size: 12 }),
              t('panel.starterLabel'),
              h('span', { 'aria-hidden': 'true' }, '↗'),
            ),
            needsExpandToggle
              ? h('button', {
                  type: 'button',
                  className: 'dsh-thr-starter-toggle',
                  onClick: (event) => {
                    event.stopPropagation()
                    setStarterExpanded(v => !v)
                  },
                }, starterExpanded ? t('panel.collapse') : t('panel.expand'))
              : null,
          ),
          h('div', {
            className: 'dsh-thr-starter-body',
            'data-clamped': (!starterExpanded && needsExpandToggle) ? 'true' : undefined,
            'data-expanded': starterExpanded ? 'true' : undefined,
          }, starterText || t('panel.starterEmpty')),
        ),
        h('div', { className: 'dsh-thr-conv-host' },
          reference
            ? h(SessionProvider, { session: reference }, renderSlot(PANEL_CONV_SLOT, {}))
            : h('div', { className: 'dsh-thr-loading' }, h(SpinnerIcon, { size: 14 }), t('panel.loading')),
          h(ThreadDotsRail, {
            sessionId: thread.threadSessionId,
            containerPanelId: thread.id,
            threadsStore,
            sessionsListSource,
            onJumpToReply: onJumpToReplyInPlace,
            t,
          }),
        ),
      )
    })

    /* Header indicator & vibrant breadcrumb highlighting when a Thread session is opened directly in the main view (e.g. from Favorites) */
    const ThreadHeaderIndicator = memo(function ThreadHeaderIndicator({
      sessionId,
      threadsStore,
      onDockRight,
      t,
    }) {
      const threadsSnap = useObservable(threadsStore)
      const thread = sessionId ? threadsSnap.byThreadSessionId.get(sessionId) : undefined
      const anchorRef = useRef(null)

      const lineage = useMemo(
        () => (thread ? getLineage(threadsSnap, thread.id) : []),
        [threadsSnap, thread],
      )

      useEffect(() => {
        if (!thread || typeof document === 'undefined') return
        const el = anchorRef.current
        if (!el) return
        const sessionHeaderSlot = el.closest('[data-slot="conversation.session.header"]')
        if (!sessionHeaderSlot) return
        const outerHeader = sessionHeaderSlot.closest('[data-slot="conversation.header"]')?.firstElementChild || sessionHeaderSlot.parentElement
        const palette = resolveThreadPalette(thread)

        const decoratedCrumbs = []
        const applyDecoration = () => {
          for (const prev of decoratedCrumbs) {
            prev.removeAttribute('data-dsh-thread-crumb')
            prev.style.removeProperty('--dsh-thr-crumb-accent')
          }
          decoratedCrumbs.length = 0

          if (outerHeader && outerHeader.style) {
            outerHeader.setAttribute('data-dsh-thread-header', 'true')
            outerHeader.style.setProperty('--dsh-thr-header-accent', palette.bright)
            outerHeader.style.setProperty('--dsh-thr-header-soft', palette.soft)
            outerHeader.style.setProperty('--dsh-thr-header-border', palette.border)
          }

          const nav = sessionHeaderSlot.querySelector('nav')
          if (!nav) return
          const segs = Array.from(nav.children).filter(node => node.tagName === 'SPAN')
          if (segs.length === 0) return

          // Align lineage tail to the rightmost breadcrumb segments (root main session stays neutral at index 0).
          const count = Math.min(lineage.length, segs.length)
          for (let i = 0; i < count; i++) {
            const seg = segs[segs.length - count + i]
            const node = lineage[lineage.length - count + i]
            if (!seg || !node) continue
            const nodePalette = resolveThreadPalette(node)
            // Pick the title element inside the crumb segment (button or span that is not the "/" separator).
            const titleEl = Array.from(seg.children).find((child) => {
              const text = (child.textContent || '').trim()
              return text !== '/' && (child.tagName === 'BUTTON' || child.tagName === 'SPAN')
            })
            if (!titleEl || !titleEl.style) continue
            const role = node.id === thread.id ? 'current' : 'ancestor'
            titleEl.setAttribute('data-dsh-thread-crumb', role)
            titleEl.style.setProperty('--dsh-thr-crumb-accent', nodePalette.bright)
            decoratedCrumbs.push(titleEl)
          }
        }

        applyDecoration()
        const nav = sessionHeaderSlot.querySelector('nav')
        const observer = nav && typeof MutationObserver === 'function'
          ? new MutationObserver(applyDecoration)
          : null
        if (observer && nav) {
          observer.observe(nav, { childList: true, subtree: true })
        }

        return () => {
          observer?.disconnect()
          if (outerHeader && outerHeader.style) {
            outerHeader.removeAttribute('data-dsh-thread-header')
            outerHeader.style.removeProperty('--dsh-thr-header-accent')
            outerHeader.style.removeProperty('--dsh-thr-header-soft')
            outerHeader.style.removeProperty('--dsh-thr-header-border')
          }
          for (const prev of decoratedCrumbs) {
            prev.removeAttribute('data-dsh-thread-crumb')
            prev.style.removeProperty('--dsh-thr-crumb-accent')
          }
        }
      }, [thread, lineage])

      if (!thread) return null
      const palette = resolveThreadPalette(thread)
      const lineageLabel = lineage.map(n => n.label).join(' › ') || thread.label

      return h('span', {
        ref: anchorRef,
        className: 'dsh-thr-main-indicator',
        style: {
          '--dsh-thr-accent': palette.bright,
          '--dsh-thr-soft': palette.soft,
          '--dsh-thr-border': palette.border,
        },
      },
        h('span', { className: 'dsh-thr-main-badge', title: thread.anchorSnippet || lineageLabel },
          h(ThreadIcon, { size: 11 }),
          t('header.badge', { label: lineageLabel }),
        ),
        h('button', {
          type: 'button',
          className: 'dsh-thr-main-dock-btn',
          title: t('header.dockRight'),
          onClick: () => onDockRight(thread),
        }, t('header.dockRightShort')),
      )
    })

    function switchMainToChatTab() {
      if (typeof document === 'undefined') return false
      const mainSlot = document.querySelector('[data-slot="main"]')
      const tabList = mainSlot?.querySelector('[data-conversation-tabs]')
      if (!tabList) return false
      const firstTab = tabList.querySelector('[role="tab"]')
      if (!firstTab) return false
      if (firstTab.getAttribute('aria-selected') !== 'true') {
        firstTab.click()
      }
      return true
    }

    function forceLandOnChatTab() {
      switchMainToChatTab()
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(() => { switchMainToChatTab() })
      }
      setTimeout(() => { switchMainToChatTab() }, 60)
      setTimeout(() => { switchMainToChatTab() }, 160)
    }

    /* Inner per-workspace canvas; remounts cleanly via key={workspaceKey} on workspace switches */
    const ThreadGraphCanvas = memo(function ThreadGraphCanvas({
      ctx,
      sessionId,
      workspaceKey,
      mains,
      sessionsById,
      threadsStore,
      favoritesStore,
      threadsSnap,
      threadsByRoot,
      workspaceFavs,
      storage,
      onJumpFromGraph,
      onJumpToFavoriteFromGraph,
      onJumpFromGraphEdge,
      onOpenMainSession,
      t,
    }) {
      /* Restore persisted per-workspace graph state (positions, pan/zoom view, collapsed roots, showFavorites) */
      const savedInit = useMemo(() => readGraphWorkspaceState(storage, workspaceKey), [storage, workspaceKey])
      const [collapsedRoots, setCollapsedRoots] = useState(() => new Set(savedInit.collapsedRoots))
      const [showFavorites, setShowFavorites] = useState(() => savedInit.showFavorites !== false)

      const favsByRoot = useMemo(() => {
        const map = new Map()
        for (const fav of workspaceFavs) {
          let list = map.get(fav.rootSessionId)
          if (!list) {
            list = []
            map.set(fav.rootSessionId, list)
          }
          list.push(fav)
        }
        return map
      }, [workspaceFavs])

      const favsByParentKey = useMemo(() => {
        const map = new Map()
        for (const fav of workspaceFavs) {
          let list = map.get(fav.parentKey)
          if (!list) {
            list = []
            map.set(fav.parentKey, list)
          }
          list.push(fav)
        }
        return map
      }, [workspaceFavs])

      const expandableMainIds = useMemo(
        () => mains.filter(m => (threadsByRoot.get(m.id)?.length || 0) > 0 || (showFavorites && (favsByRoot.get(m.id)?.length || 0) > 0)).map(m => m.id),
        [mains, threadsByRoot, favsByRoot, showFavorites],
      )

      const expandedRoots = useMemo(() => {
        const set = new Set()
        for (const id of expandableMainIds) {
          if (!collapsedRoots.has(id)) set.add(id)
        }
        return set
      }, [expandableMainIds, collapsedRoots])

      /* Single linear onResume refresh: discover side threads + fetch fresh main/thread summaries (never self-cancels) */
      const rootRef = useRef(null)
      const [summaries, setSummaries] = useState(() => ({ mains: {}, threads: {}, forkLinks: [] }))
      const [refreshing, setRefreshing] = useState(false)
      const fetchSeqRef = useRef(0)
      const lastResumeAtRef = useRef(0)
      const mountedRef = useRef(true)
      const mainsRef = useRef(mains)
      mainsRef.current = mains

      useEffect(() => {
        mountedRef.current = true
        return () => { mountedRef.current = false }
      }, [])

      const handleResumeRefresh = useCallback((force = false) => {
        const now = Date.now()
        if (!force && now - lastResumeAtRef.current < 500) return
        lastResumeAtRef.current = now
        const seq = ++fetchSeqRef.current
        setRefreshing(true)
        void (async () => {
          try {
            try { threadsStore?.reloadFromStorage?.() } catch {}
            try { favoritesStore?.reloadFromStorage?.() } catch {}
            try { void ctx?.get?.('sessions')?.refresh?.() } catch {}
            try {
              const disc = await postJson(API_DISCOVER_PATH, {})
              if (!mountedRef.current || seq !== fetchSeqRef.current) return
              if (Array.isArray(disc?.items) && disc.items.length > 0 && threadsStore) {
                mergeDiscoveredThreads(threadsStore, disc.items, readDeletedSessionIds(storage))
              }
            } catch {}
            if (!mountedRef.current || seq !== fetchSeqRef.current) return
            const curMains = mainsRef.current
            const curSnap = threadsStore ? threadsStore.getSnapshot() : { items: [] }
            const mainIds = curMains.map(m => m.id)
            const mainSet = new Set(mainIds)
            const threadSessIds = curSnap.items
              .filter(thr => mainSet.has(thr.rootSessionId))
              .map(thr => thr.threadSessionId)
            if (mainIds.length === 0 && threadSessIds.length === 0) return
            const res = await postJson(API_GRAPH_SUMMARIES_PATH, {
              mainSessionIds: mainIds,
              threadSessionIds: threadSessIds,
            })
            if (!mountedRef.current || seq !== fetchSeqRef.current || !res) return
            setSummaries({
              mains: res.mains || {},
              threads: res.threads || {},
              forkLinks: Array.isArray(res.forkLinks) ? res.forkLinks : [],
            })
          } catch {
            // Keep existing summaries intact on transient errors.
          } finally {
            if (mountedRef.current && seq === fetchSeqRef.current) {
              setRefreshing(false)
            }
          }
        })()
      }, [ctx, threadsStore, favoritesStore, storage])

      const mainsSig = useMemo(() => mains.map(m => m.id).join(','), [mains])
      const threadsSig = useMemo(() => {
        const ids = []
        for (const list of threadsByRoot.values()) {
          for (const thr of list) ids.push(thr.threadSessionId)
        }
        return ids.join(',')
      }, [threadsByRoot])

      /* Trigger onResume refresh on mount, session switch, workspace roster change, or new/deleted threads */
      useEffect(() => {
        handleResumeRefresh(true)
      }, [handleResumeRefresh, sessionId, mainsSig, threadsSig])

      /* Trigger onResume refresh when browser tab/window or DOM regains visibility */
      useEffect(() => {
        if (typeof document === 'undefined') return
        const onVis = () => {
          if (document.visibilityState === 'visible') handleResumeRefresh(false)
        }
        const onFocus = () => {
          if (document.visibilityState === 'visible') handleResumeRefresh(false)
        }
        document.addEventListener('visibilitychange', onVis)
        if (typeof window !== 'undefined') window.addEventListener('focus', onFocus)
        let io = null
        let wasHidden = false
        if (typeof IntersectionObserver === 'function' && rootRef.current) {
          io = new IntersectionObserver((entries) => {
            const visible = entries.some(e => e.isIntersecting && e.intersectionRect.width > 0)
            if (!visible) {
              wasHidden = true
            } else if (wasHidden) {
              wasHidden = false
              handleResumeRefresh(false)
            }
          })
          io.observe(rootRef.current)
        }
        return () => {
          document.removeEventListener('visibilitychange', onVis)
          if (typeof window !== 'undefined') window.removeEventListener('focus', onFocus)
          io?.disconnect()
        }
      }, [handleResumeRefresh])

      /* Node positions: synchronously seed initial layout (mains + threads + favorites) merged with saved positions */
      const [positions, setPositions] = useState(() => {
        const initShowFav = savedInit.showFavorites !== false
        const initialExpanded = new Set(expandableMainIds.filter(id => !savedInit.collapsedRoots.includes(id)))
        const ideal = computeInitialGraphLayout(mains, threadsSnap, initialExpanded, workspaceFavs, initShowFav)
        return { ...ideal, ...(savedInit.positions || {}) }
      })
      useEffect(() => {
        const ideal = computeInitialGraphLayout(mains, threadsSnap, expandedRoots, workspaceFavs, showFavorites)
        const favById = new Map(workspaceFavs.map(f => [f.id, f]))
        setPositions((prev) => {
          const next = { ...prev }
          let changed = false
          for (const [key, pt] of Object.entries(ideal)) {
            if (!next[key]) {
              if (key.startsWith('thread:')) {
                const thrId = key.slice(7)
                const thr = threadsSnap.byId.get(thrId)
                const mainKey = thr ? `main:${thr.rootSessionId}` : null
                if (mainKey && prev[mainKey] && ideal[mainKey]) {
                  next[key] = {
                    x: Math.round(pt.x + (prev[mainKey].x - ideal[mainKey].x)),
                    y: Math.round(pt.y + (prev[mainKey].y - ideal[mainKey].y)),
                  }
                  changed = true
                  continue
                }
              } else if (key.startsWith('fav:')) {
                const fav = favById.get(key.slice(4))
                const pKey = fav?.parentKey
                if (pKey && prev[pKey] && ideal[pKey]) {
                  next[key] = {
                    x: Math.round(pt.x + (prev[pKey].x - ideal[pKey].x)),
                    y: Math.round(pt.y + (prev[pKey].y - ideal[pKey].y)),
                  }
                  changed = true
                  continue
                }
              }
              next[key] = pt
              changed = true
            }
          }
          return changed ? next : prev
        })
      }, [mains, threadsSnap, expandedRoots, workspaceFavs, showFavorites])

      /* Build visible thread list & edges */
      const visibleThreads = useMemo(() => {
        const out = []
        for (const main of mains) {
          if (!expandedRoots.has(main.id)) continue
          const list = threadsByRoot.get(main.id) || []
          for (const thr of list) out.push(thr)
        }
        return out
      }, [mains, threadsByRoot, expandedRoots])

      const edges = useMemo(() => {
        const list = []
        for (const thr of visibleThreads) {
          const fromKey = thr.parentThreadId ? `thread:${thr.parentThreadId}` : `main:${thr.rootSessionId}`
          const toKey = `thread:${thr.id}`
          list.push({
            id: `${fromKey}->${toKey}`,
            fromKey,
            toKey,
            thread: thr,
            color: resolveThreadPalette(thr).bright,
          })
        }
        return list
      }, [visibleThreads])

      const visibleFavs = useMemo(() => {
        if (!showFavorites) return []
        const out = []
        for (const main of mains) {
          if (!expandedRoots.has(main.id)) continue
          const list = favsByRoot.get(main.id) || []
          for (const fav of list) out.push(fav)
        }
        return out
      }, [showFavorites, mains, favsByRoot, expandedRoots])

      const favEdges = useMemo(() => {
        return visibleFavs.map(fav => ({
          id: `favEdge:${fav.parentKey}->fav:${fav.id}`,
          fromKey: fav.parentKey,
          toKey: `fav:${fav.id}`,
          fav,
          color: FAV_ACCENT,
        }))
      }, [visibleFavs])

      /* Active visible node keys & live dynamic dot sizes for magnetic repulsion */
      const activeNodeKeys = useMemo(() => [
        ...mains.map(m => `main:${m.id}`),
        ...visibleThreads.map(thr => `thread:${thr.id}`),
        ...visibleFavs.map(fav => `fav:${fav.id}`),
      ], [mains, visibleThreads, visibleFavs])

      const activeDotSizeMap = useMemo(() => {
        const map = {}
        for (const thr of visibleThreads) {
          const st = summaries.threads[thr.threadSessionId]
          map[`thread:${thr.id}`] = computeGraphDotSize(st?.replyCount || 0, st?.charCount || 0)
        }
        return map
      }, [visibleThreads, summaries.threads])

      const activeKeysRef = useRef(activeNodeKeys)
      const activeDotSizeMapRef = useRef(activeDotSizeMap)
      const draggingPinnedRef = useRef(null)
      activeKeysRef.current = activeNodeKeys
      activeDotSizeMapRef.current = activeDotSizeMap

      /* Pan & Zoom viewport state (restored from localStorage if saved) */
      const [view, setView] = useState(() => savedInit.view || { x: 320, y: 240, scale: 1 })
      const [panning, setPanning] = useState(false)
      const didInitialFitRef = useRef(Boolean(savedInit.view))
      const latestStateRef = useRef({ positions, view, collapsedRoots, showFavorites })
      latestStateRef.current = { positions, view, collapsedRoots, showFavorites }

      /* Debounced persistence to localStorage + flush on unmount so drag/pan/zoom/collapse/showFavorites always survive */
      const dirtyRef = useRef(false)
      const saveTimerRef = useRef(null)
      const flushGraphState = useCallback(() => {
        if (saveTimerRef.current) {
          clearTimeout(saveTimerRef.current)
          saveTimerRef.current = null
        }
        if (!dirtyRef.current) return
        dirtyRef.current = false
        const cur = latestStateRef.current
        writeGraphWorkspaceState(storage, workspaceKey, {
          positions: cur.positions,
          view: cur.view,
          collapsedRoots: Array.from(cur.collapsedRoots),
          showFavorites: cur.showFavorites,
        })
      }, [storage, workspaceKey])

      const scheduleSaveGraphState = useCallback(() => {
        dirtyRef.current = true
        if (saveTimerRef.current) clearTimeout(saveTimerRef.current)
        saveTimerRef.current = setTimeout(() => {
          saveTimerRef.current = null
          flushGraphState()
        }, 160)
      }, [flushGraphState])

      useEffect(() => () => { flushGraphState() }, [flushGraphState])

      /* Smooth damped rAF magnetic glide (sleeps at 0% CPU once all nodes are comfortably separated) */
      const magnetRafRef = useRef(null)
      const stopMagneticGlide = useCallback(() => {
        if (magnetRafRef.current !== null && typeof cancelAnimationFrame === 'function') {
          cancelAnimationFrame(magnetRafRef.current)
          magnetRafRef.current = null
        }
      }, [])

      const triggerMagneticGlide = useCallback((persistOnSettle = true) => {
        stopMagneticGlide()
        if (typeof requestAnimationFrame !== 'function') {
          const settled = resolveMagneticLayout(latestStateRef.current.positions, activeKeysRef.current, {
            dotSizeMap: activeDotSizeMapRef.current,
          })
          latestStateRef.current.positions = settled
          setPositions(settled)
          if (persistOnSettle) scheduleSaveGraphState()
          return
        }
        let frames = 0
        let anyMoved = false
        const tick = () => {
          frames += 1
          const pinned = draggingPinnedRef.current
          const res = stepMagneticRepulsion(latestStateRef.current.positions, activeKeysRef.current, {
            dotSizeMap: activeDotSizeMapRef.current,
            pinnedKeys: pinned,
            strength: 0.34,
          })
          if (res.moved) {
            anyMoved = true
            latestStateRef.current.positions = res.positions
            setPositions(res.positions)
          }
          if (res.moved && res.maxDelta >= 0.45 && frames < 52) {
            magnetRafRef.current = requestAnimationFrame(tick)
          } else {
            magnetRafRef.current = null
            if (anyMoved) {
              const rounded = { ...latestStateRef.current.positions }
              for (const k of activeKeysRef.current) {
                if (rounded[k]) rounded[k] = { x: Math.round(rounded[k].x), y: Math.round(rounded[k].y) }
              }
              latestStateRef.current.positions = rounded
              setPositions(rounded)
              if (persistOnSettle) scheduleSaveGraphState()
            }
          }
        }
        magnetRafRef.current = requestAnimationFrame(tick)
      }, [stopMagneticGlide, scheduleSaveGraphState])

      useEffect(() => () => { stopMagneticGlide() }, [stopMagneticGlide])

      /* Re-run magnetic separation whenever visible nodes expand, favorites toggle, or dynamic dot sizes change */
      const activeNodeSig = useMemo(() => activeNodeKeys.join(','), [activeNodeKeys])
      useEffect(() => {
        if (activeNodeKeys.length < 2 || draggingPinnedRef.current) return
        const timer = setTimeout(() => { triggerMagneticGlide(false) }, 30)
        return () => clearTimeout(timer)
      }, [activeNodeSig, activeDotSizeMap, triggerMagneticGlide])

      const fitToView = useCallback((customPositions) => {
        const el = rootRef.current
        if (!el) return
        const rect = el.getBoundingClientRect()
        if (rect.width <= 0 || rect.height <= 0) return
        const posMap = customPositions || positions
        const activeKeys = [
          ...mains.map(m => `main:${m.id}`),
          ...visibleThreads.map(thr => `thread:${thr.id}`),
          ...visibleFavs.map(fav => `fav:${fav.id}`),
        ]
        if (activeKeys.length === 0) return
        let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity
        for (const k of activeKeys) {
          const pt = posMap[k]
          if (!pt) continue
          const padX = k.startsWith('main:') ? 164 : (k.startsWith('fav:') ? 120 : 34)
          const padY = k.startsWith('main:') ? 120 : (k.startsWith('fav:') ? 40 : 34)
          minX = Math.min(minX, pt.x - padX)
          maxX = Math.max(maxX, pt.x + padX)
          minY = Math.min(minY, pt.y - padY)
          maxY = Math.max(maxY, pt.y + padY)
        }
        if (!Number.isFinite(minX)) return
        const graphW = Math.max(240, maxX - minX)
        const graphH = Math.max(180, maxY - minY)
        const pad = 56
        const scale = Math.max(0.32, Math.min(1.18, Math.min((rect.width - pad * 2) / graphW, (rect.height - pad * 2) / graphH)))
        const centerX = (minX + maxX) / 2
        const centerY = (minY + maxY) / 2
        const nextView = {
          x: Math.round(rect.width / 2 - centerX * scale),
          y: Math.round(rect.height / 2 - centerY * scale),
          scale: Number(scale.toFixed(3)),
        }
        setView(nextView)
        latestStateRef.current.view = nextView
        scheduleSaveGraphState()
      }, [mains, visibleThreads, visibleFavs, positions, scheduleSaveGraphState])

      useEffect(() => {
        if (didInitialFitRef.current || mains.length === 0) return
        if (!positions[`main:${mains[0].id}`]) return
        didInitialFitRef.current = true
        const raf = typeof requestAnimationFrame === 'function' ? requestAnimationFrame(() => fitToView(positions)) : null
        return () => { if (raf !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf) }
      }, [mains, positions, fitToView])

      /* Hover focus lineage (dots) + interactive fade-in/fade-out edge preview card (all 3 edge types) */
      const [hoveredThread, setHoveredThread] = useState(null)
      const [hoveredFav, setHoveredFav] = useState(null)
      const [hoveredEdge, setHoveredEdge] = useState(null)
      const [edgeTipVisible, setEdgeTipVisible] = useState(false)
      const edgeCloseTimerRef = useRef(null)
      const edgeUnmountTimerRef = useRef(null)
      const edgeFadeRafRef = useRef(null)

      const clearEdgeTimers = useCallback(() => {
        if (edgeCloseTimerRef.current) { clearTimeout(edgeCloseTimerRef.current); edgeCloseTimerRef.current = null }
        if (edgeUnmountTimerRef.current) { clearTimeout(edgeUnmountTimerRef.current); edgeUnmountTimerRef.current = null }
        if (edgeFadeRafRef.current !== null && typeof cancelAnimationFrame === 'function') { cancelAnimationFrame(edgeFadeRafRef.current); edgeFadeRafRef.current = null }
      }, [])

      useEffect(() => () => { clearEdgeTimers() }, [clearEdgeTimers])

      const openEdgePreview = useCallback((edgeInfo, midStageX, midStageY) => {
        clearEdgeTimers()
        setHoveredThread(null)
        const rootEl = rootRef.current
        if (!rootEl) return
        const rect = rootEl.getBoundingClientRect()
        const vw = typeof window !== 'undefined' ? window.innerWidth : 1200
        const vh = typeof window !== 'undefined' ? window.innerHeight : 800
        const screenX = rect.left + view.x + midStageX * view.scale
        const screenY = rect.top + view.y + midStageY * view.scale
        const left = Math.max(182, Math.min(screenX, vw - 182))
        const placeAbove = screenY + 230 > vh
        const top = placeAbove ? Math.max(12, screenY - 220) : Math.min(vh - 180, Math.max(12, screenY + 14))
        setHoveredEdge({ ...edgeInfo, left: Math.round(left), top: Math.round(top) })
        if (typeof requestAnimationFrame === 'function') {
          edgeFadeRafRef.current = requestAnimationFrame(() => {
            edgeFadeRafRef.current = null
            setEdgeTipVisible(true)
          })
        } else {
          setEdgeTipVisible(true)
        }
      }, [clearEdgeTimers, view.x, view.y, view.scale])

      const scheduleCloseEdgePreview = useCallback(() => {
        if (edgeCloseTimerRef.current) clearTimeout(edgeCloseTimerRef.current)
        edgeCloseTimerRef.current = setTimeout(() => {
          edgeCloseTimerRef.current = null
          setEdgeTipVisible(false)
          edgeUnmountTimerRef.current = setTimeout(() => {
            edgeUnmountTimerRef.current = null
            setHoveredEdge(null)
          }, 210)
        }, 180)
      }, [])

      const keepEdgePreviewOpen = useCallback(() => {
        clearEdgeTimers()
        setEdgeTipVisible(true)
      }, [clearEdgeTimers])

      const closeEdgePreviewImmediately = useCallback(() => {
        clearEdgeTimers()
        setEdgeTipVisible(false)
        setHoveredEdge(null)
      }, [clearEdgeTimers])

      const highlightedKeys = useMemo(() => {
        if (hoveredThread) {
          const set = new Set([`main:${hoveredThread.thread.rootSessionId}`])
          const chain = getLineage(threadsSnap, hoveredThread.thread.id)
          for (const node of chain) set.add(`thread:${node.id}`)
          return set
        }
        if (hoveredFav) {
          const set = new Set([`fav:${hoveredFav.id}`, `main:${hoveredFav.rootSessionId}`])
          if (hoveredFav.parentThread) {
            const chain = getLineage(threadsSnap, hoveredFav.parentThread.id)
            for (const node of chain) set.add(`thread:${node.id}`)
          }
          return set
        }
        if (hoveredEdge) {
          return new Set([hoveredEdge.fromKey, hoveredEdge.toKey])
        }
        return null
      }, [hoveredThread, hoveredFav, hoveredEdge, threadsSnap])

      /* Background pan */
      const handleCanvasPointerDown = useCallback((event) => {
        if (event.button !== 0) return
        if (event.target?.closest?.('[data-graph-interactive]')) return
        const rootEl = rootRef.current
        if (!rootEl) return
        const startX = event.clientX
        const startY = event.clientY
        const startView = view
        setPanning(true)
        setHoveredThread(null)
        try { rootEl.setPointerCapture(event.pointerId) } catch {}
        const onMove = (e) => {
          setView((prev) => {
            const next = {
              ...prev,
              x: Math.round(startView.x + (e.clientX - startX)),
              y: Math.round(startView.y + (e.clientY - startY)),
            }
            latestStateRef.current.view = next
            return next
          })
        }
        const onUp = () => {
          setPanning(false)
          window.removeEventListener('pointermove', onMove)
          window.removeEventListener('pointerup', onUp)
          window.removeEventListener('pointercancel', onUp)
          dirtyRef.current = true
          flushGraphState()
        }
        window.addEventListener('pointermove', onMove)
        window.addEventListener('pointerup', onUp)
        window.addEventListener('pointercancel', onUp)
      }, [view, flushGraphState])

      /* Wheel zoom around cursor */
      const handleWheel = useCallback((event) => {
        const rootEl = rootRef.current
        if (!rootEl) return
        event.preventDefault()
        const rect = rootEl.getBoundingClientRect()
        const mx = event.clientX - rect.left
        const my = event.clientY - rect.top
        const factor = event.deltaY < 0 ? 1.1 : 0.91
        setView((prev) => {
          const nextScale = Math.max(0.25, Math.min(2.4, Number((prev.scale * factor).toFixed(3))))
          const ratio = nextScale / prev.scale
          const next = {
            x: Math.round(mx - (mx - prev.x) * ratio),
            y: Math.round(my - (my - prev.y) * ratio),
            scale: nextScale,
          }
          latestStateRef.current.view = next
          return next
        })
        scheduleSaveGraphState()
      }, [scheduleSaveGraphState])

      /* Node drag (with <5px click detection); dragging a Main card translates its child threads smoothly */
      const startNodeDrag = useCallback((nodeKey, followerKeys, onClickIfStatic, event) => {
        if (event.button !== 0) return
        event.stopPropagation()
        const startX = event.clientX
        const startY = event.clientY
        const scale = view.scale || 1
        const originPositions = {}
        for (const k of [nodeKey, ...followerKeys]) {
          if (positions[k]) originPositions[k] = { ...positions[k] }
        }
        let moved = false
        const pinnedSet = new Set([nodeKey, ...followerKeys])
        const onMove = (e) => {
          const rawDx = e.clientX - startX
          const rawDy = e.clientY - startY
          if (!moved && Math.hypot(rawDx, rawDy) >= 5) {
            moved = true
            draggingPinnedRef.current = pinnedSet
            stopMagneticGlide()
            setHoveredThread(null)
            setHoveredFav(null)
          }
          if (!moved) return
          const dx = rawDx / scale
          const dy = rawDy / scale
          setPositions((prev) => {
            const next = { ...prev }
            for (const [k, orig] of Object.entries(originPositions)) {
              next[k] = { x: Math.round(orig.x + dx), y: Math.round(orig.y + dy) }
            }
            // Live magnetic repulsion: push non-dragged neighbors gently aside while dragged node stays locked to pointer.
            const repelled = stepMagneticRepulsion(next, activeKeysRef.current, {
              dotSizeMap: activeDotSizeMapRef.current,
              pinnedKeys: pinnedSet,
              strength: 0.36,
            })
            latestStateRef.current.positions = repelled.positions
            return repelled.positions
          })
        }
        const onUp = () => {
          draggingPinnedRef.current = null
          window.removeEventListener('pointermove', onMove)
          window.removeEventListener('pointerup', onUp)
          window.removeEventListener('pointercancel', onUp)
          if (moved) {
            dirtyRef.current = true
            flushGraphState()
            triggerMagneticGlide(true)
          } else if (typeof onClickIfStatic === 'function') {
            onClickIfStatic()
          }
        }
        window.addEventListener('pointermove', onMove)
        window.addEventListener('pointerup', onUp)
        window.addEventListener('pointercancel', onUp)
      }, [view.scale, positions, flushGraphState, stopMagneticGlide, triggerMagneticGlide])

      const allExpanded = expandableMainIds.length > 0 && expandableMainIds.every(id => expandedRoots.has(id))
      const handleToggleExpandAll = useCallback(() => {
        setHoveredThread(null)
        setHoveredFav(null)
        if (allExpanded) {
          const nextCollapsed = new Set(expandableMainIds)
          setCollapsedRoots(nextCollapsed)
          latestStateRef.current.collapsedRoots = nextCollapsed
          scheduleSaveGraphState()
        } else {
          const nextCollapsed = new Set()
          setCollapsedRoots(nextCollapsed)
          latestStateRef.current.collapsedRoots = nextCollapsed
          const fresh = computeInitialGraphLayout(mains, threadsSnap, new Set(expandableMainIds), workspaceFavs, showFavorites)
          setPositions((prev) => {
            const merged = { ...fresh, ...prev }
            latestStateRef.current.positions = merged
            return merged
          })
          scheduleSaveGraphState()
        }
      }, [allExpanded, expandableMainIds, mains, threadsSnap, workspaceFavs, showFavorites, scheduleSaveGraphState])

      const handleToggleShowFavorites = useCallback(() => {
        setHoveredFav(null)
        setShowFavorites((prev) => {
          const next = !prev
          latestStateRef.current.showFavorites = next
          return next
        })
        scheduleSaveGraphState()
      }, [scheduleSaveGraphState])

      const handleToggleMainCard = useCallback((mainId) => {
        setHoveredThread(null)
        setHoveredFav(null)
        setCollapsedRoots((prev) => {
          const next = new Set(prev)
          if (next.has(mainId)) next.delete(mainId)
          else next.add(mainId)
          latestStateRef.current.collapsedRoots = next
          return next
        })
        scheduleSaveGraphState()
      }, [scheduleSaveGraphState])

      const handleResetLayout = useCallback(() => {
        setHoveredThread(null)
        setHoveredFav(null)
        const fresh = computeInitialGraphLayout(mains, threadsSnap, expandedRoots, workspaceFavs, showFavorites)
        setPositions(fresh)
        latestStateRef.current.positions = fresh
        fitToView(fresh)
      }, [mains, threadsSnap, expandedRoots, workspaceFavs, showFavorites, fitToView])

      const handleStepZoom = useCallback((factor) => {
        const rootEl = rootRef.current
        const cx = rootEl ? rootEl.clientWidth / 2 : 400
        const cy = rootEl ? rootEl.clientHeight / 2 : 300
        setView((prev) => {
          const nextScale = Math.max(0.25, Math.min(2.4, Number((prev.scale * factor).toFixed(3))))
          const ratio = nextScale / prev.scale
          const next = {
            x: Math.round(cx - (cx - prev.x) * ratio),
            y: Math.round(cy - (cy - prev.y) * ratio),
            scale: nextScale,
          }
          latestStateRef.current.view = next
          return next
        })
        scheduleSaveGraphState()
      }, [scheduleSaveGraphState])

      const totalWorkspaceThreads = useMemo(() => {
        let sum = 0
        for (const list of threadsByRoot.values()) sum += list.length
        return sum
      }, [threadsByRoot])

      /* Hover Q&A tooltip portal */
      const tipNode = (hoveredThread && typeof document !== 'undefined' && typeof ReactDOM?.createPortal === 'function')
        ? (() => {
            const thr = hoveredThread.thread
            const pal = resolveThreadPalette(thr)
            const count = threadsSnap.subtreeCountById.get(thr.id) || 1
            const ex = summaries.threads[thr.threadSessionId]
            const hasQ = Boolean(ex && ex.firstQuestion)
            const hasA = Boolean(ex && ex.firstAnswer)
            const loading = ex === undefined
            return ReactDOM.createPortal(
              h('div', {
                className: 'dsh-thr-gtip',
                role: 'tooltip',
                style: {
                  left: `${hoveredThread.left}px`,
                  top: `${hoveredThread.top}px`,
                  '--tip-color': pal.bright,
                },
              },
                h('div', { className: 'dsh-thr-gtip-head' },
                  h('span', { className: 'dsh-thr-rail-tip-label' }, thr.label),
                  h('span', { className: 'dsh-thr-rail-tip-count' },
                    ex && (ex.replyCount > 0 || ex.charCount > 0)
                      ? `${t('graph.tipVolume', { turns: ex.replyCount || 0, chars: formatCompactChars(ex.charCount || 0) })} · ${t('rail.tipCount', { n: count })}`
                      : t('rail.tipCount', { n: count }),
                  ),
                ),
                loading
                  ? h('div', { className: 'dsh-thr-gtip-muted' }, t('graph.tipLoading'))
                  : (hasQ || hasA)
                    ? h(React.Fragment, null,
                        hasQ
                          ? h('div', { className: 'dsh-thr-gtip-sec' },
                              h('span', { className: 'dsh-thr-gtip-k' }, t('graph.tipQ')),
                              h('span', { className: 'dsh-thr-gtip-v' }, ex.firstQuestion),
                            )
                          : null,
                        hasA
                          ? h('div', { className: 'dsh-thr-gtip-sec' },
                              h('span', { className: 'dsh-thr-gtip-k' }, t('graph.tipA')),
                              h('span', { className: 'dsh-thr-gtip-v' }, ex.firstAnswer),
                            )
                          : null,
                      )
                    : h(React.Fragment, null,
                        h('div', { className: 'dsh-thr-gtip-muted' }, t('graph.tipEmpty')),
                        thr.anchorSnippet
                          ? h('div', { className: 'dsh-thr-gtip-sec' },
                              h('span', { className: 'dsh-thr-gtip-k' }, t('graph.tipAnchor')),
                              h('span', { className: 'dsh-thr-gtip-v' }, thr.anchorSnippet),
                            )
                          : null,
                      ),
              ),
              document.body,
            )
          })()
        : null

      /* Interactive rounded-rectangle edge preview card (Option B: stays open while mouse is over card, smooth fade-in & fade-out) */
      const edgeTipNode = (hoveredEdge && typeof document !== 'undefined' && typeof ReactDOM?.createPortal === 'function')
        ? ReactDOM.createPortal(
            h('div', {
              className: 'dsh-thr-etip',
              role: 'tooltip',
              'data-visible': edgeTipVisible ? 'true' : undefined,
              'data-graph-interactive': 'true',
              style: {
                left: `${hoveredEdge.left}px`,
                top: `${hoveredEdge.top}px`,
                '--edge-color': hoveredEdge.color,
              },
              onMouseEnter: keepEdgePreviewOpen,
              onMouseLeave: scheduleCloseEdgePreview,
              onWheel: e => e.stopPropagation(),
              onPointerDown: e => e.stopPropagation(),
            },
              h('div', { className: 'dsh-thr-etip-head' },
                h('span', { className: 'dsh-thr-etip-pill' }, hoveredEdge.badge),
                h('span', { className: 'dsh-thr-etip-sub', title: hoveredEdge.subtitle }, hoveredEdge.subtitle),
              ),
              h('div', { className: 'dsh-thr-etip-body' },
                (hoveredEdge.question || hoveredEdge.answer)
                  ? h(React.Fragment, null,
                      hoveredEdge.question
                        ? h('div', { className: 'dsh-thr-etip-sec' },
                            h('span', { className: 'dsh-thr-etip-k' }, t('graph.edgeUserQ')),
                            h('div', { className: 'dsh-thr-etip-q' }, hoveredEdge.question),
                          )
                        : null,
                      hoveredEdge.answer
                        ? h('div', { className: 'dsh-thr-etip-sec' },
                            h('span', { className: 'dsh-thr-etip-k' }, t('graph.edgeAiA')),
                            h('div', { className: 'dsh-thr-etip-a' }, hoveredEdge.answer),
                          )
                        : null,
                    )
                  : h('div', { className: 'dsh-thr-gtip-muted' }, t('graph.edgeEmpty')),
              ),
            ),
            document.body,
          )
        : null

      return h('div', {
        ref: rootRef,
        className: 'dsh-thr-graph-root',
        'data-conversation-composer-overlay': '',
        'data-dsh-thread-graph-root': 'true',
        'data-panning': panning ? 'true' : undefined,
        onPointerDown: handleCanvasPointerDown,
        onWheel: handleWheel,
      },
        h('div', { className: 'dsh-thr-graph-toolbar', 'data-graph-interactive': 'true' },
          h('span', { className: 'dsh-thr-graph-stat' },
            workspaceFavs.length > 0
              ? t('graph.statsWithFav', { m: mains.length, n: totalWorkspaceThreads, f: workspaceFavs.length })
              : t('graph.stats', { m: mains.length, n: totalWorkspaceThreads }),
          ),
          workspaceFavs.length > 0
            ? h('button', {
                type: 'button',
                className: 'dsh-thr-graph-btn',
                'data-fav-active': showFavorites ? 'true' : undefined,
                'aria-pressed': showFavorites,
                title: t('graph.favToggleTitle'),
                onClick: handleToggleShowFavorites,
              }, h(BookmarkIcon, { size: 12 }), t('graph.favToggle'))
            : null,
          expandableMainIds.length > 0
            ? h('button', {
                type: 'button',
                className: 'dsh-thr-graph-btn',
                onClick: handleToggleExpandAll,
              }, allExpanded ? t('graph.collapseAll') : t('graph.expandAll'))
            : null,
          h('button', {
            type: 'button',
            className: 'dsh-thr-graph-btn',
            onClick: () => fitToView(),
          }, t('graph.fitView')),
          h('button', {
            type: 'button',
            className: 'dsh-thr-graph-btn',
            onClick: handleResetLayout,
          }, t('graph.resetLayout')),
          h('button', {
            type: 'button',
            className: 'dsh-thr-graph-btn dsh-thr-graph-btn-icon',
            title: t('graph.refresh'),
            'aria-label': t('graph.refresh'),
            disabled: refreshing,
            onClick: () => handleResumeRefresh(true),
          }, refreshing ? h(SpinnerIcon, { size: 12 }) : '↻'),
          h('button', {
            type: 'button',
            className: 'dsh-thr-graph-btn dsh-thr-graph-btn-icon',
            title: t('graph.zoomOut'),
            'aria-label': t('graph.zoomOut'),
            onClick: () => handleStepZoom(0.84),
          }, '−'),
          h('span', { className: 'dsh-thr-graph-zoom-val' }, `${Math.round(view.scale * 100)}%`),
          h('button', {
            type: 'button',
            className: 'dsh-thr-graph-btn dsh-thr-graph-btn-icon',
            title: t('graph.zoomIn'),
            'aria-label': t('graph.zoomIn'),
            onClick: () => handleStepZoom(1.18),
          }, '+'),
        ),
        mains.length === 0
          ? h('div', { className: 'dsh-thr-graph-empty' }, t('graph.emptyWorkspace'))
          : h('div', {
              className: 'dsh-thr-graph-stage',
              style: { transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` },
            },
              h('svg', { className: 'dsh-thr-graph-edges', 'aria-hidden': 'true' },
                (summaries.forkLinks || []).map((link) => {
                  const fromKey = `main:${link.parentId}`
                  const toKey = `main:${link.childId}`
                  const p1 = positions[fromKey]
                  const p2 = positions[toKey]
                  if (!p1 || !p2) return null
                  const mx = (p1.x + p2.x) / 2
                  const my = (p1.y + p2.y) / 2
                  const dx = p2.x - p1.x
                  const dy = p2.y - p1.y
                  const cx = mx - dy * 0.16
                  const cy = my + dx * 0.16
                  const d = `M ${p1.x} ${p1.y} Q ${cx} ${cy} ${p2.x} ${p2.y}`
                  const midX = 0.25 * p1.x + 0.5 * cx + 0.25 * p2.x
                  const midY = 0.25 * p1.y + 0.5 * cy + 0.25 * p2.y
                  const angleDeg = (Math.atan2(dy, dx) * 180) / Math.PI
                  const edgeId = `fork:${fromKey}->${toKey}`
                  const isEdgeHi = hoveredEdge?.id === edgeId
                  const isDim = highlightedKeys ? !(isEdgeHi || (highlightedKeys.has(fromKey) && highlightedKeys.has(toKey))) : false
                  const arrowOpacity = isDim ? 0.14 : 0.95
                  const parentMain = mains.find(m => m.id === link.parentId)
                  const childMain = mains.find(m => m.id === link.childId)
                  const forkSubtitle = `${parentMain?.title || link.parentId} → ${childMain?.title || link.childId}`
                  return h(React.Fragment, { key: edgeId },
                    h('path', { className: 'dsh-thr-graph-fork-track', d, 'data-dimmed': isDim ? 'true' : undefined }),
                    h('path', { className: 'dsh-thr-graph-fork-edge', d, 'data-highlighted': isEdgeHi ? 'true' : undefined, 'data-dimmed': isDim ? 'true' : undefined }),
                    h('path', {
                      className: 'dsh-thr-graph-edge-hit',
                      d,
                      'data-graph-interactive': 'true',
                      onMouseEnter: () => openEdgePreview({
                        id: edgeId,
                        fromKey,
                        toKey,
                        color: '#38BDF8',
                        badge: 'FORK',
                        subtitle: forkSubtitle,
                        question: link.originQuestion || '',
                        answer: link.originAnswer || '',
                      }, midX, midY),
                      onMouseLeave: scheduleCloseEdgePreview,
                      onPointerDown: e => e.stopPropagation(),
                      onClick: (e) => {
                        e.stopPropagation()
                        closeEdgePreviewImmediately()
                        onJumpFromGraphEdge({ kind: 'fork', ...link })
                      },
                    }),
                    h('g', { opacity: arrowOpacity },
                      h('path', {
                        d: 'M -5 -3.6 L 3.5 0 L -5 3.6 L -2.8 0 Z',
                        fill: '#38BDF8',
                        transform: `translate(${Math.round(midX)}, ${Math.round(midY)}) rotate(${angleDeg.toFixed(1)})`,
                      }),
                      h('path', { d: 'M -4.5 -3.2 L 3.2 0 L -4.5 3.2 L -2.5 0 Z', fill: '#38BDF8' },
                        h('animateMotion', { dur: '2.2s', repeatCount: 'indefinite', rotate: 'auto', path: d }),
                      ),
                      h('path', { d: 'M -4.5 -3.2 L 3.2 0 L -4.5 3.2 L -2.5 0 Z', fill: '#38BDF8' },
                        h('animateMotion', { dur: '2.2s', begin: '-1.1s', repeatCount: 'indefinite', rotate: 'auto', path: d }),
                      ),
                    ),
                    h('text', { className: 'dsh-thr-graph-fork-badge', x: Math.round(midX), y: Math.round(midY - 10), textAnchor: 'middle', opacity: isDim ? 0.15 : 0.85 }, 'FORK'),
                  )
                }),
                edges.map((edge, idx) => {
                  const p1 = positions[edge.fromKey]
                  const p2 = positions[edge.toKey]
                  if (!p1 || !p2) return null
                  const mx = (p1.x + p2.x) / 2
                  const my = (p1.y + p2.y) / 2
                  const dx = p2.x - p1.x
                  const dy = p2.y - p1.y
                  const cx = mx - dy * 0.12
                  const cy = my + dx * 0.12
                  const d = `M ${p1.x} ${p1.y} Q ${cx} ${cy} ${p2.x} ${p2.y}`
                  const midX = 0.25 * p1.x + 0.5 * cx + 0.25 * p2.x
                  const midY = 0.25 * p1.y + 0.5 * cy + 0.25 * p2.y
                  const isEdgeHi = hoveredEdge?.id === edge.id
                  const isHi = isEdgeHi || (highlightedKeys ? (highlightedKeys.has(edge.fromKey) && highlightedKeys.has(edge.toKey)) : false)
                  const isDim = highlightedKeys ? !isHi : false
                  const thr = edge.thread
                  const isRunning = Boolean(sessionsById?.[thr.threadSessionId]?.running)
                  const ex = summaries.threads[thr.threadSessionId]
                  const parentThr = thr.parentThreadId ? threadsSnap.byId.get(thr.parentThreadId) : null
                  const fromLabel = parentThr ? parentThr.label : t('panel.main')
                  const originAnswer = ex?.originAnswer || thr.anchorText || thr.anchorSnippet || ''
                  const pulseDur = isRunning ? '1.35s' : (isHi ? '1.75s' : '3.2s')
                  const pulseBegin = `-${((idx * 0.57) % 2.8).toFixed(2)}s`
                  return h(React.Fragment, { key: edge.id },
                    h('path', {
                      className: 'dsh-thr-graph-edge-base',
                      d,
                      stroke: edge.color,
                      'data-highlighted': isHi ? 'true' : undefined,
                      'data-dimmed': isDim ? 'true' : undefined,
                    }),
                    h('path', {
                      className: 'dsh-thr-graph-edge',
                      d,
                      stroke: edge.color,
                      'data-running': isRunning ? 'true' : undefined,
                      'data-highlighted': isHi ? 'true' : undefined,
                      'data-dimmed': isDim ? 'true' : undefined,
                    }),
                    !isDim ? h('circle', {
                      r: isHi || isRunning ? 3.2 : 2.3,
                      fill: edge.color,
                      opacity: isHi || isRunning ? 0.96 : 0.72,
                    },
                      h('animateMotion', { dur: pulseDur, begin: pulseBegin, repeatCount: 'indefinite', path: d }),
                    ) : null,
                    h('path', {
                      className: 'dsh-thr-graph-edge-hit',
                      d,
                      'data-graph-interactive': 'true',
                      onMouseEnter: () => openEdgePreview({
                        id: edge.id,
                        fromKey: edge.fromKey,
                        toKey: edge.toKey,
                        color: edge.color,
                        badge: `${fromLabel} › ${thr.label}`,
                        subtitle: t('graph.edgeThreadTitle'),
                        question: ex?.originQuestion || '',
                        answer: originAnswer,
                      }, midX, midY),
                      onMouseLeave: scheduleCloseEdgePreview,
                      onPointerDown: e => e.stopPropagation(),
                      onClick: (e) => {
                        e.stopPropagation()
                        closeEdgePreviewImmediately()
                        onJumpFromGraphEdge({ kind: 'thread', thread: thr })
                      },
                    }),
                  )
                }),
                favEdges.map((edge, idx) => {
                  const p1 = positions[edge.fromKey]
                  const p2 = positions[edge.toKey]
                  if (!p1 || !p2) return null
                  const mx = (p1.x + p2.x) / 2
                  const my = (p1.y + p2.y) / 2
                  const dx = p2.x - p1.x
                  const dy = p2.y - p1.y
                  const cx = mx - dy * 0.11
                  const cy = my + dx * 0.11
                  const d = `M ${p1.x} ${p1.y} Q ${cx} ${cy} ${p2.x} ${p2.y}`
                  const midX = 0.25 * p1.x + 0.5 * cx + 0.25 * p2.x
                  const midY = 0.25 * p1.y + 0.5 * cy + 0.25 * p2.y
                  const isEdgeHi = hoveredEdge?.id === edge.id
                  const isHi = isEdgeHi || (highlightedKeys ? (highlightedKeys.has(edge.fromKey) && highlightedKeys.has(edge.toKey)) : false)
                  const isDim = highlightedKeys ? !isHi : false
                  const fav = edge.fav
                  const fromLabel = fav.parentThread ? fav.parentThread.label : t('panel.main')
                  const pulseBegin = `-${((idx * 0.63) % 2.9).toFixed(2)}s`
                  return h(React.Fragment, { key: edge.id },
                    h('path', {
                      className: 'dsh-thr-graph-edge-base',
                      d,
                      stroke: FAV_ACCENT,
                      'data-highlighted': isHi ? 'true' : undefined,
                      'data-dimmed': isDim ? 'true' : undefined,
                    }),
                    h('path', {
                      className: 'dsh-thr-graph-edge',
                      d,
                      stroke: FAV_ACCENT,
                      'data-highlighted': isHi ? 'true' : undefined,
                      'data-dimmed': isDim ? 'true' : undefined,
                    }),
                    !isDim ? h('circle', {
                      r: isHi ? 3.1 : 2.2,
                      fill: FAV_ACCENT,
                      opacity: isHi ? 0.96 : 0.72,
                    },
                      h('animateMotion', { dur: isHi ? '1.7s' : '3.1s', begin: pulseBegin, repeatCount: 'indefinite', path: d }),
                    ) : null,
                    h('path', {
                      className: 'dsh-thr-graph-edge-hit',
                      d,
                      'data-graph-interactive': 'true',
                      onMouseEnter: () => openEdgePreview({
                        id: edge.id,
                        fromKey: edge.fromKey,
                        toKey: edge.toKey,
                        color: FAV_ACCENT,
                        badge: `${fromLabel} › ★`,
                        subtitle: t('graph.edgeFavTitle'),
                        question: fav.userPrompt || '',
                        answer: fav.snippet || '',
                      }, midX, midY),
                      onMouseLeave: scheduleCloseEdgePreview,
                      onPointerDown: e => e.stopPropagation(),
                      onClick: (e) => {
                        e.stopPropagation()
                        closeEdgePreviewImmediately()
                        onJumpFromGraphEdge({ kind: 'favorite', fav })
                      },
                    }),
                  )
                }),
              ),
              mains.map((main) => {
                const key = `main:${main.id}`
                const pt = positions[key]
                if (!pt) return null
                const rootThreads = threadsByRoot.get(main.id) || []
                const rootFavs = showFavorites ? (favsByRoot.get(main.id) || []) : []
                const count = rootThreads.length
                const favCount = rootFavs.length
                const hasChildren = count > 0 || favCount > 0
                const expanded = expandedRoots.has(main.id) && hasChildren
                const sum = summaries.mains[main.id]
                const firstPromptText = sum?.firstPrompt ? cleanSnippet(sum.firstPrompt, 140) : ''
                const firstReplyText = sum?.firstReply ? cleanSnippet(sum.firstReply, 420) : ''
                const isHi = highlightedKeys ? highlightedKeys.has(key) : false
                const isDim = highlightedKeys ? !isHi : false
                const hiAccent = isHi
                  ? (hoveredThread ? resolveThreadPalette(hoveredThread.thread).bright : (hoveredFav ? FAV_ACCENT : undefined))
                  : undefined
                const followerKeys = expanded
                  ? [...rootThreads.map(thr => `thread:${thr.id}`), ...rootFavs.map(f => `fav:${f.id}`)]
                  : []
                return h('div', {
                  key,
                  className: 'dsh-thr-gcard',
                  'data-graph-interactive': 'true',
                  'data-current': main.isCurrent ? 'true' : undefined,
                  'data-highlighted': isHi ? 'true' : undefined,
                  'data-dimmed': isDim ? 'true' : undefined,
                  title: t('graph.cardToggleHint'),
                  style: {
                    left: `${pt.x}px`,
                    top: `${pt.y}px`,
                    ...(hiAccent ? { '--dsh-thr-gcard-accent': hiAccent } : {}),
                  },
                  onPointerDown: e => startNodeDrag(key, followerKeys, () => { if (hasChildren) handleToggleMainCard(main.id) }, e),
                },
                  h('div', { className: 'dsh-thr-gcard-head' },
                    h('span', { className: 'dsh-thr-gcard-title', title: main.title }, main.title),
                    main.isCurrent ? h('span', { className: 'dsh-thr-gcard-cur' }, t('graph.current')) : null,
                    h('button', {
                      type: 'button',
                      className: 'dsh-thr-gcard-open',
                      title: t('graph.openMain'),
                      'aria-label': t('graph.openMain'),
                      onPointerDown: e => e.stopPropagation(),
                      onClick: (e) => {
                        e.stopPropagation()
                        onOpenMainSession(main.id)
                      },
                    }, '↗'),
                  ),
                  firstPromptText
                    ? h('div', { className: 'dsh-thr-gcard-prompt', title: sum.firstPrompt }, firstPromptText)
                    : null,
                  firstReplyText
                    ? h('div', { className: 'dsh-thr-gcard-reply', title: sum.firstReply }, firstReplyText)
                    : (!firstPromptText ? h('div', { className: 'dsh-thr-gcard-empty' }, t('graph.noIntro')) : null),
                  h('div', { className: 'dsh-thr-gcard-foot' },
                    h('span', { className: 'dsh-thr-gcard-pill', 'data-has': count > 0 ? 'true' : undefined },
                      count > 0 ? `${expanded ? '▾' : '▸'} ${t('graph.threadCount', { n: count })}` : t('graph.noThreads'),
                    ),
                    favCount > 0
                      ? h('span', { className: 'dsh-thr-gcard-fav-pill' },
                          h(BookmarkIcon, { size: 10 }),
                          t('graph.favCount', { n: favCount }),
                        )
                      : null,
                  ),
                )
              }),
              visibleThreads.map((thr) => {
                const key = `thread:${thr.id}`
                const pt = positions[key]
                if (!pt) return null
                const pal = resolveThreadPalette(thr)
                const subCount = threadsSnap.subtreeCountById.get(thr.id) || 1
                const thrStats = summaries.threads[thr.threadSessionId]
                const dotSize = computeGraphDotSize(thrStats?.replyCount || 0, thrStats?.charCount || 0)
                const dotFontSize = Math.max(10, Math.min(16, Math.round(dotSize * 0.36)))
                const ringSize = Math.round(dotSize + 14)
                const ringDotRadius = Math.max(1.45, Math.min(2.35, Number((dotSize * 0.052).toFixed(2))))
                const isRunning = Boolean(sessionsById?.[thr.threadSessionId]?.running)
                const isHi = highlightedKeys ? highlightedKeys.has(key) : false
                const isDim = highlightedKeys ? !isHi : false
                const handleHoverEnter = (e) => {
                  const rect = e.currentTarget.getBoundingClientRect()
                  const vw = typeof window !== 'undefined' ? window.innerWidth : 1200
                  const vh = typeof window !== 'undefined' ? window.innerHeight : 800
                  const left = Math.max(168, Math.min(rect.left + rect.width / 2, vw - 168))
                  const placeAbove = rect.bottom + 185 > vh
                  const top = placeAbove ? Math.max(12, rect.top - 168) : rect.bottom + 10
                  setHoveredThread({ thread: thr, left: Math.round(left), top: Math.round(top) })
                }
                return h('div', {
                  key,
                  className: 'dsh-thr-gdot-wrap',
                  'data-graph-interactive': 'true',
                  'data-highlighted': isHi ? 'true' : undefined,
                  'data-dimmed': isDim ? 'true' : undefined,
                  style: { left: `${pt.x}px`, top: `${pt.y}px`, '--dot-color': pal.bright },
                  onMouseEnter: handleHoverEnter,
                  onMouseLeave: () => setHoveredThread(prev => (prev?.thread?.id === thr.id ? null : prev)),
                  onPointerDown: e => {
                    const attachedFavKeys = showFavorites ? (favsByParentKey.get(key) || []).map(f => `fav:${f.id}`) : []
                    startNodeDrag(key, attachedFavKeys, () => {
                      setHoveredThread(null)
                      onJumpFromGraph(thr)
                    }, e)
                  },
                },
                  h('div', { className: 'dsh-thr-gdot-shell' },
                    isRunning
                      ? h(RotatingDotRing, { size: ringSize, dotCount: 12, dotRadius: ringDotRadius, color: pal.bright, orbit: true })
                      : null,
                    h('div', {
                      className: 'dsh-thr-gdot',
                      'data-nested': thr.depth > 1 ? 'true' : undefined,
                      'data-running': isRunning ? 'true' : undefined,
                      role: 'button',
                      tabIndex: 0,
                      'aria-label': `${thr.label} (${subCount})`,
                      style: { width: `${dotSize}px`, height: `${dotSize}px`, fontSize: `${dotFontSize}px` },
                    }, String(subCount)),
                  ),
                  h('span', { className: 'dsh-thr-gdot-label' }, thr.label),
                )
              }),
              visibleFavs.map((fav) => {
                const key = `fav:${fav.id}`
                const pt = positions[key]
                if (!pt) return null
                const isHi = highlightedKeys ? highlightedKeys.has(key) : false
                const isDim = highlightedKeys ? !isHi : false
                const line1 = fav.snippet || t('graph.favFallback')
                const line2 = fav.userPrompt || ''
                return h('div', {
                  key,
                  className: 'dsh-thr-gfav',
                  'data-graph-interactive': 'true',
                  'data-highlighted': isHi ? 'true' : undefined,
                  'data-dimmed': isDim ? 'true' : undefined,
                  title: [line1, line2, t('graph.favCardHint')].filter(Boolean).join('\n'),
                  style: { left: `${pt.x}px`, top: `${pt.y}px` },
                  onMouseEnter: () => setHoveredFav(fav),
                  onMouseLeave: () => setHoveredFav(prev => (prev?.id === fav.id ? null : prev)),
                  onPointerDown: e => startNodeDrag(key, [], () => {
                    setHoveredFav(null)
                    onJumpToFavoriteFromGraph(fav)
                  }, e),
                },
                  h('div', { className: 'dsh-thr-gfav-line1' },
                    h('span', { className: 'dsh-thr-gfav-icon' }, h(BookmarkIcon, { size: 13 })),
                    h('span', { className: 'dsh-thr-gfav-snippet' }, line1),
                  ),
                  line2
                    ? h('div', { className: 'dsh-thr-gfav-prompt' }, line2)
                    : null,
                )
              }),
            ),
        h('div', { className: 'dsh-thr-graph-hint' }, t('graph.dragHint')),
        tipNode,
        edgeTipNode,
      )
    })

    /* Outer Obsidian-style Graph View wrapper: keys inner canvas by workspaceKey for instant refresh on workspace switch */
    const ThreadGraphView = memo(function ThreadGraphView({
      ctx,
      sessionId,
      useWorkspaces,
      useSessions,
      threadsStore,
      favoritesStore,
      storage,
      graphTracker,
      onJumpFromGraph,
      onJumpToFavoriteFromGraph,
      onJumpFromGraphEdge,
      onOpenMainSession,
      t,
    }) {
      const workspacesSnap = useWorkspaces ? useWorkspaces(s => s) : null
      const sessionsSnap = useSessions ? useSessions(s => s) : null
      const threadsSnap = useObservable(threadsStore)
      const favItems = useObservable(favoritesStore)

      const currentRootSessionId = useMemo(() => {
        if (!sessionId) return null
        const thr = threadsSnap.byThreadSessionId.get(sessionId)
        return thr ? thr.rootSessionId : sessionId
      }, [sessionId, threadsSnap.byThreadSessionId])

      const workspaceKey = useMemo(() => {
        const items = Array.isArray(workspacesSnap?.items) ? workspacesSnap.items : []
        const ownerWs = currentRootSessionId
          ? items.find(ws => Array.isArray(ws?.sessionIds) && ws.sessionIds.includes(currentRootSessionId))
          : items[0]
        return ownerWs?.workspaceId || (currentRootSessionId ? `session:${currentRootSessionId}` : 'default')
      }, [workspacesSnap, currentRootSessionId])

      const mains = useMemo(
        () => selectWorkspaceMainSessions(workspacesSnap, sessionsSnap, currentRootSessionId),
        [workspacesSnap, sessionsSnap, currentRootSessionId],
      )

      const threadsByRoot = useMemo(() => {
        const map = new Map()
        const mainSet = new Set(mains.map(m => m.id))
        for (const thr of threadsSnap.items) {
          if (!mainSet.has(thr.rootSessionId)) continue
          let list = map.get(thr.rootSessionId)
          if (!list) {
            list = []
            map.set(thr.rootSessionId, list)
          }
          list.push(thr)
        }
        return map
      }, [mains, threadsSnap.items])

      const workspaceFavs = useMemo(
        () => attachWorkspaceFavorites(favItems, mains, threadsSnap),
        [favItems, mains, threadsSnap],
      )

      /* Track whether Graph tab is currently visible so cross-workspace sidebar clicks can land cleanly on Chat */
      useEffect(() => {
        if (graphTracker) {
          graphTracker.active = true
          graphTracker.lastWorkspaceKey = workspaceKey
        }
        return () => {
          if (graphTracker) {
            graphTracker.active = false
          }
        }
      }, [workspaceKey, graphTracker])

      return h(ThreadGraphCanvas, {
        key: workspaceKey,
        ctx,
        sessionId,
        workspaceKey,
        mains,
        sessionsById: sessionsSnap?.byId,
        threadsStore,
        favoritesStore,
        threadsSnap,
        threadsByRoot,
        workspaceFavs,
        storage,
        onJumpFromGraph,
        onJumpToFavoriteFromGraph,
        onJumpFromGraphEdge,
        onOpenMainSession,
        t,
      })
    })

    function findMainPanelContainer() {
      if (typeof document === 'undefined') return null
      const mainSlot = document.querySelector('[data-slot="main"]')
      if (!mainSlot || !mainSlot.parentElement) return null
      if (!mainSlot.querySelector('[data-slot="main.conversation"]')) return null
      return { mainPanel: mainSlot.parentElement, mainSlot }
    }

    /* Frame-wide overlay bridge that portals the Thread Dock beside Main Conversation */
    function ThreadDockBridge({
      ctx,
      SessionProvider,
      renderSlot,
      usePanelInfo,
      threadsStore,
      openPanelsStore,
      toastStore,
      storage,
      graphTracker,
      onDeleteThread,
      onJumpToAnchor,
      onJumpToReplyInPlace,
      onChangeColor,
      onBackfillAnchor,
      t,
    }) {
      const activePanelId = usePanelInfo ? usePanelInfo(info => info.activePanelId) : null
      const mainSessionId = useObservable(
        ctx.get('uiSession')?.adapter?.current,
        binding => (typeof binding?.key === 'string' ? binding.key : null),
      )
      const prevMainWsRef = useRef(null)
      useEffect(() => {
        if (!mainSessionId) return
        const thr = threadsStore.getSnapshot().byThreadSessionId.get(mainSessionId)
        const rootId = thr ? thr.rootSessionId : mainSessionId
        const wsItems = ctx.get('workspaces')?.list?.getSnapshot?.()?.items || []
        const ownerWs = wsItems.find(ws => Array.isArray(ws?.sessionIds) && ws.sessionIds.includes(rootId))
        const nextWsId = ownerWs?.workspaceId || null
        const prevWsId = prevMainWsRef.current
        prevMainWsRef.current = nextWsId
        if (prevWsId && nextWsId && prevWsId !== nextWsId) {
          const onGraphNow = Boolean(graphTracker?.active || (typeof document !== 'undefined' && document.querySelector('[data-dsh-thread-graph-root]')))
          if (onGraphNow) {
            if (graphTracker) {
              graphTracker.active = false
              graphTracker.lastWorkspaceKey = null
              graphTracker.lastLeftAt = 0
            }
            forceLandOnChatTab()
          }
        }
      }, [mainSessionId, ctx, threadsStore, graphTracker])
      const threadsSnap = useObservable(threadsStore)
      const openSnap = useObservable(openPanelsStore)
      const toastMsg = useObservable(toastStore)

      const [dockHost, setDockHost] = useState(null)
      const [mainRailHost, setMainRailHost] = useState(null)
      const hostRef = useRef(null)
      const mainPanelRef = useRef(null)
      const [flashMap, setFlashMap] = useState({})
      /* null = dynamic Golden Ratio mode (Main 61.8% : Threads 38.2% equally divided); number = manual pixel width */
      const [customWidth, setCustomWidth] = useState(() => {
        const saved = safeStorageGet(storage, PANEL_WIDTH_KEY)
        if (!saved || saved === 'auto') return null
        const parsed = Number(saved)
        return Number.isFinite(parsed) && parsed >= MIN_PANEL_WIDTH ? clampPanelWidth(parsed) : null
      })
      const [containerWidth, setContainerWidth] = useState(0)

      useEffect(() => {
        if (typeof window === 'undefined') return
        const onStorage = (event) => {
          if (event.key !== PANEL_WIDTH_KEY) return
          if (!event.newValue || event.newValue === 'auto') {
            setCustomWidth(null)
          } else {
            const parsed = Number(event.newValue)
            if (Number.isFinite(parsed)) setCustomWidth(clampPanelWidth(parsed))
          }
        }
        window.addEventListener('storage', onStorage)
        return () => window.removeEventListener('storage', onStorage)
      }, [])

      const openThreads = useMemo(() => {
        if (!mainSessionId || activePanelId !== null) return []
        const ids = openSnap.byRoot[mainSessionId] || []
        const resolved = []
        for (const id of ids) {
          const thr = threadsSnap.byId.get(id)
          if (thr) resolved.push(thr)
        }
        return resolved
      }, [mainSessionId, activePanelId, openSnap.byRoot, threadsSnap.byId])

      const hasOpenPanels = openThreads.length > 0
      const mainHasDirectThreads = useMemo(() => {
        if (!mainSessionId || activePanelId !== null) return false
        return threadsSnap.items.some(it => it.parentSessionId === mainSessionId)
      }, [mainSessionId, activePanelId, threadsSnap.items])

      /* Locate the active Main Conversation body container for the floating right-center dots pill */
      useEffect(() => {
        if (typeof document === 'undefined' || !mainHasDirectThreads || !mainSessionId) {
          setMainRailHost(null)
          return
        }
        const findBody = () => {
          const mainSlot = document.querySelector('[data-slot="main"]')
          if (!mainSlot) return null
          return mainSlot.querySelector(`[data-conversation-content][data-conversation-session="${cssEscape(mainSessionId)}"]`)
            || mainSlot.querySelector('[data-conversation-content]')
        }
        const sync = () => {
          const target = findBody()
          setMainRailHost(prev => (prev === target ? prev : target))
          return Boolean(target)
        }
        sync()
        const observer = typeof MutationObserver === 'function' ? new MutationObserver(sync) : null
        if (observer) observer.observe(document.body, { childList: true, subtree: true })
        return () => {
          observer?.disconnect()
          setMainRailHost(null)
        }
      }, [mainHasDirectThreads, mainSessionId])

      /* Attach/detach the portal host beside [data-slot="main"] cleanly */
      useEffect(() => {
        if (typeof document === 'undefined') return

        let resizeObserver = null
        const detach = () => {
          resizeObserver?.disconnect()
          resizeObserver = null
          if (mainPanelRef.current) {
            mainPanelRef.current.classList.remove('dsh-threads-row-layout')
            mainPanelRef.current.removeAttribute('data-dsh-threads-golden')
            mainPanelRef.current.style.removeProperty('--dsh-thr-main-width')
            mainPanelRef.current = null
          }
          if (hostRef.current && hostRef.current.parentElement) {
            hostRef.current.parentElement.removeChild(hostRef.current)
          }
          hostRef.current = null
          setDockHost(null)
        }

        if (!hasOpenPanels) {
          detach()
          return
        }

        const syncHost = () => {
          const found = findMainPanelContainer()
          if (!found) return false
          const { mainPanel } = found
          if (mainPanelRef.current && mainPanelRef.current !== mainPanel) {
            mainPanelRef.current.classList.remove('dsh-threads-row-layout')
          }
          mainPanelRef.current = mainPanel
          mainPanel.classList.add('dsh-threads-row-layout')
          const measure = () => {
            const w = Math.floor(mainPanel.clientWidth || mainPanel.getBoundingClientRect?.().width || 0)
            if (w > 0) setContainerWidth(prev => (prev === w ? prev : w))
          }
          measure()
          if (!resizeObserver && typeof ResizeObserver === 'function') {
            resizeObserver = new ResizeObserver(measure)
            resizeObserver.observe(mainPanel)
          }

          if (!hostRef.current) {
            const el = document.createElement('div')
            el.className = 'dsh-threads-dock-host'
            el.setAttribute('data-dsh-threads-dock', 'true')
            hostRef.current = el
          }
          if (hostRef.current.parentElement !== mainPanel) {
            mainPanel.appendChild(hostRef.current)
          }
          setDockHost(hostRef.current)
          return true
        }

        let observer = null
        if (!syncHost()) {
          observer = new MutationObserver(() => {
            if (syncHost() && observer) {
              observer.disconnect()
              observer = null
            }
          })
          observer.observe(document.body, { childList: true, subtree: true })
        }

        return () => {
          if (observer) observer.disconnect()
          detach()
        }
      }, [hasOpenPanels])

      /* Scroll newly opened or focused thread panel into view & flash its accent */
      useEffect(() => {
        const { threadId, seq } = openSnap.focusSignal || {}
        if (!threadId || !seq || !hasOpenPanels) return
        setFlashMap(prev => ({ ...prev, [threadId]: seq }))
        const raf = typeof requestAnimationFrame === 'function'
          ? requestAnimationFrame(() => {
              const target = hostRef.current?.querySelector(`[data-dsh-thread-panel-id="${threadId}"]`)
              if (target && typeof target.scrollIntoView === 'function') {
                target.scrollIntoView({ behavior: 'smooth', inline: 'end', block: 'nearest' })
              }
            })
          : null
        return () => {
          if (raf !== null && typeof cancelAnimationFrame === 'function') cancelAnimationFrame(raf)
        }
      }, [openSnap.focusSignal, hasOpenPanels])

      const isGoldenMode = customWidth === null
      const goldenLayout = useMemo(
        () => computeGoldenLayout(containerWidth, openThreads.length),
        [containerWidth, openThreads.length],
      )
      const panelWidth = isGoldenMode ? goldenLayout.panelWidth : customWidth

      /* Apply exact 61.8% Main width while in dynamic Golden Ratio mode */
      useEffect(() => {
        const el = mainPanelRef.current
        if (!el || !hasOpenPanels) return
        if (isGoldenMode && goldenLayout.mainWidth !== null) {
          el.setAttribute('data-dsh-threads-golden', 'true')
          el.style.setProperty('--dsh-thr-main-width', `${goldenLayout.mainWidth}px`)
        } else {
          el.removeAttribute('data-dsh-threads-golden')
          el.style.removeProperty('--dsh-thr-main-width')
        }
      }, [hasOpenPanels, dockHost, isGoldenMode, goldenLayout.mainWidth])

      const handleResizeWidth = useCallback((nextWidth) => {
        if (nextWidth === null) {
          safeStorageRemove(storage, PANEL_WIDTH_KEY)
          setCustomWidth(null)
          return
        }
        const clamped = clampPanelWidth(nextWidth)
        safeStorageSet(storage, PANEL_WIDTH_KEY, String(clamped))
        setCustomWidth(clamped)
      }, [storage])

      const handleFocusMain = useCallback(() => {
        if (mainPanelRef.current && typeof mainPanelRef.current.scrollTo === 'function') {
          mainPanelRef.current.scrollTo({ left: 0, behavior: 'smooth' })
        }
      }, [])

      const handleFocusThread = useCallback((targetThread) => {
        if (!targetThread) return
        openPanelsStore.open(targetThread.rootSessionId, targetThread.id)
      }, [openPanelsStore])

      const handleClosePanel = useCallback((targetThread) => {
        if (!targetThread) return
        openPanelsStore.close(targetThread.rootSessionId, targetThread.id)
      }, [openPanelsStore])

      const dockNode = (hasOpenPanels && dockHost)
        ? ReactDOM.createPortal(
            h('div', { className: 'dsh-threads-dock', role: 'region', 'aria-label': 'Threads' },
              openThreads.map((thr) => {
                const lineage = getLineage(threadsSnap, thr.id)
                const subtreeTotal = threadsSnap.subtreeCountById.get(thr.id) || 1
                const nestedCount = Math.max(0, subtreeTotal - 1)
                return h(ThreadPanel, {
                  key: thr.id,
                  thread: thr,
                  lineage,
                  nestedCount,
                  ctx,
                  SessionProvider,
                  renderSlot,
                  width: panelWidth,
                  onResizeWidth: handleResizeWidth,
                  threadsStore,
                  onFocusMain: handleFocusMain,
                  onFocusThread: handleFocusThread,
                  onJumpToAnchor,
                  onJumpToReplyInPlace,
                  onChangeColor,
                  onClose: handleClosePanel,
                  onDelete: onDeleteThread,
                  flashSeq: flashMap[thr.id] || 0,
                  onBackfillAnchor,
                  t,
                })
              }),
            ),
            dockHost,
          )
        : null

      const mainRailNode = (mainHasDirectThreads && mainRailHost && typeof ReactDOM?.createPortal === 'function')
        ? ReactDOM.createPortal(
            h(ThreadDotsRail, {
              sessionId: mainSessionId,
              containerPanelId: null,
              threadsStore,
              sessionsListSource: ctx.get('sessions')?.list,
              onJumpToReply: onJumpToReplyInPlace,
              t,
            }),
            mainRailHost,
          )
        : null

      const toastNode = toastMsg
        ? h('div', { className: 'dsh-thr-toast', role: 'alert' }, toastMsg)
        : null

      return h(React.Fragment, null, mainRailNode, dockNode, toastNode)
    }

    function createTranslator(ctx) {
      return (key, params) => {
        let value
        try {
          const localeSvc = ctx.get('locale')
          if (localeSvc && typeof localeSvc.t === 'function') {
            const translated = localeSvc.t(`${NS}:${key}`, params)
            if (typeof translated === 'string' && translated !== `${NS}:${key}` && translated !== key) {
              value = translated
            }
          }
        } catch {}
        if (!value) {
          const isEn = typeof document !== 'undefined' && /^en/i.test(document.documentElement.lang || '')
          const dict = isEn ? LOCALES.en : LOCALES.zh
          value = dict[key] || LOCALES.en[key] || key
        }
        if (params && typeof value === 'string') {
          for (const [k, v] of Object.entries(params)) {
            value = value.replaceAll(`{${k}}`, String(v))
          }
        }
        return value
      }
    }

    async function postJson(path, payload) {
      const carrierFetch = globalThis.__DSH_TRANSPORT__?.fetch || globalThis.fetch
      const res = await carrierFetch(path, {
        method: 'POST',
        credentials: 'include',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(payload),
      })
      let data = null
      try { data = await res.json() } catch {}
      if (!res.ok || !data?.ok) {
        const msg = data?.message || `HTTP ${res.status}`
        throw new Error(msg)
      }
      return data
    }

    return {
      name: '@deepseek-ai/dsh-client-chat-threads',
      inject: ['slots', 'sessions', 'uiSession', 'uiConversation', 'uiWorkspace', 'locale'],
      apply(ctx) {
      const storage = typeof window !== 'undefined' ? window.localStorage : null
      const threadsStore = createThreadsStore(storage)
      const favoritesStore = createFavoritesMirrorStore(storage)
      const openPanelsStore = createOpenPanelsStore(storage)
      const creatingStore = createSimpleStore(new Set())
      const toastStore = createSimpleStore(null)
      const graphTracker = { active: false, lastWorkspaceKey: null, lastLeftAt: 0 }
      let toastTimer = null

      const showToast = (msg) => {
        if (toastTimer) clearTimeout(toastTimer)
        toastStore.set(msg)
        toastTimer = setTimeout(() => {
          toastTimer = null
          toastStore.set(null)
        }, 4200)
      }

      /* Register i18n dictionaries */
      ctx.effect(() => {
        const localeSvc = ctx.get('locale')
        if (localeSvc && typeof localeSvc.register === 'function') {
          return localeSvc.register(NS, LOCALES)
        }
        return () => {}
      }, 'chat-threads: dictionaries')

      const t = createTranslator(ctx)

      /* Inject scoped styles and remove cleanly on unload */
      ctx.effect(() => {
        if (typeof document === 'undefined') return () => {}
        let styleEl = document.getElementById(STYLE_ID)
        if (!styleEl) {
          styleEl = document.createElement('style')
          styleEl.id = STYLE_ID
          document.head.appendChild(styleEl)
        }
        styleEl.textContent = STYLES
        return () => {
          const el = document.getElementById(STYLE_ID)
          if (el && el.parentElement) el.parentElement.removeChild(el)
        }
      }, 'chat-threads: styles')

      /* Cross-tab localStorage synchronization */
      ctx.effect(() => {
        if (typeof window === 'undefined') return () => {}
        const onStorage = (event) => {
          if (event.key === STORAGE_KEY) threadsStore.reloadFromStorage()
          else if (event.key === OPEN_PANELS_KEY) openPanelsStore.reloadFromStorage()
          else if (event.key === FAVORITES_STORAGE_KEY) favoritesStore.reloadFromStorage()
        }
        window.addEventListener('storage', onStorage)
        return () => {
          window.removeEventListener('storage', onStorage)
          if (toastTimer) clearTimeout(toastTimer)
        }
      }, 'chat-threads: storage sync')

      /* Validate stored threads & auto-discover persisted side-threads from Host on mount / reinstall ("对号入座") */
      ctx.effect(() => {
        let cancelled = false
        const runSync = async () => {
          // Step 1: Validate existing localStorage threads (backfill anchorText & prune genuinely missing sessions).
          const snap = threadsStore.getSnapshot()
          if (snap.items.length > 0) {
            try {
              const payload = {
                items: snap.items.map(it => ({
                  id: it.id,
                  threadSessionId: it.threadSessionId,
                  parentSessionId: it.parentSessionId,
                  anchorMessageId: it.anchorMessageId,
                  anchorSeq: it.anchorSeq,
                })),
              }
              const res = await postJson(API_VALIDATE_PATH, payload)
              if (!cancelled && res?.results) {
                const invalidIds = []
                for (const [id, verdict] of Object.entries(res.results)) {
                  if (verdict && verdict.valid === false) {
                    invalidIds.push(id)
                  } else if (verdict && verdict.valid === true) {
                    const current = threadsStore.getSnapshot().byId.get(id)
                    if (current && !current.anchorText && verdict.anchorText) {
                      threadsStore.update(id, {
                        anchorText: verdict.anchorText,
                        anchorSnippet: cleanSnippet(verdict.anchorText),
                        ...(typeof verdict.anchorSeq === 'number' ? { anchorSeq: verdict.anchorSeq } : {}),
                      })
                    }
                  }
                }
                if (invalidIds.length > 0) {
                  const pruned = threadsStore.pruneInvalid(invalidIds)
                  openPanelsStore.pruneRemoved(pruned)
                }
              }
            } catch {
              // Host might still be warming up; keep client records untouched.
            }
          }
          if (cancelled) return

          // Step 2: Discover persisted origin:"side" thread sessions on Host and restore any missing from localStorage.
          try {
            const disc = await postJson(API_DISCOVER_PATH, {})
            if (cancelled || !Array.isArray(disc?.items) || disc.items.length === 0) return
            const deletedSet = readDeletedSessionIds(storage)
            mergeDiscoveredThreads(threadsStore, disc.items, deletedSet)
          } catch {
            // Non-fatal if discover endpoint is unavailable.
          }
        }
        const timer = setTimeout(() => { void runSync() }, 350)
        return () => {
          cancelled = true
          clearTimeout(timer)
        }
      }, 'chat-threads: reinstall validation & discovery')

      /* Open an existing thread or fork a new side-session thread on an AI reply */
      const handleOpenOrCreate = async (sessionId, messageId, buttonEl) => {
        const existing = threadsStore.getByAnchor(sessionId, messageId)
        if (existing) {
          openPanelsStore.open(existing.rootSessionId, existing.id)
          return
        }

        const anchorKey = makeAnchorKey(sessionId, messageId)
        if (creatingStore.getSnapshot().has(anchorKey)) return
        const nextSet = new Set(creatingStore.getSnapshot())
        nextSet.add(anchorKey)
        creatingStore.set(nextSet)

        try {
          const extracted = extractAnchorInfo(ctx, sessionId, messageId, buttonEl)
          const forkResult = await postJson(API_FORK_PATH, {
            sessionId,
            anchorMessageId: messageId,
            ...(extracted.messageSeq !== null ? { atSeq: extracted.messageSeq } : {}),
          })

          const snap = threadsStore.getSnapshot()
          const parentThread = snap.byThreadSessionId.get(sessionId) || null
          const rootSessionId = parentThread ? parentThread.rootSessionId : sessionId
          const { label, colorIndex, depth } = computeNextLabelAndColor(snap, rootSessionId, parentThread)
          const anchorText = forkResult.anchorText || extracted.rawText || ''
          const anchorSnippet = cleanSnippet(anchorText) || extracted.snippet || ''

          const created = threadsStore.add({
            id: generateThreadId(),
            rootSessionId,
            parentSessionId: sessionId,
            parentThreadId: parentThread ? parentThread.id : null,
            anchorMessageId: messageId,
            anchorSeq: typeof forkResult.anchorSeq === 'number' ? forkResult.anchorSeq : extracted.messageSeq,
            anchorTurn: extracted.turn,
            anchorText,
            anchorSnippet,
            threadSessionId: forkResult.sessionId,
            label,
            colorIndex,
            depth,
            createdAt: Date.now(),
          })

          if (created) {
            openPanelsStore.open(created.rootSessionId, created.id)
          }
          try { void ctx.get('sessions')?.refresh?.() } catch {}
        } catch (error) {
          showToast(t('action.failed', { msg: error instanceof Error ? error.message : String(error) }))
        } finally {
          const after = new Set(creatingStore.getSnapshot())
          after.delete(anchorKey)
          creatingStore.set(after)
        }
      }

      let activeJumpToken = 0
      let cleanupJumpHighlight = null
      ctx.effect(() => () => {
        activeJumpToken += 1
        cleanupJumpHighlight?.()
        cleanupJumpHighlight = null
      }, 'chat-threads: jump cleanup')

      const handleJumpToAnchor = async (targetThread) => {
        if (!targetThread) return
        const myToken = ++activeJumpToken
        const isCancelled = () => myToken !== activeJumpToken
        cleanupJumpHighlight?.()
        cleanupJumpHighlight = null

        const snap = threadsStore.getSnapshot()
        const parentThread = targetThread.parentThreadId ? snap.byId.get(targetThread.parentThreadId) : null
        const parentSessionId = targetThread.parentSessionId
        const anchorMessageId = targetThread.anchorMessageId
        const palette = resolveThreadPalette(targetThread)

        if (parentThread) {
          // Anchor lives inside another thread panel: open/reveal that panel first.
          openPanelsStore.open(parentThread.rootSessionId, parentThread.id)
        } else {
          // Anchor lives in the main conversation stream: ensure it is active and scrolled into view horizontally.
          const currentMain = ctx.get('uiSession')?.adapter?.current?.getSnapshot?.()?.key
          if (currentMain !== parentSessionId) {
            ctx.get('uiWorkspace')?.openSession?.(parentSessionId)
          }
          const foundMain = findMainPanelContainer()
          if (foundMain?.mainPanel && typeof foundMain.mainPanel.scrollTo === 'function') {
            foundMain.mainPanel.scrollTo({ left: 0, behavior: 'smooth' })
          }
        }

        // Wait briefly for the parent session binding to finish opening.
        const sessions = ctx.get('sessions')
        let binding = null
        const openDeadline = Date.now() + 4000
        while (!isCancelled() && Date.now() < openDeadline) {
          binding = typeof sessions?.binding === 'function' ? sessions.binding(parentSessionId) : null
          if (binding?.session?.getSnapshot?.()?.openState === 'open') break
          await sleep(40)
        }
        if (isCancelled()) return

        // If the anchor reply is outside the loaded history window, load older pages (main or parent thread).
        const parentThreadIdForDom = parentThread ? parentThread.id : null
        if (binding?.session && !findAnchorMarkerInDom(parentSessionId, anchorMessageId, parentThreadIdForDom, targetThread.anchorTurn)) {
          const consumeIfNeeded = () => {
            if (binding.session.getSnapshot?.()?.historyLoadStatus === 'pendingConsumption' && typeof binding.session.consumeOlder === 'function') {
              binding.session.consumeOlder()
            }
          }
          consumeIfNeeded()
          if (
            !parentThread
            && typeof targetThread.anchorSeq === 'number'
            && binding.session.getSnapshot?.()?.hasMore
            && typeof binding.session.loadThrough === 'function'
          ) {
            await binding.session.loadThrough(targetThread.anchorSeq).catch(() => {})
            if (isCancelled()) return
            consumeIfNeeded()
          }
          let pages = 0
          while (
            !isCancelled()
            && !parentThread
            && pages < 12
            && !findAnchorMarkerInDom(parentSessionId, anchorMessageId, parentThreadIdForDom, targetThread.anchorTurn)
            && binding.session.getSnapshot?.()?.hasMore
          ) {
            pages += 1
            if (typeof binding.session.loadOlder !== 'function') break
            await binding.session.loadOlder().catch(() => {})
            if (isCancelled()) return
            consumeIfNeeded()
            await nextAnimationFrame()
          }
        }
        if (isCancelled()) return

        // Wait for the anchor DOM node to appear in its owning container.
        let markerEl = null
        const domDeadline = Date.now() + 2600
        while (!isCancelled() && Date.now() < domDeadline) {
          markerEl = findAnchorMarkerInDom(parentSessionId, anchorMessageId, parentThreadIdForDom, targetThread.anchorTurn)
          if (markerEl) break
          await nextAnimationFrame()
        }
        if (isCancelled() || !markerEl) return

        await nextAnimationFrame()
        if (isCancelled() || !markerEl.isConnected) return

        const tailRow = markerEl.closest('[data-chat-flow-kind="turn-tail"]') || markerEl.closest('[data-turn-tail]') || markerEl
        const replyEl = findAssistantReplyElement(tailRow, targetThread.anchorTurn) || tailRow
        cleanupJumpHighlight = scrollAndHighlightAnchor(replyEl, palette.bright)
      }

      const handleJumpToReplyInPlace = async (targetThread, containerPanelId, { independent = false, focusMode = 'bottom' } = {}) => {
        if (!targetThread) return
        const myToken = independent ? activeJumpToken : ++activeJumpToken
        const isCancelled = () => (!independent && myToken !== activeJumpToken)
        if (!independent) {
          cleanupJumpHighlight?.()
          cleanupJumpHighlight = null
        }

        const parentSessionId = targetThread.parentSessionId
        const anchorMessageId = targetThread.anchorMessageId
        const palette = resolveThreadPalette(targetThread)
        const isMainContainer = !containerPanelId

        const sessions = ctx.get('sessions')
        let binding = null
        const openDeadline = Date.now() + 4000
        while (!isCancelled() && Date.now() < openDeadline) {
          binding = typeof sessions?.binding === 'function' ? sessions.binding(parentSessionId) : null
          if (binding?.session?.getSnapshot?.()?.openState === 'open') break
          await sleep(40)
        }
        if (isCancelled()) return

        // If jumping inside the main conversation and the reply is on an older history page, load it first.
        if (isMainContainer && binding?.session && !findAnchorMarkerInDom(parentSessionId, anchorMessageId, null, targetThread.anchorTurn)) {
          const consumeIfNeeded = () => {
            if (binding.session.getSnapshot?.()?.historyLoadStatus === 'pendingConsumption' && typeof binding.session.consumeOlder === 'function') {
              binding.session.consumeOlder()
            }
          }
          consumeIfNeeded()
          if (
            typeof targetThread.anchorSeq === 'number'
            && binding.session.getSnapshot?.()?.hasMore
            && typeof binding.session.loadThrough === 'function'
          ) {
            await binding.session.loadThrough(targetThread.anchorSeq).catch(() => {})
            if (isCancelled()) return
            consumeIfNeeded()
          }
          let pages = 0
          while (
            !isCancelled()
            && pages < 12
            && !findAnchorMarkerInDom(parentSessionId, anchorMessageId, null, targetThread.anchorTurn)
            && binding.session.getSnapshot?.()?.hasMore
          ) {
            pages += 1
            if (typeof binding.session.loadOlder !== 'function') break
            await binding.session.loadOlder().catch(() => {})
            if (isCancelled()) return
            consumeIfNeeded()
            await nextAnimationFrame()
          }
        }
        if (isCancelled()) return

        let markerEl = null
        const domDeadline = Date.now() + 2000
        while (!isCancelled() && Date.now() < domDeadline) {
          markerEl = findAnchorMarkerInDom(parentSessionId, anchorMessageId, containerPanelId || null, targetThread.anchorTurn)
          if (markerEl) break
          await nextAnimationFrame()
        }
        if (isCancelled() || !markerEl) return

        await nextAnimationFrame()
        if (isCancelled() || !markerEl.isConnected) return

        const tailRow = markerEl.closest('[data-chat-flow-kind="turn-tail"]') || markerEl.closest('[data-turn-tail]') || markerEl
        const replyEl = findAssistantReplyElement(tailRow, targetThread.anchorTurn) || tailRow
        let disposeHl
        if (focusMode === 'turn-top') {
          const userEl = findUserPromptElement(tailRow, targetThread.anchorTurn)
          const scrollTarget = userEl || replyEl
          const extras = []
          if (replyEl && replyEl !== scrollTarget) extras.push(replyEl)
          if (tailRow && tailRow !== scrollTarget && tailRow !== replyEl) extras.push(tailRow)
          disposeHl = scrollAndHighlightAnchor(scrollTarget, palette.bright, {
            alignTo: 'top',
            extraHighlightEls: extras,
          })
        } else {
          disposeHl = scrollAndHighlightAnchor(tailRow, palette.bright, {
            alignTo: 'bottom',
            extraHighlightEls: replyEl !== tailRow ? [replyEl] : [],
          })
        }
        if (!independent) cleanupJumpHighlight = disposeHl
      }

      /* Graph tab dot click only: switch to Main Chat on the left, open ONLY clicked targetThread on the right,
         and ALWAYS scroll + bright-highlight the originating root anchor AI reply in Main (even for nested threads). */
      const handleJumpFromGraph = async (targetThread) => {
        if (!targetThread) return
        const snap = threadsStore.getSnapshot()
        const lineage = getLineage(snap, targetThread.id)
        const rootAnchorThread = lineage.length > 0 ? lineage[0] : targetThread
        const targetColor = resolveThreadPalette(targetThread).bright
        const currentMain = ctx.get('uiSession')?.adapter?.current?.getSnapshot?.()?.key
        if (currentMain !== targetThread.rootSessionId) {
          ctx.get('uiWorkspace')?.openSession?.(targetThread.rootSessionId)
          await sleep(60)
        }
        switchMainToChatTab()
        await nextAnimationFrame()
        openPanelsStore.openChain(targetThread.rootSessionId, [targetThread.id])
        await sleep(80)
        // Highlight the root anchor AI reply in Main with the clicked thread's bright color.
        void handleJumpToReplyInPlace({ ...rootAnchorThread, customColor: targetColor }, null)
      }

      /* Option A jump from Graph Favorite card: Main favorite scrolls Main; Thread favorite opens Main | Thread and scrolls inside the Thread panel */
      const handleJumpToFavoriteFromGraph = async (fav) => {
        if (!fav) return
        const snap = threadsStore.getSnapshot()
        const currentMain = ctx.get('uiSession')?.adapter?.current?.getSnapshot?.()?.key
        const targetRootId = fav.rootSessionId || fav.sessionId
        if (currentMain !== targetRootId) {
          ctx.get('uiWorkspace')?.openSession?.(targetRootId)
          await sleep(60)
        }
        switchMainToChatTab()
        await nextAnimationFrame()
        if (fav.parentKind === 'thread' && fav.parentThread) {
          const targetThread = fav.parentThread
          const lineage = getLineage(snap, targetThread.id)
          const rootAnchorThread = lineage.length > 0 ? lineage[0] : targetThread
          openPanelsStore.openChain(targetRootId, [targetThread.id])
          await sleep(90)
          // Highlight root anchor in Main (left) AND scroll+highlight exact bookmarked AI reply inside Thread panel (right).
          void handleJumpToReplyInPlace({ ...rootAnchorThread, customColor: resolveThreadPalette(targetThread).bright }, null, { independent: true })
          void handleJumpToReplyInPlace({
            parentSessionId: targetThread.threadSessionId,
            anchorMessageId: fav.messageId,
            anchorSeq: fav.turnStartSeq ?? fav.messageSeq,
            anchorTurn: fav.turn,
            colorIndex: targetThread.colorIndex,
            customColor: FAV_ACCENT,
          }, targetThread.id, { independent: true })
        } else {
          const foundMain = findMainPanelContainer()
          if (foundMain?.mainPanel && typeof foundMain.mainPanel.scrollTo === 'function') {
            foundMain.mainPanel.scrollTo({ left: 0, behavior: 'smooth' })
          }
          void handleJumpToReplyInPlace({
            parentSessionId: fav.sessionId,
            anchorMessageId: fav.messageId,
            anchorSeq: fav.turnStartSeq ?? fav.messageSeq,
            anchorTurn: fav.turn,
            colorIndex: 2,
            customColor: FAV_ACCENT,
          }, null)
        }
      }

      /* Click on a Graph relationship line (all 4 edge types): jump directly to that turn's User Question (top-aligned) + highlight Q & A */
      const handleJumpFromGraphEdge = async (edgePayload) => {
        if (!edgePayload) return
        const snap = threadsStore.getSnapshot()
        const currentMain = ctx.get('uiSession')?.adapter?.current?.getSnapshot?.()?.key

        if (edgePayload.kind === 'fork') {
          const sourceMainId = edgePayload.parentId
          if (!sourceMainId) return
          if (currentMain !== sourceMainId) {
            ctx.get('uiWorkspace')?.openSession?.(sourceMainId)
            await sleep(60)
          }
          switchMainToChatTab()
          await nextAnimationFrame()
          const foundMain = findMainPanelContainer()
          if (foundMain?.mainPanel && typeof foundMain.mainPanel.scrollTo === 'function') {
            foundMain.mainPanel.scrollTo({ left: 0, behavior: 'smooth' })
          }
          if (edgePayload.originMessageId || edgePayload.originTurn != null) {
            void handleJumpToReplyInPlace({
              parentSessionId: sourceMainId,
              anchorMessageId: edgePayload.originMessageId || '',
              anchorSeq: edgePayload.originSeq,
              anchorTurn: edgePayload.originTurn,
              colorIndex: 5,
              customColor: '#38BDF8',
            }, null, { focusMode: 'turn-top' })
          }
          return
        }

        if (edgePayload.kind === 'thread') {
          const thr = edgePayload.thread
          if (!thr) return
          const parentThread = thr.parentThreadId ? snap.byId.get(thr.parentThreadId) : null
          if (currentMain !== thr.rootSessionId) {
            ctx.get('uiWorkspace')?.openSession?.(thr.rootSessionId)
            await sleep(60)
          }
          switchMainToChatTab()
          await nextAnimationFrame()
          if (parentThread) {
            // Nested thread edge (ParentThread -> ChildThread): open ONLY ParentThread on right, scroll to originating Q&A inside ParentThread (do NOT open ChildThread).
            openPanelsStore.openChain(thr.rootSessionId, [parentThread.id])
            await sleep(90)
            void handleJumpToReplyInPlace(thr, parentThread.id, { focusMode: 'turn-top' })
          } else {
            // Main -> Level-1 Thread edge: scroll Main to originating Q&A at top (do NOT open child thread panel).
            const foundMain = findMainPanelContainer()
            if (foundMain?.mainPanel && typeof foundMain.mainPanel.scrollTo === 'function') {
              foundMain.mainPanel.scrollTo({ left: 0, behavior: 'smooth' })
            }
            void handleJumpToReplyInPlace(thr, null, { focusMode: 'turn-top' })
          }
          return
        }

        if (edgePayload.kind === 'favorite') {
          const fav = edgePayload.fav
          if (!fav) return
          const targetRootId = fav.rootSessionId || fav.sessionId
          if (currentMain !== targetRootId) {
            ctx.get('uiWorkspace')?.openSession?.(targetRootId)
            await sleep(60)
          }
          switchMainToChatTab()
          await nextAnimationFrame()
          if (fav.parentKind === 'thread' && fav.parentThread) {
            const targetThread = fav.parentThread
            openPanelsStore.openChain(targetRootId, [targetThread.id])
            await sleep(90)
            void handleJumpToReplyInPlace({
              parentSessionId: targetThread.threadSessionId,
              anchorMessageId: fav.messageId,
              anchorSeq: fav.turnStartSeq ?? fav.messageSeq,
              anchorTurn: fav.turn,
              colorIndex: targetThread.colorIndex,
              customColor: FAV_ACCENT,
            }, targetThread.id, { focusMode: 'turn-top' })
          } else {
            const foundMain = findMainPanelContainer()
            if (foundMain?.mainPanel && typeof foundMain.mainPanel.scrollTo === 'function') {
              foundMain.mainPanel.scrollTo({ left: 0, behavior: 'smooth' })
            }
            void handleJumpToReplyInPlace({
              parentSessionId: fav.sessionId,
              anchorMessageId: fav.messageId,
              anchorSeq: fav.turnStartSeq ?? fav.messageSeq,
              anchorTurn: fav.turn,
              colorIndex: 2,
              customColor: FAV_ACCENT,
            }, null, { focusMode: 'turn-top' })
          }
        }
      }

      const handleOpenMainSession = (mainSessionId) => {
        if (!mainSessionId) return
        ctx.get('uiWorkspace')?.openSession?.(mainSessionId)
        setTimeout(() => { switchMainToChatTab() }, 30)
      }

      const handleChangeColor = (targetThread, hexOrNull) => {
        if (!targetThread) return
        const nextColor = hexOrNull ? normalizeHexColor(hexOrNull) : null
        threadsStore.update(targetThread.id, { customColor: nextColor })
      }

      const handleDeleteThread = (targetThread) => {
        if (!targetThread) return
        const beforeSnap = threadsStore.getSnapshot()
        const removed = threadsStore.removeCascade(targetThread.id)
        const removedSessionIds = removed
          .map(id => beforeSnap.byId.get(id)?.threadSessionId)
          .filter(Boolean)
        addDeletedSessionIds(storage, removedSessionIds)
        openPanelsStore.pruneRemoved(removed)
      }

      const handleBackfillAnchor = async (targetThread) => {
        if (!targetThread) return
        try {
          const res = await postJson(API_ANCHOR_PATH, {
            sessionId: targetThread.parentSessionId,
            anchorMessageId: targetThread.anchorMessageId,
            ...(targetThread.anchorSeq !== null ? { atSeq: targetThread.anchorSeq } : {}),
          })
          if (res?.exists && res.anchorText) {
            threadsStore.update(targetThread.id, {
              anchorText: res.anchorText,
              anchorSnippet: cleanSnippet(res.anchorText),
            })
          }
        } catch {
          // Non-fatal; fallback text remains displayed.
        }
      }

        /* 1. Register Thread button + subtree counter on every AI reply */
        ctx.slots.inject('conversation.chat.assistant-actions', () => ctx.slots.register({
          name: 'conversation.chat.assistant-actions',
          id: 'chat-threads-action',
          order: 16,
          locale: NS,
          inject: (sessionId) => ({
            sessionId,
            threadsStore,
            openPanelsStore,
            creatingStore,
            sessionsListSource: ctx.get('sessions')?.list,
            onOpenOrCreate: handleOpenOrCreate,
          }),
        }, AssistantThreadButton))

        /* 2. Register frame-wide Thread Dock bridge with strict-session conversation child slot */
        const panelInjected = {
          openWorkspace: (workspaceId, adopt) => {
            const ws = ctx.get('uiWorkspace')
            return ws && typeof ws.openWorkspace === 'function' ? ws.openWorkspace(workspaceId, adopt) : Promise.resolve()
          },
        }

        ctx.slots.inject('shell.overlay', () => ctx.slots.register({
          name: 'shell.overlay',
          id: 'chat-threads-dock',
          order: 42,
          locale: NS,
          children: {
            [PANEL_CONV_SLOT]: {
              kind: 'single',
              scope: 'session',
              inject: panelInjected,
            },
          },
          inject: () => ({
            ctx,
            threadsStore,
            openPanelsStore,
            toastStore,
            storage,
            graphTracker,
            onDeleteThread: handleDeleteThread,
            onJumpToAnchor: handleJumpToAnchor,
            onJumpToReplyInPlace: handleJumpToReplyInPlace,
            onChangeColor: handleChangeColor,
            onBackfillAnchor: handleBackfillAnchor,
          }),
        }, ThreadDockBridge))

        ctx.slots.inject(PANEL_CONV_SLOT, () => ctx.slots.register({
          name: PANEL_CONV_SLOT,
        }, ThreadConversationBody))

        /* 3. Highlight main header breadcrumb with vibrant thread color when a thread is opened directly (e.g. from Favorites) */
        const handleDockRight = (targetThread) => {
          if (!targetThread) return
          const uiWorkspace = ctx.get('uiWorkspace')
          if (uiWorkspace && typeof uiWorkspace.openSession === 'function') {
            uiWorkspace.openSession(targetThread.rootSessionId)
          }
          openPanelsStore.open(targetThread.rootSessionId, targetThread.id)
        }

        /* 3. Register Obsidian-style Graph tab between Chat (order 0) and Trajectory (order 10) */
        const boundTabLabel = () => t('graph.tabLabel')
        ctx.slots.inject('conversation.view', () => ctx.slots.register({
          name: 'conversation.view',
          id: GRAPH_VIEW_ID,
          order: 5,
          locale: NS,
          label: boundTabLabel,
          inject: (sessionId) => ({
            ctx,
            sessionId,
            threadsStore,
            favoritesStore,
            storage,
            graphTracker,
            onJumpFromGraph: handleJumpFromGraph,
            onJumpToFavoriteFromGraph: handleJumpToFavoriteFromGraph,
            onJumpFromGraphEdge: handleJumpFromGraphEdge,
            onOpenMainSession: handleOpenMainSession,
          }),
        }, ThreadGraphView))

        ctx.slots.inject('conversation.session.header.actions', () => ctx.slots.register({
          name: 'conversation.session.header.actions',
          id: 'chat-threads-header-indicator',
          order: 10,
          locale: NS,
          inject: (sessionId) => ({
            sessionId,
            threadsStore,
            onDockRight: handleDockRight,
          }),
        }, ThreadHeaderIndicator))
      },

      /* Export pure helpers for unit tests */
      __test: {
        THREAD_PALETTE,
        COLOR_SWATCHES,
        normalizeHexColor,
        resolveThreadPalette,
        RAIL_PAGE_SIZE,
        DEFAULT_PANEL_WIDTH,
        MIN_PANEL_WIDTH,
        GOLDEN_MAJOR,
        GOLDEN_MINOR,
        clampPanelWidth,
        computeGoldenLayout,
        getDirectThreadsForSession,
        paginateThreadDots,
        mergeDiscoveredThreads,
        computeGraphDotSize,
        selectWorkspaceMainSessions,
        computeInitialGraphLayout,
        stepMagneticRepulsion,
        resolveMagneticLayout,
        readGraphWorkspaceState,
        writeGraphWorkspaceState,
        readFavoritesFromStorage,
        attachWorkspaceFavorites,
        STORAGE_KEY,
        OPEN_PANELS_KEY,
        makeAnchorKey,
        cleanSnippet,
        normalizeThread,
        buildThreadsIndex,
        getLineage,
        computeNextLabelAndColor,
        createThreadsStore,
        createOpenPanelsStore,
      },
    }
  },
})
