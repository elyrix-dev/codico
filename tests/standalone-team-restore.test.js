'use strict';
// A team kept with its conversation: when the chat ends (or Codico is killed) while its agents work, they are written
// down with their copies, histories and what they sent the lead; when the conversation goes on, the team is back and
// those that were at work go on from where they were. The agents follow a script instead of a model, but in the last
// test, where a real Codico is killed and continued.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const m = require('../dist/standalone.js');

const hasGit = cp.spawnSync('git', ['--version']).status === 0;
const DEAD_PID = 999999;

function tempDir(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

/** A team kept in `store`, whose agents follow `scripts[name]` (or `scripts.default`), with a history as a model's runtime has. */
function makeTeam(t, { home, project, store, scripts }) {
  const runs = [];
  const team = new m.Team({
    checkpoints: new m.Checkpoints(project, path.join(home, 'checkpoints')), folder: path.join(home, 'agents'), most: () => 4, model: () => 'model',
    store: () => store,
    runner(agent, folder) {
      const runner = {
        history: [],
        steer() {}, takePendingSteers: () => [],
        async run(text, signal) {
          runs.push({ name: agent.name, text, had: runner.history.length, folder });
          runner.history.push({ role: 'user', content: text });
          const answer = await (scripts[agent.name] ?? scripts.default)({ agent, text, folder, signal });
          runner.history.push({ role: 'assistant', content: answer });
          return answer;
        },
      };
      return runner;
    },
    approve: async () => ({ approved: true }), allowed: () => undefined, brought: () => {}, changed: () => {}, say: () => {},
  });
  t.after(() => team.close());
  return { team, runs };
}
const lead = (team, args) => team.run({ type: 'team', ...args }, new AbortController().signal);
/** Works until it is stopped. */
const untilStopped = signal => new Promise((_, reject) => signal.addEventListener('abort', () => reject(new Error('Agent stopped')), { once: true }));
async function until(so, what, ms = 15_000) {
  const deadline = Date.now() + ms;
  while (!so()) {
    if (Date.now() > deadline) { throw new Error(`waited in vain for ${what}`); }
    await new Promise(resolve => setTimeout(resolve, 25));
  }
}
function gitProject(t) {
  const project = tempDir(t, 'codico-restore-project-');
  const git = (...args) => cp.execFileSync('git', args, { cwd: project, stdio: 'ignore' });
  git('init', '-q');
  fs.writeFileSync(path.join(project, 'app.js'), 'console.log("app");\n');
  git('add', '.');
  git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-qm', 'start');
  return project;
}

test('kept when the chat ends: those at work stop and are written down as at work; back, they go on from their history, the others as they were', async t => {
  const home = tempDir(t, 'codico-restore-');
  const store = new m.TeamStore('conversation-1', home);
  const first = makeTeam(t, { home, project: home, store, scripts: {
    async scout({ signal }) { await untilStopped(signal); },
    async counter() { return 'Counted 12 routes.'; },
  } });
  await lead(first.team, { action: 'start', role: 'explorer', name: 'scout', text: 'Map the API.' });
  await lead(first.team, { action: 'start', role: 'explorer', name: 'counter', text: 'Count the routes.' });
  await lead(first.team, { action: 'wait', workers: ['counter'] });
  // What an agent sent the lead, not read yet, goes with the team
  await first.team.memberCall(first.team.find('scout'), { type: 'team', action: 'send', worker: 'lead', text: 'Is /v2 in scope?' });

  assert.deepEqual(await first.team.keep(), ['scout was at work']);
  assert.equal(first.team.agents.length, 0, 'let go by this program');
  const saved = store.load();
  assert.equal(saved.owner, undefined, 'no Codico has it: kept for the next one');
  assert.equal(saved.leadBusy, false);
  assert.deepEqual(saved.agents.map(agent => `${agent.name}:${agent.state}`), ['scout:working', 'counter:done']);
  assert.match(saved.agents[0].history[0].content, /^\[Agent: explorer\][\s\S]*You are "scout"[\s\S]*Map the API\.$/);
  assert.equal(saved.agents[1].report, 'Counted 12 routes.');
  assert.deepEqual(saved.forLead, [{ from: 'scout', role: 'explorer', text: 'Is /v2 in scope?' }]);

  // Codico starts again: another team, from what was kept
  let finish;
  const kept = new m.TeamStore('conversation-1', home);
  const back = makeTeam(t, { home, project: home, store: kept, scripts: {
    async scout() { await new Promise(resolve => { finish = resolve; }); return 'Mapped: 4 endpoints.'; },
  } });
  assert.deepEqual(await back.team.restore(kept.load()), { lines: ['scout (explorer) goes on where it stopped', 'counter (explorer) has finished'], resumed: 1 });
  assert.deepEqual(back.runs.map(run => `${run.name}:${run.had}`), ['scout:1'], 'only the one at work goes on, with its history');
  assert.match(back.runs[0].text, /^\[Codico\]\nCodico stopped while you were at work, and has started again\. Go on with your task from where you were: what you did so far is above\. /);
  assert.deepEqual(back.team.find('scout').talk.blocks.map(block => `${block.kind}: ${block.text}`), ['you: Map the API.', 'note: Codico started again: it goes on from where it was.']);
  assert.equal(kept.load().owner, process.pid, 'this Codico has it now');

  const roster = await lead(back.team, { action: 'agents' });
  assert.match(roster, /- scout \(explorer\): working\. Its task: Map the API\./);
  assert.match(roster, /- counter \(explorer\): finished\. Its task: Count the routes\.\n {2}Its report: Counted 12 routes\./);
  assert.match(roster, /Messages from your agents \(answer with message\):\n- scout \(explorer\): Is \/v2 in scope\?$/);
  finish();
  const waited = await lead(back.team, { action: 'wait' });
  assert.match(waited, /^\[team wait\] They have finished\./);
  assert.match(waited, /### scout \(explorer\): finished\nReport:\nMapped: 4 endpoints\./);

  // All of it read and done: nothing to keep, and the team ends with the conversation
  assert.equal(await back.team.keep(), undefined);
  await back.team.close();
  assert.equal(fs.existsSync(kept.folder), false, 'an ended team is no longer kept');
});

test('written as it works: an agent when it starts and when it ends; held by the Codico that runs it, which another leaves alone', async t => {
  const home = tempDir(t, 'codico-restore-');
  const store = new m.TeamStore('conversation-2', home);
  let release;
  const { team } = makeTeam(t, { home, project: home, store, scripts: {
    async reader() { await new Promise(resolve => { release = resolve; }); return 'Read it all.'; },
  } });
  await lead(team, { action: 'start', role: 'explorer', name: 'reader', text: 'Read the docs.' });
  let saved = store.load();
  assert.equal(saved.owner, process.pid);
  assert.deepEqual(saved.agents.map(agent => `${agent.name}:${agent.state}`), ['reader:working']);
  assert.equal(store.heldBy(), undefined, 'this Codico has it');
  await until(() => release, 'the reader');
  release();
  await lead(team, { action: 'wait' });
  saved = store.load();
  assert.deepEqual(saved.agents.map(agent => `${agent.name}:${agent.state}:${agent.report}`), ['reader:done:Read it all.']);
  assert.deepEqual(saved.agents[0].history.map(message => message.role), ['user', 'assistant']);

  // Another Codico that still runs has it: it is at work there, and is left to it
  const other = cp.spawn(process.execPath, ['-e', 'setTimeout(() => {}, 60000)'], { stdio: 'ignore' });
  const gone = new Promise(resolve => other.on('exit', resolve));
  t.after(() => other.kill());
  const file = path.join(store.folder, 'team.json');
  fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(file, 'utf8')), owner: other.pid }));
  const elsewhere = new m.TeamStore('conversation-2', home);
  assert.equal(elsewhere.heldBy(), other.pid);
  const second = makeTeam(t, { home, project: home, store: elsewhere, scripts: { async default() { return 'Done.'; } } });
  await lead(second.team, { action: 'start', role: 'explorer', name: 'mine', text: 'Something.' });
  await lead(second.team, { action: 'wait' });
  assert.deepEqual(elsewhere.load().agents.map(agent => agent.name), ['reader'], 'what the other one keeps is not written over');
  other.kill();
  await gone;
  assert.equal(elsewhere.heldBy(), undefined, 'its process is gone: the team can come back here');
});

test('a writer\'s copy stays with its kept team, also when another team tidies up; back, the agent finishes in it and its work comes in', { skip: !hasGit && 'git is not installed' }, async t => {
  const home = tempDir(t, 'codico-restore-');
  const project = gitProject(t);
  const store = new m.TeamStore('conversation-3', home);
  const first = makeTeam(t, { home, project, store, scripts: {
    async backend({ folder, signal }) { fs.writeFileSync(path.join(folder, 'api.js'), 'module.exports = 1;\n'); await untilStopped(signal); },
  } });
  await lead(first.team, { action: 'start', role: 'developer', name: 'backend', text: 'Write the API.' });
  const copy = first.team.find('backend').copy.folder;
  await until(() => fs.existsSync(path.join(copy, 'api.js')), 'its file');
  assert.deepEqual(await first.team.keep(), ['backend was at work']);
  assert.ok(fs.existsSync(path.join(copy, 'api.js')), 'its copy, and the work in it, stay');
  const marker = JSON.parse(fs.readFileSync(copy + '.json', 'utf8'));
  assert.equal(marker.team, store.folder, 'the copy says which team it is kept with');
  assert.deepEqual(store.load().agents[0].copy, { folder: copy, cwd: project, store: new m.Checkpoints(project, path.join(home, 'checkpoints')).store });

  // The Codico that kept it has ended; another team, of another conversation, tidies up what was left
  fs.writeFileSync(copy + '.json', JSON.stringify({ ...marker, pid: DEAD_PID }));
  const other = makeTeam(t, { home, project, store: new m.TeamStore('conversation-other', home), scripts: { async default() { return 'Done.'; } } });
  await lead(other.team, { action: 'start', role: 'developer', name: 'other', text: 'Something else.' });
  await lead(other.team, { action: 'wait' });
  assert.ok(fs.existsSync(path.join(copy, 'api.js')), 'a kept team\'s copy is left as it is');
  assert.deepEqual(fs.readdirSync(path.join(home, 'agents')).filter(name => name.endsWith('.patch')), []);

  // Back: it finishes in its copy, and its work comes in
  const kept = new m.TeamStore('conversation-3', home);
  const back = makeTeam(t, { home, project, store: kept, scripts: {
    async backend({ folder }) { fs.appendFileSync(path.join(folder, 'api.js'), 'module.exports.ready = true;\n'); return 'The API is written.'; },
  } });
  assert.deepEqual((await back.team.restore(kept.load())).lines, ['backend (developer) goes on where it stopped']);
  assert.equal(back.runs[0].folder, copy, 'in the same copy');
  assert.match(back.runs[0].text, /your work so far is in your copy/);
  assert.equal(JSON.parse(fs.readFileSync(copy + '.json', 'utf8')).pid, process.pid, 'the copy is this Codico\'s now');
  await lead(back.team, { action: 'wait' });
  assert.match(await lead(back.team, { action: 'merge', worker: 'backend' }), /Brought in backend's work: api\.js/);
  assert.equal(fs.readFileSync(path.join(project, 'api.js'), 'utf8'), 'module.exports = 1;\nmodule.exports.ready = true;\n');
});

test('a team nobody went on with for two weeks is let go: the work in its copies is kept as patches, and its files go', { skip: !hasGit && 'git is not installed' }, async t => {
  const home = tempDir(t, 'codico-restore-');
  const project = gitProject(t);
  const store = new m.TeamStore('conversation-4', home);
  const first = makeTeam(t, { home, project, store, scripts: {
    async backend({ folder, signal }) { fs.writeFileSync(path.join(folder, 'api.js'), 'module.exports = 1;\n'); await untilStopped(signal); },
  } });
  await lead(first.team, { action: 'start', role: 'developer', name: 'backend', text: 'Write the API.' });
  const copy = first.team.find('backend').copy.folder;
  await until(() => fs.existsSync(path.join(copy, 'api.js')), 'its file');
  await first.team.keep();
  fs.writeFileSync(copy + '.json', JSON.stringify({ ...JSON.parse(fs.readFileSync(copy + '.json', 'utf8')), pid: DEAD_PID }));
  const old = new Date(Date.now() - (m.KEEP_DAYS + 1) * 86_400_000);
  fs.utimesSync(path.join(store.folder, 'team.json'), old, old);
  assert.equal(m.teamKept(store.folder), false);

  const other = makeTeam(t, { home, project, store: new m.TeamStore('conversation-other', home), scripts: { async default() { return 'Done.'; } } });
  await lead(other.team, { action: 'start', role: 'developer', name: 'other', text: 'Something else.' });
  await lead(other.team, { action: 'wait' });
  assert.equal(fs.existsSync(copy), false, 'its copy is gone');
  const patches = fs.readdirSync(path.join(home, 'agents')).filter(name => name.endsWith('-backend.patch'));
  assert.equal(patches.length, 1);
  assert.match(fs.readFileSync(path.join(home, 'agents', patches[0]), 'utf8'), /\+\+\+ b\/api\.js\n@@ -0,0 \+1 @@\n\+module\.exports = 1;/);
  assert.equal(fs.existsSync(store.folder), false, 'and its files');
  assert.deepEqual(m.keptTeams(home).map(team => team.conversation), ['conversation-other'], 'the team at work is listed, the one let go is not');
});

test('the dashboard shows the teams kept, and how to bring one back; one a chat has at work, as at work', t => {
  const home = tempDir(t, 'codico-restore-dashboard-');
  const before = process.env.CODICO_CONFIG;
  process.env.CODICO_CONFIG = path.join(home, 'config.json');
  t.after(() => { if (before === undefined) { delete process.env.CODICO_CONFIG; } else { process.env.CODICO_CONFIG = before; } });
  const project = path.join(home, 'project');
  new m.TeamStore('3f6c0a52-1111-4222-8333-944455556666', home).saveTeam({ workspace: project, leadBusy: false, mail: 1, forLead: [{ from: 'backend', role: 'developer', text: 'The API is done.' }] },
    [{ id: 'a1', name: 'backend', role: 'developer', state: 'working' }, { id: 'a2', name: 'docs', role: 'writer', state: 'done' }]);
  new m.TeamStore('conversation-live', home).saveTeam({ workspace: project, owner: process.pid, leadBusy: true, mail: 0, forLead: [] },
    [{ id: 'b1', name: 'tests', role: 'tester', state: 'working' }]);

  const snapshot = m.dashboardSnapshot();
  assert.deepEqual(snapshot.teams.map(team => `${team.conversation}:${team.working === process.pid ? 'at work' : team.working ?? 'kept'}`).sort(),
    ['3f6c0a52-1111-4222-8333-944455556666:kept', 'conversation-live:at work']);
  const plain = { bold: s => s, gray: s => s, accent: s => s, green: s => s, red: s => s, yellow: s => s, cyan: s => s, dim: s => s, inverse: s => s, underline: s => s, enabled: false };
  const text = m.dashboardText(snapshot, plain, 200).join('\n');
  assert.match(text, /^0 agents at work · 0 jobs running · 0 questions · 0 boards · 1 team kept · /);
  assert.match(text, /\n {2}↓ \S*project · kept · 2 agents, 1 at work when it stopped · 1 message for the lead · just now/);
  assert.match(text, /\n {2}● \S*project · at work · 1 agent, 1 at work · just now/);

  const view = new m.DashboardView(plain, () => m.dashboardSnapshot(), 60_000);
  t.after(() => view.dispose());
  const kept = view.rows(200, undefined).find(row => /· kept ·/.test(row.text)).item;
  view.key(undefined, { name: 'return' }, kept);
  assert.match(view.rows(200, kept).map(row => row.text).join('\n'),
    /❯ ↓ [^\n]*\n {6}backend \(developer\) · working\n {6}docs \(writer\) · done\n {6}codico --resume 3f6c0a52 in \S*project brings it back/);
});

test('Codico killed while its team works: codico --continue brings the team back, the agent goes on in its copy, and the lead with its request', { skip: !hasGit && 'git is not installed' }, async t => {
  const { KEYS, fakeModel, start, tempDir: dirOf } = require('./helpers/terminalSession.js');
  let blocked;
  const halfway = new Promise(resolve => { blocked = resolve; });
  t.after(() => blocked());
  const { url } = await fakeModel(t, async ({ said, steps }) => {
    if (/Lead a team for this task/.test(said)) {
      return [{ tool: ['team', { action: 'start', role: 'developer', name: 'backend', text: 'Write API.md with the line: ok.' }] }, { tool: ['team', { action: 'wait' }] }][steps] ?? { text: 'Waiting.' };
    }
    if (/^\[Agent: developer\]/.test(said)) {
      if (!steps) { return { tool: ['write_file', { filepath: 'API.md', content: 'ok\n' }] }; }
      // At work on its next step when Codico is killed
      blocked('at work');
      return await new Promise(() => {});
    }
    if (/^\[Codico\]\nCodico stopped while you were at work/.test(said)) { return { text: 'Wrote API.md, checked it.' }; }
    if (/^\[Codico started again\]/.test(said)) {
      return [{ tool: ['team', { action: 'wait' }] }, { tool: ['team', { action: 'merge', worker: 'backend' }] }, { text: 'The team is back and done.' }][steps];
    }
    return { text: 'A short answer.' };
  });
  const cwd = dirOf(t, 'codico-restore-chat-');
  const home = dirOf(t, 'codico-restore-chat-home-');
  const args = ['--model', 'ollama/test-model', '--ollama-url', url, '--allow-edits', '--allow-commands'];
  const first = start(t, { url, cwd, home, columns: 120, rows: 40, args });
  await first.until(/\? shortcuts/, 'the chat');
  await first.type('/team write the API notes', KEYS.enter);
  await first.until(/Started backend \(developer\)/, 'the agent');
  await halfway;
  // Within two seconds the team is written with the step the agent took
  const teams = path.join(home, '.codico', 'teams');
  const agentFile = () => {
    const [conversation] = fs.existsSync(teams) ? fs.readdirSync(teams) : [];
    const name = conversation && fs.readdirSync(path.join(teams, conversation)).find(file => file !== 'team.json' && file.endsWith('.json'));
    return name && JSON.parse(fs.readFileSync(path.join(teams, conversation, name), 'utf8'));
  };
  await until(() => agentFile()?.history.length >= 3, 'the agent\'s step written down');
  first.kill('SIGKILL');
  await first.exited;
  assert.equal(fs.existsSync(path.join(cwd, 'API.md')), false, 'its work is in its copy, not in the project');

  const second = start(t, { url, cwd, home, columns: 120, rows: 40, args: [...args, '--continue'] });
  await second.until(/↻ The team of this conversation is back · backend \(developer\) goes on where it stopped/, 'the team, back');
  await second.until(/backend has finished/, 'the agent, done');
  await second.until(/backend asks: Allow this change\?\s+Bring backend's work into the project: 1 file \+1 −0\s+\+ API\.md/, 'the question to bring its work in');
  await second.send(KEYS.enter);
  await second.until(/Brought in backend's work: API\.md[\s\S]*The team is back and done\./, 'the lead, done');
  assert.equal(fs.readFileSync(path.join(cwd, 'API.md'), 'utf8'), 'ok\n');
  await second.type('/exit', KEYS.enter);
  assert.equal(await second.exited, 0);
  assert.doesNotMatch(second.text(), /is kept/, 'all of it in: nothing left to keep');
  assert.deepEqual(fs.readdirSync(teams), [], 'the team ended with its work in');
});

test('/exit while an agent works keeps the team instead of ending it; codico --continue brings it back, and the lead waits to be asked', { skip: !hasGit && 'git is not installed' }, async t => {
  const { KEYS, fakeModel, start, tempDir: dirOf } = require('./helpers/terminalSession.js');
  const { url, requests } = await fakeModel(t, async ({ said, steps }) => {
    if (/Lead a team for this task/.test(said)) { return steps ? { text: 'Started backend.' } : { tool: ['team', { action: 'start', role: 'developer', name: 'backend', text: 'Write API.md with the line: ok.' }] }; }
    if (/^\[Team\] backend is still working/.test(said)) { return { text: 'It goes on by itself.' }; }
    if (/^\[Agent: developer\]/.test(said)) { return steps ? await new Promise(() => {}) : { tool: ['write_file', { filepath: 'API.md', content: 'ok\n' }] }; }
    if (/^\[Codico\]\nCodico stopped while you were at work/.test(said)) { return { text: 'Wrote API.md.' }; }
    if (/bring it in/.test(said)) { return [{ tool: ['team', { action: 'wait' }] }, { tool: ['team', { action: 'merge', worker: 'backend' }] }, { text: 'In.' }][steps]; }
    return { text: 'A short answer.' };
  });
  const cwd = dirOf(t, 'codico-restore-exit-');
  const home = dirOf(t, 'codico-restore-exit-home-');
  const args = ['--model', 'ollama/test-model', '--ollama-url', url, '--allow-edits', '--allow-commands'];
  const first = start(t, { url, cwd, home, columns: 120, rows: 40, args });
  await first.until(/\? shortcuts/, 'the chat');
  await first.type('/team write the API notes', KEYS.enter);
  await first.until(/It goes on by itself\./, 'the lead, done while its agent works');
  await until(() => requests.some(request => /^\[Agent: developer\]/.test(request.messages.find(message => message.role === 'user')?.content ?? '') && request.messages.some(message => message.role === 'tool')), 'the agent at its second step');
  await first.type('/exit', KEYS.enter);
  await first.until(/↓ The team of this conversation is kept · backend was at work · codico --continue brings it back/, 'the team, kept');
  assert.equal(await first.exited, 0);
  assert.doesNotMatch(first.text(), /was not brought in|backend was stopped/, 'no patch, and not ended');
  assert.equal(fs.existsSync(path.join(cwd, 'API.md')), false);

  const second = start(t, { url, cwd, home, columns: 120, rows: 40, args: [...args, '--continue'] });
  await second.until(/↻ The team of this conversation is back · backend \(developer\) goes on where it stopped/, 'the team, back');
  await second.until(/backend has finished/, 'the agent, done');
  assert.ok(!requests.some(request => /Codico started again/.test(JSON.stringify(request.messages.at(-1)))), 'the lead was at no request: it waits to be asked');
  await second.type('bring it in', KEYS.enter);
  await second.until(/backend asks: Allow this change\?\s+Bring backend's work into the project: 1 file \+1 −0/, 'the question to bring its work in');
  await second.send(KEYS.enter);
  await second.until(/Brought in backend's work: API\.md[\s\S]*In\./, 'its work, in');
  assert.equal(fs.readFileSync(path.join(cwd, 'API.md'), 'utf8'), 'ok\n');
});
