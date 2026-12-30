'use strict';
// Tasks of the board that run by themselves: an agent starts on each as soon as the tasks it waits for are done, with
// what they found, as many at once as allowed; one that waits for a task that failed starts once it is run again.
// The agents follow a script instead of a model.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const m = require('../dist/standalone.js');

const hasGit = cp.spawnSync('git', ['--version']).status === 0;

function tempDir(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

/** A team whose agents follow `scripts[name]` (or `scripts.default`), in `project`, `most` of them at once. */
function makeTeam(t, scripts, { most = 4, project } = {}) {
  const home = tempDir(t, 'codico-schedule-');
  const cwd = project ?? home;
  const started = [];
  const scheduled = [];
  let running = 0;
  let peak = 0;
  const team = new m.Team({
    checkpoints: new m.Checkpoints(cwd, path.join(home, 'store')), folder: path.join(home, 'agents'), most: () => most, model: () => 'model',
    runner(agent, folder) {
      return {
        steer() {}, takePendingSteers: () => [],
        async run(text) {
          started.push(agent.name);
          running++; peak = Math.max(peak, running);
          try { return await (scripts[agent.name] ?? scripts.default)({ agent, text, folder }); }
          finally { running--; }
        },
      };
    },
    approve: async () => ({ approved: true }), allowed: () => undefined, brought: () => {}, changed: () => {}, say: () => {},
    scheduled: (agent, task) => scheduled.push(`${agent.name}:${task.id}`),
  });
  t.after(() => team.close());
  return { team, started, scheduled, peak: () => peak };
}
const lead = (team, args) => team.run({ type: 'team', ...args }, new AbortController().signal);
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

test('tasks with a role run by themselves in the order they wait for each other, each told what the tasks before it found', async t => {
  const briefs = {};
  const { team, started, scheduled } = makeTeam(t, {
    async default({ agent, text }) { briefs[agent.name] = text; await pause(20); return `${agent.name} is done: all good.`; },
  }, { most: 2 });
  assert.match(await lead(team, { action: 'task', title: 'Design the schema', role: 'explorer', worker: 'design' }), /Added t1 \[doing\] Design the schema · design\. It has started by itself: design works on it\./);
  assert.match(await lead(team, { action: 'task', title: 'Build the API', text: 'Orders, under /api.', role: 'explorer', worker: 'api', after: ['t1'] }), /It runs by itself once t1 is done\./);
  await lead(team, { action: 'task', title: 'Write the docs', role: 'explorer', worker: 'docs', after: ['t1'] });
  await lead(team, { action: 'task', title: 'Check it all', role: 'reviewer', worker: 'check', after: ['t2', 't3'] });
  await lead(team, { action: 'task', title: 'Deploy', worker: 'lead' });
  const waited = await lead(team, { action: 'wait' });

  assert.match(waited, /^\[team wait\] They have finished\./);
  assert.equal(started[0], 'design');
  assert.deepEqual(started.slice(1, 3).sort(), ['api', 'docs']);
  assert.equal(started[3], 'check');
  assert.deepEqual(scheduled.sort(), ['api:t2', 'check:t4', 'design:t1', 'docs:t3']);
  assert.match(briefs.api, /Your task is t2 on the team's task board[\s\S]*Build the API\n\nOrders, under \/api\.\n\nThe tasks this one waited for are done\. What they found:\n- t1 Design the schema: design is done: all good\.$/);
  assert.match(briefs.check, /What they found:\n- t2 Build the API: api is done: all good\.\n- t3 Write the docs: docs is done: all good\.$/);
  assert.match(waited, /Task board: 5 tasks, 1 open\.[\s\S]*- t4 \[done\] Check it all · check · after t2, t3 · runs by itself: reviewer[\s\S]*- t5 \[todo\] Deploy · lead/);
  assert.doesNotMatch(waited, /cannot start/, 'a task without a role is the lead\'s, not stuck');
});

test('no more at once than allowed, and a task that waits for one that failed starts once that one is run again and done', async t => {
  let tries = 0;
  const { team, started, peak } = makeTeam(t, {
    async flaky() { tries++; if (tries === 1) { throw new Error('the network was down'); } return 'Fetched the data.'; },
    async default({ agent }) { await pause(30); return `${agent.name} done.`; },
  }, { most: 1 });
  for (const name of ['one', 'two', 'three']) { await lead(team, { action: 'task', title: `Part ${name}`, role: 'explorer', worker: name }); }
  await lead(team, { action: 'wait' });
  assert.equal(peak(), 1, 'one at a time');
  assert.deepEqual(started, ['one', 'two', 'three']);

  await lead(team, { action: 'task', title: 'Fetch the data', role: 'explorer', worker: 'flaky' });
  await lead(team, { action: 'task', title: 'Use the data', role: 'explorer', worker: 'user', after: ['t4'] });
  const waited = await lead(team, { action: 'wait' });
  assert.match(waited, /- t4 \[failed\] Fetch the data · flaky · runs by itself: explorer\n  flaky: It failed: the network was down/);
  assert.match(waited, /- t5 \[todo\] Use the data · user · after t4 · runs by itself: explorer · waits for t4, which failed/);
  assert.match(waited, /Tasks that cannot start: t5 waits for t4, which failed\. Set a task that failed to todo again to run it again/);
  assert.ok(!started.includes('user'));

  assert.match(await lead(team, { action: 'task', id: 't4', status: 'todo' }), /t4 \[doing\] Fetch the data · flaky: changed\. It has started by itself: flaky works on it\./);
  const again = await lead(team, { action: 'wait' });
  assert.match(again, /They have finished\./);
  assert.match(again, /- t4 \[done\] Fetch the data[\s\S]*- t5 \[done\] Use the data/);
  assert.deepEqual(started.slice(-2), ['flaky', 'user']);
});

test('only the lead says what runs by itself; a role is one of the roles; an ended team starts nothing more, and the next one starts afresh', async t => {
  const seen = {};
  const { team, started } = makeTeam(t, {
    async helper({ agent }) {
      const call = args => team.memberCall(agent, { type: 'team', ...args });
      seen.role = await call({ action: 'task', title: 'More tests', role: 'tester' });
      seen.plain = await call({ action: 'task', title: 'More tests' });
      return 'Asked.';
    },
  });
  await lead(team, { action: 'start', role: 'explorer', name: 'helper', text: 'Look around.' });
  await lead(team, { action: 'wait' });
  assert.match(seen.role, /ERROR: only the lead says which tasks run by themselves/);
  assert.match(seen.plain, /Added t1 \[todo\] More tests\./);
  assert.match(await lead(team, { action: 'task', title: 'X', roleName: 'architect' }), /ERROR: a role is one of developer, tester, writer, explorer, reviewer\./);
  assert.match(await lead(team, { action: 'task', id: 't1', from: 't9' }), /ERROR: no task "t9" to wait for/);

  // A task that waits when the team ends never starts: the board it kept went with it
  await lead(team, { action: 'task', title: 'Later', role: 'explorer', worker: 'late', after: ['t1'] });
  await team.close();
  await pause(50);
  assert.ok(!started.includes('late'), 'the team has ended');
  // The program's next team (the chat's next conversation) has tasks run by themselves again
  assert.match(await lead(team, { action: 'tasks' }), /The task board is empty\./);
  assert.match(await lead(team, { action: 'task', title: 'Next', role: 'explorer', worker: 'next' }), /It has started by itself: next works on it\./);
  await lead(team, { action: 'wait' });
  assert.ok(started.includes('next'));
});

test('a task that runs from another\'s work starts from that agent\'s copy: the tester has the developer\'s change', { skip: !hasGit && 'git is not installed' }, async t => {
  const project = tempDir(t, 'codico-schedule-project-');
  const git = (...args) => cp.execFileSync('git', args, { cwd: project, stdio: 'ignore' });
  git('init', '-q');
  git('config', 'user.email', 't@example.com');
  git('config', 'user.name', 'T');
  fs.writeFileSync(path.join(project, 'sum.js'), 'module.exports = (a, b) => a - b;\n');
  git('add', '-A');
  git('commit', '-q', '-m', 'first');
  const seen = {};
  const { team } = makeTeam(t, {
    async fix({ folder }) { fs.writeFileSync(path.join(folder, 'sum.js'), 'module.exports = (a, b) => a + b;\n'); return 'sum.js adds now.'; },
    async test({ folder, text }) { seen.text = text; seen.sum = fs.readFileSync(path.join(folder, 'sum.js'), 'utf8'); return 'It adds.'; },
  }, { project });
  await lead(team, { action: 'task', title: 'Fix the sum', role: 'developer', worker: 'fix' });
  assert.match(await lead(team, { action: 'task', title: 'Test the sum', role: 'tester', worker: 'test', from: 't1' }), /Added t2 \[todo\] Test the sum · test, after t1\. It runs by itself once t1 is done\./);
  await lead(team, { action: 'wait' });
  assert.equal(seen.sum, 'module.exports = (a, b) => a + b;\n', 'the developer\'s change is in its copy');
  assert.match(seen.text, /You start from the work of fix \(t1\): its changes are in your copy\.$/);
  assert.equal(fs.readFileSync(path.join(project, 'sum.js'), 'utf8'), 'module.exports = (a, b) => a - b;\n', 'nothing reached the project before it is brought in');
});

test('in the chat: a task the lead gives a role starts by itself, a line above the box says so, and the board shows it done', async t => {
  const { KEYS, fakeModel, start, tempDir: dir } = require('./helpers/terminalSession.js');
  const { url } = await fakeModel(t, ({ said, steps }) => {
    if (/^Lead a team for this task: /.test(said)) {
      return [{ tool: ['team', { action: 'task', title: 'Survey the code', role: 'explorer', worker: 'scout' }] },
        { tool: ['team', { action: 'wait' }] }, { text: 'The survey is done.' }][steps];
    }
    if (/^\[Agent: explorer\]/.test(said)) { return { text: 'The code has two modules.' }; }
    return { text: `The answer to ${said}.` };
  });
  const session = start(t, { url, cwd: dir(t, 'codico-schedule-chat-'), home: dir(t, 'codico-schedule-home-'), columns: 120 });
  await session.until(/\? shortcuts/, 'the chat');
  await session.type('/team survey the project', KEYS.enter);
  await session.until(/▶ scout starts on t1 · Survey the code · what it waited for is done/, 'the start, above the box');
  await session.until(/The survey is done\./, 'the lead\'s answer');
  await session.type('/tasks', KEYS.enter);
  await session.until(/✓ t1 Survey the code · scout · runs by itself: explorer · done\s+scout: The code has two modules\./, 'the board');
});
