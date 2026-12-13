import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, beforeEach, test } from 'node:test';

const home = mkdtempSync(join(tmpdir(), 'pi-permission-subagent-'));
const cwd = join(home, 'worker tree');
const sibling = join(home, 'other tree');
const configDir = join(home, '.pi', 'agent', 'extensions', 'pi-permission');
const configPath = join(configDir, 'config.json');
mkdirSync(cwd);
mkdirSync(sibling);
mkdirSync(configDir, { recursive: true });
const priorHome = process.env.HOME;
process.env.HOME = home;
const { default: permission } = await import('./index.ts');
after(() => {
  if (priorHome === undefined) delete process.env.HOME;
  else process.env.HOME = priorHome;
  rmSync(home, { recursive: true, force: true });
});

const markers = {
  PI_SUBAGENT_CHILD: '1',
  PI_SUBAGENT_RUNNER_PID: String(process.pid),
  PI_SUBAGENT_PARENT_SESSION: 'parent-session',
};
const priorMarkers = Object.fromEntries(Object.keys(markers).map(key => [key, process.env[key]]));
afterEach(() => {
  for (const [key, value] of Object.entries(priorMarkers)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const handlers = {};
let command;
permission({ on: (name, handler) => { handlers[name] = handler; }, registerCommand: (name, spec) => {
  if (name === 'permissions') command = spec.handler;
} });
const reload = async (config = {}) => {
  writeFileSync(configPath, JSON.stringify({ subagentWriteWorkspaces: ['~/worker tree'], ...config }));
  await command('reload', { hasUI: true, ui: { notify() {} } });
};
const call = (toolName, input, ctx = {}) => handlers.tool_call({ toolName, input }, { cwd, hasUI: false, ...ctx });
const write = (path, ctx) => call('write', { path, content: 'example' }, ctx);

beforeEach(async () => {
  Object.assign(process.env, markers);
  await reload();
});

test('opt-in detached runner can write and edit only in its exact workspace', async () => {
  assert.equal(await write('new/file.txt'), undefined);
  writeFileSync(join(cwd, 'file.txt'), 'existing');
  assert.equal(await call('edit', { path: join(cwd, 'file.txt') }), undefined);
  assert.match((await write('file.txt', { cwd: sibling })).reason, /no UI/);
  assert.match((await write('file.txt', { cwd: join(cwd, 'new') })).reason, /no UI/);
  assert.match((await call('append', { path: 'file.txt' })).reason, /no UI/);
  assert.match((await call('bash', { command: 'touch file.txt' })).reason, /no UI/);
  assert.match(readFileSync(join(configDir, 'decisions.log'), 'utf8'), /subagent workspace write/);
  await reload({ subagentWriteWorkspaces: [] });
  assert.match((await write('file.txt')).reason, /no UI/);
});

test('interactive sessions still ask, and inherited or missing runner markers do not count', async () => {
  let prompts = 0;
  const ctx = { hasUI: true, ui: { select: async () => { prompts++; return 'Deny once'; } } };
  assert.match((await write('file.txt', ctx)).reason, /Denied by user/);
  assert.equal(prompts, 1);
  process.env.PI_SUBAGENT_RUNNER_PID = String(process.pid + 1);
  assert.match((await write('file.txt')).reason, /no UI/);
  process.env.PI_SUBAGENT_RUNNER_PID = markers.PI_SUBAGENT_RUNNER_PID;
  delete process.env.PI_SUBAGENT_PARENT_SESSION;
  assert.match((await write('file.txt')).reason, /no UI/);
  for (const key of Object.keys(markers)) delete process.env[key];
  assert.match((await write('file.txt')).reason, /no UI/);
});

test('hard and saved denials win over the workspace grant', async () => {
  writeFileSync(join(cwd, '.env'), 'test');
  assert.match((await write('.env')).reason, /deny pattern/);
  if (existsSync(join(cwd, '.ENV'))) assert.equal((await write('.ENV')).block, true);
  assert.match((await write('../other tree/file.txt')).reason, /outside the working directory/);
  assert.match((await call('bash', { command: 'rm "$TARGET"' })).reason, /no UI/);
  await reload({ tools: { edit: 'deny' } });
  assert.match((await call('edit', { path: 'file.txt' })).reason, /Blocked by policy/);
  const ctx = { hasUI: true, ui: { select: async () => 'Deny this session' } };
  assert.match((await write('file.txt', ctx)).reason, /Denied by user/);
  try {
    assert.match((await write('file.txt')).reason, /saved decision/);
  } finally {
    await command('reset', { hasUI: true, ui: { notify() {} } });
  }
});

test('links, ambiguous inputs and missing paths do not receive scoped approval', async () => {
  const external = join(sibling, 'existing.txt');
  writeFileSync(external, 'outside');
  symlinkSync(sibling, join(cwd, 'directory-link'));
  symlinkSync(join(sibling, 'missing.txt'), join(cwd, 'dangling-link'));
  linkSync(external, join(cwd, 'hard-link'));
  for (const path of ['directory-link/file.txt', 'dangling-link', 'hard-link', '@file.txt', ' file.txt', '.']) {
    assert.match((await write(path)).reason, /no UI/, path);
  }
  assert.match((await call('write', {})).reason, /no UI/);
  assert.match((await call('write', { path: 'file.txt', files: ['another.txt'] })).reason, /no UI/);
});

test('removing the config revokes the cached workspace grant', async () => {
  assert.equal(await write('file.txt'), undefined);
  rmSync(configPath);
  assert.match((await write('file.txt')).reason, /no UI/);
});
