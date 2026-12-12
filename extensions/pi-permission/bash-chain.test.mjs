import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';

const home = mkdtempSync(join(tmpdir(), 'pi-permission-chain-'));
const configDir = join(home, '.pi', 'agent', 'extensions', 'pi-permission');
const cwd = join(home, 'project with spaces');
mkdirSync(cwd);
mkdirSync(configDir, { recursive: true });
writeFileSync(join(configDir, 'config.json'), JSON.stringify({ logDecisions: false, bash: { 'blocked *': 'deny' } }));
const previousHome = process.env.HOME;
process.env.HOME = home;
const { default: permission } = await import('./index.ts');
if (previousHome === undefined) delete process.env.HOME;
else process.env.HOME = previousHome;
after(() => rmSync(home, { recursive: true, force: true }));

const handlers = {};
permission({ on: (name, handler) => { handlers[name] = handler; }, registerCommand() {} });
const model = (command, ctx = {}) => handlers.tool_call({ toolName: 'bash', input: { command } }, { cwd, hasUI: false, ...ctx });
const user = (command, ctx = {}) => handlers.user_bash({ command }, { cwd, hasUI: false, ...ctx });
const choice = select => ({ hasUI: true, ui: { select } });

test('allowlisted chains run without a prompt in both Bash entry points', async () => {
  for (const command of ['pwd && ls', 'pwd;git status', `cd "${cwd}" && git status;ls`, 'cd .; pwd', 'echo "a\\\"; b && c"; pwd']) {
    assert.equal(await model(command), undefined, command);
    assert.equal(await user(command), undefined, command);
  }
  assert.match((await model('cd / && pwd')).reason, /no UI/);
});

test('chain approval is reusable only for that exact command and working directory', async () => {
  const chain = 'unknown first && unknown second';
  let prompts = 0;
  assert.equal(await model(chain, choice(async title => {
    assert.ok(title.includes(chain));
    prompts++;
    return 'Allow this session';
  })), undefined);
  assert.equal(prompts, 1);
  assert.equal(await user(chain), undefined);
  assert.match((await model('unknown first && unknown third')).reason, /no UI/);
  assert.match((await model('unknown first')).reason, /no UI/);
  assert.match((await model(chain, { cwd: home })).reason, /no UI/);
});

test('hard denies and saved unit denials still block a chain', async () => {
  assert.match((await model('pwd && blocked command')).reason, /Blocked by policy/);
  assert.match((await user('cat ./.env;pwd')).result.output, /deny pattern/);
  assert.match((await model('echo safe; rm -rf /')).reason, /protected directory/);
  assert.match((await model('pwd && rm -rf /etc/sample')).reason, /protected directory/);
  assert.match((await model('unknown denied', choice(async () => 'Deny this session'))).reason, /Denied by user/);
  assert.equal(await model('unknown harmless', choice(async () => 'Allow this session')), undefined);
  assert.match((await model('unknown harmless; unknown denied')).reason, /saved decision/);
});

test('a chain with an ambiguous deletion still requires one-time confirmation', async () => {
  const result = await model('pwd; rm "$TARGET"', choice(async (_title, options) => {
    assert.deepEqual(options, ['Allow once', 'Deny once']);
    return 'Deny once';
  }));
  assert.match(result.reason, /Denied by user/);
});
