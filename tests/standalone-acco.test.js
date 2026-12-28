'use strict';
// ACCO in the standalone CLI, made for ACCO 1.24: requests to OpenRouter and to providers of one's own key go through
// it, never Ollama's; the CLI names itself to an ACCO that knows the option (its version is read from /v1/health once)
// and asks an older one nothing it would refuse; tokens saved are counted; when ACCO does not answer, is slow, declines,
// is older or serves another project, the request still goes out and it is said once. Settings, /status and doctor.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const m = require('../dist/standalone.js');

const escapeRegex = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function tempDir(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

function isolatedHome(t) {
  const home = tempDir(t, 'codico-home-');
  const previous = process.env.CODICO_CONFIG;
  process.env.CODICO_CONFIG = path.join(home, '.codico', 'config.json');
  t.after(() => { if (previous === undefined) { delete process.env.CODICO_CONFIG; } else { process.env.CODICO_CONFIG = previous; } });
  return home;
}

/**
 * A stand-in for `acco sdk-serve`: /v1/health, and /v1/provider/optimize, which shortens long tool results and answers
 * as ACCO 1.24 does (schema, body, metadata, changed, token counts). `version` below 1.24 refuses the framework
 * option as an older ACCO's Python keyword arguments would; `health: false` is an ACCO without the endpoint.
 */
async function acco(t, { version = '1.24.0', root, health = true, decline = false, delayMs = 0 } = {}) {
  const state = { healthAsked: 0, requests: [] };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', async () => {
      const send = (status, value) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
      if (req.method === 'GET' && req.url === '/v1/health') {
        state.healthAsked++;
        if (!health) { send(404, { error: 'not_found' }); return; }
        send(200, { schema: 1, status: 'ok', version, root }); return;
      }
      if (req.method !== 'POST' || req.url !== '/v1/provider/optimize') { send(404, { error: 'not_found' }); return; }
      const payload = JSON.parse(raw);
      state.requests.push(payload);
      if (delayMs) { await new Promise(resolve => setTimeout(resolve, delayMs)); }
      if (payload.options && 'framework' in payload.options && !m.accoVersionAtLeast(version)) {
        send(400, { error: 'bad_request', message: "optimize_provider_request() got an unexpected keyword argument 'framework'" }); return;
      }
      const tokens = value => Math.ceil(JSON.stringify(value).length / 4);
      if (decline) { send(200, { schema: 1, body: payload.body, metadata: { changed: false }, changed: false, original_tokens: tokens(payload.body), output_tokens: tokens(payload.body) }); return; }
      const body = { ...payload.body, messages: payload.body.messages.map(message => message.role === 'tool' && message.content.length > 40 ? { ...message, content: `${message.content.slice(0, 20)} [acco]` } : message) };
      send(200, { schema: 1, body, metadata: { changed: true }, changed: true, original_tokens: tokens(payload.body), output_tokens: tokens(body) });
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  return { url: `http://127.0.0.1:${server.address().port}`, state };
}

const request = () => ({ model: 'openai/gpt-test', messages: [
  { role: 'user', content: 'what is in the log?' },
  { role: 'tool', tool_call_id: 'c1', content: 'line '.repeat(200) },
] });

test('the latest ACCO: its version read once, the CLI named as its framework, the smaller request used, tokens saved counted', async t => {
  const project = tempDir(t, 'codico-acco-');
  const { url, state } = await acco(t, { root: project });
  m.resetAccoProviderTelemetry();
  const said = [];
  const optimizer = m.accoOptimizer({ acco: true, accoUrl: url }, project, message => said.push(message));
  const original = request();
  const first = await optimizer.optimize('openai', original);
  assert.equal(first.messages[1].content, 'line line line line  [acco]');
  assert.equal(original.messages[1].content.length, 1000, 'the conversation itself is not changed');
  await optimizer.optimize('openai', request());
  assert.equal(state.healthAsked, 1, '/v1/health is asked once');
  // Another optimizer for the same ACCO (the extension makes one each turn) does not ask again
  await m.accoOptimizer({ acco: true, accoUrl: url }, project).optimize('openai', request());
  assert.equal(state.healthAsked, 1);
  state.requests.pop();
  assert.deepEqual(state.requests.map(sent => [sent.provider, sent.options]), [['openai', { framework: 'codico-cli' }], ['openai', { framework: 'codico-cli' }]]);
  assert.deepEqual(said, []);
  const done = m.getAccoProviderTelemetry();
  assert.deepEqual([done.attempts, done.changed, done.failOpen, done.version], [3, 3, 0, '1.24.0']);
  assert.ok(done.tokensSaved > 600 && done.tokensSaved < done.inputTokens, JSON.stringify(done));
  assert.match(m.accoSummary({ acco: true, accoUrl: url }), new RegExp(`^on · ${escapeRegex(url)} \\(ACCO 1\\.24\\.0\\) · 3 requests, 3 made smaller, [\\d,]+ tokens saved \\(\\d+%\\) · \\d+ ms each$`));
});

test('an older ACCO is not sent what it would refuse, and is told to update; another project\'s ACCO is said, once', async t => {
  const project = tempDir(t, 'codico-acco-old-');
  const other = tempDir(t, 'codico-acco-other-');
  const old = await acco(t, { version: '1.23.0', root: other });
  m.resetAccoProviderTelemetry();
  const said = [];
  const optimizer = m.accoOptimizer({ acco: true, accoUrl: old.url }, project, message => said.push(message));
  assert.match((await optimizer.optimize('anthropic', request())).messages[1].content, /\[acco\]$/);
  await optimizer.optimize('anthropic', request());
  assert.deepEqual(old.state.requests.map(sent => sent.options), [{}, {}]);
  assert.equal(said.length, 2);
  assert.match(said[0], /^ACCO 1\.23\.0 is older than 1\.24\.0, which Codico is made for: update it with python -m pip install --upgrade acco$/);
  assert.equal(said[1], `ACCO serves another project (${other}): what it keeps for recovery and its savings go there. Start it in this one with: acco sdk-serve .`);
  // Older still: no /v1/health at all, asked once, then never again
  const older = await acco(t, { health: false });
  const quiet = m.accoOptimizer({ acco: true, accoUrl: older.url }, project, message => said.push(message));
  await quiet.optimize('openai', request());
  await quiet.optimize('openai', request());
  assert.equal(older.state.healthAsked, 1);
  assert.deepEqual(older.state.requests.map(sent => sent.options), [{}, {}]);
  assert.equal(said.length, 2);
});

test('fail-open: ACCO not answering, too slow or declining, the request goes out as it was; not answering is said once', async t => {
  const project = tempDir(t, 'codico-acco-down-');
  const closed = http.createServer();
  await new Promise(resolve => closed.listen(0, '127.0.0.1', resolve));
  const port = closed.address().port;
  await new Promise(resolve => closed.close(resolve));
  m.resetAccoProviderTelemetry();
  const said = [];
  const down = m.accoOptimizer({ acco: true, accoUrl: `http://127.0.0.1:${port}` }, project, message => said.push(message));
  const original = request();
  assert.equal(await down.optimize('openai', original), original);
  assert.equal(await down.optimize('openai', original), original);
  assert.deepEqual(said, [`ACCO did not answer at http://127.0.0.1:${port}: requests go to the model as they are. Start it in the project with: acco sdk-serve .`]);
  assert.equal(m.getAccoProviderTelemetry().failOpen, 2);
  assert.match(m.accoSummary({ acco: true, accoUrl: `http://127.0.0.1:${port}` }), /2 requests, 0 made smaller, [\d,]+ characters saved \(0%\) · 2 sent as they were \(ACCO did not answer\)/);

  const slow = await acco(t, { root: project, delayMs: 1500 });
  const impatient = m.accoOptimizer({ acco: true, accoUrl: slow.url, accoTimeoutMs: 300 }, project);
  const started = Date.now();
  assert.equal(await impatient.optimize('openai', original), original);
  assert.ok(Date.now() - started < 1400, `waited ${Date.now() - started} ms`);

  m.resetAccoProviderTelemetry();
  const declining = await acco(t, { root: project, decline: true });
  assert.equal(await m.accoOptimizer({ acco: true, accoUrl: declining.url }, project).optimize('openai', original), original);
  const done = m.getAccoProviderTelemetry();
  assert.deepEqual([done.changed, done.failOpen, done.tokensSaved], [0, 0, 0]);
  assert.ok(done.inputTokens > 0 && done.inputTokens === done.outputTokens);
});

test('the settings: off unless turned on, on this computer only, a timeout within bounds', t => {
  isolatedHome(t);
  assert.equal(m.accoOptimizer({}), undefined);
  assert.equal(m.accoOptimizer({ acco: false, accoUrl: 'http://127.0.0.1:8770' }), undefined);
  assert.equal(m.accoOptimizer({ acco: true, accoUrl: 'http://example.com:8770' }), undefined, 'a remote address is refused even if written by hand');
  assert.throws(() => m.setUserConfig('accoUrl', 'http://example.com:8770'), /accoUrl must be an address on this computer/);
  assert.throws(() => m.setUserConfig('accoUrl', 'ftp://127.0.0.1:8770'), /accoUrl must be an address on this computer/);
  assert.equal(m.setUserConfig('accoUrl', 'http://localhost:9000/').accoUrl, 'http://localhost:9000');
  assert.throws(() => m.setUserConfig('accoTimeoutMs', '50'), /from 100 to 60000/);
  assert.equal(m.setUserConfig('accoTimeoutMs', '2000').accoTimeoutMs, 2000);
  assert.equal(m.setUserConfig('acco', 'true').acco, true);
  assert.throws(() => m.setUserConfig('acco', 'maybe'), /acco must be true or false/);
  assert.match(m.accoSummary({}), /^off \(codico config set acco true, with acco sdk-serve \. running\)$/);
});

test('the agent: requests to OpenRouter and to providers of your own key go through it, named by their shape; Ollama\'s do not', async t => {
  const cwd = tempDir(t, 'codico-acco-agent-');
  /** Records the request, then stops it: the clients send nothing once stopped, so nothing leaves this computer. */
  const through = async (model, keys) => {
    const seen = [];
    const stop = new AbortController();
    const recorder = { optimize: async (provider, body) => { seen.push({ provider, body }); stop.abort(); return body; } };
    const agent = new m.StandaloneAgent({ cwd, model, keys, requestOptimizer: recorder, permissions: 'read' });
    await agent.run('summarise the log for me', stop.signal).catch(() => undefined);
    return seen;
  };
  const routed = await through('openai/gpt-test', { OPENROUTER_API_KEY: 'test-key' });
  assert.deepEqual([routed.length, routed[0].provider, routed[0].body.model], [1, 'openai', 'openai/gpt-test']);
  assert.match(JSON.stringify(routed[0].body.messages), /summarise the log for me/);
  const anthropic = await through('direct:anthropic/claude-test', { ANTHROPIC_API_KEY: 'test-key' });
  assert.deepEqual([anthropic[0].provider, anthropic[0].body.model], ['anthropic', 'claude-test']);
  const google = await through('direct:google/gemini-test', { GOOGLE_API_KEY: 'test-key' });
  assert.equal(google[0].provider, 'gemini');
  const deepseek = await through('direct:deepseek/deepseek-flash', { DEEPSEEK_API_KEY: 'test-key' });
  assert.equal(deepseek[0].provider, 'openai');

  const { fakeModel } = require('./helpers/terminalSession.js');
  const { url } = await fakeModel(t, () => ({ text: 'Nothing in it.' }));
  const seen = [];
  const local = new m.StandaloneAgent({ cwd, model: 'ollama/test-model', ollamaUrl: url, permissions: 'read', requestOptimizer: { optimize: async (provider, body) => { seen.push(provider); return body; } } });
  assert.match(await local.run('summarise the log for me'), /Nothing in it\./);
  assert.deepEqual(seen, [], 'a local model\'s requests do not go through ACCO');
});

test('codico doctor: ACCO answering, its version and project; older, another project\'s, too old to say, or not there', async t => {
  const project = tempDir(t, 'codico-acco-doctor-');
  assert.equal(await m.accoCheck({}, project), undefined, 'not listed when it is off');
  const fine = await acco(t, { root: project });
  const ok = await m.accoCheck({ acco: true, accoUrl: fine.url }, project);
  assert.equal(ok.status, 'ok');
  assert.match(ok.detail, new RegExp(`^on · ACCO 1\\.24\\.0 at ${escapeRegex(fine.url)} for .+ \\(\\d+ ms\\)$`));
  const old = await acco(t, { version: '1.22.1', root: project });
  assert.match((await m.accoCheck({ acco: true, accoUrl: old.url }, project)).detail, /ACCO 1\.22\.1 .*older than 1\.24\.0.*python -m pip install --upgrade acco/);
  const elsewhere = await acco(t, { root: path.join(os.tmpdir(), 'another-project') });
  const away = await m.accoCheck({ acco: true, accoUrl: elsewhere.url }, project);
  assert.deepEqual([away.status, /ACCO serves another project/.test(away.detail)], ['warn', true]);
  const ancient = await acco(t, { health: false });
  assert.match((await m.accoCheck({ acco: true, accoUrl: ancient.url }, project)).detail, /too old to say its version: update it with python -m pip install --upgrade acco/);
  const closed = http.createServer();
  await new Promise(resolve => closed.listen(0, '127.0.0.1', resolve));
  const port = closed.address().port;
  await new Promise(resolve => closed.close(resolve));
  assert.match((await m.accoCheck({ acco: true, accoUrl: `http://127.0.0.1:${port}` }, project)).detail, /not answering at .*: start it in the project with "acco sdk-serve \."/);
});

test('in the chat: /status says ACCO is on, and where', async t => {
  const { start, KEYS, fakeModel, tempDir: sessionDir } = require('./helpers/terminalSession.js');
  const { url: model } = await fakeModel(t, () => ({ text: 'ok' }));
  const project = sessionDir(t, 'codico-acco-chat-');
  const home = sessionDir(t, 'codico-acco-chat-home-');
  const service = await acco(t, { root: project });
  fs.mkdirSync(path.join(home, '.codico'), { recursive: true });
  fs.writeFileSync(path.join(home, '.codico', 'config.json'), JSON.stringify({ acco: true, accoUrl: service.url }));
  const session = start(t, { url: model, cwd: project, home, columns: 160, rows: 40 });
  await session.shows(/Ask Codico to do something/, 'the input box', 20_000);
  await session.type('/status', KEYS.enter);
  await session.until(new RegExp(`acco +on · ${escapeRegex(service.url)} · no request through it yet`), 'the ACCO line');
});
