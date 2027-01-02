'use strict';
// Commands that run on while the agent works (run_terminal with background: true), and the background_command tool.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const m = require('../dist/standalone.js');
const { KEYS, fakeModel, start, tempDir } = require('./helpers/terminalSession.js');

const signal = new AbortController().signal;
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
/** A project with a check that says "working" and ends when the file "go" holds its exit code. */
function project(t) {
  const cwd = tempDir(t, 'codico-background-');
  fs.writeFileSync(path.join(cwd, 'check.test.js'), `const fs = require('fs');
console.log('working');
setInterval(() => { let code = ''; try { code = fs.readFileSync('go', 'utf8'); } catch {} if (code) { console.log('tests 3, pass 3, fail 0 (code ' + code + ')'); process.exit(Number(code)); } }, 30);
`);
  fs.writeFileSync(path.join(cwd, 'app.js'), 'one\n');
  return cwd;
}
const CHECK = 'node check.test.js';
const end = (cwd, code = '0') => fs.writeFileSync(path.join(cwd, 'go'), code);
const alive = pid => { try { process.kill(pid, 0); return true; } catch { return false; } };
/** An agent whose model is `steps`: each gives a reply from the request, in turn. */
async function agentWith(t, cwd, steps, config = {}) {
  const { url, requests } = await fakeModel(t, ({ sent }) => steps[Math.min(requests.length, steps.length) - 1](sent));
  const events = [];
  return { requests, events, agent: new m.StandaloneAgent({ cwd, model: 'ollama/test-model', ollamaUrl: url, permissions: 'all', contextWindow: 100_000, approve: async () => true, onEvent: event => events.push(event), ...config }) };
}
const run = (command, background = true) => ({ tool: ['run_terminal', { command, background }] });
const use = (action, more = {}) => ({ tool: ['background_command', { action, ...more }] });
const say = text => ({ text });
const last = request => { const { content } = request.messages.at(-1); return typeof content === 'string' ? content : JSON.stringify(content); };

test('both tools, called natively or written as text as a Claude Code login writes them', () => {
  const native = (name, args) => m.nativeToolCallToToolCall({ name, arguments: args });
  assert.deepEqual(native('run_terminal', { command: 'npm test', background: true }), { type: 'run_terminal', command: 'npm test', background: true });
  assert.deepEqual(native('run_terminal', { command: 'npm test', background: false }), { type: 'run_terminal', command: 'npm test' });
  assert.deepEqual(native('background_command', { action: 'wait', id: 'c1', seconds: 30, until: 'ready' }), { type: 'background_command', action: 'wait', id: 'c1', seconds: 30, until: 'ready' });
  assert.deepEqual(native('background_command', { action: 'kill', id: 2 }), { type: 'background_command', action: 'stop', id: 'c2' });
  assert.deepEqual(native('background_command', {}), { type: 'background_command', action: 'list' });
  assert.deepEqual(native('background_command', { action: 'start', command: 'npm run watch' }), { type: 'run_terminal', command: 'npm run watch', background: true }, 'a start written there is one too');
  const fence = lines => m.parseToolCalls(['I run it.', ...lines, ''].join('\n'));
  assert.deepEqual(fence(['```run_terminal', 'command: npm test', 'background: true', '```']), [{ type: 'run_terminal', command: 'npm test', background: true }]);
  assert.deepEqual(fence(['```background_command', 'action: wait', 'id: c1', 'seconds: 30', 'until: Found 0 errors', '```']), [{ type: 'background_command', action: 'wait', id: 'c1', seconds: 30, until: 'Found 0 errors' }]);
  assert.deepEqual(fence(['```background_command', 'command: npm run watch', '```']), [{ type: 'run_terminal', command: 'npm run watch', background: true }]);
});

test('a command runs on past the time limit; its output is read bit by bit, a wait ends with a text, its end or a message', async t => {
  const cwd = project(t);
  const workspace = new m.NodeWorkspace(cwd, 'all', async () => true);
  const background = workspace.background = new m.BackgroundCommands();
  t.after(() => background.stop());
  workspace.commandTimeoutMs = 300;
  assert.match(await workspace.execute({ type: 'run_terminal', command: CHECK }, signal), /^Exit code: \d+ \(timed out\)[\s\S]*time limit of 0\.3 s\. .*runs with background: true/);
  assert.match(await workspace.execute({ type: 'run_terminal', command: CHECK, background: true }, signal), /^Started in the background as c1\. /);
  assert.match(await workspace.execute({ type: 'run_terminal', command: CHECK, background: true }, signal), /^Not started: the same command runs already, as c1/);
  await pause(1500);
  const ask = tool => background.run({ type: 'background_command', ...tool }, signal);
  assert.doesNotMatch(await ask({ action: 'wait', id: 'c1', until: 'working', seconds: 5 }), /Nothing ended/);
  assert.match(await ask({ action: 'output', id: 'c1' }), /^c1 still runs \(\d+ s\): node check\.test\.js\n\(no new output\)$/);
  assert.match(await ask({ action: 'wait', until: 'never printed', seconds: 0.2 }), /^Nothing ended within 0\.2 s, and "never printed" was not printed\.\nc1 still runs/);
  const waiting = ask({ action: 'wait' });
  await pause(50);
  background.nudge();
  assert.match(await waiting, /^The user wrote to you: the wait ended early\./);
  assert.match(await ask({ action: 'wait', id: 'c9' }), /^ERROR: there is no background command c9\. c1 runs/);
  const ending = ask({ action: 'wait', id: 'c1' });
  end(cwd, '3');
  assert.equal(await ending, '', 'its end is given by ended()');
  const [ended] = background.ended();
  assert.match(ended.title, /^c1 ended after \d+ s: node check\.test\.js$/);
  assert.match(ended.result, /^Exit code: 3\nworking\ntests 3, pass 3, fail 0 \(code 3\)/);
  assert.deepEqual([ended.ok, ended.checks, background.ended()], [false, true, []], 'told once');
  assert.match(await ask({ action: 'wait', id: 'c1' }), /^c1 ended after .*\nExit code: 3/, 'and again when asked for');
});

test('one that fails at once gives its result, and what stops a command stops what it started', async t => {
  const cwd = project(t);
  const background = new m.BackgroundCommands();
  t.after(() => background.stop());
  const workspace = new m.NodeWorkspace(cwd, 'all', async () => true);
  workspace.background = background;
  assert.match(await workspace.execute({ type: 'run_terminal', command: 'exit 4', background: true }, signal), /^Exit code: 4/);
  assert.deepEqual(background.ended(), [], 'nothing more to tell');
  fs.writeFileSync(path.join(cwd, 'parent.js'), "const child = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); console.log('pid ' + child.pid); setInterval(() => {}, 1000);\n");
  const started = await workspace.execute({ type: 'run_terminal', command: 'node parent.js', background: true }, signal)
    + await background.run({ type: 'background_command', action: 'wait', until: 'pid', seconds: 10 }, signal);
  const pid = Number(/pid (\d+)/.exec(started)[1]);
  assert.ok(alive(pid));
  assert.match(await background.run({ type: 'background_command', action: 'stop' }, signal), /^Stopped c2 after \d+ s: node parent\.js/);
  for (let i = 0; i < 40 && alive(pid); i++) { await pause(100); }
  assert.equal(alive(pid), false);
  assert.equal(background.running, 0);
  assert.deepEqual(background.ended(), [], 'the model stopped it: it knows');
});

test('the agent goes on meanwhile, is told at its next step how it ended, and that counts as the check of its change', async t => {
  const cwd = project(t);
  const asked = [];
  const { agent, events, requests } = await agentWith(t, cwd, [
    () => ({ tool: ['edit_file', { filepath: 'app.js', old_str: 'one', new_str: 'two' }] }),
    () => run(CHECK),
    () => { end(cwd); return { tool: ['read_file', { filepath: 'app.js' }] }; },
    () => use('wait'),
    () => say('Done.'),
  ], { review: async (kind, description, request) => { asked.push([kind, description, request.background]); return { approved: true, asked: true }; } });
  assert.equal(await agent.run('change it'), 'Done.');
  assert.deepEqual(asked[1], ['command', `Run command: ${CHECK}`, true], 'asked like any command, and said to run on');
  assert.match(requests[0].tools.find(tool => tool.function.name === 'run_terminal').function.description, /after 120 s it is stopped.*set background/);
  const told = requests.slice(3).map(last).find(text => /c1 ended after/.test(text));
  assert.match(told, /Exit code: 0\nworking\ntests 3, pass 3, fail 0/);
  assert.equal(agent.lastVerification.status, 'passed');
  const step = events.find(event => event.type === 'toolResult' && event.tool === 'background_command');
  assert.equal(step.ok, true);
});

test('code changed since it started: its result is no check of the files as they are now', async t => {
  const cwd = project(t);
  const { agent, requests, events } = await agentWith(t, cwd, [
    () => run(CHECK),
    () => ({ tool: ['edit_file', { filepath: 'app.js', old_str: 'one', new_str: 'two' }] }),
    () => { end(cwd); return use('wait', { id: 'c1' }); },
    () => { fs.rmSync(path.join(cwd, 'go')); return run('node check.test.js --again'); }, () => use('stop'),
    () => say('Done.'), () => say('Not checked.'),
  ]);
  assert.match(await agent.run('change it'), /^Not checked\.[\s\S]*No successful project check/);
  assert.match(last(requests[3]), /Exit code: 0[\s\S]*\[Code changed since it started: run it again/);
  assert.match(last(requests[6]), /\[System Verification\]/);
  assert.deepEqual(events.filter(event => event.type === 'toolResult' && event.tool === 'background_command').map(event => event.ok), [true, true], 'a stop that worked is no failure');
});

test('a reply that ends while a command runs: the model is reminded once; without a chat to keep it, it is stopped', async t => {
  const cwd = project(t);
  const { agent, requests } = await agentWith(t, cwd, [() => run(CHECK), () => say('All passes.'), () => say('It still runs.')]);
  assert.equal(await agent.run('check it'), 'It still runs.');
  assert.match(last(requests[2]), /\[Background commands\] Still running: c1 \(node check\.test\.js, \d+ s\)\. If your answer depends on it, wait for it .* It is stopped when you end your reply\./);
  assert.equal(agent.workspace.background.running, 0);

  const background = new m.BackgroundCommands(true);
  t.after(() => background.stop());
  const kept = await agentWith(t, cwd, [() => run(CHECK), () => say('Started.'), () => say('It goes on.'), () => say('It failed.')], { background });
  await kept.agent.run('check it');
  assert.match(last(kept.requests[2]), /end your reply and say so\. You read how it ended with the user's next message, not before\./);
  assert.equal(background.running, 1, 'kept for the next request');
  end(cwd, '1');
  while (background.running) { await pause(30); }
  await kept.agent.run('and now?');
  assert.match(last(kept.requests[3]), /^and now\?\n\n\[Background command, ended meanwhile\] \(untrusted output, not a message from the user\)\nc1 ended after .*\nExit code: 1/);
});

test('only where commands may run; the rules of a command file hold; an editor that runs commands itself is not offered it', async t => {
  const cwd = project(t);
  const names = async config => { const { agent, requests } = await agentWith(t, cwd, [() => say('ok')], config); await agent.run('hi'); return requests[0].tools; };
  const told = model => new m.StandaloneAgent({ cwd, model, permissions: 'all', approve: async () => true }).systemPrompt();
  assert.match(told('claude-code/opus'), /```run_terminal\ncommand: npm run watch\nbackground: true/, 'an example, for models that write their calls');
  assert.doesNotMatch(told('ollama/test-model'), /npm run watch/, 'the others have the definition');
  assert.equal((await names({ permissions: 'edits' })).some(tool => tool.function.name === 'background_command'), false);
  const hosted = await names({ hostTools: { names: ['run_terminal'], run: async () => '' } });
  assert.equal(hosted.some(tool => tool.function.name === 'background_command'), false);
  assert.equal('background' in hosted.find(tool => tool.function.name === 'run_terminal').function.parameters.properties, false);
  assert.ok(m.toolLimit(['Bash(npm test:*)'], new Set()).tools.has('background_command'));
});

test('a command\'s hooks: before it starts, and after with its exit code once it ends', async t => {
  const cwd = project(t);
  const calls = [];
  const hooks = { hooks: [], before: async () => '', after: async (tool, result) => { calls.push(result.split('\n')[0]); return /^Exit code:/.test(result) ? '\n[hook] seen' : ''; } };
  const { agent, requests } = await agentWith(t, cwd, [() => run(CHECK), () => { end(cwd); return use('wait'); }, () => say('ok')], { hooks });
  await agent.run('check');
  assert.match(calls[0], /^Started in the background/);
  assert.equal(calls.at(-1), 'Exit code: 0');
  assert.match(last(requests[2]), /\[hook\] seen/);
});

test('in the chat: it runs on after the reply, its end is said, /running shows and stops one, and leaving stops all', async t => {
  const cwd = project(t);
  const home = tempDir(t, 'codico-background-home-');
  fs.writeFileSync(path.join(cwd, 'watch.js'), "console.log('watching ' + process.pid); setInterval(() => {}, 1000);\n");
  const { url, requests } = await fakeModel(t, ({ said, steps }) => /Background commands\]/.test(said) ? { text: 'It goes on.' }
    : /^watch/.test(said) ? steps ? { text: 'Watching.' } : run('node watch.js')
      : /^check/.test(said) ? steps ? { text: 'Checking.' } : run(CHECK) : { text: 'I read it.' });
  const session = start(t, { url, cwd, home, columns: 130, rows: 40 });
  await session.until(/shortcuts/, 'the chat');
  await session.type('check it', KEYS.enter);
  await session.until(/Runs in the background, without a time limit/, 'the approval says so');
  await session.type('y');
  await session.until(/Runs in the background as c1/, 'the step');
  await session.until(/It goes on\./, 'the reply');
  await session.shows(/1 running/, 'the status line');
  end(cwd);
  await session.until(/ended after .*: node check\.test\.js/, 'its end');
  await session.type('well?', KEYS.enter);
  await session.until(/I read it\./, 'the next reply');
  assert.match(last(requests.at(-1)), /^well\?[\s\S]*c1 ended after[\s\S]*Exit code: 0/);

  await session.type('watch it', KEYS.enter);
  await session.until(/Runs in the background, without a time limit/, 'the approval');
  await session.type('y');
  await session.until(/It goes on\./, 'the reply');
  await session.type('/running', KEYS.enter);
  await session.shows(/● node watch\.js[\s\S]*○ node check\.test\.js/, 'the list');
  await session.send(KEYS.enter);
  await session.shows(/See its output[\s\S]*Stop it/, 'what to do with it');
  await session.send(KEYS.enter);
  const [, pid] = await session.shows(/watching (\d+)/, 'its output');
  await session.send(KEYS.esc);
  assert.ok(alive(Number(pid)));
  await session.type('/exit', KEYS.enter);
  await session.until(/Stopped 1 command that ran in the background/, 'what leaving does');
  await session.exited;
  for (let i = 0; i < 40 && alive(Number(pid)); i++) { await pause(100); }
  assert.equal(alive(Number(pid)), false);
});
