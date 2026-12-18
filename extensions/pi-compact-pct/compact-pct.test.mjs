import assert from "node:assert/strict";
import test from "node:test";
import compactPctExtension, { parsePct, shouldCompact } from "./index.ts";

// Fake pi: records handlers and flags; `flags` supplies getFlag values.
function instance(flags = {}, settings = {}) {
  const handlers = new Map();
  const registered = new Map();
  const pi = {
    registerFlag(name, options) { registered.set(name, options); },
    getFlag: (name) => flags[name],
    getSettings: () => structuredClone(settings),
    on(event, handler) { handlers.set(event, handler); },
  };
  compactPctExtension(pi);
  return { handlers, registered };
}

// Fake ctx. `finish` controls how compact() ends: "ok", "error", "throw" or "never".
function makeCtx({ percent = 80, contextWindow = 272000, hasUI = false, finish = "ok" } = {}) {
  const calls = { compact: [], notices: [] };
  const ctx = {
    hasUI,
    ui: { notify: (...args) => calls.notices.push(args) },
    getContextUsage: () => ({ tokens: percent == null ? null : (percent / 100) * contextWindow, contextWindow, percent }),
    compact(options) {
      calls.compact.push(options);
      if (finish === "throw") throw new Error("busy");
      if (finish === "ok") setImmediate(() => options.onComplete?.({}));
      if (finish === "error") setImmediate(() => options.onError?.(new Error("provider down")));
      if (finish === "small") setImmediate(() => options.onError?.(new Error("Nothing to compact (session too small)")));
    },
  };
  return { ctx, calls };
}

// stderr is used when there is no UI; silence it and capture lines.
function captureStderr() {
  const lines = [];
  const orig = process.stderr.write;
  process.stderr.write = (chunk) => { lines.push(String(chunk)); return true; };
  return { lines, restore: () => { process.stderr.write = orig; } };
}

test("parsePct: unset, valid, invalid", () => {
  assert.equal(parsePct(undefined), null);
  assert.equal(parsePct(""), null);
  assert.equal(parsePct("30"), 30);
  assert.equal(parsePct("1"), 1);
  assert.equal(parsePct("95"), 95);
  for (const bad of ["0", "96", "abc", "-5", "NaN"]) assert.equal(parsePct(bad), undefined, bad);
});

test("shouldCompact: only above the limit with a known percent", () => {
  assert.equal(shouldCompact({ tokens: 1, contextWindow: 10, percent: 51 }, 50), true);
  assert.equal(shouldCompact({ tokens: 1, contextWindow: 10, percent: 50 }, 50), false);
  assert.equal(shouldCompact({ tokens: null, contextWindow: 10, percent: null }, 50), false);
  assert.equal(shouldCompact(undefined, 50), false);
});

test("registers both flags", () => {
  const { registered } = instance();
  assert.equal(registered.get("compact-pct").type, "string");
  assert.equal(registered.get("compact-instructions").type, "string");
});

test("session_start compacts above the limit and waits for it", async () => {
  const err = captureStderr();
  try {
    const { handlers } = instance({ "compact-pct": "50", "compact-instructions": "keep task ids" });
    const { ctx, calls } = makeCtx({ percent: 62 });
    await handlers.get("session_start")({}, ctx);
    assert.equal(calls.compact.length, 1);
    assert.equal(calls.compact[0].customInstructions, "keep task ids");
    assert.match(err.lines.join(""), /compacted at 62% of 272K \(limit 50%\)/);
  } finally { err.restore(); }
});

test("off when --compact-pct is not given", async () => {
  const { handlers } = instance();
  const { ctx, calls } = makeCtx({ percent: 99, hasUI: true });
  await handlers.get("session_start")({}, ctx);
  await handlers.get("agent_settled")({ aborted: false }, ctx);
  assert.equal(calls.compact.length, 0);
  assert.equal(calls.notices.length, 0);
});

test("compactPct in settings.json turns it on without the flag", async () => {
  const err = captureStderr();
  try {
    const { handlers } = instance({}, { compactPct: 45 });
    const { ctx, calls } = makeCtx({ percent: 46 });
    await handlers.get("session_start")({}, ctx);
    assert.equal(calls.compact.length, 1);
    assert.match(err.lines.join(""), /limit 45%/);
  } finally { err.restore(); }
});

test("the flag wins over the setting", async () => {
  const { handlers } = instance({ "compact-pct": "80" }, { compactPct: 45 });
  const { ctx, calls } = makeCtx({ percent: 60 });
  await handlers.get("session_start")({}, ctx);
  assert.equal(calls.compact.length, 0);
});

test("invalid setting names the setting in the error", async () => {
  const err = captureStderr();
  try {
    const { handlers } = instance({}, { compactPct: "lots" });
    const { ctx, calls } = makeCtx({ percent: 99 });
    await handlers.get("session_start")({}, ctx);
    assert.equal(calls.compact.length, 0);
    assert.match(err.lines.join(""), /invalid compactPct setting "lots"/);
  } finally { err.restore(); }
});

test("session_start does nothing below the limit or with unknown usage", async () => {
  const { handlers } = instance({ "compact-pct": "50" });
  for (const percent of [10, 50, null]) {
    const { ctx, calls } = makeCtx({ percent });
    await handlers.get("session_start")({}, ctx);
    assert.equal(calls.compact.length, 0, String(percent));
  }
});

test("compaction errors and throws are reported, not raised", async () => {
  const err = captureStderr();
  try {
    for (const finish of ["error", "throw", "small"]) {
      const { handlers } = instance({ "compact-pct": "50" });
      const { ctx } = makeCtx({ percent: 90, finish });
      await handlers.get("session_start")({}, ctx);
    }
    const out = err.lines.join("");
    assert.match(out, /failed: provider down/);
    assert.match(out, /skipped at 90% of 272K: nothing older than keepRecentTokens yet/);
    assert.match(out, /failed: busy/);
  } finally { err.restore(); }
});

test("invalid --compact-pct disables with one error and no compaction", async () => {
  const err = captureStderr();
  try {
    const { handlers } = instance({ "compact-pct": "200" });
    const { ctx, calls } = makeCtx({ percent: 99 });
    await handlers.get("session_start")({}, ctx);
    assert.equal(calls.compact.length, 0);
    assert.match(err.lines.join(""), /invalid --compact-pct "200"/);
  } finally { err.restore(); }
});

test("no second compaction while one is in flight", async () => {
  const { handlers } = instance({ "compact-pct": "50" });
  const { ctx, calls } = makeCtx({ percent: 90, hasUI: true, finish: "never" });
  handlers.get("agent_settled")({ aborted: false }, ctx);
  handlers.get("agent_settled")({ aborted: false }, ctx);
  assert.equal(calls.compact.length, 1);
});

test("agent_settled: UI only, skips aborted runs, reports via notify", async () => {
  const { handlers } = instance({ "compact-pct": "50" });
  const noUi = makeCtx({ percent: 90, hasUI: false });
  await handlers.get("agent_settled")({ aborted: false }, noUi.ctx);
  assert.equal(noUi.calls.compact.length, 0);

  const aborted = makeCtx({ percent: 90, hasUI: true });
  await handlers.get("agent_settled")({ aborted: true }, aborted.ctx);
  assert.equal(aborted.calls.compact.length, 0);

  const ui = makeCtx({ percent: 90, hasUI: true });
  await handlers.get("agent_settled")({ aborted: false }, ui.ctx);
  await new Promise((r) => setImmediate(r));
  assert.equal(ui.calls.compact.length, 1);
  assert.deepEqual(ui.calls.notices[0], ["compacted at 90% of 272K (limit 50%)", "info"]);
});
