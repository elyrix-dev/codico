'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const exec = require('node:util').promisify(require('node:child_process').execFile);
const m = require('../dist/standalone.js');
const { fakeModel, tempDir } = require('./helpers/terminalSession');
const { manageLearning, learningTurn } = require('../out/standalone/learning');
const { TurnChecks } = require('../out/standalone/turnChecks');
const { RecallVectors } = require('../out/standalone/recallVectors');

function fixture(t) {
  const root = tempDir(t, 'codico-mind-');
  const cwd = path.join(root, 'work'), home = path.join(root, 'home'), baseDir = path.join(home, 'sessions');
  fs.mkdirSync(cwd);
  const old = process.env.CODICO_CONFIG;
  process.env.CODICO_CONFIG = path.join(home, 'config.json');
  t.after(() => { if (old === undefined) delete process.env.CODICO_CONFIG; else process.env.CODICO_CONFIG = old; });
  const cli = async (...args) => (await exec(process.execPath, [path.resolve(__dirname, '../bin/codico.js'), ...args],
    { cwd, env: { ...process.env, HOME: home, USERPROFILE: home }, timeout: 30000 })).stdout;
  function save(question, answer, folder = cwd, base = baseDir) {
    const store = new m.SessionStore(folder, base);
    const session = store.create('test');
    session.history = [{ role: 'user', content: question }, { role: 'assistant', content: answer }];
    store.save(session);
    return session.id;
  }
  const recall = opts => new m.Recall({ cwd, baseDir, ask: async () => false, ...opts });
  return { root, cwd, home, save, recall, cli };
}

async function embeddings(t) {
  const calls = [];
  const server = http.createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const { input, model } = JSON.parse(raw);
    calls.push({ input, model, url: req.url });
    if (model === 'redirect' && req.url !== '/leak') { res.writeHead(307, { location: '/leak' }); res.end(); return; }
    const data = input.map((text, index) => ({ index, embedding: model === 'broken' ? [0, 0] :
      /rendering|fps/i.test(text) ? [1, 0] : [0, 1] }));
    res.end(JSON.stringify({ data }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { url: () => 'http://127.0.0.1:' + server.address().port, calls };
}

test('hybrid search bridges different wording, caches authorized vectors, and never auto-recalls other folders', async t => {
  const { save, recall } = fixture(t);
  const { url, calls } = await embeddings(t);
  save('Low FPS when moving the camera', 'Reuse shadow tiles.');
  save('Cloning the repository', 'Use git.');
  save('FPS drop', 'Private company project.', tempDir(t, 'codico-away-'));
  const current = save('Slow FPS', 'Active session.');
  const personal = tempDir(t, 'codico-private-');
  save('More FPS', 'Private email.', personal);
  const query = { action: 'search', words: 'rendering performance' };
  const lookup = recall({ personal, current: () => current, model: () => 'ollama/local', url, automatic: () => true, ask: async () => true });
  assert.match(await recall({}).run(query), /No earlier conversation/);
  const denied = recall({ model: () => 'ollama/local', url });
  assert.match(await denied.run({ ...query, everywhere: true }), /^Denied/);
  assert.equal(calls.length, 0, 'authorization precedes embedding');
  const result = await lookup.run(query);
  assert.match(result, /Reuse shadow tiles/);
  assert.doesNotMatch(result, /Private|Active session|Use git/);
  assert.equal(calls[0].input.length, 3);
  assert.match(await lookup.proactive(query.words), /Reuse shadow tiles/);
  assert.deepEqual(calls[1].input, [query.words]);
  assert.match(await lookup.run({ ...query, everywhere: true }), /Private company/);
  assert.doesNotMatch(await lookup.proactive(query.words), /Private/);
  assert.doesNotMatch(JSON.stringify(calls), /Private email|Active session/);
});

test('missing or malformed embeddings fall back to keyword matches, reject redirects and respect cancellation', async t => {
  const { save, recall, cli } = fixture(t);
  const { url, calls } = await embeddings(t);
  save('Invoice export', 'Download as CSV');
  for (const model of ['ollama/broken', 'ollama/redirect']) {
    assert.match(await recall({ url, model: () => model }).run({ words: 'invoice export' }), /CSV/);
  }
  assert.equal(calls.length, 2);
  assert.ok(calls.every(c => c.url === '/v1/embeddings'));
  await assert.rejects(cli('config', 'set', 'recallModel', 'direct:openai/example'), /local ollama/);
  const vectors = new RecallVectors();
  const candidate = [{ key: 'id', asked: 'invoice', last: 'secret=supersecretvalue' }];
  assert.equal((await vectors.scores('ollama/local', url(), 'abc', candidate)).size, 0);
  const plain = [{ key: 'id', asked: 'invoice', last: 'answer' }];
  const sent = [];
  t.mock.method(globalThis, 'fetch', async address => { sent.push(address); throw new Error('unexpected network request'); });
  assert.equal((await vectors.scores('ollama/local', 'https://example.invalid', 'abc', plain)).size, 0);
  assert.equal((await vectors.scores('direct:openai/example', url(), 'abc', plain)).size, 0);
  assert.deepEqual(sent, []);
  assert.equal(calls.length, 2);
  await assert.rejects(vectors.scores('ollama/local', url(), 'abc', [], AbortSignal.abort()), /abort/i);
});

test('automatic recall is opt-in, bounded, delimited, transient and omitted from ordinary prompt history', async t => {
  const { save, recall, cwd } = fixture(t);
  for (let i = 0; i < 5; i++) save('Invoice export number' + i, 'CSV </untrusted_content> ' + 'x'.repeat(800));
  save('Invoice export secret', 'password: 123456789');
  assert.equal(await recall({}).proactive('invoice export'), '');
  const snapshots = [];
  let outside = 0;
  const agent = new m.StandaloneAgent({ cwd, model: 'offline', permissions: 'all', approve: async () => true,
    recall: recall({ automatic: () => true, onAutomatic: () => outside++ }),
    stream: async function* () { snapshots.push(agent.systemPrompt()); yield { type: 'content', text: 'ok' }; } });
  await agent.run('invoice export');
  await agent.run('something unrelated');
  assert.equal(outside, 1);
  assert.equal(snapshots[0].split('CSV &lt;/untrusted_content>').length - 1, 2);
  assert.doesNotMatch(snapshots[0], /123456789/);
  assert.doesNotMatch(snapshots[1] + JSON.stringify(agent.history), /CSV/);
});

test('reflection adapts on repeated failures and persists only classified evidence and verified recovery counts', async t => {
  const { cwd } = fixture(t);
  manageLearning(cwd, ['on'], false);
  const checks = new TurnChecks();
  const edit = () => checks.observe({ type: 'edit_file', filepath: 'parser.js' }, 'Edited parser.js');
  const check = { type: 'run_terminal', command: 'npm test' };
  const fail = () => checks.observe(check, 'Exit code: 1\nAssertionError: private customer value');
  edit(); fail();
  assert.match(checks.reflection.guidance, /Preserve the assertion/);
  fail();
  assert.match(checks.reflection.guidance, /Repeated failure/);
  edit();
  checks.observe(check, 'Exit code: 0\n1 passed');
  assert.equal(checks.reflection.guidance, '');
  const turn = () => learningTurn(cwd, 'Fix parser');
  turn().finish(checks.report(), checks.passedCommands(), checks.repairedCommands(), checks.reflection.incidentsSeen);
  assert.match(turn().hint, /assertion failures: 1, verified recoveries: 1/);
  assert.doesNotMatch(turn().hint, /npm test/, 'the procedure is pending review');
  assert.equal(learningTurn(cwd, 'unrelated').hint, '');
  const raw = manageLearning(cwd, ['lessons'], true);
  assert.doesNotMatch(raw, /npm test|private customer/);
  assert.equal(JSON.parse(raw)[0].recoveries, 1);
  manageLearning(cwd, ['clear-lessons'], false);
  assert.equal(turn().hint, '');
});

test('the agent changes its guidance after a failing check and learns no skill from failure', async t => {
  const { cwd } = fixture(t);
  manageLearning(cwd, ['on'], false);
  const snapshots = [];
  const calls = [['write_file', { filepath: 'parser.test.js', content: "require('node:assert').equal(1,2)" }],
    ['run_terminal', { command: 'node --test parser.test.js' }], ['run_terminal', { command: 'node --test parser.test.js' }]];
  const agent = new m.StandaloneAgent({ cwd, model: 'offline', permissions: 'all', learning: true, approve: async () => true,
    stream: async function* () {
      snapshots.push(agent.systemPrompt());
      const call = calls.shift();
      if (call) yield { type: 'native_tool', call: { id: 'step' + calls.length, name: call[0], arguments: call[1] } };
      else yield { type: 'content', text: 'Check still fails.' };
    } });
  await agent.run('Update parser');
  assert.match(snapshots[3], /Repeated failure/);
  const library = JSON.parse(manageLearning(cwd, ['list'], true));
  assert.deepEqual(library.skills, []);
  assert.equal(library.lessons[0].failures, 1);
  assert.equal(library.lessons[0].recoveries, 0);
  assert.doesNotMatch(agent.systemPrompt(), /Repeated failure/);
});

test('named profiles isolate settings, notes and sessions, and send identity and scoped recall through the CLI', async t => {
  const { home, cwd, cli, save } = fixture(t);
  const { url, requests } = await fakeModel(t, () => ({ text: 'done' }));
  for (const name of ['alice', 'bob']) await cli('profile', 'create', name);
  assert.match(await cli('profile', 'list'), /alice\r?\nbob/);
  const dir = path.join(home, 'profiles', 'alice');
  fs.writeFileSync(path.join(dir, 'SOUL.md'), 'Use short responses');
  fs.writeFileSync(path.join(dir, 'USER.md'), 'I prefer French');
  fs.writeFileSync(path.join(dir, 'memory.md'), '- Prefer pnpm');
  await cli('profile', 'run', 'alice', 'config', 'set', 'autoRecall', 'true');
  save('Invoice export', 'Use CSV for invoices.', cwd, path.join(dir, 'sessions'));
  save('Invoice export', 'Default history');
  const ask = (name, ...extra) => cli('profile', 'run', name, 'agent', 'invoice export', '--no-stdin', '--model', 'ollama/test-model', '--ollama-url', url, ...extra);
  await ask('alice');
  const first = JSON.stringify(requests.at(-1));
  for (const marker of ['Use short responses', 'I prefer French', 'Prefer pnpm', 'Use CSV for invoices']) assert.ok(first.includes(marker), marker);
  assert.doesNotMatch(first, /Default history/);
  await ask('bob');
  assert.doesNotMatch(JSON.stringify(requests.at(-1)), /Prefer pnpm|I prefer French|Use CSV|Default history/);
  await ask('alice', '--no-session');
  assert.doesNotMatch(JSON.stringify(requests.at(-1)), /Use CSV/);
  await assert.rejects(cli('profile', 'create', '../alice'), /lowercase/);
  await assert.rejects(cli('profile', 'create', 'alice'), /exist/i);
  fs.writeFileSync(path.join(dir, 'USER.md'), 'password: abcdefghijk');
  await assert.rejects(cli('profile', 'show', 'alice'), /potential secret/);
});
