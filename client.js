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
    const STYLE_ID = 'dsh-chat-threads-styles'
    const API_FORK_PATH = '/api/chat-threads/fork'
    const API_VALIDATE_PATH = '/api/chat-threads/validate'
    const API_ANCHOR_PATH = '/api/chat-threads/anchor'
    const API_DISCOVER_PATH = '/api/chat-threads/discover'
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
      `@keyframes dsh-thr-flash { 0% { box-shadow: inset 0 0 0 2px var(--dsh-thr-accent, #3B82F6); } 100% { box-shadow: inset 0 0 0 0 transparent; } }`,
      `.dsh-thr-panel[data-flash="true"] { animation: dsh-thr-flash 950ms ease-out; }`,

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

      /* Inline toast notice for rare fork errors */
      `.dsh-thr-toast { position: fixed; right: 20px; bottom: 20px; z-index: 9999; max-width: 360px; padding: 10px 14px; border-radius: var(--dsw-radius-md, 10px); background: var(--dsw-alias-bg-layer-2, #1f2937); color: var(--dsw-alias-label-primary, #ffffff); border: 1px solid var(--dsw-alias-border-l2, rgba(255,255,255,0.16)); box-shadow: 0 8px 24px rgba(0,0,0,0.22); font-size: 13px; line-height: 1.4; pointer-events: auto; }`,

      `@keyframes dsh-thr-spin { from { transform: rotate(0deg); } to { transform: rotate(360deg); } }`,
      `.dsh-thr-spinner { animation: dsh-thr-spin 800ms linear infinite; }`,
      `@media (prefers-reduced-motion: reduce) { .dsh-thr-action, .dsh-thr-crumb-main, .dsh-thr-crumb-pill, .dsh-thr-icon-btn, .dsh-thr-resize-handle { transition: none; } .dsh-thr-spinner, .dsh-thr-panel[data-flash="true"] { animation: none; } }`,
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

    /* Assistant message action button (in both main conversation & nested thread panels) */
    const AssistantThreadButton = memo(function AssistantThreadButton({
      messageId,
      sessionId,
      threadsStore,
      openPanelsStore,
      creatingStore,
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
        isCreating ? h(SpinnerIcon, { size: 14 }) : h(ThreadIcon, { size: 15 }),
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
      onJumpToReply,
      t,
    }) {
      const threadsSnap = useObservable(threadsStore)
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
              return h('button', {
                key: thr.id,
                type: 'button',
                className: 'dsh-thr-rail-dot',
                'aria-label': `${thr.label} (${count}) ${thr.anchorSnippet || ''}`.trim(),
                'data-dsh-rail-dot-thread': thr.id,
                style: { '--dot-color': pal.bright },
                onMouseEnter: e => handleEnterDot(thr, count, pal.bright, e),
                onMouseLeave: handleLeaveDot,
                onFocus: e => handleEnterDot(thr, count, pal.bright, e),
                onBlur: handleLeaveDot,
                onClick: () => onJumpToReply(thr, containerPanelId),
              }, String(count))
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
        const timer = setTimeout(() => setFlashing(false), 980)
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
                  }, node.label),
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
      const openPanelsStore = createOpenPanelsStore(storage)
      const creatingStore = createSimpleStore(new Set())
      const toastStore = createSimpleStore(null)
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

      const handleJumpToReplyInPlace = async (targetThread, containerPanelId) => {
        if (!targetThread) return
        const myToken = ++activeJumpToken
        const isCancelled = () => myToken !== activeJumpToken
        cleanupJumpHighlight?.()
        cleanupJumpHighlight = null

        const parentSessionId = targetThread.parentSessionId
        const anchorMessageId = targetThread.anchorMessageId
        const palette = resolveThreadPalette(targetThread)
        const isMainContainer = !containerPanelId

        const sessions = ctx.get('sessions')
        const binding = typeof sessions?.binding === 'function' ? sessions.binding(parentSessionId) : null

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
        cleanupJumpHighlight = scrollAndHighlightAnchor(tailRow, palette.bright, {
          alignTo: 'bottom',
          extraHighlightEls: replyEl !== tailRow ? [replyEl] : [],
        })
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
