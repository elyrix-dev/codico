'use strict';
// Where Codico works. A terminal opened as administrator starts in C:\Windows\System32, and some at the root of the
// disk: folders of the system, where the chat asks where to work and a one-shot run changes nothing unless --cwd names
// it. /cd moves a chat to another folder, its conversation with it. The packaged CLI, a simulated terminal, a fake model.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const m = require('../dist/standalone.js');
const { KEYS, fakeModel, start, tempDir } = require('./helpers/terminalSession.js');

const CLI = path.join(__dirname, '..', 'packages', 'cli', 'bin', 'codico.js');
const READY = /\? shortcuts/;
/** A folder of the system on every system: the root of the disk the temporary folder is on. */
const ROOT = path.parse(os.tmpdir()).root;
const escapeRegex = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const systemPrompt = request => request.messages.find(message => message.role === 'system').content;

/** A conversation saved for this folder, as the chat saves one: the folder is then one Codico worked in. */
function workedIn(home, folder) {
  const store = new m.SessionStore(folder, path.join(home, '.codico', 'sessions'));
  const session = store.create('ollama/test-model');
  session.history.push({ role: 'user', content: 'hello' }, { role: 'assistant', content: 'Hi.' });
  store.save(session);
  return session;
}

test('the folders of the system: Windows\' own and its programs\', the root of a disk, /, /etc, /usr/bin…; not a project', () => {
  const env = { SystemRoot: 'C:\\WINDOWS', ProgramFiles: 'C:\\Program Files', 'ProgramFiles(x86)': 'C:\\Program Files (x86)', ProgramData: 'C:\\ProgramData' };
  for (const folder of ['C:\\Windows\\System32', 'c:\\windows', 'C:\\', 'D:\\', 'C:\\Program Files\\nodejs', 'C:\\ProgramData', '\\\\server\\share']) {
    assert.equal(m.isSystemFolder(folder, 'win32', env), true, folder);
  }
  for (const folder of ['C:\\Users\\ada\\project', 'D:\\work\\app', 'C:\\Windows-tools', 'C:\\Program Files Data', '\\\\server\\share\\project']) {
    assert.equal(m.isSystemFolder(folder, 'win32', env), false, folder);
  }
  for (const folder of ['/', '/etc', '/usr/bin', '/usr/lib/node_modules', '/System/Library', '/var', '/private/etc']) {
    assert.equal(m.isSystemFolder(folder, 'linux', {}), true, folder);
  }
  for (const folder of ['/home/ada/project', '/usr/local/src/app', '/var/www/site', '/tmp/x', '/Users/ada/app', '/opt/app', '/etcetera']) {
    assert.equal(m.isSystemFolder(folder, 'darwin', {}), false, folder);
  }
});

test('a folder typed: quotes, ~, relative to the folder; one that is not there, or a file, is said', t => {
  const base = tempDir(t, 'codico-folders-');
  fs.mkdirSync(path.join(base, 'my app'));
  fs.writeFileSync(path.join(base, 'notes.txt'), 'x');
  assert.deepEqual(m.typedFolder('"my app"', base), { folder: path.join(base, 'my app') });
  assert.deepEqual(m.typedFolder('  my app  ', base), { folder: path.join(base, 'my app') });
  assert.deepEqual(m.typedFolder('~', base), { folder: os.homedir() });
  assert.match(m.typedFolder('notes.txt', base).error, /is a file, not a folder/);
  assert.match(m.typedFolder('nowhere', base).error, /There is no folder .*nowhere/);
  assert.equal(m.sameFolder(path.join(base, 'my app', '..'), base), true);
  assert.equal(m.sameFolder(path.join(base, 'my app'), base), false);
});

test('the folders Codico worked in, the most recent first, those still there; a conversation carried to another folder knows where it was', t => {
  const base = tempDir(t, 'codico-sessions-');
  const [first, second, gone] = ['first', 'second', 'gone'].map(name => tempDir(t, `codico-work-${name}-`));
  const save = (folder, minutesAgo) => {
    const store = new m.SessionStore(folder, base);
    const session = store.create('ollama/test-model');
    session.history.push({ role: 'user', content: `hello from ${path.basename(folder)}` });
    store.save(session);
    const when = new Date(Date.now() - minutesAgo * 60_000);
    fs.utimesSync(path.join(store.root, `${session.id}.json`), when, when);
    return session;
  };
  save(first, 60);
  const inSecond = save(second, 1);
  save(gone, 0);
  fs.rmSync(gone, { recursive: true, force: true });
  assert.deepEqual(m.recentFolders(8, base).map(entry => entry.folder), [second, first]);
  assert.deepEqual(m.recentFolders(1, base).map(entry => entry.folder), [second]);
  assert.deepEqual(m.recentFolders(8, path.join(base, 'none')), []);

  const carried = m.carryConversation({ ...inSecond, marks: [{ label: 'hello', history: 0, at: 1 }] }, first, base);
  const there = new m.SessionStore(first, base).load(carried.id);
  assert.notEqual(carried.id, inSecond.id);
  assert.equal(there.workspace, first);
  assert.equal(there.movedFrom, second);
  assert.deepEqual(there.history, inSecond.history);
  assert.equal(there.marks, undefined, 'the points to go back to are of the other folder\'s files');
  assert.deepEqual(new m.SessionStore(second, base).load(inSecond.id).history, inSecond.history, 'the original stays');
});

test('the command line of a chat started again elsewhere, and what the model is told about its folder', t => {
  assert.deepEqual(m.movedArgs(['--model', 'x', '--cwd', 'a', '--resume', 'abcd', '-c', '--worktree', '--auto']), ['--model', 'x', '--auto']);
  assert.deepEqual(m.movedArgs(['chat', '--allow-edits', '--continue']), ['chat', '--allow-edits']);
  assert.deepEqual(m.movedArgs(['setup']), []);

  const project = tempDir(t, 'codico-folders-');
  const told = m.folderSection(project, true, path.join(project, 'before'));
  assert.match(told, /A cd in a command does not move you to another folder\..*call chat_command with \/cd <folder> \(create: true when it does not exist yet\)/);
  assert.match(told, new RegExp(`This conversation began in ${escapeRegex(path.join(project, 'before'))}`));
  assert.doesNotMatch(told, /folder of the system/);
  assert.equal(m.folderSection(project, false), '', 'a one-shot run is told nothing');
  assert.match(m.folderSection(ROOT, true), /The workspace is a folder of the system .*not a project.*move to its folder with chat_command \/cd <folder>/);
  assert.doesNotMatch(m.folderSection(ROOT, false), /\/cd/);
});

test('a one-shot run allowed to change files does not start in a folder of the system; one given its folder with --cwd does', t => {
  const home = tempDir(t, 'codico-folders-home-');
  const project = tempDir(t, 'codico-folders-project-');
  const run = args => cp.spawnSync(process.execPath, [CLI, 'agent', '--no-stdin', '--model', 'ollama/test-model', '--ollama-url', 'http://127.0.0.1:9', ...args], {
    cwd: ROOT, encoding: 'utf8', timeout: 60_000, windowsHide: true,
    env: { ...process.env, HOME: home, USERPROFILE: home, CODICO_CONFIG: path.join(home, '.codico', 'config.json'), CODICO_MODEL: '' },
  });
  const refused = run(['--allow-edits', 'tidy this folder']);
  assert.equal(refused.status, 64, refused.stderr);
  assert.match(refused.stderr, /is a folder of the system: Codico changes nothing there unless --cwd names it\. Run Codico from your project's folder, or give the folder: codico agent --cwd <folder>/);
  assert.match(run(['--auto', 'tidy this folder']).stderr, /is a folder of the system/);
  const given = run(['--cwd', project, '--allow-edits', 'tidy this folder']);
  assert.doesNotMatch(given.stderr, /folder of the system/, 'it goes on to the model, which is not there');
});

test('the chat started in a folder of the system asks where to work: a folder it worked in before, chosen', async t => {
  const { url, requests } = await fakeModel(t, () => ({ text: 'A short answer.' }));
  const home = tempDir(t, 'codico-folders-home-');
  const project = tempDir(t, 'codico-folders-project-');
  workedIn(home, project);
  const session = start(t, { url, cwd: ROOT, home, columns: 140 });
  await session.until(/a folder of the system, not a project\. Where should it work\?/, 'the question');
  await session.shows(/Another folder…[\s\S]*Stay here/, 'the choices');
  assert.match(session.screen().join('\n'), new RegExp(`${escapeRegex(project)} +last used`), 'the folder it worked in');
  await session.send(KEYS.enter);
  // As in any folder with a recent conversation
  await session.until(/Continue your last conversation here\? \(.*"hello"\)/, 'the conversation there');
  await session.send(KEYS.esc);
  await session.until(READY, 'the chat');
  await session.type('hello', KEYS.enter);
  await session.until(/A short answer\./, 'the answer');
  assert.match(systemPrompt(requests.at(-1)), new RegExp(`workspace ${escapeRegex(project)};`));
  assert.doesNotMatch(systemPrompt(requests.at(-1)), /folder of the system/);
});

test('the chat started in a folder of the system: another folder typed, or there in Ask mode, where the model is told', async t => {
  const { url, requests } = await fakeModel(t, () => ({ text: 'A short answer.' }));
  const home = tempDir(t, 'codico-folders-home-');
  const project = tempDir(t, 'codico-folders-project-');
  const typed = start(t, { url, cwd: ROOT, home, columns: 140 });
  await typed.shows(/Another folder…[\s\S]*Stay here/, 'the choices, without folders from before');
  await typed.send(KEYS.enter);
  await typed.until(/Folder:/, 'where to type it');
  await typed.type(project, KEYS.enter);
  await typed.until(READY, 'the chat');
  await typed.type('hello', KEYS.enter);
  await typed.until(/A short answer\./, 'the answer');
  assert.match(systemPrompt(requests.at(-1)), new RegExp(`workspace ${escapeRegex(project)};`));

  const staying = start(t, { url, cwd: ROOT, home: tempDir(t, 'codico-folders-home-'), columns: 140 });
  await staying.shows(/Another folder…[\s\S]*Stay here/, 'the choices');
  await staying.send(KEYS.down);
  await staying.send(KEYS.enter);
  await staying.until(new RegExp(`Codico reads ${escapeRegex(ROOT)} and changes nothing there\\. /cd <folder> moves it to your project\\.`), 'what it does there');
  await staying.until(READY, 'the chat');
  await staying.type('hello', KEYS.enter);
  await staying.until(/ask ❯ hello[\s\S]*A short answer\./, 'the answer, in Ask mode');
  assert.match(systemPrompt(requests.at(-1)), /read-only/);
  assert.match(systemPrompt(requests.at(-1)), /The workspace is a folder of the system .*move to its folder with chat_command \/cd <folder>/);
});

test('/cd: the chat goes on in another folder with the conversation, /cd - goes back, and a folder that is not there is made once the user says so', async t => {
  // Each answer names its request: a chat that goes on shows the earlier ones again
  const { url, requests } = await fakeModel(t, ({ said }) => ({ text: `The answer to ${said}.` }));
  const home = tempDir(t, 'codico-folders-home-');
  const [first, second] = ['first', 'second'].map(name => tempDir(t, `codico-folders-${name}-`));
  const session = start(t, { url, cwd: first, home, columns: 140 });
  await session.until(READY, 'the chat');
  await session.type('/cd nowhere-at-all', KEYS.enter);
  await session.until(/There is no folder .*nowhere-at-all\. Create it\?/, 'a folder that is not there');
  await session.send(KEYS.esc);
  assert.equal(fs.existsSync(path.join(first, 'nowhere-at-all')), false, 'not made without a yes');
  await session.type(`/cd ${first}`, KEYS.enter);
  await session.until(/Codico works in .* already\./, 'the same folder');
  // Quoted: a line that ends with \ goes on on the next one
  await session.type(`/cd "${ROOT}"`, KEYS.enter);
  await session.until(/is a folder of the system: Codico does not move there\.\s+To work there on purpose, start it with\s+codico --cwd/, 'a folder of the system');
  await session.type('hello', KEYS.enter);
  await session.until(/The answer to hello\./, 'the answer');
  assert.match(systemPrompt(requests.at(-1)), /call chat_command with \/cd <folder>.*the chat goes on there with this conversation/);
  assert.ok(requests.at(-1).tools.some(tool => tool.function.name === 'chat_command'), 'the model is given chat_command');

  await session.type(`/cd ${second}`, KEYS.enter);
  await session.until(new RegExp(`Codico goes on in ${escapeRegex(second)}, with this conversation\\.`), 'the move');
  await session.until(READY, 'the chat in the other folder');
  await session.type('and now', KEYS.enter);
  await session.until(/The answer to and now\./, 'the answer there');
  const there = requests.at(-1);
  assert.match(systemPrompt(there), new RegExp(`workspace ${escapeRegex(second)};`));
  assert.match(systemPrompt(there), new RegExp(`This conversation began in ${escapeRegex(first)}:`));
  assert.deepEqual(there.messages.filter(message => message.role === 'user').map(message => message.content), ['hello', 'and now']);

  await session.type('/cd -', KEYS.enter);
  await session.until(new RegExp(`Codico goes on in ${escapeRegex(first)}, with this conversation\\.`), 'back');
  await session.until(READY, 'the chat back in the first folder');
  await session.type('/cd new-place', KEYS.enter);
  await session.until(/There is no folder .*new-place\. Create it\?/, 'the question');
  await session.send(KEYS.enter);
  await session.until(new RegExp(`Codico goes on in ${escapeRegex(path.join(first, 'new-place'))}, with this conversation\\.`), 'the move to the new folder');
  await session.until(READY, 'the chat in the new folder');
  assert.ok(fs.statSync(path.join(first, 'new-place')).isDirectory());
  await session.type('/exit', KEYS.enter);
  assert.equal(await session.exited, 0, 'each chat ends with the one it started');
  const saved = new m.SessionStore(first, path.join(home, '.codico', 'sessions')).list();
  assert.equal(saved.length, 2, 'the conversation as it was, and as it came back');
});

test('chat_command, called as a tool or written in a block as Claude Code writes its calls: the command line, create and go_on', () => {
  assert.deepEqual(m.nativeToolCallToToolCall({ name: 'chat_command', arguments: { command: ' /cd C:\\work\\todo-app ', create: true } }), { type: 'chat_command', command: '/cd C:\\work\\todo-app', create: true });
  assert.deepEqual(m.nativeToolCallToToolCall({ name: 'chat_command', arguments: { command: '/mode auto', go_on: false } }), { type: 'chat_command', command: '/mode auto', goOn: false });
  assert.equal(m.nativeToolCallToToolCall({ name: 'chat_command', arguments: { command: 'mode auto' } }), null, 'a command starts with /');
  const written = m.parseToolCalls(['I move there.', '```chat_command', 'command: /cd C:\\work\\todo-app', 'create: true', '```'].join('\n'));
  assert.deepEqual(written, [{ type: 'chat_command', command: '/cd C:\\work\\todo-app', create: true }]);
});

/** What the last tool call of a request was answered (the fake model reads it to know how its call went). */
const lastToolResult = sent => [...sent.messages].reverse().find(message => message.role === 'tool')?.content ?? '';

test('asked to work in another folder, the model moves the chat itself: the user is asked first, the folder is made, and it goes on with its task there', async t => {
  const home = tempDir(t, 'codico-folders-home-');
  const first = tempDir(t, 'codico-folders-first-');
  const target = path.join(tempDir(t, 'codico-folders-parent-'), 'todo-app');
  const { url, requests } = await fakeModel(t, ({ said, steps }) => {
    // Relative, and ending with a separator (which at the end of a typed line would wait for another line)
    if (/^build the app in /.test(said)) { return steps ? { text: 'Moving there.' } : { tool: ['chat_command', { command: `/cd ${path.relative(first, target)}${path.sep}`, create: true }] }; }
    if (/^Codico now works in /.test(said)) { return { text: 'Going on in the new folder.' }; }
    return { text: `The answer to ${said}.` };
  });
  const session = start(t, { url, cwd: first, home, columns: 160, rows: 40 });
  await session.until(READY, 'the chat');
  await session.type(`build the app in ${target}`, KEYS.enter);
  await session.until(/Allow this command\?[\s\S]*Codico's own command, as you would type it:[\s\S]*is created[\s\S]*Then Codico goes on with the task\./, 'the question');
  assert.equal(fs.existsSync(target), false, 'nothing is made before the answer');
  await session.send(KEYS.enter);
  await session.until(/Moving there\./, 'the end of the reply');
  await session.until(new RegExp(`Codico goes on in ${escapeRegex(target)}, with this conversation\\.`), 'the move');
  await session.until(/Going on in the new folder\./, 'the task going on there, unasked');
  assert.ok(fs.statSync(target).isDirectory(), 'the folder was made');
  const there = requests.at(-1);
  assert.match(systemPrompt(there), new RegExp(`workspace ${escapeRegex(target)};`));
  const asked = there.messages.filter(message => message.role === 'user').map(message => message.content);
  assert.equal(asked[0], `build the app in ${target}`);
  assert.match(asked.at(-1), /^Codico now works in .*, as you asked\. Go on with the task\.$/);
  await session.type('/exit', KEYS.enter);
  assert.equal(await session.exited, 0);
});

test('the model runs the chat\'s commands when asked, /mode and /model too, and goes on; one declined or that is not a command does not run', async t => {
  const home = tempDir(t, 'codico-folders-home-');
  const cwd = tempDir(t, 'codico-folders-');
  const { url, requests } = await fakeModel(t, ({ said, steps, sent }) => {
    if (steps) {
      const result = lastToolResult(sent);
      return { text: /declined/.test(result) ? 'Then I stay as I am.' : /ERROR/.test(result) ? 'That is not mine to do.' : 'It runs when this reply ends.' };
    }
    if (/^quit please/.test(said)) { return { tool: ['chat_command', { command: '/exit' }] }; }
    if (/^use ask mode/.test(said)) { return { tool: ['chat_command', { command: '/mode ask' }] }; }
    if (/^use the other model/.test(said)) { return { tool: ['chat_command', { command: '/model ollama/other-model' }] }; }
    if (/^Codico ran \//.test(said)) { return { text: 'Going on with the new setting.' }; }
    return { text: `The answer to ${said}.` };
  }, ['test-model', 'other-model']);
  const session = start(t, { url, cwd, home, columns: 160, rows: 40 });
  await session.until(READY, 'the chat');

  await session.type('quit please', KEYS.enter);
  await session.until(/That is not mine to do\./, 'the answer, without a question');
  assert.match(lastToolResult(requests.at(-1)), /\/exit is not one of Codico's commands you may run: quitting is for the user/);

  await session.type('use the other model', KEYS.enter);
  await session.until(/Allow this command\?[\s\S]*\/model ollama\/other-model/, 'the question');
  await session.send(KEYS.esc);
  await session.until(/Then I stay as I am\./, 'the answer to a no');
  assert.equal(requests.at(-1).model, 'test-model');

  await session.type('use ask mode', KEYS.enter);
  await session.until(/Allow this command\?[\s\S]*\/mode ask/, 'the question, in Agent mode as in Auto');
  await session.send(KEYS.enter);
  await session.until(/It runs when this reply ends\.[\s\S]*\/mode ask[\s\S]*Going on with the new setting\./, 'the command, then the task going on');
  const inAsk = requests.at(-1);
  assert.equal(inAsk.messages.filter(message => message.role === 'user').at(-1).content, 'Codico ran /mode ask, as you asked. Go on with the task.');
  assert.match(systemPrompt(inAsk), /This session is read-only/);
  assert.ok(inAsk.tools.some(tool => tool.function.name === 'chat_command'), 'in Ask mode too');

  await session.type('use the other model', KEYS.enter);
  await session.until(/Allow this command\?[\s\S]*\/model ollama\/other-model/, 'the question');
  await session.send(KEYS.enter);
  await session.until(/Going on with the new setting\./, 'the task going on with the other model');
  assert.equal(requests.at(-1).model, 'other-model');
});

const hasGit = cp.spawnSync('git', ['--version']).status === 0;
const write = (folder, files) => { for (const [name, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(folder, name)), { recursive: true }); fs.writeFileSync(path.join(folder, name), text); } };

test('the home folder, or one that holds it, is no project, unless it is a git repository', t => {
  const home = tempDir(t, 'codico-folders-home-');
  const other = tempDir(t, 'codico-folders-other-');
  fs.mkdirSync(path.join(home, 'project'));
  assert.equal(m.isHomeFolder(home, home), true);
  assert.equal(m.isHomeFolder(path.dirname(home), home), true, 'it holds the home folder');
  assert.equal(m.isHomeFolder(path.join(home, 'project'), home), false);
  assert.equal(m.isHomeFolder(other, home), false);
  fs.mkdirSync(path.join(home, '.git'));
  assert.equal(m.isHomeFolder(home, home), false, 'a home folder kept in git is a project (a container\'s, dotfiles)');
});

test('why a folder has no checkpoints: too many files, too many bytes, too slow; a git that failed may work next time', () => {
  assert.equal(m.checkpointsOff({ failed: 'big', files: 64333, most: ['AppData/', '.vscode/', 'Downloads/'] }).reason,
    'this folder has 64,333 files to copy, more than the 50,000 a checkpoint takes (the most in AppData/, .vscode/, Downloads/)');
  assert.equal(m.checkpointsOff({ failed: 'big', files: 2000, bytes: 16.4 * 1024 ** 3, most: ['AppData/'] }).reason,
    'this folder has 16.4 GB of files to copy, more than the 1 GB a checkpoint takes (the most in AppData/)');
  assert.equal(m.checkpointsOff({ failed: 'big', most: [] }).reason, 'this folder has more files to copy than the 50,000 a checkpoint takes');
  assert.deepEqual(m.checkpointsOff({ failed: 'slow' }), { reason: 'copying this folder took git more than 2 minutes', hint: 'List what is not the project\'s in a .gitignore, and they work the next time Codico starts here.' });
  assert.equal(m.checkpointsOff({ failed: 'git' }), undefined);
});

test('a folder with more to copy than a checkpoint takes has none, and is not tried again; an agent\'s copy of it says why', { skip: !hasGit && 'git is not installed' }, async t => {
  const project = tempDir(t, 'codico-folders-big-');
  const store = tempDir(t, 'codico-folders-store-');
  write(project, { 'a.txt': 'a', 'src/c.js': 'c', 'src/d.js': 'd' });
  const checkpoints = new m.Checkpoints(project, store, { files: 2, bytes: 1e9 });
  assert.equal(checkpoints.off, undefined, 'not known before it is tried');
  assert.equal(await checkpoints.snapshot('first'), undefined);
  assert.equal(checkpoints.off.reason, 'this folder has 3 files to copy, more than the 2 a checkpoint takes (the most in src/, a.txt)');
  fs.rmSync(path.join(project, 'src'), { recursive: true });
  assert.equal(await checkpoints.snapshot('second'), undefined, 'not tried again, though it would fit now');
  assert.equal(await checkpoints.now(), undefined);
  assert.deepEqual(await m.ProjectCopy.create(checkpoints, path.join(store, 'copy')), { error: `a copy of the project could not be made: ${checkpoints.off.reason}` });
  assert.equal(fs.existsSync(checkpoints.store), false, 'nothing was copied');

  const fits = new m.Checkpoints(project, store, { files: 2, bytes: 1e9 });
  assert.ok(await fits.snapshot('small'), 'the next time Codico starts here, it is tried again');
  assert.equal(fits.off, undefined);
});

test('in the home folder: no checkpoints, nothing tried, and the store an older Codico left there with none is removed', { skip: (!hasGit || fs.existsSync(path.join(os.homedir(), '.git'))) && 'git is not installed, or the home folder is a git repository' }, async t => {
  const store = tempDir(t, 'codico-folders-store-');
  const inHome = new m.Checkpoints(os.homedir(), store);
  assert.deepEqual(inHome.off, { reason: 'this is your home folder, not a project', hint: '/cd <folder> moves Codico to a project, where they work.' });
  assert.equal(await inHome.snapshot('first'), undefined);
  assert.equal(fs.existsSync(inHome.store), false, 'nothing was recorded');
  assert.deepEqual(await inHome.undo(), { error: 'There is no checkpoint to go back to yet.' });
  // What was left of copies that never finished
  cp.execFileSync('git', ['init', '-q', '--bare', inHome.store]);
  fs.writeFileSync(path.join(inHome.store, 'objects', 'leftover'), 'x'.repeat(1000));
  await inHome.prune();
  assert.equal(fs.existsSync(inHome.store), false);
  assert.equal(new m.Checkpoints(path.dirname(os.homedir()), store).off.reason, 'this folder holds your home folder');
});

test('the chat started in the home folder asks where to work; staying there, it has no checkpoints and says so once, and a conversation continued there is not asked about', async t => {
  const { url, requests } = await fakeModel(t, ({ said }) => ({ text: `The answer to ${said}.` }));
  const home = tempDir(t, 'codico-folders-home-');
  const session = start(t, { url, cwd: home, home, columns: 200, rows: 40 });
  await session.until(/Codico started in .*, your home folder, not a project\. Where should it work\?/, 'the question');
  await session.shows(/Another folder…[\s\S]*Stay here +no checkpoints here: \/undo cannot put files back/, 'the choices');
  await session.send(KEYS.down);
  await session.send(KEYS.enter);
  await session.until(READY, 'the chat');
  await session.type('first', KEYS.enter);
  await session.until(/No checkpoints here: this is your home folder, not a project\. \/undo and \/rewind cannot put files back\. \/cd <folder> moves Codico to a project, where they work\./, 'why');
  await session.until(/The answer to first\./, 'the answer');
  await session.type('second', KEYS.enter);
  await session.until(/The answer to second\./, 'the next answer');
  assert.equal(session.text().match(/No checkpoints here: this is your home folder/g).length, 1, 'said once');
  await session.type('/undo', KEYS.enter);
  await session.until(/No checkpoints here: this is your home folder, not a project\. \/cd <folder> moves Codico to a project, where they work\./, 'what /undo says');
  assert.match(systemPrompt(requests.at(-1)), /The workspace is the user's home folder .*no checkpoints here.*move to its folder with chat_command \/cd <folder>/);
  assert.equal(fs.existsSync(new m.Checkpoints(home, path.join(home, '.codico', 'checkpoints')).store), false, 'nothing was copied');
  await session.type('/exit', KEYS.enter);
  assert.equal(await session.exited, 0);

  const again = start(t, { url, cwd: home, home, columns: 200, rows: 40, args: ['--model', 'ollama/test-model', '--ollama-url', url, '--allow-edits', '--allow-commands', '--continue'] });
  await again.until(READY, 'the chat');
  assert.doesNotMatch(again.text(), /Where should it work\?/);
  await again.type('third', KEYS.enter);
  await again.until(/The answer to third\./, 'the answer there');
});
