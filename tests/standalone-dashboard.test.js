'use strict';
// The dashboard: the agents at work (while the daemon runs), the background jobs and their questions, and the task
// boards, of every project, live; and what can be done from it: a turn interrupted, a job stopped, a question answered.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { randomUUID } = require('node:crypto');
const m = require('../dist/standalone.js');

const CLI = path.join(__dirname, '..', 'packages', 'cli', 'bin', 'codico.js');
const plain = { bold: s => s, gray: s => s, accent: s => s, green: s => s, red: s => s, yellow: s => s, cyan: s => s, dim: s => s, inverse: s => s, underline: s => s, enabled: false };

function tempDir(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

/** A Codico home with jobs (one done, one waiting on a question, one running), a board, and the daemon with an agent. */
function home(t, { daemon = true } = {}) {
  const dir = tempDir(t, 'codico-dashboard-');
  const before = process.env.CODICO_CONFIG;
  process.env.CODICO_CONFIG = path.join(dir, 'config.json');
  t.after(() => { if (before === undefined) { delete process.env.CODICO_CONFIG; } else { process.env.CODICO_CONFIG = before; } });
  const project = tempDir(t, 'codico-dashboard-project-');
  const jobs = path.join(dir, 'jobs');
  fs.mkdirSync(jobs, { recursive: true });
  // A process that lives as long as the test needs it: the running job's, which c stops
  const worker = cp.spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  t.after(() => { try { worker.kill(); } catch { /* gone */ } });
  const job = (id, pid, events, ask) => {
    fs.writeFileSync(path.join(jobs, `${id}.json`), JSON.stringify({ id, task: `Task of ${id}`, cwd: project, pid, started: new Date().toISOString(), args: ['agent'] }));
    fs.writeFileSync(path.join(jobs, `${id}.log`), events.map(event => JSON.stringify(event)).join('\n') + '\n');
    if (ask) { fs.writeFileSync(path.join(jobs, `${id}.ask.json`), JSON.stringify(ask)); }
  };
  job('done1', 999999, [{ type: 'text', text: 'The review is done.' }, { type: 'run_result', ok: true }]);
  job('asks22', process.pid, [{ type: 'text', text: 'Running the tests next.' }], { seq: 'seq1', kind: 'command', description: 'Run command: npm test', command: 'npm test', at: new Date().toISOString() });
  job('runs33', worker.pid, [{ type: 'text', text: 'Working on it.' }]);
  const board = new m.TaskBoard(path.join(dir, 'boards', 'conversation-1.json'), { workspace: project });
  board.add('lead', { title: 'Build the API' });
  board.add('lead', { title: 'Write the client', after: ['t1'] });
  board.update('lead', 't1', { status: 'done', note: 'GET /api/orders' });
  const turn = randomUUID();
  if (daemon) {
    fs.mkdirSync(path.join(dir, 'daemon', 'agents'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'daemon', 'owner.json'), JSON.stringify({ pid: process.pid, id: randomUUID(), port: 4100, started: new Date().toISOString() }));
    fs.writeFileSync(path.join(dir, 'daemon', 'agents', `${randomUUID()}.json`), JSON.stringify({ pid: process.pid,
      agents: [{ source: 'team', name: 'backend', cwd: project, state: 'working', model: 'ollama/test-model', turn }] }));
  }
  return { dir, project, worker, turn };
}

test('what the dashboard shows: the agents while the daemon runs, the jobs and their questions, the boards, each project\'s', t => {
  const { project } = home(t);
  const snapshot = m.dashboardSnapshot();
  assert.equal(snapshot.daemon, true);
  assert.deepEqual(snapshot.agents.map(agent => `${agent.source}:${agent.name}:${agent.state}`), ['team:backend:working']);
  assert.deepEqual(snapshot.jobs.map(job => `${job.id}:${job.status}`).sort(), ['asks22:waiting', 'done1:done', 'runs33:running']);
  assert.equal(snapshot.jobs.find(job => job.id === 'asks22').ask.description, 'Run command: npm test');
  assert.deepEqual(snapshot.boards.map(board => `${board.workspace}:${board.tasks.length}`), [`${project}:2`]);

  const text = m.dashboardText(snapshot, plain, 160).join('\n');
  assert.match(text, /^1 agent at work · 1 job running · 1 question · 1 board · /);
  assert.match(text, /Agents\n  ● backend · team · working · ollama\/test-model · /);
  assert.match(text, /Questions\n  \? asks22 · .* · Run command: npm test · y yes · n no/);
  assert.match(text, /Jobs\n[\s\S]*◐ runs33 running · .* · Task of runs33 · just now/);
  assert.match(text, /✓ done1 done · .* · Task of done1/);
  assert.match(text, /Task boards\n  .* · 2 tasks, 1 open · ○ 1 todo · ✓ 1 done · just now/);
});

test('without the daemon, the agents of chats are not shown, and it says how to have them', t => {
  home(t, { daemon: false });
  const snapshot = m.dashboardSnapshot();
  assert.equal(snapshot.daemon, false);
  assert.deepEqual(snapshot.agents, []);
  assert.match(m.dashboardText(snapshot, plain, 160).join('\n'), /Agents\n  Shown while the daemon runs \(codico daemon start\): the agents of open chats, teams and editors\./);
});

test('from the dashboard: tab selects, enter opens; a question answered, a turn interrupted, a job stopped; nothing selected is said', async t => {
  const { dir, turn, worker } = home(t);
  const view = new m.DashboardView(plain, () => m.dashboardSnapshot(), 60_000);
  t.after(() => view.dispose());
  const items = () => view.rows(160, undefined).filter(row => row.item !== undefined);
  const itemOf = pattern => items().find(row => pattern.test(row.text)).item;
  assert.deepEqual(view.key('y', {}, undefined), { notice: 'Select one first, with tab.' });

  // Enter opens a job: its last answer
  const done = itemOf(/done1 done/);
  assert.equal(view.key(undefined, { name: 'return' }, done), 'changed');
  assert.match(view.rows(160, done).map(row => row.text).join('\n'), /❯ ✓ done1 done[^\n]*\n {6}The review is done\./);

  // A question that changed since it was shown is not answered blindly; the one shown now is, and then it is gone
  const question = itemOf(/\? asks22/);
  fs.writeFileSync(path.join(dir, 'jobs', 'asks22.ask.json'), JSON.stringify({ seq: 'seq2', kind: 'command', description: 'Run command: npm run build', at: new Date().toISOString() }));
  assert.match(view.key('n', {}, question).notice, /That question changed or was answered meanwhile: look again\./);
  assert.equal(fs.existsSync(path.join(dir, 'jobs', 'asks22.answer.json')), false);
  assert.equal(view.key('r', {}, undefined), 'changed');
  assert.match(view.key('y', {}, itemOf(/\? asks22 .*npm run build/)).notice, /^Approved: Run command: npm run build/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'jobs', 'asks22.answer.json'), 'utf8')), { seq: 'seq2', approved: true });
  assert.ok(!items().some(row => /\? asks22 · /.test(row.text)), 'answered: no longer a question');

  // i asks the agent to stop its turn
  const agent = itemOf(/backend · team/);
  assert.match(view.key('i', {}, agent).notice, /Asked backend to stop its turn\./);
  assert.ok(fs.existsSync(path.join(dir, 'daemon', 'agents', `${turn}.interrupt`)));

  // c stops a running job
  const exited = new Promise(resolve => worker.on('exit', resolve));
  assert.match(view.key('c', {}, itemOf(/runs33 running/)).notice, /Stopping job runs33\./);
  await exited;
  assert.match(view.key('c', {}, done).notice, /Job done1 is not running\./);
  assert.equal(view.key('x', {}, done), undefined, 'a key of no use here goes to the view');
});

test('codico dashboard: --json and --once print what there is; in a terminal it is live, and q closes it', async t => {
  const { dir } = home(t);
  const env = { ...process.env, CODICO_CONFIG: path.join(dir, 'config.json'), NO_COLOR: '1' };
  const json = cp.spawnSync(process.execPath, [CLI, 'dashboard', '--json'], { encoding: 'utf8', env, windowsHide: true });
  assert.equal(json.status, 0, json.stderr);
  const snapshot = JSON.parse(json.stdout);
  assert.deepEqual([snapshot.daemon, snapshot.jobs.length, snapshot.boards.length], [true, 3, 1]);
  const once = cp.spawnSync(process.execPath, [CLI, 'dashboard', '--once'], { encoding: 'utf8', env, windowsHide: true });
  assert.equal(once.status, 0, once.stderr);
  assert.match(once.stdout, /Questions\n  \? asks22/);
  const wrong = cp.spawnSync(process.execPath, [CLI, 'dashboard', '--everything'], { encoding: 'utf8', env, windowsHide: true });
  assert.notEqual(wrong.status, 0);
  assert.match(wrong.stderr, /codico dashboard \[--once\] \[--json\]/);

  const { KEYS, start, tempDir: dirOf } = require('./helpers/terminalSession.js');
  const session = start(t, { cwd: dirOf(t, 'codico-dashboard-cwd-'), home: dirOf(t, 'codico-dashboard-home-'), columns: 140, rows: 40,
    args: ['dashboard'], env: { CODICO_CONFIG: path.join(dir, 'config.json') } });
  await session.shows(/Codico dashboard[\s\S]*Agents[\s\S]*backend · team · working[\s\S]*Questions[\s\S]*asks22[\s\S]*Task boards/, 'the dashboard');
  await session.send(KEYS.tab);
  await session.send(KEYS.enter);
  await session.shows(/❯ ● backend · team · working[\s\S]*pid \d+ · i interrupts its turn/, 'the agent, open');
  await session.send('q');
  assert.equal(await session.exited, 0);
});

test('in the chat: /dashboard opens it over the conversation, and q goes back to it', async t => {
  const { dir } = home(t);
  const { KEYS, fakeModel, start, tempDir: dirOf } = require('./helpers/terminalSession.js');
  const { url } = await fakeModel(t, () => ({ text: 'A short answer.' }));
  const session = start(t, { url, cwd: dirOf(t, 'codico-dashboard-chat-'), home: dirOf(t, 'codico-dashboard-chat-home-'), columns: 140, rows: 40,
    env: { CODICO_CONFIG: path.join(dir, 'config.json') } });
  await session.until(/\? shortcuts/, 'the chat');
  await session.type('/dashboard', KEYS.enter);
  await session.shows(/Codico dashboard[\s\S]*Jobs[\s\S]*runs33 running/, 'the dashboard');
  await session.send('q');
  await session.type('hello', KEYS.enter);
  await session.until(/A short answer\./, 'the chat again');
});
