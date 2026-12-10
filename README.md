# Chat Threads (`@deepseek-ai/dsh-client-chat-threads`)

A Slack-like recursive thread plugin for DeepSeek Harness Web UI.

## Entry Point

Every finalized AI reply (both in the main conversation stream and inside any nested thread panel) shows a **Thread** icon button in its bottom action bar (circled in red below):

![Thread button in AI reply action bar](docs/thread-button.png)

- Click the circled **Thread** icon to create and open a thread anchored at that AI reply (or re-focus it if the thread already exists).
- Once a thread exists under that reply, a vibrant colored counter badge appears beside the icon showing the **total number of threads in its subtree** (e.g. `A → T → B → F → C → J` shows `3` on `A`, `2` on `B`, and `1` on `C`).

## Features

- **One direct thread per AI reply, infinitely nestable**: Each AI reply opens at most one direct thread, and any AI reply inside a thread can recursively open its own child thread.
- **Independent right-side multi-column panels**: Opening a thread appends a resizable panel to the right of the main conversation (`Main | T1 | T1.1 | T2 | ...`). Closing any panel keeps other panels open and preserves the thread record.
- **Slack-style topic view with exact recursive prefix context**: Each thread panel displays the anchor AI reply at the top followed only by new thread exchanges (`setInheritedHistoryFolded(true)`), while the underlying forked DSH side-session (`origin: "side"`, hidden from the left sidebar) inherits the exact prefix context up to that anchor reply — excluding later messages and completely isolated from other threads.
- **Vibrant color-coded lineage headers**: Each thread panel header uses a distinct bright accent color and clickable breadcrumb pills (`Main › T1 › T1.1`) so parent-child relationships are clear at a glance. When jumping directly into a thread in the main view (for example via a bookmark in Favorites), the main header breadcrumb is highlighted in that thread's matching bright color alongside a one-click **Dock right / 右侧展开** button.
- **Client-side storage & reinstall validation**: Thread records, anchor mappings, and open-panel layouts live in browser `localStorage`. Uninstalling removes all thread UI cleanly; reinstalling validates stored threads against Host sessions and anchor AI replies via `/api/chat-threads/validate` and automatically restores valid threads.

## Installation

Install this directory as a local bundle in DSH via **Plugins** > **Add plugin** or `plugin_manager` `install_bundle`.

## Testing

```bash
npm test
```
