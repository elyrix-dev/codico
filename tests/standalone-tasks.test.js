'use strict';
// Background tasks in the standalone CLI: a `codico agent` job in a git worktree and branch of its own, whose work is
// reviewed, merged or discarded, which can ask the person before a command and wait, and which a reply continues.
// Real CLI processes, a local stand-in for the model.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const m = require('../dist/standalone.js');
const { fakeModel } = require('./helpers/terminalSession.js');

const escapeRegex = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const CLI = path.join(__dirname, '..', 'packages', 'cli', 'bin', 'codico.js');
const sh = (cwd, ...args) => cp.execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/** What a test leaves is undone last made, first undone: a job is stopped before its folders go. */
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

/** ~/.codico in a temporary folder, for this process and the jobs it starts. */
function isolatedHome(t) {
  const home = tempDir(t, 'codico-home-');
  const previous = process.env.CODICO_CONFIG;
  process.env.CODICO_CONFIG = path.join(home, 'config.json');
  cleanup(t, () => { if (previous === undefined) { delete process.env.CODICO_CONFIG; } else { process.env.CODICO_CONFIG = previous; } });
  return home;
}

function repository(t) {
  const dir = tempDir(t, 'codico-task-repo-');
  sh(dir, 'init', '-q', '-b', 'main');
  sh(dir, 'config', 'user.email', 't@example.com');
  sh(dir, 'config', 'user.name', 'T');
  sh(dir, 'config', 'core.autocrlf', 'false');
  fs.writeFileSync(path.join(dir, 'app.js'), 'module.exports = 1;\n');
  sh(dir, 'add', '-A');
  sh(dir, 'commit', '-q', '-m', 'first');
  return dir;
}

function capture() {
  let text = '';
  const stream = { write: s => { text += s; return true; }, isTTY: false, columns: 100 };
  return { stream, text: () => text };
}
const context = cwd => { const out = capture(); return { out, ctx: { cwd, json: false, p: m.painter(false), out: out.stream, err: out.stream, ollamaUrl: '', interactive: false } }; };

async function until(what, check, seconds = 90) {
  const end = Date.now() + seconds * 1000;
  for (;;) {
    const value = check();
    if (value) { return value; }
    if (Date.now() > end) { throw new Error(`waited ${seconds} s for ${what}`); }
    await new Promise(resolve => setTimeout(resolve, 200));
  }
}
const finished = job => until(`job ${job.id} to finish`, () => { const state = m.jobState(m.listJobs().find(j => j.id === job.id)); return ['done', 'failed', 'ended'].includes(state.status) && state; });

/** A model that writes the notes, and on a reply, a changelog. */
function writer(t) {
  return fakeModel(t, ({ said, steps }) => {
    if (/changelog/i.test(said)) { return steps ? { text: 'Added the changelog.' } : { tool: ['write_file', { filepath: 'CHANGELOG.md', content: '# Changes\n' }] }; }
    return steps ? { text: 'Wrote the notes.' } : { tool: ['write_file', { filepath: 'NOTES.md', content: 'ready\n' }] };
  });
}

test('codico agent --background --worktree: a task on a branch of its own, whose work is reviewed, merged, then discarded', async t => {
  isolatedHome(t);
  const repo = repository(t);
  const { url } = await writer(t);
  const started = cp.spawnSync(process.execPath, [CLI, 'agent', 'write the notes', '--background', '--worktree', '--allow-edits', '--yes', '--model', 'ollama/test-model', '--ollama-url', url, '--json'],
    { cwd: repo, encoding: 'utf8', env: process.env, input: '' });
  assert.equal(started.status, 0, started.stderr);
  const line = JSON.parse(started.stdout.trim().split('\n').pop());
  assert.equal(line.type, 'job');
  assert.match(line.branch, /^codico\/write-the-notes-/);
  const job = m.listJobs().find(j => j.id === line.id);
  cleanup(t, () => m.discardJob(m.listJobs().find(j => j.id === job.id) ?? job));
  assert.deepEqual(job.flags, ['--model', 'ollama/test-model', '--ollama-url', url, '--allow-edits', '--yes'], 'kept to go on with a reply');
  const state = await finished(job);
  assert.equal(state.status, 'done', JSON.stringify(state.result));
  assert.equal(state.answer, 'Wrote the notes.');
  assert.equal(fs.existsSync(path.join(repo, 'NOTES.md')), false, 'the checkout here stays as it is');
  assert.equal(fs.readFileSync(path.join(job.worktree.path, 'NOTES.md'), 'utf8'), 'ready\n');

  const diff = context(repo);
  assert.equal(await m.jobsCommand(['diff', job.id], diff.ctx), 0);
  assert.match(diff.out.text(), /NOTES\.md[\s\S]*\n\+ready/);
  const list = context(repo);
  await m.jobsCommand(['list'], list.ctx);
  assert.match(list.out.text(), new RegExp(`${job.id}  done .* write the notes  ${escapeRegex(job.worktree.branch)}`));

  const merged = context(repo);
  assert.equal(await m.jobsCommand(['merge', job.id], merged.ctx), 0);
  assert.match(merged.out.text(), new RegExp(`Merged ${job.worktree.branch} into main: 1 file`));
  assert.equal(fs.readFileSync(path.join(repo, 'NOTES.md'), 'utf8'), 'ready\n', 'its work is here now');
  assert.match(sh(repo, 'log', '-1', '--format=%s'), /^Merge branch 'codico\/write-the-notes-/);
  assert.equal(m.listJobs().find(j => j.id === job.id).merged, true);

  const discarded = context(repo);
  assert.equal(await m.jobsCommand(['discard', job.id], discarded.ctx), 0);
  assert.equal(fs.existsSync(job.worktree.path), false, 'its worktree is gone');
  assert.equal(sh(repo, 'branch', '--list', 'codico/*').trim(), '', 'and its branch');
  assert.equal(m.listJobs().some(j => j.id === job.id), false);
});

test('a task started to ask waits before a command, and goes on with the answer; edits need nobody', async t => {
  isolatedHome(t);
  const repo = repository(t);
  const { url, requests } = await fakeModel(t, ({ steps }) => [
    { tool: ['write_file', { filepath: 'build.txt', content: 'planned\n' }] },
    { tool: ['run_terminal', { command: 'node -e "console.log(40 + 2)"' }] },
    { text: 'Built it.' },
  ][steps]);
  const flags = ['--model', 'ollama/test-model', '--ollama-url', url, '--allow-edits', '--allow-commands'];
  const started = await m.startTask({ task: 'build it', cwd: repo, args: ['agent', ...flags], flags, input: 'build it', asks: 'commands', entry: CLI });
  const job = started.job;
  cleanup(t, () => m.discardJob(m.listJobs().find(j => j.id === job.id) ?? job));
  const waiting = await until('the question', () => { const s = m.jobState(job); return s.status === 'waiting' && s; });
  assert.equal(waiting.ask.kind, 'command');
  assert.match(waiting.ask.description, /node -e "console\.log\(40 \+ 2\)"/);
  assert.equal(fs.readFileSync(path.join(job.worktree.path, 'build.txt'), 'utf8'), 'planned\n', 'its edit went ahead without asking');
  const list = context(repo);
  await m.jobsCommand(['list'], list.ctx);
  assert.match(list.out.text(), new RegExp(`${job.id}  asks you[\\s\\S]*asks: .*node -e[\\s\\S]*codico jobs answer ${job.id} yes\\|no`));
  const answered = context(repo);
  assert.equal(await m.jobsCommand(['answer', job.id, 'yes'], answered.ctx), 0);
  assert.match(answered.out.text(), /✓ Allowed: /);
  const state = await finished(job);
  assert.equal(state.status, 'done');
  const resultOfCommand = requests.at(-1).messages.filter(message => message.role === 'tool').map(message => message.content).join('\n');
  assert.match(resultOfCommand, /42/, 'the command ran once allowed');
  assert.equal(m.pendingAsk(job.id), undefined, 'nothing is left waiting');
});

test('a reply goes on with the task\'s conversation, in its worktree, with its options', async t => {
  isolatedHome(t);
  const repo = repository(t);
  const { url, requests } = await writer(t);
  const flags = ['--model', 'ollama/test-model', '--ollama-url', url, '--allow-edits', '--yes'];
  const { job } = await m.startTask({ task: 'write the notes', cwd: repo, args: ['agent', ...flags], flags, input: 'write the notes', entry: CLI });
  cleanup(t, () => m.discardJob(m.listJobs().find(j => j.id === job.id) ?? job));
  await finished(job);
  const replied = m.replyToJob(m.listJobs().find(j => j.id === job.id), 'Now add a changelog too.', CLI);
  assert.notEqual(replied.pid, job.pid);
  const state = await finished(replied);
  assert.equal(state.status, 'done', JSON.stringify(state.result));
  assert.deepEqual(state.runs, [{ asked: 'write the notes', answer: 'Wrote the notes.' }, { asked: 'Now add a changelog too.', answer: 'Added the changelog.' }]);
  const said = requests.at(-1).messages.filter(message => message.role === 'user').map(message => typeof message.content === 'string' ? message.content : '').join('\n');
  assert.match(said, /write the notes[\s\S]*Now add a changelog too\./, 'the model had the conversation so far');
  const changes = await m.jobChanges(m.listJobs().find(j => j.id === job.id));
  assert.equal(changes.files, 2);
  assert.match(changes.stat, /CHANGELOG\.md[\s\S]*NOTES\.md|NOTES\.md[\s\S]*CHANGELOG\.md/);
  assert.throws(() => m.replyToJob({ ...job, flags: undefined }, 'x', CLI), /started before replies could be given/);
});

test('what cannot be done to a task is said: merging nothing, a task that is still at work, a folder that is no repository', async t => {
  isolatedHome(t);
  const plain = tempDir(t, 'codico-plain-');
  assert.match((await m.startTask({ task: 'x', cwd: plain, args: [], flags: [] })).error, /not in a git repository/);
  const repo = repository(t);
  const { url } = await fakeModel(t, () => ({ text: 'Nothing to change.' }));
  const flags = ['--model', 'ollama/test-model', '--ollama-url', url];
  const { job } = await m.startTask({ task: 'look around', cwd: repo, args: ['agent', ...flags], flags, input: 'look around', entry: CLI });
  cleanup(t, () => m.discardJob(m.listJobs().find(j => j.id === job.id) ?? job));
  await finished(job);
  await assert.rejects(m.mergeJob(job), /changed nothing to merge/);
  const answered = context(repo);
  await assert.rejects(m.jobsCommand(['answer', job.id, 'yes'], answered.ctx), /is not waiting for an answer/);
  await assert.rejects(m.jobsCommand(['show', 'nope'], answered.ctx), /No job nope/);
});

test('in the chat: /background starts a task, its end is said above the box, and /jobs merges its work', async t => {
  const { start, KEYS } = require('./helpers/terminalSession.js');
  const repo = repository(t);
  const home = tempDir(t, 'codico-chat-home-');
  const { url } = await writer(t);
  const previous = process.env.CODICO_CONFIG;
  const here = () => { process.env.CODICO_CONFIG = path.join(home, '.codico', 'config.json'); };
  const back = () => { if (previous === undefined) { delete process.env.CODICO_CONFIG; } else { process.env.CODICO_CONFIG = previous; } };
  cleanup(t, async () => { here(); try { for (const job of m.listJobs()) { await m.discardJob(job); } } finally { back(); } });
  const session = start(t, { url, cwd: repo, home, columns: 120, rows: 30 });
  await session.shows(/Ask Codico to do something/, 'the input box', 20_000);
  await session.type('/background write the notes', KEYS.enter);
  await session.shows(/What may it do without asking you\?/);
  await session.send(KEYS.enter);
  const [, id] = await session.until(/Background task (\w+) started on codico\/write-the-notes-\w+/, 'the task started', 20_000);
  await session.until(new RegExp(`Background task ${id} is done: write the notes`), 'the notice that it is done', 60_000);
  assert.equal(fs.existsSync(path.join(repo, 'NOTES.md')), false);
  await session.type('/jobs', KEYS.enter);
  await session.shows(/Background tasks/);
  await session.send(KEYS.enter);
  await session.shows(/Merge it into main/);
  await session.send(KEYS.down);   // See what it did → Review its changes
  await session.send(KEYS.down);   // → Merge it into main
  await session.send(KEYS.enter);
  await session.until(/Merged codico\/write-the-notes-\w+ into main: 1 file/, 'the merge', 20_000);
  assert.equal(fs.readFileSync(path.join(repo, 'NOTES.md'), 'utf8'), 'ready\n');
});

test('the options a job runs again with: the model and what it may do, without its task', () => {
  const flags = opts => m.jobFlags(m.parseCliArgs(['agent', 'fix the bug', ...opts]));
  assert.deepEqual(flags(['--model', 'direct:deepseek/deepseek-chat', '--allow-commands', '--yes', '--effort', 'high', '--allow-web']),
    ['--model', 'direct:deepseek/deepseek-chat', '--effort', 'high', '--allow-edits', '--allow-commands', '--yes', '--allow-web']);
  assert.deepEqual(flags(['--model', 'm', '--auto', '--max-steps', '20', '--timeout', '600']), ['--model', 'm', '--max-steps', '20', '--auto', '--timeout', '600']);
  assert.deepEqual(flags(['--model', 'm']), ['--model', 'm'], 'without permissions it only reads');
});

test('sessions are kept where CODICO_CONFIG says, with the rest of Codico\'s files', t => {
  const home = isolatedHome(t);
  const cwd = tempDir(t, 'codico-sessions-');
  const store = new m.SessionStore(cwd);
  assert.ok(store.root.startsWith(path.join(home, 'sessions')), store.root);
});
