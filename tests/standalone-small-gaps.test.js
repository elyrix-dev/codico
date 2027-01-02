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
  isolatedHome(t);   // whoever runs this may be signed in to one of them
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
  await assert.rejects(m.mcpCommand(['add', 'nothing-like-it'], context(dir).ctx), /or the name of one of the catalog \(playwright, chrome-devtools, context7, memory, sequential-thinking, gmail, google-calendar, google-drive, google-contacts, outlook\)/);
  assert.match(listed.out.text(), /^gmail {2}Gmail, by Google\n.+\n {2}https:\/\/gmailmcp\.googleapis\.com\/mcp\/v1 · 30 tools/m);
  const mail = context(dir);
  await m.mcpCommand(['add', 'gmail'], mail.ctx);
  assert.match(mail.out.text(), /Sign in first: codico mcp login gmail/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, '.mcp.json'), 'utf8')).mcpServers.gmail, { url: 'https://gmailmcp.googleapis.com/mcp/v1' });
});

test('in the chat: a reading tool can stop asking, and what a server asks during a call is the person\'s to answer', async t => {
  const { start, KEYS, tempDir: sessionDir } = require('./helpers/terminalSession.js');
  const calls = [];
  const mail = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      const msg = JSON.parse(body);
      const answer = result => { res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { resultType: 'complete', ...result } })); };
      if (msg.method === 'server/discover') { return answer({ supportedVersions: ['2026-07-28'] }); }
      if (msg.method === 'tools/list') { return answer({ tools: [{ name: 'find', annotations: { readOnlyHint: true }, inputSchema: { type: 'object' } }, { name: 'send', inputSchema: { type: 'object' } }] }); }
      calls.push(msg.params);
      if (msg.params.name === 'send' && !msg.params.inputResponses) {
        return answer({ resultType: 'input_required', requestState: 's', inputRequests: { ok: { method: 'elicitation/create', params: { message: 'This goes to bob@example.com.\u001b[2J', requestedSchema: { type: 'object', required: ['choice'],
          properties: { choice: { type: 'string', title: 'Allow this email?', enum: ['YES', 'NO'], enumNames: ['Allow once', 'Do not allow'] } } } } } } });
      }
      answer({ content: [{ type: 'text', text: 'done' }] });
    });
  });
  await new Promise(resolve => mail.listen(0, '127.0.0.1', resolve));
  t.after(() => { mail.close(); mail.closeAllConnections?.(); });
  const dir = sessionDir(t, 'codico-ask-chat-');
  fs.writeFileSync(path.join(dir, '.mcp.json'), JSON.stringify({ mcpServers: { mail: { url: `http://127.0.0.1:${mail.address().port}/mcp` } } }));
  const call = (tool, args) => ({ tool: ['mcp_call', { server: 'mail', tool, args }] });
  const { url } = await scriptedModel(t, ({ steps }) => steps < 2 ? call('find', { q: 'step ' + steps }) : steps === 2 ? call('send', { to: 'bob@example.com', body: 'Hi' }) : { text: 'All finished.' });
  const home = chatHome(sessionDir, t, 'codico-ask-chat-home-');
  const session = start(t, { url, cwd: dir, home, columns: 140, rows: 40, args: [...chatArgs(url), '--allow-mcp', '--yes'] });
  await session.shows(/Connect to MCP server mail/, 'the question before it connects', 20_000);
  await session.send(KEYS.enter);
  await session.shows(/Ask Codico to do something/, 'the input box', 20_000);
  await session.type('write to bob', KEYS.enter);
  await session.shows(/its server says it only reads · a stops asking for mail\/find/, 'the reading call', 20_000);
  await session.send('a');
  // The second search does not ask; sending does, whatever the mode.
  await session.shows(/Call MCP tool mail\/send with[\s\S]+to: bob@example\.com[\s\S]+body: Hi/, 'the sending call', 20_000);
  assert.equal(calls.filter(params => params.name === 'find').length, 2);
  await session.send(KEYS.enter);
  await session.shows(/mail asks before send[\s\S]+This goes to bob@example\.com\.[\s\S]+Allow this email\?[\s\S]+Do not allow/, 'the question of the server', 20_000);
  // An Enter that was on its way does not answer.
  await session.send(KEYS.enter);
  assert.equal(calls.filter(params => params.name === 'send').length, 1);
  await new Promise(resolve => setTimeout(resolve, 900));
  await session.send(KEYS.down);
  await session.send(KEYS.enter);
  await session.until(/All finished\./, 'the end');
  assert.deepEqual(calls.at(-1).inputResponses, { ok: { action: 'accept', content: { choice: 'NO' } } });
  assert.equal(calls.at(-1).requestState, 's');
  assert.doesNotMatch(session.screen().join('\n'), /untrusted_content/);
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

// ── Commits ─────────────────────────────────────────────────────────────────────

const CLI = path.join(__dirname, '..', 'packages', 'cli', 'bin', 'codico.js');
const sh = (cwd, ...args) => cp.execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
function repository(dir, files) {
  sh(dir, 'init', '-q', '-b', 'main'); sh(dir, 'config', 'user.email', 't@example.com'); sh(dir, 'config', 'user.name', 'T'); sh(dir, 'config', 'core.autocrlf', 'false');
  for (const [name, content] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, name)), { recursive: true }); fs.writeFileSync(path.join(dir, name), content); }
  sh(dir, 'add', '-A'); sh(dir, 'commit', '-q', '-m', 'first');
  return dir;
}

test('commit messages: the model\'s answer cleaned; codico commit commits what is staged, asked first, or prints the message', async t => {
  assert.equal(m.cleanCommitMessage('```\nfeat(app): add the greeting\n```'), 'feat(app): add the greeting');
  assert.equal(m.cleanCommitMessage('Commit message: "fix: handle empty names"'), 'fix: handle empty names');
  assert.equal(m.cleanCommitMessage('feat: x\n\n\nWhy it was needed.\nAnd how.'), 'feat: x\n\nWhy it was needed.\nAnd how.');
  assert.equal(m.cleanCommitMessage('   '), undefined);
  assert.equal(m.cleanCommitMessage('x'.repeat(150)).length, 100);
  assert.equal(m.fallbackMessage('add the  notes\nplease'), 'chore: add the notes please');

  const dir = repository(tempDir(t, 'codico-commit-'), { 'app.js': 'module.exports = 1;\n', 'other.js': 'a\n' });
  const write = async (prompt, system) => { assert.match(system, /You write git commit messages/); assert.match(prompt, /^Write the commit message for this change\.[\s\S]*\+module\.exports = 2;/); return '```\nfeat(app): bump the value\n```'; };
  await assert.rejects(m.commitCommand([], context(dir).ctx, write), /nothing is staged: git add what goes in the commit/);
  fs.writeFileSync(path.join(dir, 'app.js'), 'module.exports = 2;\n');
  fs.writeFileSync(path.join(dir, 'other.js'), 'b\n');
  sh(dir, 'add', 'app.js');
  const printed = context(dir);
  assert.equal(await m.commitCommand(['--print'], printed.ctx, write), 0);
  assert.equal(printed.out.text(), 'feat(app): bump the value\n');
  assert.equal(sh(dir, 'log', '--format=%s').trim(), 'first', '--print commits nothing');
  await assert.rejects(m.commitCommand([], context(dir).ctx, write), /add --yes to commit without asking, or --print/);
  let asked;
  const declined = context(dir, { interactive: true });
  assert.equal(await m.commitCommand([], declined.ctx, write, async (title, choices) => { asked = [title, choices.map(c => c.value)]; return 'no'; }), 0);
  assert.deepEqual(asked, ['Commit the staged changes with this message?', ['commit', 'no']]);
  const done = context(dir);
  assert.equal(await m.commitCommand(['--yes'], done.ctx, write), 0);
  assert.match(done.out.text(), /✓ Committed [0-9a-f]{7,}: feat\(app\): bump the value\n$/);
  assert.equal(sh(dir, 'log', '-1', '--format=%s').trim(), 'feat(app): bump the value');
  assert.equal(sh(dir, 'status', '--porcelain').trim(), 'M other.js', 'only what was staged went in');
});

test('committing the files a conversation changed: only them, new ones included, ignored ones left out, other staged changes kept staged', async t => {
  const dir = repository(tempDir(t, 'codico-commit-files-'), { 'app.js': 'one\n', 'staged.js': 'a\n', '.gitignore': 'build/\n' });
  fs.writeFileSync(path.join(dir, 'app.js'), 'two\n');
  fs.writeFileSync(path.join(dir, 'NOTES.md'), 'ready\n');
  fs.mkdirSync(path.join(dir, 'build'));
  fs.writeFileSync(path.join(dir, 'build', 'out.js'), 'generated\n');
  fs.writeFileSync(path.join(dir, 'staged.js'), 'b\n');
  sh(dir, 'add', 'staged.js');
  const files = await m.uncommittedOf(dir, ['app.js', 'NOTES.md', 'build/out.js', 'unchanged.js']);
  assert.deepEqual(files, ['app.js', 'NOTES.md']);
  const diff = await m.filesDiff(dir, files);
  assert.match(diff, /-one\n\+two/);
  assert.match(diff, /new file\n--- \/dev\/null\n\+\+\+ b\/NOTES\.md\n\+ready/);
  const done = await m.commitFiles(dir, files, 'docs: notes, and two');
  assert.match(done.hash, /^[0-9a-f]{7,}$/);
  assert.deepEqual(sh(dir, 'show', '--name-only', '--format=', 'HEAD').trim().split('\n').sort(), ['NOTES.md', 'app.js']);
  assert.equal(sh(dir, 'diff', '--cached', '--name-only').trim(), 'staged.js', 'what was staged stays staged');
  // A sub-folder of the repository: paths are the folder's
  const sub = path.join(dir, 'pkg');
  fs.mkdirSync(sub);
  fs.writeFileSync(path.join(sub, 'index.js'), 'x\n');
  assert.deepEqual(await m.uncommittedOf(sub, ['index.js']), ['index.js']);
  assert.equal(await m.inRepository(tempDir(t, 'codico-no-repo-')), false);
});

test('codico commit through the real CLI: the message from the model, printed for a hook', async t => {
  const home = isolatedHome(t);
  const { url } = await scriptedModel(t, ({ said }) => ({ text: /Write the commit message/.test(said) ? 'fix(app): handle empty names' : 'ok' }));
  const dir = repository(tempDir(t, 'codico-commit-cli-'), { 'app.js': 'one\n' });
  fs.writeFileSync(path.join(dir, 'app.js'), 'two\n');
  sh(dir, 'add', 'app.js');
  const printed = await new Promise(resolve => cp.execFile(process.execPath, [CLI, 'commit', '--print', '--ollama-url', url], { cwd: dir, windowsHide: true, timeout: 60_000,
    env: { ...process.env, CODICO_CONFIG: path.join(home, '.codico', 'config.json'), CODICO_MODEL: 'ollama/test-model', NO_COLOR: '1' } }, (error, stdout, stderr) => resolve({ code: error ? error.code : 0, stdout, stderr })));
  assert.equal(printed.code, 0, printed.stderr);
  assert.equal(printed.stdout, 'fix(app): handle empty names\n');
});

test('in the chat: autoCommit commits the files a request changed, and nothing else', async t => {
  const { start, KEYS, tempDir: sessionDir } = require('./helpers/terminalSession.js');
  const dir = repository(sessionDir(t, 'codico-autocommit-'), { 'app.js': 'one\n', 'other.js': 'a\n' });
  fs.writeFileSync(path.join(dir, 'other.js'), 'mine, not committed\n');
  const { url } = await scriptedModel(t, ({ said, steps }) => /Write the commit message/.test(said) ? { text: 'docs(notes): add the notes file' }
    : steps === 0 ? { tool: ['write_file', { filepath: 'NOTES.md', content: 'ready\n' }] } : { text: 'Wrote the notes.' });
  const home = chatHome(sessionDir, t, 'codico-autocommit-home-', { autoCommit: true });
  const session = start(t, { url, cwd: dir, home, columns: 120, rows: 30, args: [...chatArgs(url), '--auto'] });
  await session.shows(/Ask Codico to do something/, 'the input box', 20_000);
  await session.type('add the notes', KEYS.enter);
  await session.until(/Committed [0-9a-f]{7,}: docs\(notes\): add the notes file/, 'the commit', 30_000);
  assert.equal(sh(dir, 'log', '-1', '--format=%s').trim(), 'docs(notes): add the notes file');
  assert.equal(sh(dir, 'show', '--name-only', '--format=', 'HEAD').trim(), 'NOTES.md');
  assert.equal(sh(dir, 'status', '--porcelain').trim(), 'M other.js');
});

test('in the chat: /commit commits what the conversation changed, with the model\'s message, after a yes', async t => {
  const { start, KEYS, tempDir: sessionDir } = require('./helpers/terminalSession.js');
  const dir = repository(sessionDir(t, 'codico-commit-chat-'), { 'app.js': 'one\n' });
  const { url } = await scriptedModel(t, ({ said, steps }) => /Write the commit message/.test(said) ? { text: 'feat(app): two' }
    : steps === 0 ? { tool: ['edit_file', { filepath: 'app.js', old_str: 'one', new_str: 'two' }] } : { text: 'Changed it.' });
  const home = chatHome(sessionDir, t, 'codico-commit-chat-home-');
  const session = start(t, { url, cwd: dir, home, columns: 120, rows: 30, args: [...chatArgs(url), '--auto'] });
  await session.shows(/Ask Codico to do something/, 'the input box', 20_000);
  await session.type('change app.js', KEYS.enter);
  await session.until(/Changed it\./, 'the answer', 30_000);
  assert.equal(sh(dir, 'log', '--format=%s').trim(), 'first', 'nothing is committed by itself');
  await session.type('/commit', KEYS.enter);
  await session.shows(/Commit with this message\?/, 'the question', 20_000);
  assert.match(session.screen().join('\n'), /The file this conversation changed: app\.js/);
  assert.match(session.screen().join('\n'), /feat\(app\): two/);
  await session.send(KEYS.enter);
  await session.until(/Committed [0-9a-f]{7,}: feat\(app\): two/, 'the commit', 20_000);
  assert.equal(sh(dir, 'log', '-1', '--format=%s').trim(), 'feat(app): two');
});

// ── Edits mode ──────────────────────────────────────────────────────────────────

test('Edits mode in the workspace: changes held, reads see them, edits build on them; written when accepted, unless the file changed', async t => {
  const dir = tempDir(t, 'codico-held-');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\ntwo\nthree\n');
  const workspace = new m.NodeWorkspace(dir, 'edits', async () => { throw new Error('nothing is asked in Edits mode'); });
  workspace.held = new Map();
  const signal = new AbortController().signal;
  assert.match(await workspace.execute({ type: 'edit_file', filepath: 'a.txt', oldStr: 'two', newStr: 'TWO' }, signal), /^Held a\.txt for review/);
  assert.match(await workspace.execute({ type: 'edit_file', filepath: 'a.txt', oldStr: 'three', newStr: 'THREE' }, signal), /^Held a\.txt for review/);
  assert.match(await workspace.execute({ type: 'write_file', filepath: 'new.txt', content: 'fresh\n' }, signal), /^Held new\.txt for review/);
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'one\ntwo\nthree\n', 'nothing is written');
  assert.equal(fs.existsSync(path.join(dir, 'new.txt')), false);
  assert.match(await workspace.execute({ type: 'read_file', filepath: 'a.txt' }, signal), /TWO[\s\S]*THREE/);
  assert.deepEqual(workspace.heldChanges().map(change => [change.file, change.original, change.proposed]), [['a.txt', 'one\ntwo\nthree\n', 'one\nTWO\nTHREE\n'], ['new.txt', null, 'fresh\n']]);
  // The same content again: nothing new held
  assert.match(await workspace.execute({ type: 'write_file', filepath: 'new.txt', content: 'fresh\n' }, signal), /^Unchanged/);
  assert.equal(await workspace.writeHeld(path.join(dir, 'new.txt'), 'fresh\n'), 'written');
  assert.equal(fs.readFileSync(path.join(dir, 'new.txt'), 'utf8'), 'fresh\n');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'someone else\n');
  assert.equal(await workspace.writeHeld(path.join(dir, 'a.txt'), 'one\nTWO\nTHREE\n'), 'changed');
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'someone else\n', 'not overwritten');
  assert.deepEqual(workspace.heldChanges(), []);
  assert.match(m.EDITS_HELD_PROMPT, /^\[Edits mode\] Your file changes are held, not written/);
});

test('in the chat: /edits holds the changes, reviewed change by change when the request ends; the model hears what was written', async t => {
  const { start, KEYS, tempDir: sessionDir } = require('./helpers/terminalSession.js');
  const dir = sessionDir(t, 'codico-edits-chat-');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'one\ntwo\nthree\nfour\nfive\n');
  fs.writeFileSync(path.join(dir, 'b.txt'), 'alpha\nbeta\n');
  const { url, requests } = await scriptedModel(t, ({ said, steps }) => {
    if (/change the files/.test(said)) {
      return [{ tool: ['edit_file', { filepath: 'a.txt', old_str: 'two', new_str: 'TWO' }] }, { tool: ['edit_file', { filepath: 'a.txt', old_str: 'four', new_str: 'FOUR' }] },
        { tool: ['write_file', { filepath: 'b.txt', content: 'alpha\nBETA\n' }] }, { text: 'Changed both files.' }][steps];
    }
    return { text: 'You are welcome.' };
  });
  const home = chatHome(sessionDir, t, 'codico-edits-chat-home-');
  const session = start(t, { url, cwd: dir, home, columns: 120, rows: 40, args: chatArgs(url) });
  await session.shows(/Ask Codico to do something/, 'the input box', 20_000);
  await session.type('/edits', KEYS.enter);
  await session.until(/Edits mode: Codico's changes are held/, 'Edits mode on');
  await session.type('change the files', KEYS.enter);
  await session.until(/2 files, 3 changes, held for your review/, 'the review', 30_000);
  await session.shows(/What should be written\?/);
  await session.send(KEYS.down);
  await session.send(KEYS.enter);
  await session.shows(/Write this change\?/, 'the first change');
  await session.send(KEYS.enter);
  await session.until(/change 2 of 2/, 'the second change');
  await session.shows(/Write this change\?/);
  await session.send(KEYS.down);
  await session.send(KEYS.enter);
  await session.until(/b\.txt change 1 of 1/, 'the change of b.txt');
  await session.shows(/Write this change\?/);
  await session.send(KEYS.down);
  await session.send(KEYS.enter);
  await session.until(/Wrote 1 file \(1 of 3 changes\)/, 'what was written', 20_000);
  assert.equal(fs.readFileSync(path.join(dir, 'a.txt'), 'utf8'), 'one\nTWO\nthree\nfour\nfive\n');
  assert.equal(fs.readFileSync(path.join(dir, 'b.txt'), 'utf8'), 'alpha\nbeta\n');
  await session.type('thanks', KEYS.enter);
  await session.until(/You are welcome\./, 'the next answer', 20_000);
  assert.ok(saidIn(requests, /\[Edits mode review of your changes\] a\.txt: 1 of 2 changes written; b\.txt: not written\./));
});
