# pi-compact-pct

Compact the session when context passes a **percentage** of the model's window.

## Why

Pi's built-in auto-compaction starts at `contextWindow - reserveTokens`, and
`reserveTokens` is a fixed 16384. That is a safety margin against overflow, not
a size target. So the same model compacts at very different points depending on
the provider's listed window:

| Model entry | Window | Built-in compaction at |
|---|---|---|
| `openai/gpt-6.3-astra` | 272K | ~256K (94%) |
| `openrouter/~openai/gpt-astra-latest` | 1.1M | ~1.08M (98%) |

This extension adds an earlier trigger at the same % on any provider. The
built-in compaction stays on as the safety net.

## Usage

Set it once in `~/.pi/agent/settings.json`; every pi session (interactive and `-p`) then uses it:

```json
{ "compactPct": 45 }
```

Or per run with a flag, which wins over the setting:

```bash
pi -e extensions/pi-compact-pct/index.ts --compact-pct 40
pi -p --session-id orch -e extensions/pi-compact-pct/index.ts --compact-pct 20 "..."
```

| Flag | Default | Meaning |
|---|---|---|
| `--compact-pct <n>` | `compactPct` setting, else off | Compact when context is above n% of the window (1–95). With neither set the extension does nothing. |
| `--compact-instructions "<text>"` | none | Extra focus for the summary (same as `/compact <text>`). |

It reports on stderr in `-p` mode (`[compact-pct] compacted at 62% of 272K (limit 50%)`)
and as a notification in the UI.

## When it checks

- **Session start**, awaited before the prompt runs. This is what makes it work
  for `pi -p --session-id ...`, where each prompt is a new process that exits
  right after answering: a compaction started at the end of a run would be cut off.
- **After each run** (`agent_settled`), interactive UI only.

## Limits

- Use the global `~/.pi/agent/settings.json`: a project `.pi/settings.json` is skipped in `-p` mode unless the project is trusted.
- Load it once: from the installed package *or* with `-e`, not both (the flags would be registered twice).
- Pi keeps the last `keepRecentTokens` (default 20000) verbatim. Below that,
  pi answers "Nothing to compact" and this extension logs a skip. A % that
  works out below ~20K tokens does nothing.
- In `-p` mode a single prompt that grows context past the limit is compacted
  at the next start, not mid-run. Pi's built-in trigger still covers overflow.

## Tests

```bash
node --test extensions/pi-compact-pct/compact-pct.test.mjs
```

Checked with a real model (deepseek-v4.1-flash, `-p --session-id`, `--compact-pct 2`):
the compaction ran at session start and the next answer still had the earlier context from the summary.
