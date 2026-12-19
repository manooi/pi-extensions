import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

// Isolated HOME so the default config applies and ~ paths resolve here.
// Not os.tmpdir(): on macOS it lives under /var, which the deletion guard protects.
const home = fs.mkdtempSync('/tmp/pi-sensitive-test-');
const project = path.join(home, 'project');
fs.mkdirSync(path.join(home, '.ssh'), { recursive: true });
fs.mkdirSync(project);
fs.writeFileSync(path.join(project, '.env'), '');
const priorHome = process.env.HOME;
process.env.HOME = home;
const { default: extension } = await import('./index.ts');
after(() => {
  if (priorHome === undefined) delete process.env.HOME;
  else process.env.HOME = priorHome;
  fs.rmSync(home, { recursive: true, force: true });
});

const events = new Map();
const commands = new Map();
extension({ on: (name, fn) => events.set(name, fn), registerCommand: (name, spec) => commands.set(name, spec) });
const ctx = { cwd: project, hasUI: true, ui: { notify() {}, setStatus() {}, select: async () => 'Deny once' } };
await commands.get('yolo').handler('on', ctx);
const call = (toolName, input) => events.get('tool_call')({ toolName, input }, ctx);
const bash = command => call('bash', { command });

for (const [tool, p] of [['read', '.envrc'], ['read', '~/.netrc'], ['read', '~/.npmrc'], ['read', '~/.docker/config.json'], ['read', '~/.kube/config'], ['read', 'certs/server.pem'], ['read', '~/.ssh']]) {
  test(`denied in YOLO: ${tool} ${p}`, async () => assert.equal((await call(tool, { path: p }))?.block, true));
}
for (const command of ['cat .env', 'source .env', 'cat .env.local', 'echo x > .env', 'echo x >.env', 'cp .env /tmp/x', 'ls ~/.ssh', 'rm -rf ~/.ssh', 'cd ~/.ssh && cat id_rsa']) {
  test(`denied in YOLO: bash ${command}`, async () => assert.equal((await bash(command))?.block, true));
}
for (const command of ['cat README.md', 'echo env', 'git add .gitignore', 'ls ~', 'npm run build', 'cat .environment-notes', 'cat .env.example', 'cp .env.example sub.txt']) {
  test(`allowed in YOLO: bash ${command}`, async () => assert.equal(await bash(command), undefined));
}
test('.env.example exempt for file tools, other .env.* still denied', async () => {
  assert.equal(await call('read', { path: '.env.example' }), undefined);
  assert.equal(await call('edit', { path: 'sub/.env.example' }), undefined);
  assert.equal((await call('read', { path: '.env.production' }))?.block, true);
  assert.equal((await bash('cp .env.example .env'))?.block, true);
});
test('rm -rf ~ is a hard deny', async () => assert.equal((await bash('rm -rf ~'))?.block, true));
