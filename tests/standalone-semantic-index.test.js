'use strict';
// The semantic index in the standalone CLI: codico index builds it with an embeddings model (here a local stand-in
// whose vectors count words of a few ideas), updates only what changed, keeps going after an interruption, and lifts
// search_code's results by meaning, never for files changed since they were embedded. Models: chosen, configured, or
// found on the local server; providers' addresses and keys. /index in the chat, and its updates in the background.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const cp = require('node:child_process');
const m = require('../dist/standalone.js');

const CLI = path.join(__dirname, '..', 'packages', 'cli', 'bin', 'codico.js');

function tempDir(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

/** ~/.codico in a temporary folder for this process. */
function isolatedHome(t) {
  const home = tempDir(t, 'codico-home-');
  const previous = process.env.CODICO_CONFIG;
  process.env.CODICO_CONFIG = path.join(home, '.codico', 'config.json');
  t.after(() => { if (previous === undefined) { delete process.env.CODICO_CONFIG; } else { process.env.CODICO_CONFIG = previous; } });
  return home;
}

/** Ideas the stand-in model knows: a text's vector counts the words of each. */
const IDEAS = [
  ['retry', 'retries', 'attempt', 'attempts', 'backoff', 'again'],
  ['network', 'http', 'request', 'requests', 'fetch', 'socket', 'url'],
  ['color', 'colour', 'theme', 'paint', 'button', 'blue'],
  ['save', 'disk', 'write', 'store', 'stored'],
];
function vectorOf(text) {
  const words = text.replace(/([a-z])([A-Z])/g, '$1 $2').toLowerCase().match(/[a-z]+/g) ?? [];
  const vector = [0.05, 0.05, 0.05, 0.05, 0.05, 0.05];
  for (const word of words) {
    const at = IDEAS.findIndex(group => group.includes(word));
    if (at >= 0) { vector[at] += 1; } else { vector[4 + (word.length % 2)] += 0.02; }
  }
  return vector;
}

/**
 * A local server with embeddings: Ollama's model list, the OpenAI-compatible address (or only Ollama's own),
 * and switches for what can go wrong.
 */
async function embeddings(t, { models = ['llama3:8b', 'nomic-embed-text:latest'], openAiAddress = true } = {}) {
  const state = { texts: [], requests: 0, failAfter: Infinity, slowQueries: 0, dimensions: 0, unknownModel: false };
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      const send = (status, value) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
      if (req.method === 'GET' && req.url === '/api/tags') { send(200, { models: models.map(name => ({ name })) }); return; }
      const embedPath = req.url === '/v1/embeddings' ? (openAiAddress ? 'openai' : undefined) : req.url === '/api/embed' ? 'ollama' : undefined;
      if (req.method !== 'POST' || !embedPath) { send(404, { error: 'not found' }); return; }
      const sent = JSON.parse(body || '{}');
      if (state.unknownModel) { send(404, { error: `model "${sent.model}" not found, try pulling it first` }); return; }
      state.requests++;
      if (state.requests > state.failAfter) { send(500, { error: 'the model crashed' }); return; }
      const input = Array.isArray(sent.input) ? sent.input : [sent.input];
      if (input.length === 1 && state.slowQueries) { state.slowQueries--; await new Promise(resolve => setTimeout(resolve, 3500)); }
      state.texts.push(...input);
      const vectors = input.map(text => { const vector = vectorOf(text); return state.dimensions ? [...vector, ...new Array(state.dimensions - vector.length).fill(0.01)] : vector; });
      send(200, embedPath === 'openai' ? { data: vectors.map((embedding, index) => ({ index, embedding })).reverse() } : { embeddings: vectors });
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  return { url: `http://127.0.0.1:${server.address().port}`, state };
}

const FILES = {
  'src/backoff.ts': 'export async function withBackoff<T>(work: () => Promise<T>, attempts = 5): Promise<T> {\n  for (let attempt = 0; ; attempt++) {\n'
    + '    try { return await work(); }\n    catch (error) {\n      if (attempt + 1 >= attempts) { throw error; }\n'
    + '      await new Promise(resolve => setTimeout(resolve, 2 ** attempt * 100));\n    }\n  }\n}\n',
  'src/client.ts': 'export function sendRequest(url: string) {\n  return fetch(url, { method: \'GET\' });\n}\n',
  'src/theme.ts': 'export const buttonColor = \'blue\';\nexport function paint(element: { style: { color: string } }) { element.style.color = buttonColor; }\n',
};
function project(t, files = FILES) {
  const dir = tempDir(t, 'codico-semantic-');
  for (const [name, content] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); fs.writeFileSync(path.join(dir, name), content); }
  // Never embedded: secrets, and what .codicoignore leaves out
  fs.writeFileSync(path.join(dir, '.env'), 'API_KEY=retry-retry-retry\n');
  fs.writeFileSync(path.join(dir, '.codicoignore'), 'private/\n');
  fs.mkdirSync(path.join(dir, 'private'));
  fs.writeFileSync(path.join(dir, 'private', 'notes.ts'), 'export const retryNotes = "retry again";\n');
  return dir;
}

function capture() {
  let text = '';
  return { stream: { write: s => { text += s; return true; }, isTTY: false, columns: 100 }, text: () => text };
}
const context = (cwd, url, over = {}) => { const out = capture(); const err = capture(); return { out, err, ctx: { cwd, json: false, p: m.painter(false), out: out.stream, err: err.stream, ollamaUrl: url, interactive: false, ...over } }; };
const signal = new AbortController().signal;

test('codico index: built with the model the local server has, only what changed is embedded again, and no source text is kept', async t => {
  isolatedHome(t);
  const { url, state } = await embeddings(t);
  const dir = project(t);
  const run = async (args, over) => { const c = context(dir, url, over); const code = await m.indexCommand(args, c.ctx); return { code, out: c.out.text(), err: c.err.text() }; };

  const built = await run([]);
  assert.equal(built.code, 0, built.err);
  assert.match(built.out, /Embeddings: ollama\/nomic-embed-text:latest, on this computer \(nothing leaves it\)\./);
  assert.match(built.out, /✓ Indexed 3 files, 3 pieces: 3 embedded, 0 unchanged · \d+ s/);
  assert.ok(state.texts.every(text => !/API_KEY|retryNotes/.test(text)), 'neither .env nor what .codicoignore excludes is sent');
  assert.match(state.texts.find(text => text.includes('withBackoff')), /^\/\/ src\/backoff\.ts\n/);
  const saved = fs.readFileSync(m.indexPath(dir), 'utf8');
  assert.ok(!saved.includes('withBackoff') && !saved.includes('buttonColor'), 'the index keeps no source text');
  assert.equal(JSON.parse(saved).root, dir);

  const again = await run([]);
  assert.match(again.out, /✓ The index is up to date: 3 files, 3 pieces/);
  assert.equal(state.texts.length, 3, 'nothing was embedded again');

  // A changed file: its pieces only; a new file joins, a removed one leaves
  fs.appendFileSync(path.join(dir, 'src', 'theme.ts'), 'export const saveTheme = (store: Map<string, string>) => store.set(\'theme\', buttonColor);\n');
  fs.writeFileSync(path.join(dir, 'src', 'store.ts'), 'export function save(disk: string[]) { disk.push(\'stored\'); }\n');
  fs.rmSync(path.join(dir, 'src', 'client.ts'));
  const status = JSON.parse((await run(['status'], { json: true })).out);
  assert.deepEqual([status.model, status.files, status.pieces, status.changed], ['ollama/nomic-embed-text:latest', 3, 3, 3]);
  const updated = await run([]);
  assert.match(updated.out, /✓ Indexed 3 files, 3 pieces: 2 embedded, 0 unchanged/);
  assert.equal(state.texts.length, 5);
  assert.equal(JSON.parse((await run(['status'], { json: true })).out).changed, 0);
  assert.match((await run(['status'])).out, /^ollama\/nomic-embed-text:latest · 3 files, 3 pieces of 6 numbers · updated \d+ min ago\n/);

  // Searching it: the pieces closest in meaning
  const found = JSON.parse((await run(['search', 'retry', 'with', 'backoff'], { json: true })).out);
  assert.equal(found[0].file, 'src/backoff.ts');
  assert.deepEqual([found[0].start, found[0].end], [1, 10]);
  assert.match((await run(['search', 'paint', 'the', 'button'])).out, /^src\/theme\.ts:1-4 +[01]\.\d\d\n/);

  const cleared = await run(['clear']);
  assert.match(cleared.out, /Removed this project's semantic index/);
  assert.equal(fs.existsSync(m.indexPath(dir)), false);
  assert.match((await run(['status'])).out, /This project has no semantic index: codico index builds one\./);
  await assert.rejects(run(['search', 'retry']), /this project has no semantic index/);
  await assert.rejects(run(['frobnicate']), /codico index \[update\|status\|search <words>\|clear\]/);
});

test('search_code finds code by what it does with the index; a file changed since it was embedded is not lifted', async t => {
  isolatedHome(t);
  const { url, state } = await embeddings(t);
  const dir = project(t);
  const without = new m.NodeWorkspace(dir, 'read');
  assert.match(await without.execute({ type: 'search_code', query: 'retry' }, signal), /No match in 3 indexed files/);

  assert.equal(await m.indexCommand([], context(dir, url).ctx), 0);
  // An agent's workspace asks the project's index by itself
  const agent = new m.StandaloneAgent({ cwd: dir, model: 'ollama/test', ollamaUrl: url, permissions: 'read' });
  const lifted = await agent.workspace.execute({ type: 'search_code', query: 'retry' }, signal);
  assert.match(lifted, /^\[search_code: retry\] 3 best matches in 3 indexed files, best first\./);
  assert.match(lifted, /\n1\. src\/backoff\.ts:1-10 {2}defines: withBackoff\n/);
  // Words and meaning together: the lexical match stays, the backoff comes in
  const mixed = await agent.workspace.execute({ type: 'search_code', query: 'send a network request again when it fails' }, signal);
  assert.match(mixed, /1\. src\/client\.ts/);
  assert.match(mixed, /src\/backoff\.ts/);
  // The query's vector is asked once
  const asked = state.texts.filter(text => text === 'retry').length;
  await agent.workspace.execute({ type: 'search_code', query: 'retry' }, signal);
  assert.equal(state.texts.filter(text => text === 'retry').length, asked);

  // Changed since it was embedded: its lines may have moved, so it is not lifted until the index is updated
  fs.appendFileSync(path.join(dir, 'src', 'backoff.ts'), '// tuned\n');
  const stale = await agent.workspace.execute({ type: 'search_code', query: 'retry' }, signal);
  assert.doesNotMatch(stale, /backoff\.ts/);
  assert.equal(await m.indexCommand([], context(dir, url).ctx), 0);
  assert.match(await agent.workspace.execute({ type: 'search_code', query: 'retry' }, signal), /\n1\. src\/backoff\.ts:1-11/);
});

test('a model too slow to answer is not waited for: its answer serves the next search', async t => {
  isolatedHome(t);
  const { url, state } = await embeddings(t);
  const dir = project(t);
  assert.equal(await m.indexCommand([], context(dir, url).ctx), 0);
  const workspace = new m.NodeWorkspace(dir, 'read');
  workspace.semantic = m.semanticEvidence(dir, url);
  state.slowQueries = 1;
  const started = Date.now();
  // "retries": no word of the code, only its meaning
  assert.match(await workspace.execute({ type: 'search_code', query: 'retries' }, signal), /No match in 3 indexed files/);
  assert.ok(Date.now() - started < 3400, `search_code waited ${Date.now() - started} ms`);
  await new Promise(resolve => setTimeout(resolve, 1500));
  assert.match(await workspace.execute({ type: 'search_code', query: 'retries' }, signal), /\n1\. src\/backoff\.ts/);
});

test('an update stopped half way keeps what it embedded, and the next one goes on from there', async t => {
  isolatedHome(t);
  const files = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`src/f${String(i).padStart(2, '0')}.ts`, `export const value${i} = ${i};\n`]));
  const dir = project(t, files);
  const workspace = new m.NodeWorkspace(dir, 'read');
  const list = await workspace.codeFiles();
  const read = file => workspace.codeText(file);
  let calls = 0;
  const failing = async texts => { if (++calls === 2) { throw new Error('the server went away'); } return texts.map(vectorOf); };
  const index = new m.SemanticIndex(dir, 'ollama/stand-in');
  await assert.rejects(index.update(list, read, failing, { model: 'ollama/stand-in' }), /the server went away/);
  const kept = m.SemanticIndex.load(dir);
  assert.equal(kept.status().files, 32, 'the first batch was kept');
  assert.equal(kept.updatedAt, '', 'an update that did not finish is not dated');
  let embedded = 0;
  const report = await kept.update(list, read, async texts => { embedded += texts.length; return texts.map(vectorOf); }, { model: 'ollama/stand-in' });
  assert.equal(embedded, 8);
  assert.deepEqual([report.files, report.pieces, report.embedded], [40, 40, 8]);
  // Another model: made again from the start
  let other = 0;
  const remade = await kept.update(list, read, async texts => { other += texts.length; return texts.map(text => [...vectorOf(text), 1]); }, { model: 'ollama/other' });
  assert.deepEqual([other, remade.embedded, kept.dimensions, kept.model], [40, 40, 7, 'ollama/other']);
  // Vectors of another size from the same model are refused
  fs.appendFileSync(path.join(dir, 'src', 'f00.ts'), '// changed\n');
  await assert.rejects(kept.update(list, read, async texts => texts.map(vectorOf), { model: 'ollama/other' }), /answered with vectors of 6 numbers; the index has 7/);
});

test('which model, and where the text goes: given, configured, or found on the local server; providers need their keys', async t => {
  isolatedHome(t);
  // A key of this computer's must not send the test's files anywhere
  const savedKey = process.env.OPENAI_API_KEY;
  delete process.env.OPENAI_API_KEY;
  t.after(() => { if (savedKey !== undefined) { process.env.OPENAI_API_KEY = savedKey; } });
  const env = { OPENAI_API_KEY: 'sk-1', MISTRAL_API_KEY: 'm-1', GOOGLE_API_KEY: 'g-1', OPENROUTER_API_KEY: 'or-1' };
  const of = id => { const found = m.embeddingEndpoint(id, 'http://localhost:11434', env); return found.error ?? [found.url, found.model, found.key, found.local, found.destination]; };
  assert.deepEqual(of('ollama/nomic-embed-text'), ['http://localhost:11434/v1/embeddings', 'nomic-embed-text', undefined, true, 'this computer (nothing leaves it)']);
  assert.deepEqual(of('direct:openai/text-embedding-3-small'), ['https://api.openai.com/v1/embeddings', 'text-embedding-3-small', 'sk-1', false, 'OpenAI (api.openai.com)']);
  assert.deepEqual(of('direct:mistral/mistral-embed'), ['https://api.mistral.ai/v1/embeddings', 'mistral-embed', 'm-1', false, 'Mistral (api.mistral.ai)']);
  assert.deepEqual(of('direct:google/text-embedding-004'), ['https://generativelanguage.googleapis.com/v1beta/openai/embeddings', 'text-embedding-004', 'g-1', false, 'Google (generativelanguage.googleapis.com)']);
  assert.deepEqual(of('openai/text-embedding-3-small'), ['https://openrouter.ai/api/v1/embeddings', 'openai/text-embedding-3-small', 'or-1', false, 'OpenRouter (openrouter.ai)']);
  assert.deepEqual(of('openrouter/qwen/qwen3-embedding-8b').slice(0, 2), ['https://openrouter.ai/api/v1/embeddings', 'qwen/qwen3-embedding-8b']);
  assert.match(m.embeddingEndpoint('direct:openai/text-embedding-3-small', 'http://localhost:11434', {}).error, /needs OPENAI_API_KEY \(codico auth set openai <key>\)/);
  assert.match(of('direct:anthropic/claude'), /anthropic has no embeddings Codico can use/);
  assert.match(of('claude-code/opus'), /a chat model reached through a login: it has no embeddings/);
  assert.match(of('nomic embed'), /not an embeddings model Codico knows/);
  assert.equal(m.embeddingEndpoint('ollama/e', 'http://gpu-box:11434', env).destination, 'the server at gpu-box:11434');

  // Found on the local server: embeddings models only, the better ones first
  const { url } = await embeddings(t, { models: ['llama3:8b', 'all-minilm:latest', 'nomic-embed-text:latest', 'qwen2.5-coder:7b'] });
  assert.deepEqual(await m.localEmbeddingModels(url), ['nomic-embed-text:latest', 'all-minilm:latest']);
  const plain = await embeddings(t, { models: ['llama3:8b'] });
  const dir = project(t);
  await assert.rejects(m.indexCommand([], context(dir, plain.url).ctx), /There is no embeddings model to index with\. Get one for this computer: ollama pull nomic-embed-text/);
  await assert.rejects(m.indexCommand(['--model', 'direct:openai/text-embedding-3-small'], context(dir, plain.url).ctx), /needs OPENAI_API_KEY/);
  // Configured: embeddingModel
  assert.throws(() => m.setUserConfig('embeddingModel', 'not a model'), /embeddingModel must be ollama\/<name>/);
  m.setUserConfig('embeddingModel', 'ollama/mxbai-embed-large');
  const c = context(dir, url);
  assert.equal(await m.indexCommand([], c.ctx), 0);
  assert.match(c.out.text(), /Embeddings: ollama\/mxbai-embed-large, on this computer/);
  // Another model: the index is made again, every piece embedded with it
  const moved = context(dir, url);
  assert.equal(await m.indexCommand(['--model', 'ollama/nomic-embed-text:latest'], moved.ctx), 0);
  assert.match(moved.out.text(), /The index was made with another model: it is made again\.[\s\S]*Indexed 3 files, 3 pieces: 3 embedded/);
});

test('an Ollama without the OpenAI-compatible address answers on its own; its errors are said', async t => {
  isolatedHome(t);
  const old = await embeddings(t, { openAiAddress: false });
  const dir = project(t);
  const c = context(dir, old.url);
  assert.equal(await m.indexCommand(['--model', 'ollama/nomic-embed-text'], c.ctx), 0, c.err.text());
  assert.equal(old.state.texts.length, 3);
  old.state.unknownModel = true;
  fs.appendFileSync(path.join(dir, 'src', 'client.ts'), '// more\n');
  await assert.rejects(m.indexCommand(['--model', 'ollama/nomic-embed-text'], context(dir, old.url).ctx), /ollama\/nomic-embed-text: HTTP 404 \(model "nomic-embed-text" not found, try pulling it first\)/);
  // A port nothing listens on
  const closed = http.createServer();
  await new Promise(resolve => closed.listen(0, '127.0.0.1', resolve));
  const port = closed.address().port;
  await new Promise(resolve => closed.close(resolve));
  await assert.rejects(m.indexCommand(['--model', 'ollama/nomic-embed-text'], context(dir, `http://127.0.0.1:${port}`).ctx), /this computer \(nothing leaves it\) could not be reached for ollama\/nomic-embed-text \(ECONNREFUSED\)/);
});

test('the real CLI: codico index, its search and its help', async t => {
  const home = isolatedHome(t);
  const { url } = await embeddings(t);
  const dir = project(t);
  const run = args => new Promise(resolve => cp.execFile(process.execPath, [CLI, ...args], { cwd: dir, env: { ...process.env, CODICO_CONFIG: path.join(home, '.codico', 'config.json'), NO_COLOR: '1' }, windowsHide: true, timeout: 60_000 },
    (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr })));
  const help = await run(['index', '--help']);
  assert.match(help.stdout, /^Usage: codico index \[update\|status\|search <words>\|clear\] \[--model <id>\]/);
  const general = await run(['--help']);
  assert.match(general.stdout, /codico index \[status\|search\|clear\]/);
  const built = await run(['index', '--ollama-url', url, '--json']);
  assert.equal(built.code, 0, built.stderr);
  assert.deepEqual((({ model, files, pieces, embedded }) => ({ model, files, pieces, embedded }))(JSON.parse(built.stdout)), { model: 'ollama/nomic-embed-text:latest', files: 3, pieces: 3, embedded: 3 });
  const found = await run(['index', 'search', 'retry', '--ollama-url', url]);
  assert.match(found.stdout, /^src\/backoff\.ts:1-10/);
});

test('in the chat: /index builds the index after saying where the text goes, searches it, and removes it; a chat keeps it up to date', async t => {
  const { start, KEYS, tempDir: sessionDir } = require('./helpers/terminalSession.js');
  const { url, state } = await embeddings(t, { models: ['test-model', 'nomic-embed-text:latest'] });
  const dir = sessionDir(t, 'codico-semantic-chat-');
  for (const [name, content] of Object.entries(FILES)) { fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); fs.writeFileSync(path.join(dir, name), content); }
  const home = sessionDir(t, 'codico-semantic-chat-home-');
  const session = start(t, { url, cwd: dir, home, columns: 120, rows: 30 });
  await session.shows(/Ask Codico to do something/, 'the input box', 20_000);
  await session.type('/index', KEYS.enter);
  await session.shows(/Index this project with ollama\/nomic-embed-text:latest\? It runs on this computer \(nothing leaves it\)\./, 'the question', 20_000);
  await session.send(KEYS.enter);
  await session.until(/Indexed 3 files, 3 pieces: 3 embedded, 0 unchanged/, 'the index', 20_000);
  await session.type('/index search retry with backoff', KEYS.enter);
  await session.until(/src\/backoff\.ts:1-10 +[01]\.\d\d/, 'the search');

  // Changed while the chat is open: the next request that changes files updates it; here, /index shows it changed
  fs.appendFileSync(path.join(dir, 'src', 'theme.ts'), 'export const accent = \'blue\';\n');
  await session.type('/index', KEYS.enter);
  await session.shows(/Semantic index · ollama\/nomic-embed-text:latest · 3 files, 3 pieces · updated \d+ min ago · 1 file changed since/, 'the status', 20_000);
  await session.send(KEYS.enter);
  await session.until(/Indexed 3 files, 3 pieces: 1 embedded, 0 unchanged/, 'the update', 20_000);
  await session.type('/index', KEYS.enter);
  await session.shows(/Remove it/);
  await session.send(KEYS.down);
  await session.send(KEYS.enter);
  await session.until(/Removed this project's semantic index/, 'the removal');
  assert.equal(state.texts.filter(text => text.startsWith('//')).length, 4);
});

test('a chat opened on a project with an index brings it up to date by itself', async t => {
  const { start, tempDir: sessionDir } = require('./helpers/terminalSession.js');
  const { url, state } = await embeddings(t, { models: ['test-model', 'nomic-embed-text:latest'] });
  const dir = sessionDir(t, 'codico-semantic-fresh-');
  for (const [name, content] of Object.entries(FILES)) { fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); fs.writeFileSync(path.join(dir, name), content); }
  const home = sessionDir(t, 'codico-semantic-fresh-home-');
  const previous = process.env.CODICO_CONFIG;
  process.env.CODICO_CONFIG = path.join(home, '.codico', 'config.json');
  try { assert.equal(await m.indexCommand([], context(dir, url).ctx), 0); } finally { if (previous === undefined) { delete process.env.CODICO_CONFIG; } else { process.env.CODICO_CONFIG = previous; } }
  fs.writeFileSync(path.join(dir, 'src', 'store.ts'), 'export function save(disk: string[]) { disk.push(\'stored\'); }\n');
  const session = start(t, { url, cwd: dir, home, columns: 120, rows: 30 });
  await session.shows(/Ask Codico to do something/, 'the input box', 20_000);
  const deadline = Date.now() + 20_000;
  while (!state.texts.some(text => text.startsWith('// src/store.ts')) && Date.now() < deadline) { await new Promise(resolve => setTimeout(resolve, 200)); }
  assert.ok(state.texts.some(text => text.startsWith('// src/store.ts')), 'the new file was embedded in the background');
  assert.equal(state.texts.filter(text => text.startsWith('//')).length, 4, 'and only it');
});
