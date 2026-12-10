# Chat Threads (`@deepseek-ai/dsh-client-chat-threads`)

A Slack-like recursive thread plugin for DeepSeek Harness Web UI.

## Features

- **Thread action on every AI reply**: Adds a Thread button with a live subtree counter to `conversation.chat.assistant-actions` in both the main conversation and every nested thread panel.
- **Recursive multi-column right panels**: Opening a thread appends an independent thread panel to the right of the main conversation. Opening a thread inside a thread appends another panel further right (`Main | T1 | T1.1 | T2 | ...`).
- **Slack-style topic view with full prefix context**: Each thread panel displays the anchor AI reply at the top followed only by new thread exchanges, while the underlying forked DSH side-session inherits the exact recursive context prefix up to that anchor reply (excluding everything after it, and isolated from sibling threads).
- **Vibrant color-coded lineage headers**: Each thread panel header displays its bright accent color and clickable lineage breadcrumbs (`Main › T1 › T1.1`) so parent-child relationships are immediately visible.
- **Subtree thread counter**: The counter next to each AI reply's Thread button shows the total number of threads in its subtree (`A → T → B → F → C → J` shows `3` on A, `2` on B, `1` on C).
- **Client-side storage & reinstall validation**: Thread mappings and hierarchy are stored in browser `localStorage`. Uninstalling removes all thread UI cleanly; reinstalling validates stored threads against Host sessions and anchor AI replies and restores all valid threads automatically.

## Testing

```bash
npm test
```
