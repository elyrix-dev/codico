'use strict';
// Desktop control (--allow-desktop): other applications' windows, read and used through the system's
// accessibility interface. A fake helper for the logic; the real one against a window of the tests' own:
// GTK through AT-SPI on Linux (where there is a desktop), Windows Forms through UI Automation on Windows.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const { desktopTurn, TURN } = require('./helpers/desktopTurn.js');
const m = require('../dist/standalone.js');

const call = (args) => m.nativeToolCallToToolCall({ id: '1', name: 'desktop', arguments: args });
const signal = () => new AbortController().signal;

/** A helper that answers from a pretend desktop: one window with a field, a button and a label. */
function pretend(acted = []) {
  const windows = [{ id: '41:0:0', app: 'gedit', title: 'notes.txt', pid: 41 }, { id: '77:3:0', app: 'myapp', title: 'Codico desktop test', pid: 77 }];
  let greeted = 'Nobody yet';
  const elements = () => [
    { path: '0', role: 'panel', name: '', states: [], actions: [] },
    { path: '0/0', role: 'text', name: 'Name', value: acted.find(a => a.action === 'type')?.text, states: ['editable'], actions: ['type'] },
    { path: '0/1', role: 'button', name: 'Greet', states: [], actions: ['click'] },
    { path: '0/1/0', role: 'label', name: 'Greet', states: [], actions: ['clipboard.copy', 'menu.popup'] },
    { path: '0/2', role: 'label', name: greeted, states: [], actions: ['clipboard.copy'] },
  ].map(e => e.value === undefined ? (({ value, ...rest }) => rest)(e) : e);
  return async request => {
    if (request.op === 'windows') { return windows; }
    if (request.op === 'read') { return request.window === '77:3:0' ? { elements: elements(), more: 0 } : { elements: [], more: 0 }; }
    if (request.op === 'act') {
      acted.push(request);
      if (request.path === '0/1' && request.action === 'click') { greeted = `Hello, ${acted.find(a => a.action === 'type')?.text ?? 'nobody'}`; }
      if (request.path === '0/2') { return { error: 'refused', detail: 'it has no action to click it' }; }
      return { ok: true, element: elements().find(e => e.path === request.path) };
    }
    return { error: 'unknown', detail: '?' };
  };
}

test('the desktop tool is read from the model with what each action needs', () => {
  assert.deepEqual(call({ action: 'type', window: 'Codico', element: 'Name', text: ' Ada ' }), { type: 'desktop', action: 'type', window: 'Codico', element: 'Name', text: ' Ada ' }, 'what is typed is kept as it is');
  assert.deepEqual(call({ action: 'windows' }), { type: 'desktop', action: 'windows' });
  assert.deepEqual(call({ action: 'open', command: 'python3 app.py' }), { type: 'desktop', action: 'open', launch: 'python3 app.py' });
  assert.equal(call({ action: 'click', window: 'Codico' }), null, 'a click needs an element');
  assert.equal(call({ action: 'read' }), null, 'a read needs a window');
  assert.equal(call({ action: 'type', window: 'w', element: 'e' }), null, 'typing needs the text');
  assert.equal(call({ action: 'drag', window: 'w' }), null);
  assert.deepEqual(m.parseToolCalls('```desktop\naction: read\nwindow: Codico desktop test\n```'), [{ type: 'desktop', action: 'read', window: 'Codico desktop test' }]);
  // Keys: in keys, or where a model puts them
  assert.deepEqual(call({ action: 'key', window: 'Gmail', keys: 'ctrl+enter' }), { type: 'desktop', action: 'key', window: 'Gmail', keys: 'ctrl+enter' });
  assert.deepEqual(call({ action: 'key', window: 'Gmail', key: 'enter', element: 'To' }), { type: 'desktop', action: 'key', window: 'Gmail', element: 'To', keys: 'enter' });
  assert.deepEqual(call({ action: 'KEY', window: 'Gmail', text: 'escape' }), { type: 'desktop', action: 'key', window: 'Gmail', keys: 'escape' });
  assert.equal(call({ action: 'key', window: 'Gmail' }), null, 'keys need the keys');
  assert.equal(call({ action: 'key', keys: 'enter' }), null, 'and the window');
  assert.deepEqual(m.parseToolCalls('```desktop\naction: key\nwindow: Gmail\nkeys: ctrl+enter\n```'), [{ type: 'desktop', action: 'key', window: 'Gmail', keys: 'ctrl+enter' }]);
});

test('keys: a key or a combination, several with spaces between them; anything else is no key', () => {
  assert.deepEqual(m.parseKeys('ctrl+enter'), [{ key: 'enter', modifiers: ['ctrl'] }]);
  assert.deepEqual(m.parseKeys(' Ctrl+Shift+T '), [{ key: 't', modifiers: ['ctrl', 'shift'] }]);
  assert.deepEqual(m.parseKeys('tab tab Return'), [{ key: 'tab', modifiers: [] }, { key: 'tab', modifiers: [] }, { key: 'enter', modifiers: [] }]);
  assert.deepEqual(m.parseKeys('cmd+a esc f5 ctrl++ ArrowDown'), [{ key: 'a', modifiers: ['meta'] }, { key: 'escape', modifiers: [] }, { key: 'f5', modifiers: [] }, { key: '+', modifiers: ['ctrl'] }, { key: 'down', modifiers: [] }]);
  for (const wrong of ['', 'hyper+x', 'shift+a+b', 'f13', 'enterr', 'ctrl+']) { assert.equal(m.parseKeys(wrong), undefined, wrong); }
  assert.equal(m.keysLine(m.parseKeys('Control+Enter tab')), 'ctrl+enter tab');
});

test('keys are asked first, then pressed in the window (on its element when one is named); a browser\'s first read is said to lack its page', async () => {
  const asked = [];
  const requests = [];
  const page = [{ path: '0', role: 'document', name: 'Mail', states: [], actions: [] }, { path: '0/0', role: 'edit', name: 'To', value: '', states: [], actions: ['type'] }];
  let built = false;
  const desktop = new m.CliDesktop(async (kind, description) => { asked.push(description); return true; }, 'win32', async request => {
    requests.push(request);
    if (request.op === 'windows') { return [{ id: '9:0', app: 'chrome', title: 'Mail - Google Chrome', pid: 9 }]; }
    if (request.op === 'read') { return { elements: built ? page : [{ path: '0', role: 'tool bar', name: 'Address bar', states: [], actions: [] }], more: 0 }; }
    if (request.op === 'keys') { return request.path ? { ok: true, element: page[1] } : { ok: true }; }
    return { error: 'unknown', detail: '?' };
  });
  const run = tool => desktop.run({ type: 'desktop', ...tool }, signal());
  assert.match(await run({ action: 'read', window: 'Mail' }), /The page itself is not in what this browser shows yet: it builds it once asked\. Read the window again in a moment\.$/);
  built = true;
  assert.doesNotMatch(await run({ action: 'read', window: 'Mail' }), /not in what this browser shows/);
  assert.equal(await run({ action: 'key', window: 'Mail', keys: 'Ctrl+Enter' }), 'Pressed ctrl+enter in "Mail - Google Chrome".\nNothing else changed in the window so far. If it takes time, wait for the text that should show.');
  assert.match(await run({ action: 'key', window: 'Mail', element: 'To', keys: 'tab tab' }), /^Pressed tab tab in "Mail - Google Chrome" on the edit "To"\.\nNow: \[0\/0\] edit "To"/);
  assert.deepEqual(requests.filter(request => request.op === 'keys').map(({ op, path, keys }) => ({ op, path, keys })), [
    { op: 'keys', path: '', keys: [{ key: 'enter', modifiers: ['ctrl'] }] },
    { op: 'keys', path: '0/0', keys: [{ key: 'tab', modifiers: [] }, { key: 'tab', modifiers: [] }] },
  ]);
  assert.deepEqual(asked.slice(-2), ['Desktop: press ctrl+enter in "Mail - Google Chrome"\nThis shortcut sends the message in many programs.','Desktop: press tab tab in "Mail - Google Chrome" on the edit "To"']);
  assert.equal(m.approvalKind('command', asked.at(-1)), 'desktop');
  const before = requests.length;
  assert.match(await run({ action: 'key', window: 'Mail', keys: 'hyper+x' }), /^\[desktop\] "hyper\+x" is not keys to press: give a key or a combination/);
  assert.equal(requests.filter(request => request.op === 'keys').length, 2, 'nothing pressed');
  assert.ok(requests.length >= before);
});

test('what a Gmail run stumbled on: marks not seen in names, a path written as shown, a window that changed its id, calls written another way', async () => {
  assert.equal(m.plain('Envoyer \u202A(Ctrl-Enter)\u202C'), 'Envoyer (Ctrl-Enter)');
  const send = [{ path: '1/0/3', role: 'button', name: 'Envoyer (Ctrl-Enter)', states: [], actions: ['click'] }];
  assert.equal(m.matchElement(send, '[1/0/3]').path, '1/0/3', 'a path as read shows it');
  assert.equal(m.matchElement(send, 'Envoyer \u202A(Ctrl-Enter)\u202C').path, '1/0/3');
  // The ways models write a call: what they mean is done; what cannot be read says what the tool needs
  assert.deepEqual(call({ action: 'list' }), { type: 'desktop', action: 'windows' });
  assert.deepEqual(call({ action: 'press', window: 'Gmail', keys: 'ctrl+enter' }), { type: 'desktop', action: 'key', window: 'Gmail', keys: 'ctrl+enter' });
  assert.deepEqual(call({ action: 'open', program: 'chrome', args: '"https://mail.google.com"' }), { type: 'desktop', action: 'open', launch: 'chrome "https://mail.google.com"' });
  assert.deepEqual(call({ action: 'launch', program: 'C:\\Program Files\\App\\app.exe' }), { type: 'desktop', action: 'open', launch: '"C:\\Program Files\\App\\app.exe"' });
  assert.deepEqual(m.parseToolCalls('```desktop\naction: open\nprogram: chrome\nargs: "https://mail.google.com"\n```'), [{ type: 'desktop', action: 'open', launch: 'chrome "https://mail.google.com"' }]);
  assert.match(m.unreadableFenceResult('desktop'), /^\[desktop\] Not run: this block could not be read\. desktop takes action: windows, read, click, type, focus, toggle, key, wait, right_click, double_click, scroll, arrange, clipboard, screenshot, drag or open\. [\s\S]*open needs command: \(the whole command line\)\.$/);

  // A window that has another id by the time it is read is found again, by its program and title, and acted on there
  let moved = false;
  const requests = [];
  const button = { role: 'button', name: 'Envoyer \u202A(Ctrl-Enter)\u202C', states: [], actions: ['click'] };
  const desktop = new m.CliDesktop(async () => true, 'darwin', async request => {
    requests.push(request);
    if (request.op === 'windows') { return [{ id: moved ? '9:1' : '9:0', app: 'Google Chrome', title: 'Nouveau message \u2014 Gmail', pid: 9 }]; }
    if (request.op === 'read') {
      if (request.window === '9:0') { moved = true; return { error: 'gone', detail: 'the window is not open any more' }; }
      return { elements: [{ path: '0', ...button }], more: 0 };
    }
    if (request.op === 'act') { return { ok: true, element: { path: request.path, ...button } }; }
    return { error: 'unknown', detail: '?' };
  });
  const run = tool => desktop.run({ type: 'desktop', ...tool }, signal());
  const read = await run({ action: 'read', window: 'Gmail' });
  assert.match(read, /^Window "Nouveau message — Gmail" \(Google Chrome, 9:1\): 1 element\.[\s\S]*\[0\] button "Envoyer \(Ctrl-Enter\)" · click/, read);
  moved = false;
  assert.match(await run({ action: 'click', window: 'Gmail', element: '[0]' }), /^Clicked the button "Envoyer \(Ctrl-Enter\)" in "Nouveau message — Gmail"\.\nNow: \[0\] button "Envoyer \(Ctrl-Enter\)"/);
  assert.equal(requests.filter(request => request.op === 'act').at(-1).window, '9:1', 'where the window is now');
});

test('a desktop step that could not be done is a failed step, for the transcript and the hooks', async t => {
  const { fakeModel, tempDir } = require('./helpers/terminalSession.js');
  const { url } = await fakeModel(t, ({ steps }) => steps ? { text: 'Done.' } : { tool: ['desktop', { action: 'read', window: 'Nowhere' }] });
  const results = [];
  const desktop = new m.CliDesktop(async () => true, 'linux', async request => request.op === 'windows' ? [] : { error: 'unknown', detail: '?' });
  const agent = new m.StandaloneAgent({ cwd: tempDir(t, 'codico-desktop-agent-'), model: 'ollama/test-model', ollamaUrl: url, desktop,
    onEvent: event => { if (event.type === 'toolResult') { results.push(event); } } });
  assert.equal(await agent.run('read the Nowhere window'), 'Done.');
  assert.equal(results.length, 1);
  assert.match(results[0].text, /^\[desktop\] No open window is called "Nowhere"/);
  assert.equal(results[0].ok, false);
});

test('a program named without its folder is found where Windows\' own start finds it; a browser given only web addresses is told apart', () => {
  const find = { onPath: name => (name === 'notepad' ? 'C:\\Windows\\notepad.exe' : undefined), appPath: name => (name === 'chrome' ? 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe' : undefined) };
  assert.deepEqual(m.resolveProgram('chrome "https://mail.google.com/?a=1&b=2"', 'C:\\work', 'win32', find),
    { line: '"C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe" "https://mail.google.com/?a=1&b=2"', program: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', rest: ' "https://mail.google.com/?a=1&b=2"' });
  assert.equal(m.resolveProgram('notepad notes.txt', 'C:\\work', 'win32', find).program, 'C:\\Windows\\notepad.exe', 'the PATH first');
  assert.equal(m.resolveProgram('chrome https://a.b', '/work', 'linux', find).program, undefined, 'App Paths are Windows\'');
  assert.equal(m.resolveProgram('"C:\\Tools\\chrome.exe" https://a.b', 'C:\\work', 'win32', find).program, undefined, 'a program with its folder is not looked for');
  assert.equal(m.resolveProgram('start "" chrome https://a.b', 'C:\\work', 'win32', find).program, undefined);

  assert.deepEqual(m.addressesFor('C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', ' "https://mail.google.com/?a=1&b=2" mailto:ada@example.com'),
    { program: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', addresses: ['https://mail.google.com/?a=1&b=2', 'mailto:ada@example.com'] });
  assert.equal(m.addressesFor('/usr/bin/firefox', ' https://example.com').addresses[0], 'https://example.com');
  for (const [program, rest] of [['C:\\x\\chrome.exe', ' --remote-debugging-port=9222 https://a.b'], ['C:\\x\\chrome.exe', ''], ['C:\\x\\chrome.exe', ' file:///C:/secret.html'],
    ['C:\\x\\chrome.cmd', ' https://a.b'], ['C:\\x\\powershell.exe', ' https://a.b']]) {
    assert.equal(m.addressesFor(program, rest), undefined, `${program}${rest}`);
  }
});

test('starting a program is asked every time, a browser given only web addresses too: that one gets them whole, without a shell', async t => {
  // A "browser" of the test's own, on the PATH: node, under the name chrome (it ends at once, as there is no such script)
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codico-browser-'));
  const fake = path.join(dir, process.platform === 'win32' ? 'chrome.exe' : 'chrome');
  fs.copyFileSync(process.execPath, fake);
  fs.chmodSync(fake, 0o755);
  const before = process.env.PATH;
  process.env.PATH = `${dir}${path.delimiter}${before}`;
  t.after(() => { process.env.PATH = before; fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); });
  const asked = [];
  const desktop = new m.CliDesktop(async (kind, description, always) => { asked.push([description.split('\n')[0], !!always]); return true; }, process.platform,
    async request => (request.op === 'windows' ? [] : { error: 'unknown', detail: '?' }));
  t.after(() => desktop.stopAll());
  const run = tool => desktop.run({ type: 'desktop', ...tool }, signal());
  await run({ action: 'open', launch: 'chrome https://example.com/?a=1&b=2' });
  assert.deepEqual(asked, [['Desktop: start the program chrome https://example.com/?a=1&b=2', true]], 'a web address: asked, in Auto mode too');
  asked.length = 0;
  await run({ action: 'open', launch: `"${process.execPath}" -e "process.exit(3)"` });
  assert.equal(asked.length, 1, 'another program: asked');
});

test('a remembered command asks again in a request that has read the desktop: a window can show an email that gives orders',
  { skip: process.platform === 'darwin' && 'the system could ask for a permission' }, async t => {
    const { KEYS, fakeModel, start, tempDir } = require('./helpers/terminalSession.js');
    const cwd = tempDir(t, 'codico-desktop-outside-');
    const home = tempDir(t, 'codico-desktop-outside-home-');
    fs.mkdirSync(path.join(home, '.codico'));
    fs.writeFileSync(path.join(home, '.codico', 'workspaces.json'), JSON.stringify({ [process.platform === 'win32' ? cwd.toLowerCase() : cwd]: { commands: ['npm --version'] } }));
    const { url } = await fakeModel(t, ({ steps }) => [{ tool: ['desktop', { action: 'windows' }] }, { tool: ['run_terminal', { command: 'npm --version' }] }, { text: 'Looked and counted.' }][steps]);
    const session = start(t, { url, cwd, home, columns: 120, args: ['--model', 'ollama/test-model', '--ollama-url', url, '--allow-edits', '--allow-commands', '--allow-desktop'] });
    await session.until(/\? shortcuts/, 'the chat');
    await session.type('look at my windows, then count', KEYS.enter);
    await session.until(/Allow this step on the desktop\?/, 'the desktop step');
    await session.send(KEYS.enter);
    await session.until(/Always allowed here, but asked: this request has read web, MCP or desktop content\.\s+Run command: npm --version/, 'the question again', 30_000);
    await session.send(KEYS.esc);
    await session.until(/Looked and counted\./, 'the end of the turn');
  });

test('a program that hands its work to one already running (a browser): the window that opened or changed is said', async t => {
  let calls = 0;
  const desktop = new m.CliDesktop(async () => true, process.platform, async request => {
    if (request.op !== 'windows') { return { error: 'unknown', detail: '?' }; }
    calls++;
    return [{ id: '9:77', app: 'chrome', title: calls === 1 ? 'Inbox - Gmail - Google Chrome' : 'New message - Gmail - Google Chrome', pid: 9 }];
  });
  t.after(() => desktop.stopAll());
  const started = await desktop.run({ type: 'desktop', action: 'open', launch: `"${process.execPath}" -e "process.exit(0)"` }, signal());
  assert.match(started, /^It handed its work to the program already running, and ended\. New or changed window: 9:77 "New message - Gmail - Google Chrome" \(chrome\)\. Read it with desktop read\.$/, started);
  const failed = await desktop.run({ type: 'desktop', action: 'open', launch: `"${process.execPath}" -e "process.exit(4)"` }, signal());
  assert.equal(failed, '[desktop] It ended at once (exit code 4).');
});

test('the windows are listed once for a step and the next, and again after an action or when the one named is not there', async () => {
  const requests = [];
  let extra = false;
  const desktop = new m.CliDesktop(async () => true, 'linux', async request => {
    requests.push(request.op);
    if (request.op === 'windows') { return [{ id: '1:0', app: 'gedit', title: 'notes.txt', pid: 1 }, ...(extra ? [{ id: '2:0', app: 'gedit', title: 'todo.txt', pid: 2 }] : [])]; }
    if (request.op === 'read') { return { elements: [{ path: '0', role: 'button', name: 'Save', states: [], actions: ['click'] }], more: 0 }; }
    if (request.op === 'act') { return { ok: true }; }
    return { error: 'unknown', detail: '?' };
  });
  const run = tool => desktop.run({ type: 'desktop', ...tool }, signal());
  await run({ action: 'read', window: 'notes' });
  await run({ action: 'click', window: 'notes', element: 'Save' });
  assert.deepEqual(requests, ['windows', 'read', 'read', 'act', 'read', 'windows'], 'the list of a moment ago, for the click; then what it changed, and the windows as they are now');
  requests.length = 0;
  await run({ action: 'read', window: 'notes' });
  assert.deepEqual(requests, ['read'], 'the list made after the click');
  requests.length = 0;
  extra = true;
  assert.match(await run({ action: 'read', window: 'todo' }), /^Window "todo\.txt"/, 'a window that opened since the list is found');
  assert.deepEqual(requests, ['windows', 'read']);
  requests.length = 0;
  await run({ action: 'windows' });
  assert.deepEqual(requests, ['windows'], 'asked for, the list is always made anew');
});

test('on Windows, one helper answers the steps of a session; closed or stopped, the next step starts another', { skip: process.platform !== 'win32' && 'not Windows' }, async () => {
  const run = m.bridgeRunner('win32');
  try {
    const first = Date.now();
    assert.ok(Array.isArray(await run({ op: 'windows' })));
    const started = Date.now() - first;
    const again = Date.now();
    for (let i = 0; i < 3; i++) { assert.ok(Array.isArray(await run({ op: 'windows' }))); }
    const each = (Date.now() - again) / 3;
    assert.ok(each < started, `a step once it runs (${each} ms) is quicker than its start (${started} ms)`);
    assert.deepEqual(await run({ op: 'nothing' }), { error: 'unknown', detail: 'unknown request nothing' });
    run.close();
    assert.ok(Array.isArray(await run({ op: 'windows' })), 'closed: started again');
    const stopped = new AbortController();
    stopped.abort();
    await assert.rejects(run({ op: 'windows' }, stopped.signal), /stopped/);
    assert.ok(Array.isArray(await run({ op: 'windows' })), 'after a step that was stopped');
  } finally { run.close(); }
});

test('windows and elements are found by their names, and a tie goes to the one that can be used', () => {
  const windows = [{ id: '1:0:0', app: 'gedit', title: 'notes.txt', pid: 1 }, { id: '2:0:0', app: 'gedit', title: 'todo.txt', pid: 2 }, { id: '3:0:0', app: 'myapp', title: 'Main', pid: 3 }];
  assert.equal(m.matchWindow(windows, 'todo').id, '2:0:0');
  assert.equal(m.matchWindow(windows, 'MYAPP').id, '3:0:0');
  assert.match(m.matchWindow(windows, 'gedit'), /^"gedit" matches 2 windows: 1:0:0 "notes.txt" \(gedit\), 2:0:0 "todo.txt" \(gedit\)\. Give its id\.$/);
  assert.match(m.matchWindow(windows, 'mail'), /^No open window is called "mail"\. Open ones: "notes\.txt" \(gedit\)/);
  const elements = [
    { path: '0/1', role: 'button', name: 'Greet', states: [], actions: ['click'] },
    { path: '0/1/0', role: 'label', name: 'Greet', states: [], actions: ['clipboard.copy'] },
    { path: '0/2', role: 'button', name: 'Save', states: [], actions: ['click'] },
    { path: '1/2', role: 'button', name: 'Save', states: [], actions: ['click'] },
  ];
  assert.equal(m.matchElement(elements, 'greet').path, '0/1', 'the button, not its label');
  assert.equal(m.matchElement(elements, '1/2').path, '1/2');
  assert.match(m.matchElement(elements, 'Save'), /^2 elements are called "Save": \[0\/2\] button, \[1\/2\] button\. Give its path\.$/);
  assert.match(m.matchElement(elements, 'Open'), /^Nothing in the window is called "Open"/);
  assert.equal(m.elementLine({ path: '0/0', role: 'text', name: 'Name', value: 'Ada', states: ['editable', 'focused'], actions: ['type', 'clipboard.copy'] }), '  [0/0] text "Name" = "Ada" (editable, focused) · type');
});

test('each step is asked first and says what it did; a refusal stops it', async () => {
  const asked = [];
  let allow = true;
  const acted = [];
  const desktop = new m.CliDesktop(async (kind, description, always) => { asked.push([description, !!always]); return allow; }, 'linux', pretend(acted));
  const run = tool => desktop.run({ type: 'desktop', ...tool }, signal());
  assert.equal(await run({ action: 'windows' }), '2 open windows:\n- 41:0:0 "notes.txt" · gedit\n- 77:3:0 "Codico desktop test" · myapp');
  const read = await run({ action: 'read', window: 'codico' });
  assert.equal(read, 'Window "Codico desktop test" (myapp, 77:3:0): 4 elements. Act on one by its [path] or its name.\n  [0/0] text "Name" (editable) · type\n  [0/1] button "Greet" · click\n    [0/1/0] label "Greet"\n  [0/2] label "Nobody yet"');
  assert.match(await run({ action: 'type', window: 'codico', element: 'Name', text: 'Ada' }), /^Typed into the text "Name" in "Codico desktop test"\.\nNow: \[0\/0\] text "Name" = "Ada" \(editable\) · type\nNothing else changed in the window/);
  assert.match(await run({ action: 'click', window: 'codico', element: 'Greet' }), /^Clicked the button "Greet" in "Codico desktop test"\./);
  assert.match(await run({ action: 'read', window: 'codico' }), /\[0\/2\] label "Hello, Ada"/);
  assert.deepEqual(acted.map(a => [a.path, a.action, a.text]), [['0/0', 'type', 'Ada'], ['0/1', 'click', '']]);
  assert.deepEqual(asked.map(([d]) => d), [
    'Desktop: list the open windows (their titles go to the model)',
    'Desktop: read the window "Codico desktop test" of myapp (what it shows goes to the model)',
    'Desktop: type "Ada" into the text "Name" in "Codico desktop test"',
    'Desktop: click the button "Greet" in "Codico desktop test"',
    'Desktop: read the window "Codico desktop test" of myapp (what it shows goes to the model)',
  ]);
  assert.equal(m.approvalKind('command', asked[2][0]), 'desktop', 'one kind of approval: "a" allows them for the session');
  // What cannot be done is said; what is refused is not done.
  assert.equal(await run({ action: 'click', window: 'codico', element: 'Hello, Ada' }), '[desktop] Could not click the label "Hello, Ada": it has no action to click it');
  assert.match(await run({ action: 'read', window: 'mail' }), /^\[desktop\] No open window is called "mail"/);
  allow = false;
  const before = acted.length;
  assert.equal(await run({ action: 'click', window: 'codico', element: 'Greet' }), 'Denied: the user did not approve the desktop action');
  assert.equal(acted.length, before, 'nothing was done');
  // Starting a program is always asked, also when desktop actions are allowed.
  allow = true;
  asked.length = 0;
  const started = await run({ action: 'open', launch: `"${process.execPath}" -e "setTimeout(() => {}, 30000)"` });
  assert.match(started, /^Started it \(process \d+\)/);
  assert.deepEqual(asked.map(([d, always]) => [d.split('\n')[0].replace(/ ".*/, ''), d.split('\n')[1], always]), [['Desktop: start the program', 'It runs as you, outside the sandbox, until Codico ends.', true]]);
  desktop.stopAll();
});

test('what the system cannot do is explained: no accessibility library, no permission on macOS', async () => {
  const linux = new m.CliDesktop(async () => true, 'linux', async () => ({ error: 'unavailable', detail: "No module named 'gi'" }));
  assert.match(await linux.run({ type: 'desktop', action: 'windows' }, signal()), /^\[desktop\] Desktop control needs the accessibility library: No module named 'gi'\. On Debian and Ubuntu: sudo apt install python3-gi gir1\.2-atspi-2\.0$/);
  const mac = new m.CliDesktop(async () => true, 'darwin', async () => ({ error: 'permission', detail: 'osascript is not allowed assistive access (-1719)' }));
  assert.match(await mac.run({ type: 'desktop', action: 'windows' }, signal()), /Privacy & Security → Accessibility, allow the terminal app/);
});

test('the helpers of the three systems are valid programs', { skip: false }, t => {
  const python = cp.spawnSync('python3', ['-c', 'import ast, sys; ast.parse(sys.stdin.read())'], { input: m.LINUX_BRIDGE, encoding: 'utf8' });
  // Windows answers python3 with the Microsoft Store's placeholder when no Python has that name
  if (python.error || /Python was not found/.test(`${python.stdout}${python.stderr}`)) { t.diagnostic('no python3 here'); } else { assert.equal(python.status, 0, python.stderr); }
  if (process.platform === 'darwin') {
    const out = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'codico-jxa-')), 'bridge.scpt');
    const compiled = cp.spawnSync('osacompile', ['-l', 'JavaScript', '-o', out, '-e', m.MAC_BRIDGE], { encoding: 'utf8' });
    assert.equal(compiled.status, 0, compiled.stderr);
  }
  if (process.platform === 'win32') {
    const parsed = cp.spawnSync('powershell', ['-NoProfile', '-NonInteractive', '-Command', '$errors = $null; [void][System.Management.Automation.PSParser]::Tokenize([Console]::In.ReadToEnd(), [ref]$errors); if ($errors.Count) { $errors | ForEach-Object { $_.Message }; exit 1 }'], { input: m.WINDOWS_BRIDGE, encoding: 'utf8' });
    assert.equal(parsed.status, 0, parsed.stdout + parsed.stderr);
  }
});

/** Linux with a desktop, AT-SPI and GTK 4: else the real test is skipped. */
function linuxDesktop() {
  if (process.platform !== 'linux' || !(process.env.WAYLAND_DISPLAY || process.env.DISPLAY)) { return 'no Linux desktop here'; }
  const probe = cp.spawnSync('python3', ['-c', "import gi; gi.require_version('Atspi', '2.0'); gi.require_version('Gtk', '4.0'); from gi.repository import Atspi, Gtk; print(Atspi.get_desktop(0).get_child_count())"], { encoding: 'utf8', timeout: 10_000 });
  return probe.status === 0 ? undefined : 'no AT-SPI or GTK 4 here';
}

test('a real window on Linux: started, read, typed in, clicked, read again, ended', { skip: linuxDesktop() }, async t => {
  const desktop = new m.CliDesktop(async () => true);
  t.after(() => desktop.stopAll());
  const run = tool => desktop.run({ type: 'desktop', ...tool }, signal());
  const app = path.join(__dirname, 'fixtures', 'desktopApp.py');
  const started = await run({ action: 'open', launch: `python3 "${app}" --minimized` });
  assert.match(started, /^Started it \(process \d+\)\. Its window: [\d:]+ "Codico desktop test"\./, started);
  const read = await run({ action: 'read', window: 'Codico desktop test' });
  assert.match(read, /\[[\d/]+\] text "Name" = "" \(editable\) · [^\n]*type/, read);
  assert.match(read, /\[[\d/]+\] button "Greet" · click/, read);
  assert.match(read, /label "Nobody yet"/);
  assert.match(await run({ action: 'type', window: 'Codico desktop test', element: 'Name', text: 'Ada' }), /^Typed into the text "Name"[\s\S]*= "Ada"/);
  assert.match(await run({ action: 'click', window: 'Codico desktop test', element: 'Greet' }), /^Clicked the button "Greet"/);
  assert.match(await run({ action: 'read', window: 'Codico desktop test' }), /label "Hello, Ada"/);
});

test('a real window on Windows: a form read, typed in and clicked through UI Automation', { ...TURN, skip: process.platform !== 'win32' && 'not Windows' }, async t => {
  await desktopTurn(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codico-desktop-'));
  const form = path.join(dir, 'form.ps1');
  fs.writeFileSync(form, [
    'Add-Type -AssemblyName System.Windows.Forms',
    // Built from character codes: Windows PowerShell reads a script without a byte order mark in the old code page
    '$form = New-Object System.Windows.Forms.Form; $form.Text = "Codico desktop test " + [char]0x2014 + " " + [char]0x00E9 + "t" + [char]0x00E9; $form.Width = 320; $form.Height = 220',
    '$box = New-Object System.Windows.Forms.TextBox; $box.AccessibleName = "Name"; $box.Top = 10; $box.Left = 10',
    '$button = New-Object System.Windows.Forms.Button; $button.Text = "Greet"; $button.Top = 40; $button.Left = 10',
    '$label = New-Object System.Windows.Forms.Label; $label.Text = "Nobody yet"; $label.Top = 80; $label.Left = 10; $label.Width = 250',
    '$button.Add_Click({ $label.Text = "Hello, " + $box.Text })',
    // As Gmail names its Send button: marks that are not seen around the shortcut
    '$send = New-Object System.Windows.Forms.Button; $send.Text = "Envoyer " + [char]0x202A + "(Ctrl-Enter)" + [char]0x202C; $send.Top = 110; $send.Left = 10; $send.Width = 200',
    '$send.Add_Click({ $label.Text = "Envoy" + [char]0x00E9 + " " + [char]0x00E0 + " " + $box.Text })',
    '$form.AcceptButton = $button',
    '$form.Controls.AddRange(@($box, $button, $label, $send))',
    '[System.Windows.Forms.Application]::Run($form)',
  ].join('\r\n'));
  const desktop = new m.CliDesktop(async () => true);
  t.after(() => { desktop.stopAll(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); });
  const run = tool => desktop.run({ type: 'desktop', ...tool }, signal());
  const started = await run({ action: 'open', launch: `powershell -NoProfile -ExecutionPolicy Bypass -File "${form}"` });
  t.diagnostic(started);
  let read = '';
  for (let i = 0; i < 20 && !/Greet/.test(read); i++) { read = await run({ action: 'read', window: 'Codico desktop test' }); if (!/Greet/.test(read)) { await new Promise(resolve => setTimeout(resolve, 500)); } }
  if (!/Greet/.test(read)) { t.diagnostic(`windows: ${await run({ action: 'windows' })}`); }
  assert.match(read, /\[[\d/]+\] edit "Name"[^\n]*· type/, read);
  assert.match(read, /\[[\d/]+\] button "Greet"[^\n]*· click/, read);
  assert.match(await run({ action: 'type', window: 'Codico desktop test', element: 'Name', text: 'Ada' }), /^Typed into the edit "Name"/);
  assert.match(await run({ action: 'click', window: 'Codico desktop test', element: 'Greet' }), /^Clicked the button "Greet"/);
  assert.match(await run({ action: 'read', window: 'Codico desktop test' }), /text "Hello, Ada"/);
  // Enter in the field: the form's default button, pressed in the window brought to the front
  assert.match(await run({ action: 'type', window: 'Codico desktop test', element: 'Name', text: 'Bob' }), /^Typed into the edit "Name"/);
  const pressed = await run({ action: 'key', window: 'Codico desktop test', element: 'Name', keys: 'enter' });
  assert.match(pressed, /^Pressed enter in "Codico desktop test — été" on the edit "Name"\./, pressed);
  assert.match(await run({ action: 'read', window: 'Codico desktop test' }), /text "Hello, Bob"/);
  // Accents come through as they are, and the marks that are not seen are left out of names
  assert.match(await run({ action: 'windows' }), /"Codico desktop test — été"/);
  assert.match(await run({ action: 'click', window: 'Codico desktop test', element: 'Envoyer (Ctrl-Enter)' }), /^Clicked the button "Envoyer \(Ctrl-Enter\)"/);
  assert.match(await run({ action: 'read', window: 'Codico desktop test' }), /text "Envoyé à Bob"/);
});

/** Chrome, where it is installed the usual way on Windows. */
function chromeOnWindows() {
  if (process.platform !== 'win32') { return undefined; }
  return [path.join(process.env.ProgramFiles ?? '', 'Google', 'Chrome', 'Application', 'chrome.exe'), path.join(process.env['ProgramFiles(x86)'] ?? '', 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(process.env.LOCALAPPDATA ?? '', 'Google', 'Chrome', 'Application', 'chrome.exe')].find(file => fs.existsSync(file));
}

test('a browser on Windows: its page is in the first read of its window, though Chrome builds it only once asked', { ...TURN, skip: !chromeOnWindows() && 'no Chrome on Windows here' }, async t => {
  await desktopTurn(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codico-chrome-'));
  const page = path.join(dir, 'mail.html');
  fs.writeFileSync(page, '<!doctype html><title>Codico mail test</title><label>To <input aria-label="To"></label><button>Send</button>');
  const desktop = new m.CliDesktop(async () => true);
  t.after(async () => {
    desktop.stopAll();
    // Its processes end one after the other, writing in the profile until then: it can be removed once they have
    for (let tries = 0; ; tries++) {
      try { fs.rmSync(dir, { recursive: true, force: true }); return; }
      catch (error) { if (tries >= 60) { throw error; } await new Promise(resolve => setTimeout(resolve, 500)); }
    }
  });
  const run = tool => desktop.run({ type: 'desktop', ...tool }, signal());
  t.diagnostic(await run({ action: 'open', launch: `"${chromeOnWindows()}" --user-data-dir="${path.join(dir, 'profile')}" --no-first-run --no-default-browser-check --new-window "file:///${page.replace(/\\/g, '/')}"` }));
  // Until the page's title is the window's, its window is not there to read
  let read = '';
  for (let i = 0; i < 40 && /No open window|matches/.test(read || 'No open window'); i++) {
    read = await run({ action: 'read', window: 'Codico mail test' });
    if (/No open window|matches/.test(read)) { await new Promise(resolve => setTimeout(resolve, 500)); }
  }
  // Covered by another window, a browser builds no page: that is said, and the page is there once it is in front
  for (let i = 0; i < 3 && /Bring it to the front with arrange|Read the window again in a moment/.test(read); i++) {
    if (/Bring it to the front/.test(read)) { t.diagnostic(await run({ action: 'arrange', window: 'Codico mail test', to: 'front' })); }
    read = await run({ action: 'read', window: 'Codico mail test' });
  }
  assert.match(read, /button "Send"/, read);
  assert.match(read, /edit "To"/);
  assert.doesNotMatch(read, /not in what this browser shows yet/);
});
