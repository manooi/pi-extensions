/**
 * pi-compact-pct — compact when context passes a % of the model's window.
 *
 * Pi's built-in trigger is `window - reserveTokens` (fixed 16384), so a 1M
 * model compacts at ~98%. This adds an earlier, provider-independent trigger.
 * Limit: --compact-pct flag, else "compactPct" in settings.json, else off.
 * Pi's built-in compaction stays on as the safety net.
 *
 * Hooks:
 * - session_start: awaited before the prompt runs. This is the one that works
 *   for `pi -p --session-id ...` (one process per prompt; it exits right after
 *   answering, which would cut off a compaction started at the end of a run).
 * - agent_settled: interactive only (process stays alive), compacts between runs.
 */
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

export const MIN_PCT = 1;
export const MAX_PCT = 95;

/** Parse --compact-pct. null = not set (extension off), undefined = invalid. */
export function parsePct(value: unknown): number | null | undefined {
  if (value === undefined || value === null || value === "") return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < MIN_PCT || n > MAX_PCT) return undefined;
  return n;
}

/** Where the limit comes from: the flag wins over settings.json. */
export function pctSource(pi: { getFlag: (name: string) => unknown; getSettings?: () => unknown }): { raw: unknown; source: string } {
  const flag = pi.getFlag("compact-pct");
  if (flag !== undefined && flag !== "") return { raw: flag, source: "--compact-pct" };
  const settings = pi.getSettings?.() as Record<string, unknown> | undefined;
  return { raw: settings?.compactPct, source: "compactPct setting" };
}

type Usage = { tokens: number | null; contextWindow: number; percent: number | null } | undefined;

export function shouldCompact(usage: Usage, pct: number): boolean {
  return usage?.percent != null && usage.percent > pct;
}

function fmtTokens(n: number): string {
  return n >= 1_000_000 ? `${+(n / 1_000_000).toFixed(1)}M` : `${Math.round(n / 1000)}K`;
}

type Ctx = {
  hasUI: boolean;
  ui: { notify: (message: string, level: "info" | "error") => void };
  getContextUsage: () => Usage;
  compact: (options: {
    customInstructions?: string;
    onComplete?: (result: unknown) => void;
    onError?: (error: Error) => void;
  }) => void;
};

function report(ctx: Ctx, message: string, level: "info" | "error"): void {
  if (ctx.hasUI) ctx.ui.notify(message, level);
  else process.stderr.write(`[compact-pct] ${message}\n`);
}

export default function compactPctExtension(pi: ExtensionAPI): void {
  pi.registerFlag("compact-pct", {
    description: `Compact when context exceeds this % of the model's window (${MIN_PCT}-${MAX_PCT}); overrides "compactPct" in settings.json`,
    type: "string",
  });
  pi.registerFlag("compact-instructions", {
    description: "Extra instructions for the compaction summary",
    type: "string",
  });

  let inFlight = false;

  // Resolves when the compaction ends (success, failure or skip). Never rejects.
  function maybeCompact(ctx: Ctx): Promise<void> {
    if (inFlight) return Promise.resolve();
    const { raw, source } = pctSource(pi);
    const pct = parsePct(raw);
    if (pct === null) return Promise.resolve();
    if (pct === undefined) {
      report(ctx, `invalid ${source} "${raw}" (want ${MIN_PCT}-${MAX_PCT}); disabled`, "error");
      return Promise.resolve();
    }
    const usage = ctx.getContextUsage();
    if (!shouldCompact(usage, pct)) return Promise.resolve();

    const at = `${Math.round(usage!.percent!)}% of ${fmtTokens(usage!.contextWindow)}`;
    const instructions = pi.getFlag("compact-instructions");
    inFlight = true;
    return new Promise((resolve) => {
      const done = () => { inFlight = false; resolve(); };
      try {
        ctx.compact({
          customInstructions: typeof instructions === "string" && instructions ? instructions : undefined,
          onComplete: () => { report(ctx, `compacted at ${at} (limit ${pct}%)`, "info"); done(); },
          onError: (error) => {
            // Pi keeps the last keepRecentTokens verbatim; below that there is nothing older to summarize.
            if (/nothing to compact/i.test(error.message)) report(ctx, `skipped at ${at}: nothing older than keepRecentTokens yet`, "info");
            else report(ctx, `compaction at ${at} failed: ${error.message}`, "error");
            done();
          },
        });
      } catch (error) {
        report(ctx, `compaction at ${at} failed: ${error instanceof Error ? error.message : String(error)}`, "error");
        done();
      }
    });
  }

  pi.on("session_start", async (_event, ctx) => {
    await maybeCompact(ctx as unknown as Ctx);
  });

  pi.on("agent_settled", async (event, ctx) => {
    if (!ctx.hasUI || event.aborted) return;
    // Not awaited: settled handlers are notification-only; the process stays up.
    void maybeCompact(ctx as unknown as Ctx);
  });
}
