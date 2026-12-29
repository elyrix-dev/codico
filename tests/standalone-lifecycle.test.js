'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { tempDir } = require('./helpers/terminalSession');
const { StandaloneAgent, CliHooks } = require('../dist/standalone');
const bin = path.resolve(__dirname, '../packages/cli/bin/codico.js');
const sample = path.resolve(__dirname, '../examples/plugins/workbench');

function fixture(t) {
  const cwd = tempDir(t, 'lifecycle-');
  const home = tempDir(t, 'lifecycle-home-');
  fs.mkdirSync(path.join(cwd, '.codico'));
  const env = { ...process.env, HOME: home, USERPROFILE: home, CODICO_CONFIG: path.join(home, 'config.json') };
  const exec = (...args) => {
    const child = spawnSync(process.execPath, [bin, ...args], { cwd, env, encoding: 'utf8', timeout: 30000 });
    assert.ifError(child.error);
    return child;
  };
  const plugin = (...args) => {
    const p = exec('plugin', ...args, '--json');
    assert.equal(p.status, 0, p.stderr);
  };
  const write = (name, data) => fs.writeFileSync(path.join(cwd, name), data);
  const hooks = (...events) => write('.codico/hooks.json', JSON.stringify({ hooks: events.map(event =>
    ({ command: 'node record.cjs', ...(typeof event === 'string' ? { event } : event) })) }));
  write('record.cjs', `
    const fs = require('node:fs');
    const data = JSON.parse(fs.readFileSync(process.env.CODICO_HOOK_INPUT, 'utf8'));
    if (data.event !== process.env.CODICO_HOOK_EVENT) throw Error('mismatched hook');
    fs.appendFileSync('events.log', JSON.stringify(data) + '\\n');
  `);
  const log = () => fs.readFileSync(path.join(cwd, 'events.log'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  return { cwd, home, env, exec, plugin, write, hooks, log };
}

function recorder(t, stream, options = {}, handle = () => '') {
  const events = [];
  const agent = new StandaloneAgent({ cwd: tempDir(t, 'hooks-'), model: 'mock', stream,
    hooks: { before: async () => '', after: async () => '',
      lifecycle: async input => { events.push(input); return handle(input); } }, ...options });
  return { events, agent };
}

const names = events => events.map(e => e.event);
const call = (name, args) => ({ type: 'native_tool', call: { name, arguments: args } });
const text = value => ({ type: 'content', text: value });

test('lifecycle shell hooks run with explicit approval, match tools and isolate protocol output', t => {
  const f = fixture(t);
  f.plugin('install', sample);
  f.plugin('grant', 'workbench', 'provider:demo', 'tool:slug');
  f.hooks('sessionStart', 'beforePrompt', 'beforeModel', 'afterModel',
    { event: 'beforeTool', match: 'read_*' }, { event: 'beforeTool', match: 'plugin_*' },
    'afterTool', 'afterPrompt', 'stop', 'sessionEnd');
  const args = ['agent', '--no-session', '--no-stdin', '--json', '--model', 'plugin:workbench.demo/offline', 'Make A Slug'];
  const first = f.exec(...args, '--yes');
  assert.equal(first.status, 0, first.stderr);
  assert.equal(fs.existsSync(path.join(f.cwd, 'events.log')), false);
  const result = f.exec(...args, '--allow-hooks');
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout.trim().split('\n').map(s => JSON.parse(s)).at(-1).text, 'Slug is make-a-slug');
  const events = f.log();
  assert.deepEqual(names(events), ['sessionStart', 'beforePrompt', 'beforeModel', 'afterModel', 'beforeTool',
    'afterTool', 'beforeModel', 'afterModel', 'afterPrompt', 'stop', 'sessionEnd']);
  assert.ok(events[0].sessionId && events[1].turnId);
  assert.ok(events.every(e => e.sessionId === events[0].sessionId));
  assert.ok(events.slice(1, -1).every(e => e.turnId === events[1].turnId));
  assert.equal(events[1].prompt, 'Make A Slug');
  assert.equal(events[4].tool, 'plugin_call');
  assert.equal(events[4].input.tool, 'workbench.slug');
  assert.equal(events[4].callId, events[5].callId);
  assert.equal(events[9].status, 'success');
});

test('shell beforePrompt fails closed before history or provider access and stop records denial', async t => {
  const f = fixture(t);
  f.hooks({ event: 'beforePrompt', command: 'node -e "console.log(123);process.exit(4)"' }, 'stop');
  let calls = 0;
  const agent = new StandaloneAgent({ cwd: f.cwd, model: 'mock', hooks: new CliHooks(f.cwd, undefined, true),
    stream: async function* () { calls++; yield text('should not run'); } });
  await assert.rejects(agent.run('private input'), /Denied: beforePrompt.*exit 4/);
  assert.equal(calls, 0);
  assert.deepEqual(agent.history, []);
  assert.equal(f.log().at(0).status, 'denied');
});

test('beforeTool veto covers reads, and a denied write has permission and tool failure events', async t => {
  let n = 0;
  const { agent, events } = recorder(t, async function* () {
    if (++n === 1) yield call('read_file', { filepath: 'source.js' });
    else if (n === 2) yield call('write_file', { filepath: 'new.js', content: 'abc' });
    else yield text('Finished');
  }, { permissions: 'edits', approve: async () => false }, input =>
    input.event === 'beforeTool' && input.subject === 'read_file' ? 'read blocked' : '');
  await agent.run('do the work');
  const errors = events.filter(e => e.event === 'toolError');
  assert.equal(errors.length, 2);
  assert.match(errors[0].output, /Denied: beforeTool hook: read blocked/);
  assert.equal(errors[1].status, 'denied');
  assert.deepEqual(events.filter(e => e.event.startsWith('permission')).map(e => [e.event, e.subject, e.status]),
    [['permissionRequest', 'write', undefined], ['permissionResult', 'write', 'denied']]);
  assert.ok(!names(events).includes('afterTool'));
  assert.ok(!fs.existsSync(path.join(agent.workspace.cwd, 'new.js')));
});

test('observer errors preserve the answer and stop runs once per error or cancellation', async t => {
  const controller = new AbortController();
  let n = 0;
  const { agent, events } = recorder(t, async function* () {
    if (++n === 1) yield text('ok');
    else if (n === 2) throw Error('provider failed');
    else { controller.abort(); yield text('interrupted'); }
  }, {}, input => { if (input.event === 'afterPrompt' || input.event === 'stop') throw Error('observer failed'); return ''; });
  assert.equal(await agent.run('one'), 'ok');
  await assert.rejects(agent.run('two'), /provider failed/);
  await assert.rejects(agent.run('three', controller.signal));
  const stops = events.filter(e => e.event === 'stop');
  assert.deepEqual(stops.map(e => e.status), ['success', 'error', 'cancelled']);
  assert.equal(new Set(stops.map(e => e.turnId)).size, 3);
  assert.equal(events.filter(e => e.event === 'afterModel')[1].status, 'error');
});

test('beforeModel refusal cannot trigger failover or send a request', async t => {
  const { agent, events } = recorder(t, async function* () { throw Error('transport called'); },
    { onModelFailure: async () => { throw Error('unexpected failover'); } },
    input => input.event === 'beforeModel' ? 'rate limit' : '');
  await assert.rejects(agent.run('run'), /Denied: beforeModel/);
  assert.deepEqual(names(events), ['beforePrompt', 'beforeModel', 'stop']);
  assert.equal(events.at(-1).status, 'denied');
});

test('compaction events wrap actual summary calls, including a refusal before history changes', async t => {
  let deny = true;
  const { agent, events } = recorder(t, async function* () {
    yield text('Earlier work on the project included three small changes. Tests passed. Keep the latest request open. '.repeat(3));
  }, { contextWindow: 4000, summaryModel: 'small' }, e => e.event === 'beforeCompact' && deny ? 'no summary' : '');
  assert.equal(await agent.compact(), false);
  for (let i = 0; i < 3; i++) agent.history.push({ role: 'user', content: 'step ' + i }, { role: 'assistant', content: 'x'.repeat(9000) });
  await assert.rejects(agent.compact(), /no summary/);
  assert.equal(agent.history.length, 6);
  deny = false;
  assert.equal(await agent.compact(), true);
  assert.deepEqual(names(events), ['beforeCompact', 'beforeCompact', 'beforeModel', 'afterModel', 'afterCompact']);
  assert.equal(events[2].purpose, 'compact');
  assert.equal(events[2].model, 'small');
  assert.ok(events.at(-1).tokens > 0);
});

test('a delegated helper emits one start and stop without duplicating the parent lifecycle', async t => {
  let n = 0;
  const { agent, events } = recorder(t, async function* () {
    if (++n === 1) yield call('delegate', { task: 'inspect' });
    else yield text('ok');
  });
  await agent.run('delegate');
  assert.deepEqual(names(events).filter(name => ['beforePrompt', 'subagentStart', 'subagentStop', 'stop'].includes(name)),
    ['beforePrompt', 'subagentStart', 'subagentStop', 'stop']);
  assert.equal(events.find(e => e.event === 'subagentStop').status, 'success');
});

test('chat /new ends the previous session once and starts a new session even without persistence', async t => {
  const { start, fakeModel, KEYS } = require('./helpers/terminalSession');
  const f = fixture(t);
  f.hooks('sessionStart', 'sessionEnd');
  const { url } = await fakeModel(t, () => ({ text: 'unused' }));
  const chat = start(t, { cwd: f.cwd, home: f.home, args: ['--model', 'ollama/test-model', '--ollama-url', url,
    '--no-session', '--allow-commands', '--allow-hooks'] });
  await chat.until(/\? shortcuts/);
  await chat.type('/new', KEYS.enter);
  await chat.until(/Started a new conversation/);
  await chat.type('/exit', KEYS.enter);
  assert.equal(await chat.exited, 0);
  const events = f.log();
  assert.deepEqual(names(events), ['sessionStart', 'sessionEnd', 'sessionStart', 'sessionEnd']);
  assert.deepEqual(events.map(e => e.subject), ['new', 'switch', 'new', 'close']);
  assert.equal(events[0].sessionId, events[1].sessionId);
  assert.notEqual(events[0].sessionId, events[2].sessionId);
  assert.equal(events[2].sessionId, events[3].sessionId);
});

test('the shipped lifecycle example reports a stop separately from the agent JSON', t => {
  const f = fixture(t);
  f.plugin('install', path.resolve(__dirname, '../examples/plugins/lifecycle'));
  f.plugin('grant', 'lifecycle', 'hook:summary');
  f.plugin('install', sample);
  f.plugin('grant', 'workbench', 'provider:demo');
  const result = f.exec('agent', '--model', 'plugin:workbench.demo/offline', '--no-stdin', '--no-session', '--json', 'demo');
  assert.equal(result.status, 0, result.stderr);
  assert.match(result.stderr, /lifecycle.summary: Turn success/);
  assert.doesNotMatch(result.stdout, /lifecycle.summary/);
  assert.equal(JSON.parse(result.stdout.trim().split('\n').at(-1)).ok, true);
});
