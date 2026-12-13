import assert from "node:assert/strict";
import test from "node:test";
import newkeepExtension, {
  clearPendingSelection,
  isSameModel,
  selectionFrom,
  stashPendingSelection,
  takePendingSelection,
} from "./index.ts";

const KEPT = { provider: "openrouter", id: "some/model-1" };
const DEFAULT = { provider: "anthropic", id: "default-model" };
const CWD = "/tmp/pi-newkeep-test";

// One fake extension instance. `calls` records what this instance's pi did.
function instance({ setModelResult = true, thinkingLevel = "off" } = {}) {
  const commands = new Map();
  const handlers = new Map();
  const calls = { setModel: [], setThinkingLevel: [] };
  const pi = {
    registerCommand(name, command) { commands.set(name, command); },
    on(event, handler) { handlers.set(event, handler); },
    getThinkingLevel: () => thinkingLevel,
    async setModel(model) { calls.setModel.push(model); return setModelResult; },
    setThinkingLevel(level) { calls.setThinkingLevel.push(level); },
  };
  newkeepExtension(pi);
  return { commands, handlers, calls };
}

function sessionCtx({ model = DEFAULT, thinkingLevel = "off", findResult, notices = [], newSession } = {}) {
  return {
    model,
    thinkingLevel,
    cwd: CWD,
    hasUI: true,
    ui: { notify(...args) { notices.push(args); } },
    modelRegistry: {
      find(provider, modelId) {
        if (findResult !== undefined) return findResult;
        return provider === KEPT.provider && modelId === KEPT.id ? KEPT : undefined;
      },
    },
    ...(newSession ? { newSession } : {}),
  };
}

test.beforeEach(() => clearPendingSelection());
test.afterEach(() => clearPendingSelection());

test("/newkeep restores the kept model and thinking level in the new session", async () => {
  const before = instance({ thinkingLevel: "high" });
  const after = instance();
  const notices = [];

  // Simulate Pi: creating the replacement session runs the fresh instance's
  // session_start before ctx.newSession() resolves.
  const newSession = async () => {
    await after.handlers.get("session_start")({ reason: "new" }, sessionCtx({ notices }));
    return { cancelled: false };
  };
  const oldCtx = sessionCtx({ model: KEPT, thinkingLevel: "high", newSession });
  await before.commands.get("newkeep").handler("", oldCtx);

  assert.deepEqual(after.calls.setModel, [KEPT]);
  assert.deepEqual(after.calls.setThinkingLevel, ["high"]);
  assert.deepEqual(notices, [["New session — kept model openrouter/some/model-1.", "info"]]);
  assert.equal(takePendingSelection(), undefined);
});

test("cancelled new session drops the stash so a later /new does not restore", async () => {
  const before = instance();
  const after = instance();
  const notices = [];
  const oldCtx = sessionCtx({
    model: KEPT,
    thinkingLevel: "high",
    newSession: async () => ({ cancelled: true }),
  });
  await before.commands.get("newkeep").handler("", oldCtx);

  // A later unrelated plain /new must not suddenly switch models.
  await after.handlers.get("session_start")({ reason: "new" }, sessionCtx({ notices }));
  assert.deepEqual(after.calls.setModel, []);
  assert.deepEqual(notices, []);
});

test("pending selection is ignored for non-new session starts", async () => {
  const after = instance();
  for (const reason of ["startup", "reload", "resume", "fork"]) {
    stashPendingSelection({ provider: KEPT.provider, modelId: KEPT.id, thinkingLevel: "high", cwd: CWD });
    await after.handlers.get("session_start")({ reason }, sessionCtx({}));
    assert.equal(takePendingSelection(), undefined, `${reason} consumed the stash`);
  }
  assert.deepEqual(after.calls.setModel, []);
  assert.deepEqual(after.calls.setThinkingLevel, []);
});

test("pending selection from another working directory is ignored", async () => {
  const after = instance();
  stashPendingSelection({ provider: KEPT.provider, modelId: KEPT.id, cwd: "/somewhere/else" });
  await after.handlers.get("session_start")({ reason: "new" }, sessionCtx({}));
  assert.deepEqual(after.calls.setModel, []);
});

test("no restore when the new session already has the kept model, but thinking level still restored", async () => {
  const after = instance();
  stashPendingSelection({ provider: KEPT.provider, modelId: KEPT.id, thinkingLevel: "low", cwd: CWD });
  const notices = [];
  await after.handlers.get("session_start")(
    { reason: "new" },
    sessionCtx({ model: KEPT, thinkingLevel: "off", notices }),
  );
  assert.deepEqual(after.calls.setModel, []);
  assert.deepEqual(after.calls.setThinkingLevel, ["low"]);
  assert.equal(notices.length, 1);
});

test("missing model reports an error and keeps the default", async () => {
  const after = instance();
  stashPendingSelection({ provider: KEPT.provider, modelId: KEPT.id, thinkingLevel: "high", cwd: CWD });
  const notices = [];
  await after.handlers.get("session_start")(
    { reason: "new" },
    sessionCtx({ notices, findResult: null }),
  );
  assert.deepEqual(after.calls.setModel, []);
  assert.deepEqual(after.calls.setThinkingLevel, []);
  assert.match(notices[0][0], /no longer available/);
  assert.equal(notices[0][1], "error");
});

test("setModel failure (no API key) reports an error and does not change thinking level", async () => {
  const after = instance({ setModelResult: false });
  stashPendingSelection({ provider: KEPT.provider, modelId: KEPT.id, thinkingLevel: "high", cwd: CWD });
  const notices = [];
  await after.handlers.get("session_start")({ reason: "new" }, sessionCtx({ notices }));
  assert.deepEqual(after.calls.setThinkingLevel, []);
  assert.match(notices[0][0], /could not restore model/);
  assert.equal(notices[0][1], "error");
});

test("/newkeep with no current model still starts a new session and stashes nothing", async () => {
  const before = instance();
  let newSessionCalls = 0;
  const ctx = sessionCtx({
    model: undefined,
    newSession: async () => { newSessionCalls += 1; return { cancelled: false }; },
  });
  await before.commands.get("newkeep").handler("", ctx);
  assert.equal(newSessionCalls, 1);
  assert.equal(takePendingSelection(), undefined);
});

test("/newkeep failure to create a session notifies and leaves no stash", async () => {
  const before = instance();
  const notices = [];
  const ctx = sessionCtx({
    model: KEPT,
    notices,
    newSession: async () => { throw new Error("boom"); },
  });
  await before.commands.get("newkeep").handler("", ctx);
  assert.match(notices[0][0], /failed to start a new session: boom/);
  assert.equal(takePendingSelection(), undefined);
});

test("stash/take round-trips once and validates shape", () => {
  assert.equal(takePendingSelection(), undefined);
  stashPendingSelection({ provider: "p", modelId: "m", cwd: CWD });
  assert.deepEqual(takePendingSelection(), { provider: "p", modelId: "m", cwd: CWD });
  assert.equal(takePendingSelection(), undefined);
});

test("selectionFrom and isSameModel", () => {
  assert.equal(selectionFrom(undefined, "high", "low", CWD), undefined);
  assert.deepEqual(selectionFrom(KEPT, undefined, "low", CWD), {
    provider: KEPT.provider, modelId: KEPT.id, thinkingLevel: "low", cwd: CWD,
  });
  assert.deepEqual(selectionFrom(KEPT, "high", "low", CWD).thinkingLevel, "high");
  assert.equal(isSameModel(KEPT, { provider: KEPT.provider, modelId: KEPT.id }), true);
  assert.equal(isSameModel(DEFAULT, { provider: KEPT.provider, modelId: KEPT.id }), false);
  assert.equal(isSameModel(undefined, { provider: KEPT.provider, modelId: KEPT.id }), false);
});
