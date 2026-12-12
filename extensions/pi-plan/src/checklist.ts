import { matchesKey, truncateToWidth, wrapTextWithAnsi, type Component, type TUI } from "@earendil-works/pi-tui";
import type { ExtensionContext } from "@earendil-works/pi-coding-agent";
import type { PlanMode, PlanStep } from "./types.js";

type Theme = ExtensionContext["ui"]["theme"];

function stepLine(step: PlanStep, theme: Theme): string {
  const text = `${step.step}. ${step.text}`;
  return step.completed
    ? theme.fg("success", "☑ ") + theme.fg("muted", theme.strikethrough(text))
    : theme.fg("muted", "☐ ") + text;
}

export function checklistPreview(tui: TUI, theme: Theme, steps: PlanStep[]): Component {
  return {
    render(width) {
      if (width <= 0) return [];
      const maxRows = Math.max(1, Math.min(5, Math.floor(tui.terminal.rows / 5)));
      const pending = steps.filter(step => !step.completed);
      const hasHidden = steps.length > maxRows;
      const visible = (hasHidden ? pending : steps).slice(0, hasHidden ? maxRows - 1 : maxRows);
      const lines = visible.map(step => stepLine(step, theme));
      if (hasHidden) lines.push(theme.fg("dim", `+${steps.length - visible.length} more · /plan:status`));
      return lines.map(line => truncateToWidth(line, width));
    },
    invalidate() {},
  };
}

export function checklistView(tui: TUI, theme: Theme, mode: PlanMode, steps: PlanStep[], close: () => void): Component {
  // A render-time viewport works in both Pi's regular and fullscreen modes.
  let offset = 0;
  let rows = 1;
  let content: string[] = [];
  let cachedWidth = -1;
  const clamp = (next: number) => Math.max(0, Math.min(next, content.length - rows));
  return {
    render(width) {
      if (width <= 0) return [];
      if (width !== cachedWidth) {
        content = steps.flatMap(step => wrapTextWithAnsi(stepLine(step, theme), width));
        cachedWidth = width;
      }
      const maxRows = Math.max(1, Math.min(20, Math.floor(tui.terminal.rows / 2)));
      if (maxRows < 3) {
        rows = maxRows;
        offset = clamp(offset);
        return content.slice(offset, offset + rows);
      }
      rows = maxRows - 2;
      offset = clamp(offset);
      return [
        truncateToWidth(theme.fg("accent", `Plan (${mode})`), width),
        ...content.slice(offset, offset + rows),
        truncateToWidth(theme.fg("dim", `${offset + 1}–${Math.min(offset + rows, content.length)}/${content.length} · ↑/↓ scroll · PgUp/PgDn · Esc close`), width),
      ];
    },
    handleInput(data) {
      if (matchesKey(data, "escape") || matchesKey(data, "enter")) return close();
      let next = offset;
      if (matchesKey(data, "up")) next--;
      else if (matchesKey(data, "down")) next++;
      else if (matchesKey(data, "pageUp")) next -= rows;
      else if (matchesKey(data, "pageDown")) next += rows;
      else if (matchesKey(data, "home")) next = 0;
      else if (matchesKey(data, "end")) next = content.length;
      next = clamp(next);
      if (next === offset) return;
      offset = next;
      tui.requestRender();
    },
    invalidate() { cachedWidth = -1; },
  };
}
