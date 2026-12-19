import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const home = mkdtempSync(join(tmpdir(), 'pi-permission-yolo-'));
const configDir = join(home, '.pi', 'agent', 'extensions', 'pi-permission');
const configPath = join(configDir, 'config.json');
const cwd = join(home, 'project');
mkdirSync(configDir, { recursive: true });
mkdirSync(cwd);
const config = options => writeFileSync(configPath, JSON.stringify({ logDecisions: false, ...options }));
config();
const priorHome = process.env.HOME;
process.env.HOME = home;
const { default: permission } = await import('./index.ts');
if (priorHome === undefined) delete process.env.HOME;
else process.env.HOME = priorHome;
after(() => rmSync(home, { recursive: true, force: true }));

const parentSession = 'permission-test-parent';
const otherSession = 'permission-test-other';
const makeSession = id => {
  const handlers = {};
  const commands = {};
  const ctx = { hasUI: true, sessionManager: { getSessionId: () => id }, ui: { notify() {}, setStatus() {} } };
  permission({ on: (name, handler) => { handlers[name] = handler; }, registerCommand: (name, spec) => { commands[name] = spec.handler; } });
  handlers.session_start({ reason: 'startup' }, ctx);
  return {
    yolo: value => commands.yolo(value, ctx),
    reload: () => commands.permissions('reload', ctx),
    shutdown: () => handlers.session_shutdown({ reason: 'quit' }, ctx),
  };
};

const workerScript = `
  const [moduleUrl, cwd, mode] = process.argv.slice(1);
  if (mode === 'runner') process.env.PI_SUBAGENT_RUNNER_PID = String(process.pid);
  const { default: permission } = await import(moduleUrl);
  const handlers = {};
  permission({ on: (name, handler) => { handlers[name] = handler; }, registerCommand() {} });
  const ctx = { cwd, hasUI: false, sessionManager: { getSessionId: () => 'permission-test-worker' } };
  handlers.session_start({ reason: 'startup' }, ctx);
  const write = path => handlers.tool_call({ toolName: 'write', input: { path } }, ctx);
  const bash = command => handlers.user_bash({ command }, ctx);
  console.log(JSON.stringify({
    write: (await write('result.txt'))?.reason ?? null,
    denied: (await write('.env'))?.reason ?? null,
    bash: (await bash('not-allowlisted argument'))?.result.output ?? null,
    deletion: (await bash('rm "$TARGET"'))?.result.output ?? null,
  }));
`;

function runWorker(snapshot, sessionId = parentSession, mode = 'runner') {
  const env = { ...snapshot, HOME: home, PI_SUBAGENT_CHILD: '1', PI_SUBAGENT_RUNNER_PID: String(process.pid), PI_SUBAGENT_PARENT_SESSION: sessionId };
  const result = spawnSync(process.execPath, [
    '--experimental-strip-types', '--input-type=module', '-e', workerScript,
    new URL('./index.ts', import.meta.url).href, cwd, mode,
  ], { env, encoding: 'utf8', timeout: 5000 });
  assert.equal(result.status, 0, result.error?.message ?? result.stderr);
  return JSON.parse(result.stdout);
}

test('detached runner retains the on/off override captured at spawn without a workspace list', async () => {
  const parent = makeSession(parentSession);
  try {
    await parent.yolo('on');
    const onAtLaunch = { ...process.env };
    await parent.yolo('off');
    const offAtLaunch = { ...process.env };

    const enabled = runWorker(onAtLaunch);
    assert.equal(enabled.write, null);
    assert.equal(enabled.bash, null);
    assert.match(enabled.denied, /deny pattern/);
    assert.equal(enabled.deletion, null, 'YOLO skips ambiguous deletion confirmation');
    assert.match(runWorker(offAtLaunch).deletion, /no UI/);
    assert.match(runWorker(offAtLaunch).write, /no UI/);

    config({ yoloMode: true });
    assert.match(runWorker(offAtLaunch).write, /no UI/, 'explicit off overrides the config default');
    await parent.reload();
    assert.equal(runWorker(process.env).write, null, 'reload restores the config default for new launches');
  } finally {
    parent.shutdown();
    config();
  }
});

test('launch overrides are isolated to the owning session and actual runner PID', async () => {
  const parent = makeSession(parentSession);
  const other = makeSession(otherSession);
  try {
    await parent.yolo('on');
    const launchEnv = { ...process.env };
    assert.match(runWorker(launchEnv, otherSession).write, /no UI/);
    assert.match(runWorker(launchEnv, parentSession, 'descendant').write, /no UI/);

    await other.yolo('off');
    assert.equal(runWorker(process.env).write, null);
    other.shutdown();
    assert.equal(runWorker(process.env).write, null, 'shutting down another session leaves this one alone');
    await parent.reload();
    assert.match(runWorker(process.env).write, /no UI/);
    await parent.yolo('on');
  } finally {
    other.shutdown();
    parent.shutdown();
  }
  assert.match(runWorker(process.env).write, /no UI/, 'a closed parent leaves no live override');
});
