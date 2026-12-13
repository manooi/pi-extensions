/** /newkeep — start a new session keeping the currently selected model. */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export type ThinkingLevel =
  | "off"
  | "minimal"
  | "low"
  | "medium"
  | "high"
  | "xhigh"
  | "max";

export interface ModelSelection {
  provider: string;
  modelId: string;
  thinkingLevel?: ThinkingLevel;
  cwd: string;
}

type ModelLike = { provider: string; id: string };

// A new session recreates every extension instance, and the old instance's
// `pi`/ctx are stale by the time the new session exists, so the selection to
// restore cannot be handed over through `withSession` (which also exposes no
// setModel). It is stashed in same-process state instead: this survives the
// instance swap and a possible module reload, is consumed exactly once by the
// new instance's `session_start`, and never touches disk or other processes.
const PENDING_KEY = Symbol.for("wit.pi-newkeep.pending-selection");
const pendingStore = globalThis as unknown as Record<symbol, unknown>;

export function stashPendingSelection(selection: ModelSelection): void {
  pendingStore[PENDING_KEY] = selection;
}

export function clearPendingSelection(): void {
  delete pendingStore[PENDING_KEY];
}

function isModelSelection(value: unknown): value is ModelSelection {
  if (!value || typeof value !== "object") return false;
  const v = value as Record<string, unknown>;
  return (
    typeof v.provider === "string" &&
    v.provider !== "" &&
    typeof v.modelId === "string" &&
    v.modelId !== "" &&
    typeof v.cwd === "string"
  );
}

/** Consume the stashed selection, if any. Always clears it, valid or not. */
export function takePendingSelection(): ModelSelection | undefined {
  const pending = pendingStore[PENDING_KEY];
  clearPendingSelection();
  return isModelSelection(pending) ? pending : undefined;
}

export function isSameModel(
  model: ModelLike | undefined,
  selection: Pick<ModelSelection, "provider" | "modelId">,
): boolean {
  return (
    model?.provider === selection.provider && model?.id === selection.modelId
  );
}

export function selectionFrom(
  model: ModelLike | undefined,
  thinkingLevel: ThinkingLevel | undefined,
  defaultThinkingLevel: ThinkingLevel | undefined,
  cwd: string,
): ModelSelection | undefined {
  if (!model) return undefined;
  return {
    provider: model.provider,
    modelId: model.id,
    thinkingLevel: thinkingLevel ?? defaultThinkingLevel,
    cwd,
  };
}

type NotifyContext = {
  hasUI: boolean;
  ui: { notify: (message: string, level: "info" | "error") => void };
};

function notify(ctx: NotifyContext, message: string, level: "info" | "error"): void {
  if (ctx.hasUI) ctx.ui.notify(message, level);
}

export default function newkeepExtension(pi: ExtensionAPI): void {
  pi.on("session_start", async (event, ctx) => {
    const pending = takePendingSelection();
    if (!pending) return;
    // Only the new session created for /newkeep may consume this, in the
    // working directory it was captured from. Anything else is stale.
    if (event.reason !== "new" || pending.cwd !== ctx.cwd) return;

    const label = `${pending.provider}/${pending.modelId}`;
    if (!isSameModel(ctx.model, pending)) {
      const model = ctx.modelRegistry.find(pending.provider, pending.modelId);
      if (!model) {
        notify(ctx, `/newkeep: model ${label} is no longer available; kept the default model.`, "error");
        return;
      }
      const restored = await pi.setModel(model);
      if (!restored) {
        notify(ctx, `/newkeep: could not restore model ${label} (no API key configured); kept the default model.`, "error");
        return;
      }
    }
    if (pending.thinkingLevel && pending.thinkingLevel !== ctx.thinkingLevel) {
      pi.setThinkingLevel(pending.thinkingLevel);
    }
    notify(ctx, `New session — kept model ${label}.`, "info");
  });

  pi.registerCommand("newkeep", {
    description: "Start a new session keeping the currently selected model and thinking level",
    handler: async (_args, ctx) => {
      const selection = selectionFrom(ctx.model, ctx.thinkingLevel, pi.getThinkingLevel(), ctx.cwd);
      if (selection) stashPendingSelection(selection);
      try {
        await ctx.newSession();
      } catch (error) {
        notify(ctx, `/newkeep: failed to start a new session: ${error instanceof Error ? error.message : String(error)}`, "error");
      } finally {
        // On success the new instance has already consumed the stash during
        // its session_start; on cancel/failure this drops the orphan so a
        // later unrelated /new never picks it up.
        clearPendingSelection();
      }
    },
  });
}