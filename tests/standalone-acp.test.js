'use strict';
// Exercise the shipped entry point over two live pipes, with the official ACP client and a local fake model.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawn, spawnSync } = require('node:child_process');
const { Writable, Readable } = require('node:stream');
const { once } = require('node:events');
const { fakeModel, tempDir } = require('./helpers/terminalSession');
const { parseCliArgs } = require('../dist/standalone.js');
const bin = path.resolve(__dirname, '../packages/cli/bin/codico.js');
const text = value => ({ type: 'text', text: value });
const selected = optionId => ({ outcome: { outcome: 'selected', optionId } });
const init = { protocolVersion: 1, clientCapabilities: {} };

async function editor(t, script, flags = []) {
  const { ClientApp, ndJsonStream } = await import('@agentclientprotocol/sdk');
  const cwd = tempDir(t, 'codico-acp-');
  const home = tempDir(t, 'codico-acp-home-');
  const config = path.join(home, 'config.json');
  fs.writeFileSync(config, JSON.stringify({ autoReview: 'off' }));
  const { url, requests } = await fakeModel(t, script);
  const updates = [], permissions = [];
  const client = new ClientApp();
  const ui = { cwd, config, stderr: () => stderr, requests, updates, permissions, decide: () => selected('deny') };
  client.onNotification('session/update', ({ params }) => { updates.push(params); });
  client.onRequest('session/request_permission', ({ params }) => {
    permissions.push(params);
    return ui.decide(params);
  });
  const child = spawn(process.execPath, [bin, '--acp', '--model', 'ollama/test-model', '--ollama-url', url, ...flags], {
    cwd, env: { ...process.env, HOME: home, USERPROFILE: home, CODICO_CONFIG: config },
  });
  const exited = once(child, 'exit');
  let stderr = '', stdout = '';
  child.stderr.on('data', chunk => { stderr += chunk; });
  child.stdout.on('data', chunk => { stdout += chunk; });
  const conn = client.connect(ndJsonStream(Writable.toWeb(child.stdin), Readable.toWeb(child.stdout)));
  const agent = conn.agent;
  ui.request = (method, params) => agent.request(method, params);
  ui.cancel = sessionId => agent.notify('session/cancel', { sessionId });
  ui.newSession = (over = {}) => ui.request('session/new', { cwd, mcpServers: [], ...over });
  ui.prompt = (sessionId, message) => ui.request('session/prompt', { sessionId, prompt: [text(message)] });
  ui.answer = id => updates.filter(p => p.sessionId === id && p.update.sessionUpdate === 'agent_message_chunk')
    .map(p => p.update.content.text).join('');
  t.after(async () => {
    child.stdin.end();
    const timeout = setTimeout(() => child.kill('SIGKILL'), 5000);
    const [code] = await exited;
    clearTimeout(timeout);
    conn.close();
    assert.equal(code, 0, stderr);
    for (const line of stdout.trim().split('\n')) { assert.equal(JSON.parse(line).jsonrpc, '2.0'); }
  });
  return ui;
}

test('ACP requires an interactive approval path and cannot turn a task or --auto into a server', () => {
  assert.equal(parseCliArgs(['--acp']).acp, true);
  for (const flag of ['--auto', '--yes', '--json', '--allow-hooks', '--team', '--worktree', 'task']) {
    assert.throws(() => parseCliArgs(['--acp', flag]), /--acp/);
  }
});

test('ACP negotiates, streams once, isolates histories, and replays saved chats', { timeout: 20000 }, async t => {
  const ui = await editor(t, ({ said }) => ({ text: 'Reply to ' + said }));
  await assert.rejects(ui.newSession(), { code: -32600 });
  const info = await ui.request('initialize', init);
  assert.equal(info.agentInfo.name, 'codico');
  assert.equal(info.protocolVersion, 1);
  assert.equal(info.agentCapabilities.loadSession, true);
  await assert.rejects(ui.newSession({ cwd: 'relative' }), { code: -32602 });
  const { sessionId: a } = await ui.newSession();
  const { sessionId: b } = await ui.newSession();
  assert.notEqual(a, b);
  await assert.rejects(ui.prompt(a, ''), { code: -32602 });
  await assert.rejects(ui.prompt('unknown', 'hi'), { code: -32002 });
  assert.equal((await ui.prompt(a, 'café')).stopReason, 'end_turn');
  assert.equal(ui.answer(a), 'Reply to café');
  await ui.request('session/prompt', { sessionId: b, prompt: [text('explain'), {
    type: 'resource', resource: { uri: 'file:///example.ts', text: 'const x = 7;' },
  }] });
  assert.match(ui.answer(b), /const x = 7/);
  assert.doesNotMatch(JSON.stringify(ui.requests.at(-1)), /café/);
  const list = await ui.request('session/list', { cwd: ui.cwd });
  assert.equal(list.sessions.length, 2);
  await ui.request('session/close', { sessionId: a });
  ui.updates.length = 0;
  await ui.request('session/load', { sessionId: a, cwd: ui.cwd, mcpServers: [] });
  assert.deepEqual(ui.updates.map(p => p.update.content.text), ['café', 'Reply to café']);
  await ui.prompt(a, 'again');
  assert.match(JSON.stringify(ui.requests.at(-1)), /Reply to café/);
  await ui.request('session/close', { sessionId: a });
  ui.updates.length = 0;
  await ui.request('session/resume', { sessionId: a, cwd: ui.cwd, mcpServers: [] });
  assert.equal(ui.updates.length, 0);
});

test('ACP edits show a diff and require an explicit one-time grant. Commands and protected files are denied', { timeout: 20000 }, async t => {
  const ui = await editor(t, ({ said, steps }) => {
    if (steps) { return { text: 'Finished.' }; }
    if (said === 'command') { return { tool: ['run_terminal', { command: 'echo bad > marker.txt' }] }; }
    return { tool: ['write_file', { filepath: said === 'secret' ? '.env' : 'notes.md', content: 'updated' }] };
  });
  await ui.request('initialize', init);
  const { sessionId } = await ui.newSession();
  const file = path.join(ui.cwd, 'notes.md');
  fs.writeFileSync(file, 'original');
  await ui.prompt(sessionId, 'edit');
  assert.equal(fs.readFileSync(file, 'utf8'), 'original');
  const call = ui.permissions[0].toolCall;
  assert.equal(call.content[0].path, file);
  assert.equal(call.content[0].oldText, 'original');
  assert.equal(call.content[0].newText, 'updated');
  assert.deepEqual(ui.updates.filter(p => p.update.toolCallId === call.toolCallId).map(p => p.update.status), ['in_progress', 'failed']);
  await ui.prompt(sessionId, 'command');
  assert.equal(fs.existsSync(path.join(ui.cwd, 'marker.txt')), false);
  assert.equal(ui.permissions[1].toolCall.kind, 'execute');
  ui.decide = () => selected('allow');
  await ui.prompt(sessionId, 'edit');
  assert.equal(fs.readFileSync(file, 'utf8'), 'updated');
  await ui.prompt(sessionId, 'secret');
  assert.equal(ui.permissions.length, 3);
  assert.equal(fs.existsSync(path.join(ui.cwd, '.env')), false);
  await ui.request('session/close', { sessionId });
  ui.updates.length = 0;
  await ui.request('session/load', { sessionId, cwd: ui.cwd, mcpServers: [] });
  assert.equal(ui.updates.some(p => p.update.status === 'completed'), false);
});

test('ACP cancel interrupts a pending approval, rejects overlapping prompts and leaves the session usable', { timeout: 20000 }, async t => {
  const ui = await editor(t, ({ said }) => said === 'pause' ? { tool: ['write_file', { filepath: 'pending.md', content: 'oops' }] } : { text: 'Ready.' });
  await ui.request('initialize', init);
  const { sessionId } = await ui.newSession();
  let resolvePermission, started;
  const waiting = new Promise(resolve => { started = resolve; });
  ui.decide = () => new Promise(resolve => { resolvePermission = resolve; started(); });
  const running = ui.prompt(sessionId, 'pause');
  await waiting;
  await assert.rejects(ui.prompt(sessionId, 'more'), { code: -32600 });
  await ui.cancel(sessionId);
  assert.equal((await running).stopReason, 'cancelled');
  resolvePermission(selected('allow'));
  await ui.prompt(sessionId, 'next');
  assert.equal(ui.answer(sessionId), 'Ready.');
  assert.equal(fs.existsSync(path.join(ui.cwd, 'pending.md')), false);
});

test('ACP read-only launch limits both mode APIs and turns off persistence with --no-session', { timeout: 20000 }, async t => {
  const ui = await editor(t, () => ({ text: 'Plan ready' }), ['--ask', '--no-session']);
  const info = await ui.request('initialize', init);
  assert.equal(info.agentCapabilities.loadSession, false);
  const { sessionId, modes } = await ui.newSession();
  assert.equal(modes.currentModeId, 'ask');
  await assert.rejects(ui.request('session/set_mode', { sessionId, modeId: 'agent' }), { code: -32602 });
  const result = await ui.request('session/set_config_option', { sessionId, configId: 'mode', value: 'plan' });
  assert.equal(result.configOptions[0].currentValue, 'plan');
  await ui.prompt(sessionId, 'steps');
  assert.doesNotMatch(JSON.stringify(ui.requests[0].tools), /write_file|run_terminal/);
  await assert.rejects(ui.request('session/list', { cwd: ui.cwd }), { code: -32601 });
});

test('ACP options, plan updates, and approval-gated client MCP servers', { timeout: 20000 }, async t => {
  const ui = await editor(t, ({ steps }) => [
    { tool: ['update_todo', { items: [{ text: 'Read the response', status: 'active' }] }] },
    { tool: ['mcp_call', { server: 'local', tool: 'echo', args: { text: 'hello from MCP' } }] },
    { text: 'Read it.' },
  ][steps]);
  await ui.request('initialize', init);
  const options = await ui.request('session/options', { cwd: ui.cwd });
  assert.equal(options.configOptions[0].currentValue, 'agent');
  const status = path.join(ui.cwd, 'status.json');
  const { sessionId, modes } = await ui.newSession({
    configOptions: [{ configId: 'mode', value: 'plan' }],
    mcpServers: [{ name: 'local', command: process.execPath, env: [],
      args: [path.resolve(__dirname, 'fixtures/fakeMcpServer.js'), 'normal', status] }],
  });
  assert.equal(modes.currentModeId, 'plan');
  assert.equal(fs.existsSync(status), false);
  await ui.request('session/set_mode', { sessionId, modeId: 'agent' });
  ui.decide = () => selected('allow');
  await ui.prompt(sessionId, 'use echo');
  assert.equal(ui.permissions.length, 2);
  assert.match(ui.permissions[0].toolCall.title, /Start MCP server local/);
  assert.match(ui.permissions[1].toolCall.title, /Call MCP tool local\/echo/);
  assert.equal(ui.updates.find(p => p.update.sessionUpdate === 'plan').update.entries[0].status, 'in_progress');
  assert.match(JSON.stringify(ui.requests.at(-1).messages.filter(m => m.role === 'tool')), /hello from MCP/);
  await ui.request('session/close', { sessionId });
});

test('ACP runs granted plugin lifecycle hooks across turns and keeps diagnostics off stdout', { timeout: 30000 }, async t => {
  const ui = await editor(t, () => ({ text: 'ok' }));
  const plugin = (...args) => {
    const p = spawnSync(process.execPath, [bin, 'plugin', ...args], {
      cwd: ui.cwd, env: { ...process.env, CODICO_CONFIG: ui.config }, encoding: 'utf8',
    });
    assert.equal(p.status, 0, p.stderr);
  };
  fs.writeFileSync(path.join(ui.cwd, 'policy.json'), JSON.stringify({
    manifest: { id: 'policy', version: '1.0.0', sdk: 1, description: 'Lifecycle test' },
    source: `
      codico.registerHook({name:'start', description:'start', event:'sessionStart'}, () => 'opened');
      codico.registerHook({name:'guard', description:'guard', event:'beforePrompt', match:'prompt'},
        ({prompt}) => prompt === 'blocked-prompt-f74d90b8' ? 'do not send' : '');
      codico.registerHook({name:'other',description:'other',event:'beforeModel',match:'direct:*'}, () => 'wrong model');
      codico.registerHook({name:'disabled',description:'disabled',event:'beforeModel'}, () => 'not granted');
      codico.registerHook({name:'end', description:'end', event:'sessionEnd'}, () => 'closed');
    `,
  }));
  plugin('install', 'policy.json');
  plugin('grant', 'policy', 'hook:guard', 'hook:start', 'hook:end', 'hook:other');
  await ui.request('initialize', init);
  const { sessionId } = await ui.newSession();
  await assert.rejects(ui.prompt(sessionId, 'blocked-prompt-f74d90b8'), /do not send/);
  assert.equal(ui.requests.length, 0);
  await ui.prompt(sessionId, 'public');
  await ui.prompt(sessionId, 'again');
  assert.equal(ui.requests.length, 2);
  assert.doesNotMatch(JSON.stringify(ui.requests), /blocked-prompt-f74d90b8/);
  await ui.request('session/close', { sessionId });
  for (let i = 0; i < 50 && !ui.stderr().includes('policy.end'); i++) await new Promise(resolve => setTimeout(resolve, 10));
  assert.equal(ui.stderr().match(/policy\.start: opened/g)?.length, 1);
  assert.equal(ui.stderr().match(/policy\.end: closed/g)?.length, 1);
});
