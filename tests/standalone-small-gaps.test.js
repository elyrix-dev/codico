'use strict';
// The smaller gaps between the CLI and the extension, one part of this file each.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const cp = require('node:child_process');
const m = require('../dist/standalone.js');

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

function capture() {
  let text = '';
  return { stream: { write: s => { text += s; return true; }, isTTY: false, columns: 100 }, text: () => text };
}
const context = (cwd, over = {}) => { const out = capture(); const err = capture(); return { out, err, ctx: { cwd, json: false, p: m.painter(false), out: out.stream, err: err.stream, ollamaUrl: '', interactive: false, ...over } }; };

/**
 * A local model: `script({ said, steps, sent })` answers { text }, { tool: [name, arguments] }, and may add { reasoning }
 * (streamed as the reasoning field local servers use).
 */
async function scriptedModel(t, script) {
  const requests = [];
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', async () => {
      if (req.method === 'GET') { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ models: [{ name: 'test-model' }], data: [{ id: 'test-model' }] })); return; }
      const sent = JSON.parse(body || '{}');
      if (!sent.messages) { res.statusCode = 404; res.end('{}'); return; }
      requests.push(sent);
      const last = sent.messages.map(message => message.role).lastIndexOf('user');
      const content = sent.messages[last].content;
      const said = typeof content === 'string' ? content : content.filter(part => part.type === 'text').map(part => part.text).join('');
      const steps = sent.messages.slice(last).filter(message => message.role === 'tool').length;
      const reply = await script({ said, steps, sent });
      res.setHeader('content-type', 'text/event-stream');
      const send = delta => res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta }] })}\n\n`);
      if (reply.reasoning) { send({ role: 'assistant', reasoning: reply.reasoning }); }
      if (reply.tool) { send({ role: 'assistant', content: null, tool_calls: [{ index: 0, id: `call_${steps}`, type: 'function', function: { name: reply.tool[0], arguments: JSON.stringify(reply.tool[1]) } }] }); }
      else { send({ role: 'assistant', content: reply.text ?? '' }); }
      res.write(`data: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: reply.tool ? 'tool_calls' : 'stop' }], usage: { prompt_tokens: 100, completion_tokens: 10 } })}\n\n`);
      res.end('data: [DONE]\n\n');
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); return new Promise(resolve => server.close(resolve)); });
  return { url: `http://127.0.0.1:${server.address().port}`, requests };
}

const chatArgs = url => ['--model', 'ollama/test-model', '--ollama-url', url, '--allow-edits', '--allow-commands'];
/** A home for the chat, with its settings: no review of each change, which would ask the scripted model too. */
function chatHome(sessionDir, t, prefix, settings = {}) {
  const home = sessionDir(t, prefix);
  fs.mkdirSync(path.join(home, '.codico'), { recursive: true });
  fs.writeFileSync(path.join(home, '.codico', 'config.json'), JSON.stringify({ autoReview: 'off', ...settings }));
  return home;
}

// ── Duplicating a conversation ──────────────────────────────────────────────────

test('duplicating a conversation: a copy to go on with, named so, never starred; the original as it was', async t => {
  const home = isolatedHome(t);
  const dir = tempDir(t, 'codico-duplicate-');
  const store = new m.SessionStore(dir);
  const original = store.create('ollama/test-model');
  original.history.push({ role: 'user', content: 'fix the parser' }, { role: 'assistant', content: 'Fixed.' });
  original.starred = true;
  store.save(original);
  const copy = store.duplicate(original.id);
  assert.notEqual(copy.id, original.id);
  assert.equal(copy.title, 'fix the parser (copy)');
  assert.equal(copy.starred, undefined);
  copy.history.push({ role: 'user', content: 'and the lexer' });
  assert.equal(store.load(original.id).history.length, 2, 'they share nothing');
  const out = context(dir);
  assert.equal(await m.historyCommand(['duplicate', original.id.slice(0, 8)], out.ctx), 0);
  assert.match(out.out.text(), /^✓ Copied as [0-9a-f]{8} "fix the parser \(copy\)": go on with it with codico --resume [0-9a-f]{8}\n$/);
  assert.equal(store.list().length, 3);
  assert.ok(fs.existsSync(path.join(home, '.codico', 'sessions')));
});

test('in the chat: /duplicate goes on in a copy of the conversation; the original stays as it was', async t => {
  const { start, KEYS, tempDir: sessionDir } = require('./helpers/terminalSession.js');
  const dir = sessionDir(t, 'codico-duplicate-chat-');
  const { url } = await scriptedModel(t, ({ said }) => ({ text: `Answered: ${said}.` }));
  const home = chatHome(sessionDir, t, 'codico-duplicate-chat-home-');
  const session = start(t, { url, cwd: dir, home, columns: 140, rows: 40, args: chatArgs(url) });
  await session.shows(/Ask Codico to do something/, 'the input box', 20_000);
  await session.type('hello', KEYS.enter);
  await session.until(/Answered: hello\./, 'the first answer', 20_000);
  await session.type('/duplicate', KEYS.enter);
  const [, copyId] = await session.until(/Now in a copy of this conversation, ([0-9a-f]{8}) "hello \(copy\)"/, 'the copy', 20_000);
  await session.type('second', KEYS.enter);
  await session.until(/Answered: second\./, 'the answer in the copy', 20_000);
  const store = new m.SessionStore(dir, path.join(home, '.codico', 'sessions'));
  const deadline = Date.now() + 10_000;
  while (Date.now() < deadline && !store.list().some(entry => entry.id.startsWith(copyId) && entry.requests === 2)) { await new Promise(resolve => setTimeout(resolve, 200)); }
  const sessions = store.list();
  assert.equal(sessions.length, 2);
  assert.deepEqual([sessions.find(entry => entry.id.startsWith(copyId)).requests, sessions.find(entry => !entry.id.startsWith(copyId)).requests], [2, 1]);
});

// ── The MCP catalog ─────────────────────────────────────────────────────────────

test('the MCP catalog: listed, a server of it added by its name alone, and marked as added', async t => {
  const dir = tempDir(t, 'codico-catalog-');
  assert.deepEqual(m.MCP_CATALOG.map(entry => entry.id), ['playwright', 'chrome-devtools', 'context7', 'memory', 'sequential-thinking']);
  const listed = context(dir);
  assert.equal(await m.mcpCommand(['catalog'], listed.ctx), 0);
  assert.match(listed.out.text(), /^playwright {2}Playwright, by Microsoft\n {2}.+\n {2}npx -y @playwright\/mcp@[\d.]+ · \d+ tools, each described to the model on every request · needs /);
  const added = context(dir);
  assert.equal(await m.mcpCommand(['add', 'context7'], added.ctx), 0);
  assert.match(added.out.text(), /Context7 by Upstash: npx -y @upstash\/context7-mcp@[\d.]+ \(needs .+\)\n✓ Added context7 in \.mcp\.json/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8')).mcpServers.context7, { command: 'npx', args: m.MCP_CATALOG.find(entry => entry.id === 'context7').args });
  const rows = context(dir, { json: true });
  await m.mcpCommand(['catalog'], rows.ctx);
  assert.deepEqual(JSON.parse(rows.out.text()).filter(row => row.added).map(row => row.id), ['context7']);
  await assert.rejects(m.mcpCommand(['add', 'nothing-like-it'], context(dir).ctx), /or the name of one of the catalog \(playwright, chrome-devtools, context7, memory, sequential-thinking\)/);
});

test('in the chat: /mcp offers the catalog when no server is configured', async t => {
  const { start, KEYS, tempDir: sessionDir } = require('./helpers/terminalSession.js');
  const dir = sessionDir(t, 'codico-catalog-chat-');
  const { url } = await scriptedModel(t, () => ({ text: 'ok' }));
  const home = chatHome(sessionDir, t, 'codico-catalog-chat-home-');
  const session = start(t, { url, cwd: dir, home, columns: 140, rows: 40, args: chatArgs(url) });
  await session.shows(/Ask Codico to do something/, 'the input box', 20_000);
  await session.type('/mcp', KEYS.enter);
  await session.shows(/Add an MCP server \(each is pinned to a version, and asks before it starts\)/, 'the catalog', 20_000);
  await session.send(KEYS.enter);
  await session.until(/Added Playwright to \.mcp\.json/, 'the server added');
  await session.shows(/configured here but not started/);
  await session.send(KEYS.esc);
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8')).mcpServers), ['playwright']);
});

// ── The reasoning ───────────────────────────────────────────────────────────────

test('the reasoning: kept whole for each request, shown dimmed before what follows when asked, its own status words left out', () => {
  const run = (showReasoning) => {
    const out = capture(); const err = capture();
    const renderer = new m.TranscriptRenderer(out.stream, err.stream, m.painter(false), new Set(['read_file']), false);
    renderer.showReasoning = showReasoning;
    renderer.reasoningHint = '/reasoning';
    renderer.beginTurn();
    for (const text of ['Let me ', 'look at the parser.']) { renderer.handle({ type: 'thinking', text }); }
    renderer.handle({ type: 'toolStart', tool: 'read_file', text: 'src/parser.ts', callId: '1' });
    renderer.handle({ type: 'thinking', text: 'Verifying' });
    renderer.handle({ type: 'thinking', text: 'Now the fix.' });
    renderer.handle({ type: 'delta', text: 'Fixed it.' });
    renderer.endTurn('done');
    return { renderer, err: err.text() };
  };
  const { check, dot, thought } = m.SYMBOLS;
  const quiet = run(false);
  assert.deepEqual(quiet.renderer.reasonings.map(entry => entry.text), ['Let me look at the parser.\n\nNow the fix.']);
  assert.doesNotMatch(quiet.err, /Let me look/);
  assert.ok(quiet.err.endsWith(` Done · ${quiet.err.match(/Done · ([\d.]+s)/)[1]} · 1 tool · its reasoning: /reasoning\n`) && quiet.err.includes(`${check} Done`), quiet.err);
  const shown = run(true);
  assert.ok(shown.err.startsWith(`  ${thought} Let me look at the parser.\n${dot} Read(src/parser.ts)\n  ${thought} Now the fix.\n`), shown.err);
  assert.doesNotMatch(shown.err, /its reasoning/);
});

test('in the chat: /reasoning shows the model\'s whole reasoning in the last request', async t => {
  const { start, KEYS, tempDir: sessionDir } = require('./helpers/terminalSession.js');
  const dir = sessionDir(t, 'codico-reasoning-chat-');
  const { url } = await scriptedModel(t, ({ said }) => ({ reasoning: `They said "${said}": I should answer briefly.`, text: `Answered: ${said}.` }));
  const home = chatHome(sessionDir, t, 'codico-reasoning-chat-home-');
  const session = start(t, { url, cwd: dir, home, columns: 140, rows: 40, args: chatArgs(url) });
  await session.shows(/Ask Codico to do something/, 'the input box', 20_000);
  await session.type('hello', KEYS.enter);
  await session.until(/Answered: hello\./, 'the answer', 20_000);
  await session.until(/its reasoning: \/reasoning/, 'where its reasoning is');
  await session.type('/reasoning', KEYS.enter);
  await session.shows(/The model's reasoning in the last request/, 'the reasoning view', 20_000);
  assert.match(session.screen().join('\n'), /They said "hello": I should answer briefly\./);
  await session.send(KEYS.esc);
});

// ── Follow-ups ──────────────────────────────────────────────────────────────────

test('follow-up suggestions: asked from the end of the conversation, at most three, a JSON array found in a longer answer', () => {
  assert.equal(m.followUpPrompt([{ role: 'user', content: 'hello' }]), undefined, 'nothing to go on before an answer');
  const prompt = m.followUpPrompt([{ role: 'user', content: 'fix the parser' }, { role: 'assistant', content: 'Fixed it.' }, { role: 'tool', content: 'Wrote x', toolCallId: '1', toolName: 'write_file' }]);
  assert.match(prompt, /suggest exactly 3 short, distinct follow-up requests[\s\S]*user: fix the parser\nassistant: Fixed it\.$/);
  assert.deepEqual(m.followUpsFrom('["a", "b", "c", "d"]'), ['a', 'b', 'c']);
  assert.deepEqual(m.followUpsFrom('Here you go:\n["Add tests", "Explain   it"]\nHope that helps.'), ['Add tests', 'Explain it']);
  assert.deepEqual(m.followUpsFrom('no idea'), []);
});

test('in the chat: follow-up suggestions after an answer, and /next sends the one chosen', async t => {
  const { start, KEYS, tempDir: sessionDir } = require('./helpers/terminalSession.js');
  const dir = sessionDir(t, 'codico-next-chat-');
  const { url, requests } = await scriptedModel(t, ({ said }) => /suggest exactly 3/.test(said) ? { text: '["Add tests for the parser", "Explain the cache", "Commit this"]' }
    : /^Add tests for the parser/.test(said) ? { text: 'Adding the tests.' } : { text: 'Hello! What should we do?' });
  const home = chatHome(sessionDir, t, 'codico-next-chat-home-', { followUps: true });
  const session = start(t, { url, cwd: dir, home, columns: 140, rows: 30, args: chatArgs(url) });
  await session.shows(/Ask Codico to do something/, 'the input box', 20_000);
  await session.type('hello', KEYS.enter);
  await session.until(/Next: 1 Add tests for the parser · 2 Explain the cache · 3 Commit this · \/next to send one/, 'the suggestions', 30_000);
  await session.type('/next', KEYS.enter);
  await session.shows(/What next\?/, 'the choice');
  await session.send(KEYS.enter);
  await session.until(/Adding the tests\./, 'the answer to the suggestion', 20_000);
  assert.ok(requests.some(sent => sent.messages.at(-1).role === 'user' && /^Add tests for the parser/.test(String(sent.messages.at(-1).content))));
});

// ── Coverage ────────────────────────────────────────────────────────────────────

const saidIn = (requests, pattern) => requests.some(sent => sent.messages.some(message => pattern.test(typeof message.content === 'string' ? message.content : JSON.stringify(message.content))));

test('coverage: the report found, files with lines no test runs listed least covered first, and the request for one file\'s tests', async t => {
  assert.equal(m.lineRanges([1, 2, 3, 5, 7, 8]), '1-3, 5, 7-8');
  const dir = tempDir(t, 'codico-coverage-');
  assert.match((await m.coverageGaps(dir)).error, /^No coverage report found/);
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src', 'math.js'), 'export function add(a, b) {\n  if (a < 0) {\n    throw new Error("negative");\n  }\n  return a + b;\n}\n');
  fs.writeFileSync(path.join(dir, 'src', 'full.js'), 'export const x = 1;\n');
  fs.writeFileSync(path.join(dir, 'src', 'half.js'), 'a\nb\n');
  fs.mkdirSync(path.join(dir, 'coverage'));
  fs.writeFileSync(path.join(dir, 'coverage', 'lcov.info'), [
    'SF:src/math.js', 'DA:1,1', 'DA:2,1', 'DA:3,0', 'DA:4,0', 'DA:5,1', 'end_of_record',
    `SF:${path.join(dir, 'src', 'full.js')}`, 'DA:1,3', 'end_of_record',
    'SF:src/half.js', 'DA:1,1', 'DA:2,0', 'end_of_record', ''].join('\n'));
  const found = await m.coverageGaps(dir);
  assert.deepEqual(found.gaps.map(gap => [gap.file, gap.coveredPct, gap.uncoveredLines]), [['src/math.js', 60, [3, 4]], ['src/half.js', 50, [2]]].sort((a, b) => a[1] - b[1]));
  const request = m.coverageRequest(dir, found.gaps.find(gap => gap.file === 'src/math.js'));
  assert.match(request, /^Generate tests for the file below/);
  assert.match(request, /File: src\/math\.js\nCoverage: 60%[\s\S]*Uncovered lines: 3, 4/);
  assert.match(request, / {4}3: {5}throw new Error\("negative"\); {2}← UNCOVERED/);
  const listed = context(dir);
  assert.equal(await m.coverageCommand([], listed.ctx), 0);
  assert.match(listed.out.text(), /^src\/half\.js {2}50% covered · 1 line no test runs: 2\nsrc\/math\.js {2}60% covered · 2 lines no test runs: 3-4\n/);
  const json = context(dir, { json: true });
  await m.coverageCommand(['coverage/lcov.info'], json.ctx);
  assert.deepEqual(JSON.parse(json.out.text()).files.map(file => file.file), ['src/half.js', 'src/math.js']);
});

test('in the chat: /coverage asks for the tests of the file chosen, from the coverage report', async t => {
  const { start, KEYS, tempDir: sessionDir } = require('./helpers/terminalSession.js');
  const dir = sessionDir(t, 'codico-coverage-chat-');
  fs.mkdirSync(path.join(dir, 'src'));
  fs.writeFileSync(path.join(dir, 'src', 'math.js'), 'export const add = (a, b) => {\n  if (a < 0) { throw new Error("negative"); }\n  return a + b;\n};\n');
  fs.mkdirSync(path.join(dir, 'coverage'));
  fs.writeFileSync(path.join(dir, 'coverage', 'lcov.info'), 'SF:src/math.js\nDA:1,1\nDA:2,0\nDA:3,1\nend_of_record\n');
  const { url, requests } = await scriptedModel(t, ({ said }) => ({ text: /^Generate tests for the file below/.test(said) ? 'Tests written.' : 'ok' }));
  const home = chatHome(sessionDir, t, 'codico-coverage-chat-home-');
  const session = start(t, { url, cwd: dir, home, columns: 120, rows: 30, args: chatArgs(url) });
  await session.shows(/Ask Codico to do something/, 'the input box', 20_000);
  await session.type('/coverage', KEYS.enter);
  await session.shows(/Tests for which file\?/, 'the choice', 20_000);
  assert.match(session.screen().join('\n'), /src\/math\.js +67% covered · 1 line no test runs: 2/);
  await session.send(KEYS.enter);
  await session.until(/Tests written\./, 'the answer', 30_000);
  assert.ok(saidIn(requests, /File: src\/math\.js[\s\S]*2: {3}if \(a < 0\) \{ throw new Error\("negative"\); \} {2}← UNCOVERED/));
});
