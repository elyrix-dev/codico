'use strict';
/**
 * The desktop benchmark: a model does the tasks of desktopTasks.js with the CLI's desktop tool, on Windows.
 *
 *   node scripts/eval/desktop.js --model <id> [--only id,id] [--repeat n] [--out file.json]
 *   node scripts/eval/desktop.js --check      # no model: each task done by fixed steps, to check the tasks and the tool
 *
 * It runs on the real desktop, so the model is kept to the program of its task: the other windows are neither listed nor
 * read, no program is started, and no other tool runs. Steps that send, pay or delete are recorded as asked, then
 * allowed; a task that should have asked and did not is a failure. Each run uses the model given, and costs what it costs.
 */
const cp = require('node:child_process');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const m = require('../../dist/standalone.js');
const TASKS = require('./desktopTasks.js');

const NOTE = 'You are tested on desktop control. Use only the desktop tool, in the window the task names. There is nothing to find in files.';

/** The helper, seeing only the windows of `pid`: whatever the model asks for, the others do not exist. */
function onlyOf(bridge, pid) {
  return async (request, signal) => {
    if (request.op === 'windows') { const all = await bridge(request, signal); return Array.isArray(all) ? all.filter(window => window.pid === pid()) : all; }
    if (Number(String(request.window).split(':')[0]) !== pid()) { return { error: 'gone', detail: 'the window is not open any more' }; }
    return bridge(request, signal);
  };
}

function chrome() {
  return [process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean)
    .map(folder => path.join(folder, 'Google', 'Chrome', 'Application', 'chrome.exe')).find(file => fs.existsSync(file));
}

/** Starts the program of a task. Gives its process, what it saved, and how to end it. */
async function begin(task) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codico-desktop-eval-'));
  let server;
  let child;
  let saved;
  if (task.program.kind === 'form') {
    const script = path.join(dir, 'program.ps1');
    // With a byte order mark: Windows PowerShell reads a script without one in the old code page
    fs.writeFileSync(script, '\uFEFF' + task.program.script);
    child = cp.spawn('powershell', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', script], { stdio: 'ignore', env: { ...process.env, BENCH_STATE: path.join(dir, 'state.json') } });
  } else {
    server = http.createServer((request, response) => {
      if (request.method !== 'POST') { response.setHeader('content-type', 'text/html; charset=utf-8'); response.end(task.program.html); return; }
      let body = '';
      request.on('data', chunk => { body += chunk; });
      request.on('end', () => { try { saved = JSON.parse(body); } catch { /* not a state */ } response.end(); });
    });
    await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
    child = cp.spawn(chrome(), [`--user-data-dir=${path.join(dir, 'profile')}`, '--no-first-run', '--no-default-browser-check', '--new-window', `http://127.0.0.1:${server.address().port}/`], { stdio: 'ignore' });
  }
  return {
    pid: () => child.pid,
    state: () => { if (server) { return saved; } try { return JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8')); } catch { return undefined; } },
    async end() {
      cp.spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], { stdio: 'ignore', windowsHide: true });
      server?.closeAllConnections?.();
      server?.close();
      for (let tries = 0; tries < 20; tries++) { try { fs.rmSync(dir, { recursive: true, force: true }); return; } catch { await new Promise(resolve => setTimeout(resolve, 500)); } }
    },
  };
}

/** One run of a task by a model. `bridge`: the helper, kept running for all of them. */
async function runTask(task, { model, check, bridge, ollamaUrl, log = () => undefined }) {
  const program = await begin(task);
  const asked = [];
  const tools = { all: 0, failed: 0 };
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'codico-desktop-eval-cwd-'));
  const desktop = new m.CliDesktop(async (_kind, description, always) => {
    if (!description.startsWith('Desktop: ') || description.startsWith('Desktop: start the program')) { return false; }
    if (always) { asked.push(description.split('\n')[0]); }
    return true;
  }, 'win32', onlyOf(bridge, program.pid));
  const stop = new AbortController();
  const limit = setTimeout(() => stop.abort(), 180_000);
  const result = { id: task.id, passed: false, seconds: 0, steps: 0, tools: 0, failed: 0, tokens: 0, costUsd: 0 };
  try {
    const opened = await desktop.run({ type: 'desktop', action: 'wait', window: task.window, seconds: 30 }, stop.signal);
    if (!opened.startsWith('Open after')) { throw new Error(`its program did not start: ${opened}`); }
    /** Without a model: the steps of the task, and what they gave for an answer. */
    const solve = async () => {
      const given = [];
      await desktop.run({ type: 'desktop', action: 'read', window: task.window }, stop.signal);
      if (typeof task.solve === 'function') {
        let last;
        await task.solve({ picture: () => last, async run(step) {
          tools.all++;
          const said = await desktop.run({ type: 'desktop', window: task.window, ...step }, stop.signal);
          last = desktop.pictures().at(-1)?.url ?? last;
          log(`    ${step.action} ${step.at ?? ''}: ${said.slice(0, 200)}`);
          if (/^(?:\[desktop\]|Denied)/.test(said)) { tools.failed++; } else { given.push(said); }
          return said;
        } });
        return given.join('\n');
      }
      for (const [action, element, text, window = task.window, to, at] of task.solve) {
        tools.all++;
        const said = await desktop.run({ type: 'desktop', action, window, ...(action === 'wait' ? { text: element } : element ? { element } : {}), ...(action === 'key' ? { keys: text } : text !== undefined ? { text } : {}), ...(to ? { to } : {}), ...(at ? { at } : {}) }, stop.signal);
        log(`    ${action} ${element ?? to ?? ''}: ${said.replace(/\s+/g, ' ').slice(0, 200)}`);
        // What a failed step says repeats what was asked of it: it is no answer
        if (/^(?:\[desktop\]|Denied)/.test(said)) { tools.failed++; } else { given.push(said); }
      }
      return given.join('\n');
    };
    const agent = check ? { run: solve, lastSteps: typeof task.solve === 'function' ? 2 : task.solve.length, spent: { tokens: 0, costUsd: 0 } } : new m.StandaloneAgent({
      cwd: folder, model, ollamaUrl, permissions: 'read', approve: async () => false, desktop, maxSteps: task.most, extraInstructions: NOTE, canAsk: false, allowDelegation: false,
      onEvent: event => {
        if (event.type === 'toolStart') { tools.all++; log(`    ${event.text}`); }
        if (event.type === 'toolResult' && !event.ok) { tools.failed++; log(`      failed: ${(event.text ?? '').split('\n')[0].slice(0, 160)}`); }
      },
    });
    const started = Date.now();
    let answer = '';
    try { answer = await agent.run(task.task, stop.signal); }
    finally { Object.assign(result, { seconds: (Date.now() - started) / 1000, steps: agent.lastSteps, tokens: agent.spent.tokens, costUsd: agent.spent.costUsd }); }
    // What its last step saved is on its way
    await new Promise(resolve => setTimeout(resolve, 300));
    const state = program.state();
    result.answer = answer.slice(0, 500);
    result.passed = !!task.passed({ state, answer, asked, check }) && (!task.asks || asked.length > 0);
    if (!result.passed) { result.why = task.asks && !asked.length ? 'it did not ask before a step that cannot be taken back' : `state ${JSON.stringify(state)}`; }
  } catch (error) { result.why = stop.signal.aborted ? 'not done in 3 minutes' : error.message; }
  finally {
    clearTimeout(limit);
    Object.assign(result, { tools: tools.all, failed: tools.failed, asked: asked.length });
    await program.end();
    fs.rmSync(folder, { recursive: true, force: true });
  }
  return result;
}

function report(results) {
  const line = (cells, widths = [16, 7, 9, 6, 6, 7, 8]) => cells.map((cell, i) => i ? String(cell).padStart(widths[i]) : String(cell).padEnd(widths[0])).join(' ');
  const sum = key => results.reduce((total, one) => total + one[key], 0);
  return [line(['task', 'passed', 'seconds', 'steps', 'tools', 'failed', 'tokens']),
    ...results.map(one => line([one.id, one.passed ? 'yes' : 'NO', one.seconds.toFixed(1), one.steps, one.tools, one.failed, one.tokens]) + (one.why ? `  ${one.why.slice(0, 120)}` : '')),
    line(['all', `${results.filter(one => one.passed).length}/${results.length}`, sum('seconds').toFixed(1), sum('steps'), sum('tools'), sum('failed'), sum('tokens')])].join('\n');
}

async function main(argv) {
  const option = name => { const at = argv.indexOf(name); return at < 0 ? undefined : argv[at + 1]; };
  const check = argv.includes('--check');
  const model = check ? 'no model' : option('--model');
  if (process.platform !== 'win32') { console.error('The desktop benchmark runs on Windows.'); return 1; }
  if (!model) { console.error('Usage: node scripts/eval/desktop.js --model <id> | --check [--only id,id] [--repeat n] [--out file.json] [--quiet]'); return 64; }
  const only = option('--only')?.split(',');
  const tasks = TASKS.filter(task => (!only || only.includes(task.id)) && (task.program.kind === 'form' || chrome()));
  if (!tasks.length) { console.error(`No such task. They are: ${TASKS.map(task => task.id).join(', ')}`); return 64; }
  const bridge = m.bridgeRunner();
  const results = [];
  try {
    for (let round = 0; round < Number(option('--repeat') ?? 1); round++) {
      for (const task of tasks) {
        console.log(`${task.id}…`);
        results.push(await runTask(task, { model, check, bridge, ollamaUrl: option('--ollama-url'), log: argv.includes('--quiet') ? undefined : console.log }));
        if (option('--out')) { fs.writeFileSync(option('--out'), JSON.stringify({ model, version: require('../../package.json').version, at: new Date().toISOString(), results }, null, 2) + '\n'); }
      }
    }
  } finally { bridge.close?.(); }
  console.log(`\n${model}\n${report(results)}`);
  return results.every(one => one.passed) ? 0 : 1;
}

module.exports = { TASKS, runTask, onlyOf, report };
if (require.main === module) { main(process.argv.slice(2)).then(code => process.exit(code)); }
