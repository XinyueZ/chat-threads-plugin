# Chat Threads / 对话线程 (`@deepseek-ai/dsh-client-chat-threads`)

## Table of Contents / 目录

| English | 中文 |
| --- | --- |
| [English Documentation](#english-documentation) | [中文文档](#中文文档) |
| 1. [Entry Point](#1-entry-point) | 1. [入口按钮说明](#1-入口按钮说明) |
| 2. [Features](#2-features) | 2. [核心特性](#2-核心特性) |
| 3. [Context & Isolation Model](#3-context--isolation-model) | 3. [上下文继承与隔离机制](#3-上下文继承与隔离机制) |
| 4. [Storage & Reinstall Behavior](#4-storage--reinstall-behavior) | 4. [客户端存储与重装还原](#4-客户端存储与重装还原) |
| 5. [Installation & Testing](#5-installation--testing) | 5. [安装与测试](#5-安装与测试) |

---

## English Documentation

A Slack-like recursive thread plugin for the DeepSeek Harness (DSH) Web UI.

### 1. Entry Point

Every finalized AI reply — both in the main conversation stream and inside any nested thread panel — displays a **Thread** icon button in its bottom action bar (circled in red below):

![Thread button in AI reply action bar](docs/thread-button.png)

- Click the circled **Thread** icon to create and open a thread anchored at that AI reply, or to reopen/focus it if a thread already exists.
- Once a thread exists under an AI reply, a vibrant colored counter badge appears beside the icon showing the **total number of threads in its subtree** (for example, in `A → T → B → F → C → J`, reply `A` shows `3`, reply `B` shows `2`, and reply `C` shows `1`).

### 2. Features

- **One direct thread per AI reply, infinitely nestable**: Each AI reply opens at most one direct thread, and any AI reply inside a thread can recursively open its own child thread.
- **Independent right-side multi-column panels with Golden Ratio layout (`61.8% : 38.2%`)**: Each opened thread appends an independent panel to the right of the main conversation (`Main | T1 | T1.1 | T2 | ...`). By default, panel widths follow the **Golden Ratio** — the main conversation occupies **61.8%** (min `360px`) while all open thread panels evenly share the remaining **38.2%** (min `280px` each, scrolling horizontally when many panels are open). Drag any panel's left or right resize edge to customize width (`280px` up to `92%` of viewport, persisted in `localStorage`), and **double-click** the resize edge anytime to reset back to the dynamic `61.8% : 38.2%` Golden Ratio. Closing any panel leaves other open panels untouched and preserves the thread record.
- **Slack-style topic view & click-to-jump**: Each thread panel displays the anchor AI reply as a collapsible topic card at the top, followed only by new exchanges inside that thread (`setInheritedHistoryFolded(true)`). Clicking the topic card (outside **Show full / Collapse**) or the header snippet jumps straight to the originating AI reply — whether in the main stream or inside a parent thread panel — and highlights it. Inside every thread, tool calls, streaming, model switching, permissions, and attachments work identically to the main conversation.
- **Vibrant customizable lineage headers**: Every thread panel header features a bright accent bar, clickable lineage breadcrumbs (`Main › T1 › T1.1`), a `+N` nested-thread badge with an instant floating tooltip, and a **color palette picker** (16 vibrant presets + arbitrary custom hex color + reset) that syncs across all panels, counters, and headers.
- **Floating Quick-Jump Dots Pill**: In both the main conversation and every thread panel, whenever at least one AI reply has a thread, a compact Apple-style frosted-glass vertical pill floats right-center-aligned on the right edge. Each colored dot matches its thread color and displays the subtree count; hovering reveals a floating card with the thread label, subtree count, and reply snippet, while clicking smoothly scrolls to and highlights that AI reply in place (with up/down 5-dot pagination when more than 5 threads exist):

  ![Floating vertical thread dots pill on the right edge](docs/thread-dots-rail.png)

- **Obsidian-style Workspace Graph Tab (`Graph` / `图谱`)**: Registered in `conversation.view` (`order: 5`, directly between **Chat** and **Trajectory**). Displays all active (non-archived) main conversations in the current Workspace as draggable rounded-rectangle cards (title + brief intro), with all threaded conversations expanded by default into colored thread dots (matching each thread's exact color and subtree count) connected by curved lineage edges. Includes **Expand all / Collapse all**, **Fit view**, **Reset layout**, pan & wheel zoom, free node dragging (all node positions, zoom/pan camera, and collapse states persist per Workspace in `localStorage`), hover previews showing each thread's **first question + opening AI reply**, and clicking any dot to switch to that conversation's Chat tab and open the full ordered lineage chain left-to-right (**`Main | Parent Thread | … | Clicked Thread`**) while aligning the immediate parent to the anchor AI reply.
- **Main-view thread highlighting & one-click dock**: When jumping directly into a thread in the main view (for example from a bookmark in Favorites), the header highlights the thread breadcrumb in its matching bright color and offers a **Dock right** button to return to the main stream while opening the thread in the right dock.

### 3. Context & Isolation Model

![Recursive Context Inheritance and Isolation Diagram](docs/context-inheritance.png)

- Each thread forks the parent session at the exact anchor AI reply boundary as a hidden side session (`origin: "side"`, hidden from the left sidebar).
- **Recursive prefix inheritance**: A thread inherits everything in its parent stream **up to and including** the anchor AI reply, excluding all messages after it. Nested threads inherit the full recursive prefix (`[Main up to A] + [T up to B] + ...`).
- **Strict sibling isolation**: Conversations inside one thread are never visible to any other thread.

### 4. Storage & Reinstall Behavior

- All thread tree metadata, AI-reply mappings, open panel lists, and panel widths are persisted on the client in browser `localStorage` (with cross-tab sync).
- Uninstalling or disabling the plugin removes all thread buttons, badges, and panels cleanly.
- Reinstalling the plugin automatically validates stored records against Host sessions and anchor AI replies via `POST /api/chat-threads/validate`, re-attaching every still-valid thread and pruning stale/orphaned records.

### 5. Installation & Testing

Install this directory as a local bundle in DSH via **Plugins** > **Add plugin** or `plugin_manager` (`action: "install_bundle"`).

```bash
npm test
```

---

## 中文文档

为 DeepSeek Harness（DSH）Web UI 提供类似 Slack 的递归 Thread（对话线程）机制插件。

### 1. 入口按钮说明

在每一条已完成的 AI 回答下方（无论是主对话流，还是任意嵌套的 Thread 面板内），图标按钮栏中都会新增一个 **Thread** 按钮（下图红圈处）：

![AI 回答底部按钮栏中的 Thread 图标按钮](docs/thread-button.png)

- 点击红圈中的 **Thread** 图标，即可基于当前这条 AI 回答创建并在右侧打开对应的 Thread 面板（若该回答已开启过 Thread，则直接重新打开或高亮定位到对应面板）。
- 当该 AI 回答下已有 Thread 时，图标旁会显示鲜亮配色的计数徽标，统计**以该回答为根的整个子树中的 Thread 总数**（例如 `A → T → B → F → C → J` 时，`A` 显示 `3`、`B` 显示 `2`、`C` 显示 `1`）。

### 2. 核心特性

- **每条 AI 回答最多 1 个直接 Thread，支持无限递归嵌套**：在主对话的 AI 回答上打开 Thread 后，Thread 内部产生的 AI 回答同样可以继续打开子 Thread，层层递归。
- **右侧独立多栏持续展开 & 黄金分割宽度（`61.8% : 38.2%`）**：每打开一个 Thread 都会在主对话右侧持续追加一列独立面板（`主对话 | T1 | T1.1 | T2 | ...`）。默认按**黄金分割比例**动态分配宽度——主对话流占 **61.8%**（最小 `360px`），右侧所有打开的 Thread 面板均分剩余 **38.2%**（单栏最小 `280px`，多栏超出视口时自动横向滚动）。拖拽面板左/右边缘可自由调整宽度（范围 `280px` 至视口宽度的 `92%`，并持久化至 `localStorage`），**双击**拖拽条可一键恢复 `61.8% : 38.2%` 黄金分割布局；关闭某个面板不会连带关闭其他面板，并保留该 Thread 记录（标题栏同时提供两步确认的删除 Thread 按钮）。
- **Slack 风格主题起点 + 点击直达锚点回答**：面板顶部以鲜亮边框卡片展示作为起点的那条 AI 回答（支持展开/收起全文），点击卡片除「展开全文 / 收起」外的任意区域或标题摘要行，即可平滑跳转并高亮定位到启动该 Thread 的原 AI 回答（兼容主对话流及嵌套父 Thread）；下方仅展示该 Thread 内新产生的对话（自动折叠分叉前的重复历史），且工具调用、流式输出、模型切换、权限控制、附件上传等能力与主对话流完全一致。
- **鲜亮可定制彩色血缘标题栏**：每个 Thread 面板顶部均带有鲜亮主题色条、可点击的血缘路径胶囊（例如 `主对话 › T1 › T1.1`）、带即时悬浮提示的 `+N` 子线程数徽标，以及标题栏**调色板**（16 色高区分度预设 + 任意自定义取色器 + 恢复默认），配色修改实时同步至全部关联面板、按钮徽标与主视图 Header。
- **右侧悬浮红绿灯胶囊快速导航**：无论在主对话流还是任意 Thread 面板内，只要存在至少 1 条带 Thread 的 AI 回答，右侧垂直居中即会常驻浮现一个 Apple 风格的磨砂玻璃胶囊。每个彩色圆点实时同步对应 Thread 的颜色并在中央展示子树总数；鼠标悬停在左侧即时飘出提示卡片（含 Thread 编号、子树数量与回答摘要），点击则原地平滑跳转并高亮该 AI 回答（不改动右侧面板）；默认展示 5 个圆点，超过 5 个时可通过上下箭头每页 5 个循环翻页：

  ![右侧垂直居中悬浮的彩色圆点胶囊导航](docs/thread-dots-rail.png)

- **Obsidian 风格关系图谱标签页（`图谱` / `Graph`）**：位于「对话」右侧、「轨迹」左侧（`conversation.view`, `order: 5`）。以交互式画布展示当前工作区内全部活跃（非归档）主对话（圆角长方块卡片，含标题与简介，包含暂无 Thread 的对话），默认展开所有带 Thread 的主对话及其多层嵌套 Thread 彩色圆点（颜色与计数和列表完全一致）。支持自由拖动任意节点、平移缩放画布、点击主对话卡片单独收起/展开以及右上角**「全展开 / 全收起」**、**「适应画布」**与**「重置排布」**按钮（节点坐标、画布平移/缩放及收起状态均按 Workspace 持久化至 `localStorage`）；鼠标悬停圆点弹出该 Thread 的**首个问题 + AI 回答摘要**，点击圆点直接切回对应主对话的「对话」Tab 并按完整血缘链从左到右依次展开 **`主对话 | 父 Thread | … | 被点击的 Thread`**（同时将直接父对话垂直定位高亮到锚点回答）。
- **主视图跳转高亮与一键「右侧展开」**：当从收藏夹等入口直接跳转到某个 Thread 并覆盖显示在主视图时，顶部 Header 面包屑会以该 Thread 同款鲜亮主题色高亮显示，并附带一键「右侧展开」按钮，可立即切回主对话流同时将该 Thread 停靠到右侧面板。

### 3. 上下文继承与隔离机制

![递归上下文继承与隔离机制架构图](docs/context-inheritance.png)

- 每个 Thread 底层通过 Host 分叉路由在精确的锚点 AI 回答位置创建隐藏侧边会话（`origin: "side"`，不出现在左侧工作区边栏）。
- **递归前缀继承**：每个 Thread 继承父对话流中**截至该锚点 AI 回答为止**的全部上下文，不包含该回答之后的任何内容；嵌套子 Thread 递归继承完整祖先前缀（如 `[主对话截至 A] + [Thread T 截至 B] + ...`）。
- **线程间完全隔离**：任意两个彼此独立的 Thread 之间没有上下文共享，一个 Thread 中的交流不会被另一个 Thread 知晓。

### 4. 客户端存储与重装还原

- 所有 Thread 的树形索引、与 AI 回答的关联映射、打开面板状态及宽度偏好均保存在浏览器 `localStorage` 中（支持跨标签页同步）。
- 卸载或禁用插件后，界面上的所有 Thread 按钮、计数器与面板都会彻底消失。
- 再次安装插件后，会自动通过 `POST /api/chat-threads/validate` 向 Host 校验原父会话、锚点 AI 回答与 Thread 会话是否仍然存在：仍存在的自动“对号入座”恢复显示，已失效的及其孤儿子节点自动清理。

### 5. 安装与测试

在 DSH 中通过 **Plugins** > **Add plugin** 安装本目录，或调用 `plugin_manager` 的 `install_bundle` 进行全局安装。

```bash
npm test
```
