/**
 * pi-permission — a smarter permission gate for Pi.
 *
 * A self-contained policy enforcer: allow / ask / deny over tools, bash
 * commands, file paths, and the working-directory boundary, with
 * session-scoped and persistent user approvals, symlink-aware path checks,
 * and fail-closed behaviour when there is no UI to prompt.
 *
 * Config lives next to this file in config.json. Reload it live with
 *   /permissions reload
 * and inspect state with
 *   /permissions status
 */

import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { checkDeletion } from "./deletion-guard.ts";

type Policy = "allow" | "ask" | "deny";
type Direction = "read" | "write" | "unknown";

interface Config {
  version: number;
  defaultPolicy: Policy;
  nonInteractive: Policy;
  subagentWriteWorkspaces: string[];
  logDecisions: boolean;
  yoloMode: boolean;
  tools: Record<string, Policy>;
  bash: Record<string, Policy>;
  pathDeny: string[];
  pathAllow: string[];
  externalDirectory: Policy;
  externalDirectoryRead: Policy;
  dangerousCommands: string[];
}

interface Decision {
  policy: Policy;
  source: string;
  detail: string;
  key: string;
  requireConfirmation?: boolean;
}

const DIR = path.join(os.homedir(), ".pi", "agent", "extensions", "pi-permission");
const CONFIG_PATH = path.join(DIR, "config.json");
const DECISIONS_PATH = path.join(DIR, "decisions.json");
const LOG_PATH = path.join(DIR, "decisions.log");

const RANK: Record<Policy, number> = { allow: 1, ask: 2, deny: 3 };

const OPTIONS = [
  "Allow once",
  "Allow this session",
  "Always allow",
  "Deny once",
  "Deny this session",
  "Always deny",
];

const READ_TOOLS = new Set(["read", "glob", "grep", "find", "ls", "rg", "list", "search"]);
const WRITE_TOOLS = new Set(["write", "edit", "append", "patch", "rm", "mv", "cp", "mkdir", "touch", "create"]);
const PATH_KEYS = ["path", "file", "filePath", "filepath", "directory", "dir", "target", "dest", "destination"];

const DEFAULT_CONFIG: Config = {
  version: 1,
  defaultPolicy: "allow",
  nonInteractive: "deny",
  subagentWriteWorkspaces: [],
  logDecisions: true,
  yoloMode: false,
  tools: { bash: "allow", write: "ask", edit: "ask", append: "ask" },
  bash: {
    "*": "ask",
    pwd: "allow",
    date: "allow",
    ls: "allow",
    "ls *": "allow",
    "echo *": "allow",
    "which *": "allow",
    "command -v *": "allow",
    "cat *": "allow",
    "grep *": "allow",
    "head *": "allow",
    "tail *": "allow",
    "wc *": "allow",
    "git status*": "allow",
    "git diff*": "allow",
    "git log*": "allow",
    "git show*": "allow",
    "git remote -v": "allow",
    "git branch": "allow",
    "git branch -a": "allow",
    "git branch -r": "allow",
    "git branch --list*": "allow",
    "git rev-parse*": "allow",
    "sudo *": "ask",
    "rm -rf *": "ask",
    "rm -fr *": "ask",
    "rm --recursive *": "ask",
    "git push *--force*": "ask",
    "git reset --hard*": "ask",
  },
  pathDeny: [
    "**/.env",
    "**/.env.*",
    "!**/.env.example",
    "~/.ssh/**",
    "~/.gnupg/**",
    "~/.aws/**",
    "~/.config/gcloud/**",
    "**/.envrc",
    "~/.netrc",
    "~/.npmrc",
    "~/.docker/config.json",
    "~/.kube/config",
    "**/*.pem",
    "~/.pi/agent/settings.json",
    "~/.pi/agent/trust.json",
  ],
  pathAllow: [],
  externalDirectory: "ask",
  externalDirectoryRead: "allow",
  dangerousCommands: [
    "\\brm\\b",
    "\\bsudo\\b",
    "\\b(chmod|chown)\\b",
    "\\bmkfs\\b",
    "\\bdd\\b",
    "\\bshred\\b",
    "\\btruncate\\b",
    ">\\s*/etc/",
    ">>\\s*/etc/",
    "git\\s+push\\s+[^\\n]*--force",
    "git\\s+reset\\s+--hard",
    "git\\s+clean\\s+-[^\\n]*f",
    "\\bcurl\\b[^\\n]*\\|\\s*(ba)?sh\\b",
    "\\bwget\\b[^\\n]*\\|\\s*(ba)?sh\\b",
  ],
};

// ---------------------------------------------------------------------------
// State
// ---------------------------------------------------------------------------

let cfg: Config | undefined;
let cfgMtime = 0;
let dangerousRes: RegExp[] | undefined;

const sessionApprovals = new Map<string, Policy>();
const persistentApprovals = new Map<string, Policy>();
const recentDecisions: { time: string; key: string; policy: string; note: string }[] = [];

// ---------------------------------------------------------------------------
// Config loading (JSONC-ish)
// ---------------------------------------------------------------------------

function stripJsonc(text: string): string {
  let out = "";
  let i = 0;
  let quote: string | null = null;
  while (i < text.length) {
    const c = text[i];
    if (quote) {
      out += c;
      if (c === "\\") {
        out += text[i + 1] ?? "";
        i += 2;
        continue;
      }
      if (c === quote) quote = null;
      i++;
      continue;
    }
    if (c === '"' || c === "'") {
      quote = c;
      out += c;
      i++;
      continue;
    }
    if (c === "/" && text[i + 1] === "/") {
      while (i < text.length && text[i] !== "\n") i++;
      continue;
    }
    if (c === "/" && text[i + 1] === "*") {
      i += 2;
      while (i < text.length && !(text[i] === "*" && text[i + 1] === "/")) i++;
      i += 2;
      continue;
    }
    out += c;
    i++;
  }
  return out.replace(/,\s*([}\]])/g, "$1");
}

function asPolicy(v: unknown, fallback: Policy): Policy {
  return v === "allow" || v === "ask" || v === "deny" ? (v as Policy) : fallback;
}

function mergeConfig(user: any): Config {
  const base = structuredClone(DEFAULT_CONFIG);
  if (!user || typeof user !== "object") return base;
  if (typeof user.defaultPolicy === "string") base.defaultPolicy = asPolicy(user.defaultPolicy, base.defaultPolicy);
  if (typeof user.nonInteractive === "string") base.nonInteractive = asPolicy(user.nonInteractive, base.nonInteractive);
  if (Array.isArray(user.subagentWriteWorkspaces)) {
    base.subagentWriteWorkspaces = user.subagentWriteWorkspaces.filter((v: unknown) => typeof v === "string");
  }
  if (typeof user.logDecisions === "boolean") base.logDecisions = user.logDecisions;
  if (typeof user.yoloMode === "boolean") base.yoloMode = user.yoloMode;
  if (typeof user.externalDirectory === "string") base.externalDirectory = asPolicy(user.externalDirectory, base.externalDirectory);
  if (typeof user.externalDirectoryRead === "string") base.externalDirectoryRead = asPolicy(user.externalDirectoryRead, base.externalDirectoryRead);
  if (user.tools && typeof user.tools === "object") Object.assign(base.tools, mapPolicies(user.tools));
  if (user.bash && typeof user.bash === "object") Object.assign(base.bash, mapPolicies(user.bash));
  if (Array.isArray(user.pathDeny)) base.pathDeny = user.pathDeny.filter((x) => typeof x === "string");
  if (Array.isArray(user.pathAllow)) base.pathAllow = user.pathAllow.filter((x) => typeof x === "string");
  if (Array.isArray(user.dangerousCommands)) base.dangerousCommands = user.dangerousCommands.filter((x) => typeof x === "string");
  return base;
}

function mapPolicies(obj: Record<string, unknown>): Record<string, Policy> {
  const out: Record<string, Policy> = {};
  for (const [k, v] of Object.entries(obj)) out[k] = asPolicy(v, "ask");
  return out;
}

function loadConfig(): Config {
  try {
    const raw = fs.readFileSync(CONFIG_PATH, "utf8");
    const parsed = JSON.parse(stripJsonc(raw));
    return mergeConfig(parsed);
  } catch {
    return structuredClone(DEFAULT_CONFIG);
  }
}

function ensureConfig(): Config {
  try {
    const st = fs.statSync(CONFIG_PATH);
    if (!cfg || st.mtimeMs !== cfgMtime) {
      cfg = loadConfig();
      cfgMtime = st.mtimeMs;
      dangerousRes = cfg.dangerousCommands.map((r) => new RegExp(r, "i"));
    }
  } catch {
    if (!cfg) {
      cfg = structuredClone(DEFAULT_CONFIG);
      dangerousRes = cfg.dangerousCommands.map((r) => new RegExp(r, "i"));
    }
    // Don't retain a headless write grant if its config disappears.
    cfg.subagentWriteWorkspaces = [];
    cfgMtime = -1;
  }
  return cfg;
}

function loadDecisions(): void {
  try {
    const raw = fs.readFileSync(DECISIONS_PATH, "utf8");
    const data = JSON.parse(stripJsonc(raw));
    if (data && typeof data === "object") {
      for (const [k, v] of Object.entries(data)) {
        if (v === "allow" || v === "deny") persistentApprovals.set(k, v);
      }
    }
  } catch {
    /* no saved decisions yet */
  }
}

function saveDecisions(): void {
  try {
    const obj: Record<string, Policy> = {};
    for (const [k, v] of persistentApprovals) obj[k] = v;
    fs.mkdirSync(DIR, { recursive: true });
    fs.writeFileSync(DECISIONS_PATH, JSON.stringify(obj, null, 2) + "\n");
  } catch {
    /* best effort */
  }
}

function logDecision(key: string, policy: string, note: string): void {
  const entry = { time: new Date().toISOString(), key, policy, note };
  recentDecisions.push(entry);
  if (recentDecisions.length > 50) recentDecisions.shift();
  if (cfg?.logDecisions !== false) {
    try {
      fs.appendFileSync(LOG_PATH, JSON.stringify(entry) + "\n");
    } catch {
      /* best effort */
    }
  }
}

// ---------------------------------------------------------------------------
// Matching helpers
// ---------------------------------------------------------------------------

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function pathGlobToRegex(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    // A trailing "/**" also matches the directory itself (e.g. "~/.ssh").
    if (c === "/" && glob.slice(i + 1) === "**") {
      re += "(?:/.*)?";
      break;
    }
    if (c === "*") {
      if (glob[i + 1] === "*") {
        if (glob[i + 2] === "/") {
          re += "(?:.*/)?";
          i += 2;
        } else {
          re += ".*";
          i += 1;
        }
      } else {
        re += "[^/]*";
      }
    } else if (c === "?") {
      re += "[^/]";
    } else {
      re += escapeRegExp(c);
    }
  }
  return new RegExp("^" + re + "$");
}

function commandGlobToRegex(glob: string): RegExp {
  let re = "";
  for (let i = 0; i < glob.length; i++) {
    const c = glob[i];
    if (c === "*") re += ".*";
    else if (c === "?") re += ".";
    else re += escapeRegExp(c);
  }
  return new RegExp("^" + re + "$");
}

const pathGlobCache: Map<string, RegExp> = new Map();
function getPathGlob(glob: string): RegExp {
  const expanded = glob.replace(/^~(?=$|\/)/, os.homedir());
  const cached = pathGlobCache.get(expanded);
  if (cached) return cached;
  const re = pathGlobToRegex(expanded);
  pathGlobCache.set(expanded, re);
  return re;
}

// ---------------------------------------------------------------------------
// Path helpers
// ---------------------------------------------------------------------------

function normalizePath(p: string, cwd: string): string {
  let v = p.trim();
  v = v.replace(/^~(?=$|\/)/, os.homedir());
  if (!path.isAbsolute(v)) v = path.resolve(cwd, v);
  return path.normalize(v);
}

function canonicalize(p: string): string {
  let current = p;
  const suffix: string[] = [];
  while (!fs.existsSync(current)) {
    const parent = path.dirname(current);
    if (parent === current) break;
    suffix.unshift(path.basename(current));
    current = parent;
  }
  try {
    current = fs.realpathSync(current);
  } catch {
    /* keep as-is */
  }
  return suffix.length ? path.join(current, ...suffix) : current;
}

function isWithin(child: string, parent: string): boolean {
  const rel = path.relative(parent, child);
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel));
}

function detachedSubagentParent(): string | undefined {
  // A subprocess started inside a worker inherits its markers, but not its PID.
  if (process.env.PI_SUBAGENT_CHILD !== "1" || process.env.PI_SUBAGENT_RUNNER_PID !== String(process.pid)) return;
  return process.env.PI_SUBAGENT_PARENT_SESSION || undefined;
}

function subagentWriteTarget(cwd: string, raw: string): string | undefined {
  if (!detachedSubagentParent()) return;

  const root = path.resolve(cwd);
  if (root === path.parse(root).root || !cfg!.subagentWriteWorkspaces.some(entry => {
    const expanded = entry.replace(/^~(?=\/)/, os.homedir());
    return path.isAbsolute(expanded) && path.resolve(expanded) === root;
  })) return;

  // Only approve plain paths whose interpretation agrees with the built-in tools.
  if (!raw || raw !== raw.trim() || /^(?:@|~|file:\/\/)|[\x00-\x1f\u00a0\u2000-\u200a\u202f\u205f\u3000]/i.test(raw)) return;
  if (process.platform === "win32" && /^\/(?:mnt\/|cygdrive\/)?[a-z](?:\/|$)/i.test(raw)) return;
  const target = path.resolve(root, raw);
  const relative = path.relative(root, target);
  if (!relative || !isWithin(target, root)) return;
  const parts = relative.split(path.sep);
  if (process.platform === "win32" && parts.some(part => /:|[. ]$/.test(part))) return;

  try {
    const workspace = fs.lstatSync(root);
    if (!workspace.isDirectory()) return; // Includes symlinked workspace roots.
    let current = fs.realpathSync.native(root);
    for (const [index, part] of parts.entries()) {
      current = path.join(current, part);
      const stat = fs.lstatSync(current, { throwIfNoEntry: false });
      if (!stat) break; // New file or parent directory, below checked ancestors.
      if (stat.dev !== workspace.dev) return;
      if (index < parts.length - 1 ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1) return;
      // Don't grant aliases (e.g. .ENV for an existing .env on macOS).
      if (fs.realpathSync.native(current) !== current) return;
    }
    return target;
  } catch {
    return; // Ambiguous or inaccessible paths still need ordinary approval.
  }
}

// ---------------------------------------------------------------------------
// Bash parsing
// ---------------------------------------------------------------------------

function splitBashUnits(command: string): string[] {
  const units: string[] = [];
  let cur = "";
  let inS = false;
  let inD = false;
  const push = () => {
    const t = cur.trim();
    if (t) units.push(t);
    cur = "";
  };
  for (let i = 0; i < command.length; i++) {
    const c = command[i];
    if (inS) {
      cur += c;
      if (c === "'") inS = false;
      continue;
    }
    if (inD) {
      cur += c;
      if (c === "\\" && /["\\$`\n]/.test(command[i + 1] ?? "")) cur += command[++i];
      else if (c === '"') inD = false;
      continue;
    }
    if (c === "'") {
      inS = true;
      cur += c;
      continue;
    }
    if (c === '"') {
      inD = true;
      cur += c;
      continue;
    }
    if (c === "\\") {
      cur += c;
      if (i + 1 < command.length) {
        cur += command[i + 1];
        i++;
      }
      continue;
    }
    const two = command.slice(i, i + 2);
    if (two === "&&" || two === "||") {
      push();
      i++;
      continue;
    }
    if (c === ";" || c === "|" || c === "\n") {
      push();
      continue;
    }
    cur += c;
  }
  push();
  return units;
}

function isDangerous(command: string, res: RegExp[]): boolean {
  return res.some((re) => {
    re.lastIndex = 0;
    return re.test(command);
  });
}

function extractBashPaths(command: string): string[] {
  const tokens = command.match(/[^\s"']+|"[^"]*"|'[^']*'/g) ?? [];
  const out: string[] = [];
  for (let t of tokens) {
    t = t.replace(/^['"]|['"]$/g, "");
    if (t.startsWith("-")) continue;
    if (t.startsWith("/") || t.startsWith("~") || t.startsWith("./") || t.startsWith("../") || t.includes("/")) {
      out.push(t);
    }
  }
  return out;
}

// Words that extractBashPaths skips (no "/", e.g. ".env" or ">.env"). Only
// checked against pathDeny so ordinary words never trigger external prompts.
function extractBareBashWords(command: string): string[] {
  const tokens = command.match(/[^\s"']+|"[^"]*"|'[^']*'/g) ?? [];
  const out: string[] = [];
  for (let t of tokens) {
    t = t.replace(/^['"]|['"]$/g, "").replace(/^[0-9]*[<>]+&?/, "");
    if (!t || t.startsWith("-") || t.startsWith("/") || t.startsWith("~") || t.includes("/")) continue;
    out.push(t);
  }
  return out;
}

function hasWriteIndicator(command: string): boolean {
  return /(^|\s)(>>?|[0-9]>>?)\s*[^\s]/.test(command) || /\b(cp|mv|rm|touch|mkdir|install|ln|chmod|chown|dd|tee|truncate|sed\s+-i|perl\s+-[a-z]*i)\b/.test(command);
}

// ---------------------------------------------------------------------------
// Policy evaluation
// ---------------------------------------------------------------------------

function directionForTool(toolName: string): Direction {
  if (READ_TOOLS.has(toolName)) return "read";
  if (WRITE_TOOLS.has(toolName)) return "write";
  return "unknown";
}

function extractToolPaths(toolName: string, input: any): { value: string; direction: Direction }[] {
  const dir = directionForTool(toolName);
  const found: { value: string; direction: Direction }[] = [];
  const add = (v: unknown) => {
    if (typeof v === "string" && v.trim()) found.push({ value: v, direction: dir });
  };
  if (input && typeof input === "object") {
    for (const k of PATH_KEYS) add(input[k]);
    if (input.arguments && typeof input.arguments === "object") {
      for (const k of PATH_KEYS) add(input.arguments[k]);
    }
    for (const arr of [input.files, input.paths]) {
      if (Array.isArray(arr)) arr.forEach(add);
    }
  }
  return found;
}

function evaluatePath(raw: string, direction: Direction, cwd: string): Decision | undefined {
  const norm = normalizePath(raw, cwd);
  const canon = canonicalize(norm);
  const matches = (g: string) => {
    const re = getPathGlob(g);
    return re.test(norm) || re.test(canon) || re.test(raw);
  };
  // "!glob" entries exempt paths from the deny list (e.g. "!**/.env.example").
  const exempt = cfg!.pathDeny.some(g => g.startsWith("!") && matches(g.slice(1)));
  for (const g of exempt ? [] : cfg!.pathDeny) {
    if (g.startsWith("!")) continue;
    if (matches(g)) {
      return { policy: "deny", source: "path", detail: `${raw} matches deny pattern "${g}"`, key: `path:${canon}` };
    }
  }
  for (const g of cfg!.pathAllow) {
    const re = getPathGlob(g);
    if (re.test(norm) || re.test(canon) || re.test(raw)) {
      return { policy: "allow", source: "path", detail: `${raw} matches allow pattern "${g}"`, key: `path:${canon}` };
    }
  }
  if (direction === "unknown") return undefined;
  const outside = !isWithin(norm, cwd) && !isWithin(canon, cwd);
  if (outside) {
    const pol = direction === "write" ? cfg!.externalDirectory : cfg!.externalDirectoryRead;
    if (pol !== "allow") {
      return { policy: pol, source: "external", detail: `${raw} is outside the working directory`, key: `external:${canon}` };
    }
  }
  return undefined;
}

function isRedundantCd(unit: string, cwd: string): boolean {
  // Only accept a literal `.` or the exact working directory, not expansions,
  // options, redirects, or a directory change that could affect later checks.
  const match = /^cd[ \t]+(?:'([^']*)'|"([^"\\$`!]*)"|([\w./-]+))$/.exec(unit);
  if (!match) return false;
  const target = match[1] ?? match[2] ?? match[3];
  return target === "." || target === cwd;
}

function resolveBashRule(unit: string, cwd: string): Policy {
  let result: Policy | undefined;
  let matchedSpecificRule = false;
  for (const [pattern, policy] of Object.entries(cfg!.bash)) {
    if (commandGlobToRegex(pattern).test(unit)) {
      result = policy;
      if (pattern !== "*") matchedSpecificRule = true;
    }
  }
  if (!matchedSpecificRule && result === "ask" && isRedundantCd(unit, cwd)) return "allow";
  return result ?? cfg!.defaultPolicy;
}

function evaluateBash(command: string, cwd: string, units: string[]): Decision[] {
  const out: Decision[] = [];
  out.push(...checkDeletion(command, cwd, units, target => evaluatePath(target, "write", cwd)?.policy === "deny"));
  const wholeDangerous = isDangerous(command, dangerousRes!);
  const direction = hasWriteIndicator(command) || units.some(hasWriteIndicator) ? "write" : "read";
  for (const u of units) {
    const rule = resolveBashRule(u, cwd);
    const danger = wholeDangerous || isDangerous(u, dangerousRes!);
    let policy = rule;
    let source = "bash";
    let detail = `bash rule for "${u}"`;
    if (policy === "allow" && danger) {
      policy = "ask";
      source = "dangerous";
      detail = `"${u}" matched a dangerous pattern`;
    }
    out.push({ policy, source, detail, key: `bash:${u}` });
    // Check paths before separators can become part of a path token. Keep
    // write detection command-wide for constructs like write-producing pipes.
    for (const p of extractBashPaths(u)) {
      const d = evaluatePath(p, direction, cwd);
      if (d) out.push(d);
    }
    for (const w of extractBareBashWords(u)) {
      const d = evaluatePath(w, direction, cwd);
      if (d?.policy === "deny") out.push(d);
    }
  }
  return out;
}

// Tie-break equal-ranked decisions toward the most specific one, so an
// approval is scoped to the command/path rather than the whole tool:
// path/external > bash/dangerous > tool > default.
function sourceSpecificity(source: string): number {
  switch (source) {
    case "deletion":
      return 4;
    case "path":
    case "external":
      return 3;
    case "bash":
    case "dangerous":
      return 2;
    case "tool":
      return 1;
    default:
      return 0;
  }
}

function mostRestrictive(decisions: Decision[], fallback: Policy): Decision {
  let best: Decision = { policy: fallback, source: "default", detail: "default policy", key: "default" };
  for (const d of decisions) {
    if (
      RANK[d.policy] > RANK[best.policy] ||
      (RANK[d.policy] === RANK[best.policy] && sourceSpecificity(d.source) > sourceSpecificity(best.source))
    ) {
      best = d;
    }
  }
  if (best.policy === "ask" && decisions.some(d => d.requireConfirmation)) {
    const confirmation = decisions.find(d => d.requireConfirmation)!;
    best = { ...best, requireConfirmation: true, key: confirmation.key, detail: confirmation.detail };
  }
  return best;
}

// ---------------------------------------------------------------------------
// Authorisation
// ---------------------------------------------------------------------------

function lookupApproval(key: string): Policy | undefined {
  return sessionApprovals.get(key) ?? persistentApprovals.get(key);
}

function decideRequest(decisions: Decision[], compoundKey?: string): Decision {
  const winner = mostRestrictive(decisions, cfg!.defaultPolicy);
  if (winner.policy === "deny") return winner;

  // A saved denial on any unit or path still blocks the entire chain.
  const savedDeny = decisions.find(decision => lookupApproval(decision.key) === "deny");
  if (savedDeny) return { ...savedDeny, policy: "deny" };

  // A reusable approval for a compound request covers that exact command in
  // this directory, never just the first asking unit or the whole Bash tool.
  if (compoundKey) {
    if (lookupApproval(compoundKey) === "deny") return { ...winner, policy: "deny", key: compoundKey };
    if (!winner.requireConfirmation) return { ...winner, key: compoundKey };
  }
  return winner;
}

function bashChainKey(command: string, cwd: string, units: string[]): string | undefined {
  return units.length > 1 ? `bash-chain:${JSON.stringify([cwd, command])}` : undefined;
}

function yoloLaunchKey(sessionId: unknown): string | undefined {
  if (typeof sessionId !== "string" || !sessionId || sessionId.length > 128) return;
  return `PI_PERMISSION_SUBAGENT_YOLO_${Buffer.from(sessionId).toString("hex").toUpperCase()}`;
}

function inheritedYoloOverride(): boolean | undefined {
  const key = yoloLaunchKey(detachedSubagentParent());
  const value = key && process.env[key];
  if (value === "on") return true;
  if (value === "off") return false;
}

async function authorize(
  ctx: any,
  opts: { policy: Policy; key: string; detail: string; title: string; yolo: boolean; requireConfirmation?: boolean; scopedWrite?: () => string | undefined },
): Promise<{ allow: boolean; reason?: string }> {
  const saved = lookupApproval(opts.key);
  if (saved === "deny") return { allow: false, reason: "Denied by a saved decision" };
  if (saved === "allow" && !opts.requireConfirmation) {
    if (opts.policy === "deny") return { allow: false, reason: `Blocked by policy: ${opts.detail}` };
    return { allow: true };
  }
  if (opts.policy === "deny") return { allow: false, reason: `Blocked by policy: ${opts.detail}` };
  if (opts.policy === "allow") return { allow: true };

  // "ask": YOLO also skips one-time deletion confirmations; hard denies were handled above.
  if (opts.yolo) {
    logDecision(opts.key, "allow", opts.requireConfirmation ? "yolo (deletion confirmation skipped)" : "yolo");
    return { allow: true };
  }

  if (!ctx.hasUI) {
    const target = !opts.requireConfirmation && opts.scopedWrite?.();
    if (target) {
      logDecision(opts.key, "allow", `subagent workspace write: ${target}`);
      return { allow: true };
    }
    if (cfg!.nonInteractive === "allow" && !opts.requireConfirmation) return { allow: true };
    logDecision(opts.key, "deny", `no UI; ${opts.detail}`);
    return { allow: false, reason: `Blocked (no UI to confirm): ${opts.detail}` };
  }

  const choice = String((await ctx.ui.select(opts.title, opts.requireConfirmation ? ["Allow once", "Deny once"] : OPTIONS)) ?? "");
  if (choice === "Allow once" || choice === "Allow this session" || choice === "Always allow") {
    if (choice === "Allow this session") sessionApprovals.set(opts.key, "allow");
    else if (choice === "Always allow") {
      persistentApprovals.set(opts.key, "allow");
      saveDecisions();
    }
    logDecision(opts.key, "allow", choice);
    return { allow: true };
  }

  const isDeny = choice === "Deny once" || choice === "Deny this session" || choice === "Always deny";
  if (choice === "Deny this session") sessionApprovals.set(opts.key, "deny");
  else if (choice === "Always deny") {
    persistentApprovals.set(opts.key, "deny");
    saveDecisions();
  }
  logDecision(opts.key, "deny", choice || "cancelled");
  return { allow: false, reason: isDeny ? "Denied by user" : "Prompt cancelled" };
}

// ---------------------------------------------------------------------------
// Extension
// ---------------------------------------------------------------------------

export default function (pi: ExtensionAPI) {
  loadDecisions();
  ensureConfig();

  // pi-subagents snapshots the host environment when it spawns a runner and
  // identifies the launch owner separately. Key the override by that session.
  const inheritedYolo = inheritedYoloOverride();
  let yoloOverride: boolean | undefined;
  let publishedYoloKey: string | undefined;
  const isYolo = () => yoloOverride ?? inheritedYolo ?? cfg?.yoloMode ?? false;
  const clearYoloLaunchOverride = () => {
    if (publishedYoloKey) delete process.env[publishedYoloKey];
    publishedYoloKey = undefined;
  };
  const publishYoloLaunchOverride = (ctx: any) => {
    clearYoloLaunchOverride();
    const key = yoloLaunchKey(ctx.sessionManager?.getSessionId());
    if (!key || yoloOverride === undefined) return;
    process.env[key] = yoloOverride ? "on" : "off";
    publishedYoloKey = key;
  };
  pi.on("session_shutdown", clearYoloLaunchOverride);

  pi.on("tool_call", async (event: any, ctx: any) => {
    try {
      ensureConfig();
      const toolName = String(event.toolName ?? "");
      const input = event.input ?? {};
      const cwd: string = ctx.cwd ?? process.cwd();

      const decisions: Decision[] = [];
      decisions.push({
        policy: cfg!.tools[toolName] ?? cfg!.defaultPolicy,
        source: "tool",
        detail: `tool "${toolName}"`,
        key: `tool:${toolName}`,
      });
      const toolPaths = extractToolPaths(toolName, input);
      for (const p of toolPaths) {
        const d = evaluatePath(p.value, p.direction, cwd);
        if (d) decisions.push(d);
      }
      let compoundKey: string | undefined;
      if (toolName === "bash") {
        const command = String(input.command ?? input.cmd ?? "");
        const units = splitBashUnits(command);
        decisions.push(...evaluateBash(command, cwd, units));
        compoundKey = bashChainKey(command, cwd, units);
      }

      const winner = decideRequest(decisions, compoundKey);
      const title = buildTitle(toolName, winner, input);
      const scopedWrite = winner.source === "tool" && (toolName === "write" || toolName === "edit") &&
        toolPaths.length === 1 && typeof input.path === "string" && typeof ctx.cwd === "string"
        ? () => subagentWriteTarget(ctx.cwd, input.path)
        : undefined;
      const res = await authorize(ctx, {
        scopedWrite,
        yolo: isYolo(),
        policy: winner.policy,
        key: winner.key,
        detail: winner.detail,
        requireConfirmation: winner.requireConfirmation,
        title,
      });
      if (!res.allow) return { block: true, reason: res.reason ?? "Blocked by permission system" };
      return undefined;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { block: true, reason: `Permission gate error (fail closed): ${msg}` };
    }
  });

  pi.on("user_bash", async (event: any, ctx: any) => {
    try {
      ensureConfig();
      const command = String(event.command ?? "");
      const cwd: string = ctx.cwd ?? process.cwd();
      const units = splitBashUnits(command);
      const decisions = evaluateBash(command, cwd, units);
      decisions.unshift({
        policy: cfg!.tools.bash ?? cfg!.defaultPolicy,
        source: "tool",
        detail: `tool "bash"`,
        key: `tool:bash`,
      });
      const winner = decideRequest(decisions, bashChainKey(command, cwd, units));
      const res = await authorize(ctx, {
        yolo: isYolo(),
        policy: winner.policy,
        key: winner.key,
        detail: winner.detail,
        requireConfirmation: winner.requireConfirmation,
        title: `🔐 Permission required — bash\n  ${command}\n  ${winner.detail}`,
      });
      if (res.allow) return undefined;
      return {
        result: {
          output: res.reason ?? "Blocked by permission system",
          exitCode: 1,
          cancelled: false,
          truncated: false,
        },
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return {
        result: {
          output: `Permission gate error (fail closed): ${msg}`,
          exitCode: 1,
          cancelled: false,
          truncated: false,
        },
      };
    }
  });

  const handlePermissions = async (name: string, ctx: any) => {
      ensureConfig();
      const arg = (name ?? "").trim().toLowerCase();
      const say = (msg: string) => {
        if (ctx.hasUI) ctx.ui.notify(msg, "info");
        else console.log(msg);
      };
      const syncStatus = () => {
        try {
          if (ctx.hasUI) ctx.ui.setStatus("pi-permission", isYolo() ? "🔐 yolo" : "");
        } catch {
          /* ignore */
        }
      };
      if (!arg || arg === "status") {
        const lines = [
          "🔐 pi-permission",
          `config: ${CONFIG_PATH}`,
          `yolo mode: ${isYolo() ? "ON" : "off"}`,
          `tools: ${Object.keys(cfg!.tools).length} rules · bash: ${Object.keys(cfg!.bash).length} patterns · pathDeny: ${cfg!.pathDeny.length} · dangerous: ${cfg!.dangerousCommands.length}`,
          `subagent write workspaces: ${cfg!.subagentWriteWorkspaces.length}`,
          `session approvals: ${sessionApprovals.size} · persistent: ${persistentApprovals.size}`,
          "recent decisions:",
          ...recentDecisions.slice(-5).map((d) => `  ${d.policy.padEnd(5)} ${d.key}  ${d.note}`),
        ];
        say(lines.join("\n"));
      } else if (arg === "yolo" || arg.startsWith("yolo ")) {
        const sub = arg.slice(5).trim();
        if (sub === "on") yoloOverride = true;
        else if (sub === "off") yoloOverride = false;
        else if (sub === "") yoloOverride = !isYolo();
        else {
          say("Usage: /permissions yolo [on|off]");
          return;
        }
        publishYoloLaunchOverride(ctx);
        syncStatus();
        say(`🔐 YOLO mode ${isYolo() ? "ON — auto-approving 'ask' (hard denies still block)" : "off — prompting for 'ask'"}`);
      } else if (arg === "reload") {
        yoloOverride = undefined;
        clearYoloLaunchOverride();
        cfg = loadConfig();
        try {
          cfgMtime = fs.statSync(CONFIG_PATH).mtimeMs;
        } catch {
          cfgMtime = 0;
        }
        dangerousRes = cfg.dangerousCommands.map((r) => new RegExp(r, "i"));
        syncStatus();
        say(`🔐 Permission config reloaded (${Object.keys(cfg.tools).length} tools, ${Object.keys(cfg.bash).length} bash patterns)`);
      } else if (arg === "reset") {
        sessionApprovals.clear();
        persistentApprovals.clear();
        try {
          fs.rmSync(DECISIONS_PATH, { force: true });
        } catch {
          /* ignore */
        }
        say("🔐 Permission approvals reset (session + persistent)");
      } else {
        say("Usage: /permissions [status|reload|reset|yolo [on|off]]");
      }
  };

  pi.registerCommand("permissions", {
    description: "Permission system: status | reload | reset | yolo [on|off]",
    handler: handlePermissions,
  });

  pi.registerCommand("yolo", {
    description: "Toggle YOLO mode or set it with /yolo on|off (hard denies still block)",
    handler: async (args: string, ctx: any) => handlePermissions(`yolo ${args ?? ""}`, ctx),
  });

  pi.on("session_start", (_event: any, ctx: any) => {
    // A new binding (including a resumed session) starts without a local toggle.
    // Discard a stale launch key copied from an older process with this session ID.
    const key = yoloLaunchKey(ctx.sessionManager?.getSessionId());
    if (key && key !== publishedYoloKey) delete process.env[key];
    if (ctx.hasUI) {
      try {
        ctx.ui.setStatus("pi-permission", isYolo() ? "🔐 yolo" : "");
      } catch {
        /* ignore */
      }
      ctx.ui.notify(
        `🔐 pi-permission loaded (${Object.keys(cfg!.tools).length} tools, ${Object.keys(cfg!.bash).length} bash patterns, ${cfg!.pathDeny.length} path denials, yolo ${isYolo() ? "ON" : "off"})`,
        "info",
      );
    }
  });
}

function buildTitle(toolName: string, decision: Decision, input: any): string {
  const cmd = input?.command ?? input?.cmd;
  const preview = typeof cmd === "string" ? `\n  ${cmd}` : "";
  const detail = decision.source === "tool" ? decision.detail : `${decision.source}: ${decision.detail}`;
  return `🔐 Permission required — ${toolName}${preview}\n  ${detail}`;
}
