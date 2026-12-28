'use strict';
// The debug tool in the standalone CLI: real Node programs (and Python ones, where debugpy is installed) under the
// CLI's own debugger, as the agent drives them.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const m = require('../dist/standalone.js');

/**
 * What a test leaves is undone last made, first undone: a program still stopped under the debugger keeps its folder
 * (and the test's output pipes) busy until the debugger ends it, also when an assertion failed.
 */
const cleanups = new WeakMap();
function cleanup(t, undo) {
  if (!cleanups.has(t)) {
    const stack = [];
    cleanups.set(t, stack);
    t.after(async () => { while (stack.length) { try { await stack.pop()(); } catch { /* the next one still runs */ } } });
  }
  cleanups.get(t).push(undo);
}

function tempDir(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  cleanup(t, () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

/** A debugger for a folder, and how the agent's calls reach it: approvals answered by `approve`, paths checked loosely. */
function debuggerFor(t, cwd, approve = async () => true) {
  const debug = new m.CliDebugger(cwd);
  cleanup(t, () => debug.stop());
  const asked = [];
  const call = {
    signal: new AbortController().signal,
    askToRun: async (what, command) => { asked.push(what); return { approved: await approve(what, command), attended: true }; },
    resolve: file => path.resolve(cwd, file),
  };
  const run = (action, fields = {}) => debug.run({ type: 'debug', action, timeoutSeconds: 30, ...fields }, call);
  return { debug, run, asked };
}

const ADD = [
  'function add(a, b) {',
  '  const sum = a + b;',
  '  return sum * 1;',
  '}',
  'const total = add(2, 3);',
  "console.log('total', total);",
  '',
].join('\n');

test('a program under the debugger: it stops at a breakpoint with its variables, steps, evaluates, and ends', async t => {
  const cwd = tempDir(t, 'codico-debug-');
  fs.writeFileSync(path.join(cwd, 'add.js'), ADD);
  const { run, asked } = debuggerFor(t, cwd);
  assert.equal(await run('breakpoint', { file: 'add.js', line: 2 }), '[debug breakpoint] Breakpoint at add.js:2: const sum = a + b;.');
  const started = await run('start', { program: 'add.js' });
  assert.match(started, /^\[debug start\] Started node add\.js under the debugger \(exceptions: all\)\.\nStopped \(breakpoint\) in add at add\.js:2\./);
  assert.match(started, /→ {4}2 {4}const sum = a \+ b;/, 'the source around the line, the line marked');
  assert.match(started, /Call stack:\n {2}0\. add — add\.js:2\n {2}1\. \(anonymous\) — add\.js:5/);
  assert.match(started, /Local:\n[\s\S]*a \(number\) = 2\n {2}b \(number\) = 3/);
  assert.deepEqual(asked, ['Run under the debugger: node add.js'], 'starting a program is asked like a command');

  const stepped = await run('step');
  assert.match(stepped, /^\[debug step\] Stopped \(step\) in add at add\.js:3\./);
  assert.match(stepped, /sum \(number\) = 5/);
  assert.equal(await run('evaluate', { expression: 'sum * 2 + a' }), '[debug evaluate] sum * 2 + a = 12 (number)', 'a plain read is not asked for');
  assert.equal(asked.length, 1);

  const ended = await run('continue');
  assert.match(ended, /^\[debug continue\] The program ended with exit code 0\.\nLast output:\n {2}total 5$/);
  assert.match(await run('inspect'), /The program ended with exit code 0/);
  assert.equal(await run('continue'), '[debug continue] ERROR: no debugging session is running. Start one first.');

  // After a fix, the same run again: the breakpoints are kept.
  fs.writeFileSync(path.join(cwd, 'add.js'), ADD.replace('return sum * 1;', 'return sum * 10;'));
  assert.match(await run('rerun'), /Stopped \(breakpoint\) in add at add\.js:2\./);
  assert.match(await run('continue'), /total 50/);
});

test('evaluating what could change the program is asked for; Node refuses side effects even in what looks like a read', async t => {
  const cwd = tempDir(t, 'codico-debug-');
  fs.writeFileSync(path.join(cwd, 'add.js'), ADD);
  let allow = false;
  const { run, asked } = debuggerFor(t, cwd, async what => what.startsWith('Run under') || allow);
  await run('breakpoint', { file: 'add.js', line: 3 });
  await run('start', { program: 'add.js' });
  assert.equal(await run('evaluate', { expression: 'globalThis.marked = sum' }), '[debug evaluate] Not evaluated: the user declined (it is not a plain read).');
  assert.equal(asked.at(-1), 'Evaluate in the program being debugged: globalThis.marked = sum');
  allow = true;
  assert.equal(await run('evaluate', { expression: 'globalThis.marked = sum' }), '[debug evaluate] globalThis.marked = sum = 5 (number)');
  assert.equal(await run('evaluate', { expression: 'globalThis.marked' }), '[debug evaluate] globalThis.marked = 5 (number)');
  await run('stop');
});

// Node's own code (its assert) is left out of what the debugger stops in. From Node 22, V8 still stops on an exception
// thrown there when the program's frames are between the throw and the catch; Node 20's V8 does not stop on a caught
// exception whose top frame is left out.
const STOPS_IN_NODE_CODE = Number(process.versions.node.split('.')[0]) >= 22;

test('a failing assertion stops where the program asserts, even when a test runner catches it; uncaught only goes past it', async t => {
  const cwd = tempDir(t, 'codico-debug-');
  fs.writeFileSync(path.join(cwd, 'check.js'), [
    "const assert = require('assert');",
    'function check(value) {',
    '  assert.strictEqual(value, 3);',
    '}',
    "try { check(2); } catch (error) { console.log('caught', error.code); }",
    "function own() { throw new RangeError('out of range'); }",
    "try { own(); } catch (error) { console.log('caught', error.name); }",
    '',
  ].join('\n'));
  const { run } = debuggerFor(t, cwd);
  let stopped = await run('start', { program: 'check.js' });
  if (STOPS_IN_NODE_CODE) {
    assert.match(stopped, /Stopped \(exception: AssertionError\) in check at check\.js:3\./, 'at the program\'s own line, not in Node\'s assert');
    assert.match(stopped, /Exception: AssertionError(?: \[ERR_ASSERTION\])?: Expected values to be strictly equal:\n\n2 !== 3/);
    assert.match(stopped, /assert \(function\) = ƒ function assert\(\.\.\.args\)(?:\n|$)/, 'a function shown by its first line');
    assert.match(stopped, /value \(number\) = 2/);
    stopped = await run('continue');
  }
  // Thrown by the program's own code and caught there: it stops on every Node
  assert.match(stopped, /Stopped \(exception: RangeError\) in own at check\.js:6\./);
  assert.match(stopped, /Exception: RangeError: out of range/);
  assert.match(await run('continue'), /ended with exit code 0[\s\S]*caught RangeError/);
  assert.match(await run('start', { program: 'check.js', exceptions: 'uncaught' }), /Started node check\.js under the debugger \(exceptions: uncaught\)\.\nThe program ended with exit code 0/);
});

test('a command\'s Node processes are all debugged: a breakpoint in a child process stops it', async t => {
  const cwd = tempDir(t, 'codico-debug-');
  fs.writeFileSync(path.join(cwd, 'child.js'), ['const items = [1, 2, 3];', 'const doubled = items.map(n => n * 2);', "console.log('child', doubled.join(','));", ''].join('\n'));
  fs.writeFileSync(path.join(cwd, 'parent.js'), ["const { spawnSync } = require('child_process');", "const r = spawnSync(process.execPath, ['child.js'], { stdio: 'inherit' });", 'process.exit(r.status);', ''].join('\n'));
  const { run } = debuggerFor(t, cwd);
  await run('breakpoint', { file: 'child.js', line: 3 });
  const stopped = await run('start', { command: 'node parent.js' });
  assert.match(stopped, /^\[debug start\] Started node parent\.js under the debugger \(exceptions: all\)\.\nStopped \(breakpoint\) in \(anonymous\) at child\.js:3\./);
  assert.match(stopped, /doubled \(Array\) = Array\(3\) \[2, 4, 6\]/);
  assert.match(await run('continue'), /ended with exit code 0[\s\S]*child 2,4,6/);
});

test('a logpoint writes and does not stop; pause stops a running program, and stop ends it', async t => {
  const cwd = tempDir(t, 'codico-debug-');
  fs.writeFileSync(path.join(cwd, 'add.js'), ADD);
  fs.writeFileSync(path.join(cwd, 'loop.js'), ['let n = 0;', 'setInterval(() => { n++; }, 10);', ''].join('\n'));
  const { run } = debuggerFor(t, cwd);
  assert.match(await run('breakpoint', { file: 'add.js', line: 3, logMessage: 'sum is {sum}' }), /^\[debug breakpoint\] Logpoint at add\.js:3/);
  assert.match(await run('start', { program: 'add.js' }), /The program ended with exit code 0\.\nLast output:\n {2}sum is 5\n {2}total 5/);
  assert.match(await run('start', { program: 'loop.js', timeoutSeconds: 2 }), /Still running after 2 s without stopping\. Use "pause"/);
  assert.match(await run('pause'), /^\[debug pause\] Stopped \(pause\)/);
  assert.match(await run('inspect'), /^\[debug inspect\] Stopped \(pause\)/);
  assert.equal(await run('stop'), '[debug stop] Stopped.');
  assert.equal(await run('stop'), '[debug stop] No debugging session of Codico is running.');
});

test('declined, nothing runs; what has no debugger here, or no such configuration, is said', async t => {
  const cwd = tempDir(t, 'codico-debug-');
  fs.writeFileSync(path.join(cwd, 'add.js'), ADD);
  fs.writeFileSync(path.join(cwd, 'notes.txt'), 'x');
  const { run } = debuggerFor(t, cwd, async () => false);
  assert.equal(await run('start', { program: 'add.js' }), '[debug start] Not started: the user declined.');
  assert.match(await run('start', { program: 'notes.txt' }), /ERROR: no debugger is chosen for notes\.txt/);
  assert.match(await run('start', { config: 'Server' }), /ERROR: no launch configuration "Server" \(there is no \.vscode\/launch\.json/);
  assert.match(await run('rerun'), /nothing to run again/);
});

test('launch.json: comments and trailing commas, the editor\'s variables, and the configurations it can run', () => {
  const parsed = m.parseJsonc('{\n  // the server\n  "configurations": [ { "name": "a", "url": "http://x/*y*/", }, ], /* end */\n}');
  assert.deepEqual(parsed, { configurations: [{ name: 'a', url: 'http://x/*y*/' }] });
  const cwd = path.resolve('/work/app');
  const node = m.launchFromConfiguration({ type: 'node', request: 'launch', name: 'Server', program: '${workspaceFolder}/src/server.js', args: ['--port', '3000'], env: { MODE: 'debug' } }, cwd);
  assert.equal(node.kind, 'node');
  assert.equal(node.what, `node ${path.join('src', 'server.js')} --port 3000`);
  assert.deepEqual(node.env, { MODE: 'debug' });
  assert.equal(m.launchFromConfiguration({ type: 'node-terminal', request: 'launch', name: 'Tests', command: 'npm test' }, cwd).command, 'npm test');
  const npm = m.launchFromConfiguration({ type: 'pwa-node', request: 'launch', name: 'npm', runtimeExecutable: 'npm', runtimeArgs: ['run', 'dev'] }, cwd);
  assert.equal(npm.what, 'npm run dev');
  const py = m.launchFromConfiguration({ type: 'debugpy', request: 'launch', name: 'Module', module: 'app.main', args: ['-v'], justMyCode: false }, cwd);
  assert.deepEqual([py.kind, py.what, py.python.justMyCode], ['python', 'python -m app.main -v', false]);
  assert.match(m.launchFromConfiguration({ type: 'node', request: 'attach', name: 'Attach' }, cwd), /attaches to a running program/);
  assert.match(m.launchFromConfiguration({ type: 'chrome', request: 'launch', name: 'Web' }, cwd), /chrome configuration/);
  assert.throws(() => m.launchFromConfiguration({ type: 'node', request: 'launch', name: 'F', program: '${file}' }, cwd), /\$\{file\}, which only the editor can fill in/);
});

test('breakpoint conditions and logpoints, as the inspector takes them', () => {
  assert.equal(m.cdpCondition({ line: 1, condition: 'n > 2' }), 'n > 2');
  assert.equal(m.cdpCondition({ line: 1, logMessage: 'n is {n}' }), '(console.log(`n is ${n}`), false)');
  assert.equal(m.cdpCondition({ line: 1, condition: 'n > 2', logMessage: 'a `b` ${c} {d}' }), '(n > 2) && (console.log(`a \\`b\\` \\${c} ${d}`), false)');
  const regex = new RegExp(m.scriptRegex(path.resolve('/work/app/src/a.js')));
  assert.ok(regex.test(require('url').pathToFileURL(path.resolve('/work/app/src/a.js')).href));
  assert.ok(regex.test(path.resolve('/work/app/src/a.js')));
  assert.equal(regex.test(path.resolve('/work/app/src/b.js')), false);
  if (process.platform === 'win32') { assert.ok(regex.test(path.resolve('/work/app/src/a.js').toUpperCase()), 'on Windows, in any case'); }
  // A Windows short name (C:\Users\RUNNER~1): pathToFileURL writes its ~ as %7E, the inspector leaves it as it is
  const shortName = new RegExp(m.scriptRegex(path.resolve('/work/RUNNER~1/a.js')));
  const address = require('url').pathToFileURL(path.resolve('/work/RUNNER~1/a.js')).href;
  assert.ok(shortName.test(address) && shortName.test(address.replace(/%7E/gi, '~')), address);
});

test('the agent\'s debug calls: asked like a command, refused without commands, and only for paths of the workspace', async t => {
  const cwd = tempDir(t, 'codico-debug-ws-');
  fs.writeFileSync(path.join(cwd, 'add.js'), ADD);
  const asked = [];
  const space = new m.NodeWorkspace(cwd, 'all', async () => true, async (kind, description, request) => { asked.push([kind, description, request.command]); return { approved: true, asked: true }; });
  cleanup(t, () => space.debugging?.stop());
  const signal = new AbortController().signal;
  const debug = fields => space.execute({ type: 'debug', timeoutSeconds: 30, ...fields }, signal);
  assert.match(await debug({ action: 'breakpoint', file: 'add.js', line: 2 }), /^\[debug breakpoint\] Breakpoint at add\.js:2/);
  assert.match(await debug({ action: 'start', program: 'add.js' }), /Stopped \(breakpoint\) in add at add\.js:2\./);
  assert.equal(asked.length, 1);
  assert.equal(asked[0][0], 'command');
  assert.equal(asked[0][1], 'Run under the debugger: node add.js');
  // Quoted where the path has a character a shell could read (the ~ of C:\Users\RUNNER~1)
  assert.match(asked[0][2], /^node (?:\S*add\.js|"[^"]*add\.js"|'[^']*add\.js')$/, 'the command line, for the rules of what runs without asking');
  assert.equal(await debug({ action: 'stop' }), '[debug stop] Stopped.');
  assert.match(await debug({ action: 'breakpoint', file: '../elsewhere.js', line: 1 }), /^\[debug breakpoint\] ERROR: Path escapes the workspace/);
  const reading = new m.NodeWorkspace(cwd, 'edits', async () => true);
  assert.match(await reading.execute({ type: 'debug', action: 'start', program: 'add.js' }, signal), /^Denied: the debugger runs the program; commands are disabled/);

  const offered = {};
  const look = permissions => async function* (history, tools) { offered[permissions] = tools; yield { type: 'content', text: 'ok' }; yield { type: 'finish', reason: 'stop' }; };
  await m.createCodicoAgent({ cwd, model: 'm', permissions: 'all', stream: look('all') }).run('hi');
  await m.createCodicoAgent({ cwd, model: 'm', permissions: 'edits', stream: look('edits') }).run('hi');
  assert.match(offered.all.find(tool => tool.name === 'debug').description, /Here it debugs Node\.js .* and Python \(with debugpy installed\)/);
  assert.equal(offered.edits.find(tool => tool.name === 'debug'), undefined, 'no commands, no debugger');
  assert.deepEqual(m.nativeToolCallToToolCall({ id: '1', name: 'debug', arguments: { action: 'breakpoint', file: 'add.js', line: 2, log_message: 'sum {sum}' } }),
    { type: 'debug', action: 'breakpoint', file: 'add.js', line: 2, logMessage: 'sum {sum}' });
});

test('a Python program under debugpy, where it is installed', async t => {
  if (!await m.findPython()) { t.skip('debugpy is not installed here'); return; }
  const cwd = tempDir(t, 'codico-debug-py-');
  fs.writeFileSync(path.join(cwd, 'add.py'), ['def add(a, b):', '    total = a + b', '    return total', '', "print('total', add(2, 3))", ''].join('\n'));
  const { run } = debuggerFor(t, cwd);
  await run('breakpoint', { file: 'add.py', line: 3 });
  const stopped = await run('start', { program: 'add.py' });
  assert.match(stopped, /Stopped \(breakpoint\) in add at add\.py:3\./);
  assert.match(stopped, /total \(int\) = 5/);
  assert.match(await run('evaluate', { expression: 'total * 2' }), /= 10/);
  assert.match(await run('continue'), /ended[\s\S]*total 5/);
});
