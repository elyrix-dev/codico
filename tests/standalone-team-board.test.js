'use strict';
// A team's task board: the work and its state, shared by the lead and the agents, and kept with the lead's
// conversation, so that it is there again in a later session. The agents follow a script instead of a model.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const m = require('../dist/standalone.js');

function tempDir(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

/** A team whose agents follow `scripts[name]`, on the board kept in `file`. */
function makeTeam(t, scripts, file) {
  const home = tempDir(t, 'codico-board-');
  const board = new m.TaskBoard(file);
  const team = new m.Team({
    checkpoints: new m.Checkpoints(home, path.join(home, 'store')), folder: path.join(home, 'agents'), most: () => 4, model: () => 'model',
    runner(agent) {
      return {
        steer() {}, takePendingSteers: () => [],
        run: text => scripts[agent.name]({ text, call: args => team.memberCall(agent, { type: 'team', ...args }) }),
      };
    },
    approve: async () => ({ approved: true }), allowed: () => undefined, brought: () => {}, changed: () => {}, say: () => {},
    board: () => board,
  });
  t.after(() => team.close());
  return { team, board };
}
const lead = (team, args) => team.run({ type: 'team', ...args }, new AbortController().signal);

test('the board: tasks added and changed, what each waits for (never a circle), notes, and the file it is kept in', t => {
  const file = path.join(tempDir(t, 'codico-board-file-'), 'boards', 'conversation.json');
  const board = new m.TaskBoard(file);
  const schema = board.add('lead', { title: '  Design the   schema ', details: 'Tables for users and orders.' });
  const api = board.add('lead', { title: 'Build the API', owner: 'backend', after: ['t1'] });
  const client = board.add('frontend', { title: 'Write the client', after: [api.id, 'T2'] });
  assert.deepEqual([schema.id, api.id, client.id], ['t1', 't2', 't3']);
  assert.equal(schema.title, 'Design the schema');
  assert.deepEqual(client.after, ['t2'], 'named twice, kept once');
  assert.throws(() => board.add('lead', { title: 'X', after: ['t9'] }), /no task "t9" to wait for/);
  assert.throws(() => board.update('lead', 't1', { after: ['t3'] }), /t1 cannot wait for a task that waits for it/);
  assert.throws(() => board.update('lead', 't7', { status: 'done' }), /no task "t7" on the board\. Its tasks: t1, t2, t3\./);
  board.update('backend', '2', { status: 'doing', note: 'Started on the routes.' });
  board.update('lead', 't1', { status: 'done', owner: '' });
  assert.equal(board.find('t1').owner, undefined);

  assert.equal(board.render(), [
    'Task board: 3 tasks, 2 open.',
    '- t1 [done] Design the schema',
    '- t2 [doing] Build the API · backend · after t1',
    '  backend: Started on the routes.',
    '- t3 [todo] Write the client · after t2 · added by frontend',
  ].join('\n'));
  assert.equal(board.summary(), '3 tasks, 2 open');

  // Kept: read again as it was, its next task t4
  const again = new m.TaskBoard(file);
  assert.equal(again.render(), board.render());
  assert.equal(again.add('lead', { title: 'Deploy' }).id, 't4');
  const copy = path.join(path.dirname(file), 'copy.json');
  m.copyBoard('conversation', 'copy', path.dirname(path.dirname(file)));
  assert.equal(new m.TaskBoard(copy).all.length, 4, 'a copy of the conversation has its board');
  assert.equal(new m.TaskBoard(path.join(path.dirname(file), 'none.json')).render(), 'The task board is empty.');
  fs.writeFileSync(path.join(path.dirname(file), 'broken.json'), '{ not json');
  assert.equal(new m.TaskBoard(path.join(path.dirname(file), 'broken.json')).all.length, 0);
});

test('the lead puts the work on the board and starts agents on its tasks: each task follows its agent, the agents write on it, and see the rest', async t => {
  const file = path.join(tempDir(t, 'codico-board-file-'), 'conversation.json');
  const seen = {};
  const { team, board } = makeTeam(t, {
    async backend({ text, call }) {
      seen.brief = text;
      seen.board = await call({ action: 'tasks' });
      seen.note = await call({ action: 'task', id: 't1', note: 'The routes are under /api.' });
      seen.notMine = await call({ action: 'task', id: 't2', status: 'done' });
      seen.found = await call({ action: 'task', title: 'Rate limits', text: 'The API has none yet.' });
      seen.forOther = await call({ action: 'task', id: 't3', worker: 'frontend' });
      seen.take = await call({ action: 'task', id: 't3', worker: 'backend', status: 'doing' });
      return 'The API is done: GET /api/orders.';
    },
    async frontend() { throw new Error('the model is not there'); },
  }, file);

  assert.match(await lead(team, { action: 'task', title: 'Build the API', text: 'Orders, under /api.' }), /^\[team task\] Added t1 \[todo\] Build the API\./);
  assert.match(await lead(team, { action: 'task', title: 'Write the client', worker: 'frontend', after: ['t1'] }), /Added t2 \[todo\] Write the client · frontend, after t1\./);
  assert.match(await lead(team, { action: 'task', id: 't9', status: 'done' }), /ERROR: no task "t9" on the board/);
  assert.match(await lead(team, { action: 'task', id: 't1', status: 'finished' }), /ERROR: a task's status is todo, doing, done, blocked or failed\./);

  assert.match(await lead(team, { action: 'start', role: 'explorer', name: 'backend', id: 't1' }), /Started backend \(explorer\) on t1\./);
  await lead(team, { action: 'wait', workers: ['backend'] });
  assert.match(seen.brief, /Your task is t1 on the team's task board: write on it what the others need to know[\s\S]*\n\nBuild the API\n\nOrders, under \/api\.$/);
  assert.match(seen.board, /- t1 \[doing\] Build the API · backend/, 'doing, while it works');
  assert.match(seen.note, /t1 \[doing\] Build the API · backend: changed\./);
  assert.match(seen.notMine, /ERROR: t2 is frontend's task: send what you found to frontend, or to the lead\./);
  assert.match(seen.found, /Added t3 \[todo\] Rate limits\./);
  assert.match(seen.forOther, /ERROR: you can take a task for yourself only/);
  assert.match(seen.take, /t3 \[doing\] Rate limits · backend: changed\./);
  const done = board.find('t1');
  assert.equal(done.status, 'done');
  assert.deepEqual(done.notes.map(note => `${note.by}: ${note.text}`), ['backend: The routes are under /api.', 'backend: The API is done: GET /api/orders.']);
  assert.equal(board.find('t3').by, 'backend');

  assert.match(await lead(team, { action: 'start', role: 'explorer', name: 'frontend', id: 't2' }), /on t2\./);
  assert.match(await lead(team, { action: 'start', role: 'explorer', name: 'again', id: 't9' }), /ERROR: no task "t9" on the board/);
  await lead(team, { action: 'wait', workers: ['frontend'] });
  assert.equal(board.find('t2').status, 'failed');
  assert.match(board.find('t2').notes.at(-1).text, /^It failed: the model is not there/);
  assert.match(await lead(team, { action: 'tasks' }), /^\[team tasks\] Task board: 3 tasks, 2 open\.\n- t1 \[done\] Build the API · backend\n  backend: The routes are under \/api\.\n  backend: The API is done/);
});

test('the board is the conversation\'s: a later session of it finds the tasks as they were left', async t => {
  const file = path.join(tempDir(t, 'codico-board-file-'), 'conversation.json');
  const first = makeTeam(t, {}, file);
  await lead(first.team, { action: 'task', title: 'Migrate the database', text: 'From MySQL to Postgres.' });
  await lead(first.team, { action: 'task', id: 't1', status: 'blocked', note: 'Waiting for the backup.' });
  await first.team.close();
  const later = makeTeam(t, {}, file);
  assert.match(await lead(later.team, { action: 'tasks' }), /- t1 \[blocked\] Migrate the database\n  From MySQL to Postgres\.\n  lead: Waiting for the backup\./);
  // Without a board of the conversation's, the team keeps one while it lasts
  const own = new m.Team({ checkpoints: new m.Checkpoints(os.tmpdir(), path.join(os.tmpdir(), 'none')), folder: os.tmpdir(), most: () => 1, model: () => 'm', runner: () => ({}), approve: async () => ({ approved: true }), allowed: () => undefined, brought: () => {}, changed: () => {}, say: () => {} });
  assert.match(await lead(own, { action: 'task', title: 'Kept in memory' }), /Added t1/);
  assert.match(await lead(own, { action: 'tasks' }), /t1 \[todo\] Kept in memory/);
});

test('the board\'s arguments, called as a tool or written in a block', () => {
  assert.deepEqual(m.teamToolFromArgs({ action: 'task', id: 3, title: 'Docs', status: 'DONE', after: ['t1', ' t2 '], note: 'Written.' }),
    { type: 'team', action: 'task', id: '3', title: 'Docs', status: 'done', after: ['t1', 't2'], note: 'Written.' });
  assert.deepEqual(m.parseTeamFence('action: task\ntitle: Write the client\nafter: t1, t2\ntext:\nThe client of the API.'),
    { type: 'team', action: 'task', title: 'Write the client', after: ['t1', 't2'], text: 'The client of the API.' });
  for (const definition of [m.TEAM_DEFINITION, m.MEMBER_TEAM_DEFINITION]) {
    assert.ok(definition.inputSchema.properties.action.enum.includes('tasks') && definition.inputSchema.properties.action.enum.includes('task'));
    assert.deepEqual(definition.inputSchema.properties.status.enum, ['todo', 'doing', 'done', 'blocked', 'failed']);
  }
});

test('in the chat: /tasks shows the board the lead filled, and a later session of the conversation (codico --continue) has it still', async t => {
  const { KEYS, fakeModel, start, tempDir: dir } = require('./helpers/terminalSession.js');
  const { url } = await fakeModel(t, ({ said, steps }) => {
    if (/^Lead a team for this task: /.test(said)) {
      return [{ tool: ['team', { action: 'task', title: 'Build the API', text: 'Orders, under /api.' }] },
        { tool: ['team', { action: 'task', title: 'Write the client', after: ['t1'] }] }, { text: 'The work is on the board.' }][steps];
    }
    return { text: `The answer to ${said}.` };
  });
  const cwd = dir(t, 'codico-board-chat-');
  const home = dir(t, 'codico-board-home-');
  const first = start(t, { url, cwd, home, columns: 120 });
  await first.until(/\? shortcuts/, 'the chat');
  await first.type('/tasks', KEYS.enter);
  await first.until(/The task board of this conversation is empty\./, 'an empty board');
  await first.type('/team plan the shop', KEYS.enter);
  await first.until(/The work is on the board\./, 'the lead\'s answer');
  await first.type('/tasks', KEYS.enter);
  await first.until(/Task board · 2 tasks, 2 open\s+○ t1 Build the API · todo\s+○ t2 Write the client · after t1 · todo/, 'the board');
  await first.type('/exit', KEYS.enter);
  assert.equal(await first.exited, 0);

  const later = start(t, { url, cwd, home, columns: 120, args: ['--model', 'ollama/test-model', '--ollama-url', url, '--allow-edits', '--allow-commands', '--continue'] });
  await later.until(/\? shortcuts/, 'the chat again');
  await later.type('/tasks', KEYS.enter);
  await later.until(/Task board · 2 tasks, 2 open\s+○ t1 Build the API · todo/, 'the board, kept with the conversation');
});
