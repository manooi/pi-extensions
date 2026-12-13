# pi-newkeep

`/newkeep` starts a new session like `/new`, but keeps the model (and thinking
level) selected in the current session instead of reverting to the configured
default model.

## Usage

```text
/newkeep
```

Run `/reload` after installing or changing this extension.

`/new` always starts the new session on the configured `defaultProvider` /
`defaultModel`. `/newkeep` captures the current session's model and thinking
level before switching, then restores them in the new session with
`pi.setModel()` / `pi.setThinkingLevel()`. Because a session switch recreates
every extension instance and the old instance's `pi`/ctx are stale by then (and
`withSession` exposes no `setModel`), the captured selection is handed to the
new instance through same-process state (`Symbol.for("wit.pi-newkeep.pending-selection")`
on `globalThis`). It is consumed exactly once by the new instance's
`session_start` (reason `"new"` only), never touches disk, and is dropped if
the switch is cancelled or fails — so a later plain `/new` never picks it up.

Arguments are ignored, matching `/new`. Like `/new`, invoking it while the
agent is streaming aborts the in-flight reply and switches sessions.

## Limitations

- If the kept model is no longer in the model registry, or its provider has no
  API key configured, the new session keeps the default model and `/newkeep`
  reports an error.
- The configured default model itself is unchanged; only the new session gets
  the kept model. A later plain `/new` still uses the default.

## Tests

With Node supporting TypeScript stripping:

```sh
node --experimental-strip-types --test extensions/pi-newkeep/newkeep.test.mjs
```
