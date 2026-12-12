# Local pi-plan extension

Local copy of `pi-plan` 0.1.1 (MIT; upstream: https://github.com/zx06/pi-packages/tree/main/packages/plan).

Keep only one `/plan` extension enabled. During execution, the checklist above the editor uses at most five rows and shrinks on short terminals. When steps are hidden, it prioritizes unfinished work. Open `/plan:status` to read the full checklist; use ↑/↓ or Page Up/Page Down to scroll and Esc to close.

The session-state key (`pi-plan`) and `[DONE:n]` markers remain unchanged so existing plan sessions restore on `/reload`. Execution retains full step text and restores the pre-plan tool set (including custom tools). Incomplete execution requests another turn at `agent_before_settle`; after two turns with no new completion markers it pauses rather than looping forever. Prompt Pi to resume when ready. Steps are checked only when the assistant emits `[DONE:n]` after verification, never inferred from tool calls. Existing sessions created before tool snapshots may need tools re-enabled manually.

Run regression tests with `node --test extensions/pi-plan/test.cjs` from the repository root, with `jiti` and `@earendil-works/pi-tui` on Node's module path (for a global npm install, set `NODE_PATH="$(npm root -g)/@earendil-works/pi-coding-agent/node_modules"`). Reload Pi (`/reload`) to activate changes.
