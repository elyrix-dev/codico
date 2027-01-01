'use strict';
// Desktop steps that are checked: each says what it changed in the window, and wait holds until a text shows, goes away,
// or a window opens. With a helper of the tests' own; the real one against a Windows Forms window.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { desktopTurn, TURN } = require('./helpers/desktopTurn.js');
const m = require('../dist/standalone.js');

const signal = () => new AbortController().signal;
const call = args => m.nativeToolCallToToolCall({ id: '1', name: 'desktop', arguments: args });
const label = (path, name, states = []) => ({ path, role: 'text', name, states, actions: [] });
const button = (path, name) => ({ path, role: 'button', name, states: [], actions: ['click'] });

/** A program with one window. `after(step, ms)`: what it shows, `ms` after its button was pressed (undefined: not yet); null: closed. */
function program(shows, { platform = 'win32', windows } = {}) {
  let pressed;
  const began = Date.now();
  const requests = [];
  const now = () => shows(pressed === undefined ? undefined : Date.now() - pressed, Date.now() - began);
  const desktop = new m.CliDesktop(async () => true, platform, async request => {
    requests.push(request.op);
    if (request.op === 'windows') { return windows ? windows(pressed !== undefined, Date.now() - began) : now() ? [{ id: '5:1', app: 'mail', title: 'Mail', pid: 5 }] : []; }
    if (request.op === 'read') { const elements = now(); return elements ? { elements, more: 0 } : { error: 'gone', detail: 'the window is not open any more' }; }
    pressed = Date.now();
    return { ok: true };
  });
  return { requests, run: (tool, at = signal()) => desktop.run({ type: 'desktop', window: 'Mail', ...tool }, at) };
}

test('wait is read from the model: a text or the window alone, gone, the seconds, and the names models give it', () => {
  assert.deepEqual(call({ action: 'wait', window: 'Mail', text: 'Sent', seconds: 20 }), { type: 'desktop', action: 'wait', window: 'Mail', text: 'Sent', seconds: 20 });
  assert.deepEqual(call({ action: 'wait', window: 'Mail', gone: true }), { type: 'desktop', action: 'wait', window: 'Mail', gone: true });
  assert.deepEqual(call({ action: 'verify', window: 'Mail', text: 'Sent', seconds: 0 }), { type: 'desktop', action: 'wait', window: 'Mail', text: 'Sent', seconds: 0 });
  assert.equal(call({ action: 'wait', text: 'Sent' }), null, 'a wait needs a window');
  assert.deepEqual(m.parseToolCalls('```desktop\naction: wait\nwindow: Mail\ntext: Sending\ngone: true\nseconds: 5\n```'), [{ type: 'desktop', action: 'wait', window: 'Mail', text: 'Sending', gone: true, seconds: 5 }]);
});

test('what changed between two reads: shown, gone, a state or value; not what only moved, nor the focus', () => {
  const before = [label('0', 'Draft'), button('1', 'Send'), label('2', 'Row'), label('3', 'Row'), { path: '4', role: 'pane', name: '', states: [], actions: [] }];
  const after = [button('0', 'Send'), label('1', 'Draft', ['focused']), label('2', 'Row'), { ...button('3', 'Undo') }, { path: '5', role: 'pane', name: '', states: ['hidden'], actions: [] }];
  const { shown, gone } = m.windowChanges(before, after);
  assert.deepEqual(shown.map(e => e.name), ['Undo'], 'an empty holder is nothing to say');
  assert.deepEqual(gone.map(e => e.path), ['3'], 'one of two alike is gone');
  assert.equal(m.windowChanges([button('0', 'Send')], [{ ...button('0', 'Send'), states: ['disabled'] }]).shown.length, 1);
  assert.deepEqual(m.showing([label('0', 'Message  envoy\u00e9'), label('1', 'Brouillon')], 'message envoy\u00c9').map(e => e.path), ['0']);
});

test('a click says what it changed, once the window stays so; only in a window the model was let to read', async () => {
  const shows = ms => ms === undefined ? [button('0', 'Send'), label('1', 'Draft')] : ms < 300 ? [button('0', 'Send'), label('1', 'Sending')] : [label('0', 'Message sent'), button('1', 'Undo')];
  const unread = program(shows);
  assert.match(await unread.run({ action: 'click', element: 'Send' }), /\nRead the window again to see what changed\.$/, 'not read before: nothing of it is told');

  const { run } = program(shows);
  await run({ action: 'read' });
  const clicked = await run({ action: 'click', element: 'Send' });
  assert.match(clicked, /^Clicked the button "Send" in "Mail"\.\nNow in the window:\n/);
  assert.match(clicked, /text "Message sent"|text "Sending"/);

  const still = program(() => [button('0', 'Help')]);
  await still.run({ action: 'read' });
  assert.match(await still.run({ action: 'click', element: 'Help' }), /Nothing else changed in the window so far\. If it takes time, wait for the text that should show\.$/);

  const closing = program(ms => ms === undefined ? [button('0', 'Close')] : null);
  await closing.run({ action: 'read' });
  assert.match(await closing.run({ action: 'click', element: 'Close' }), /\nThe window closed\.$/);
});

test('read with a text gives only what shows it, with what is beside it: the row of a long table', async () => {
  const rows = Array.from({ length: 600 }, (_, i) => [label(`0/${i}/0`, `Invoice ${i}`), label(`0/${i}/1`, `${i * 3} EUR`)]).flat();
  const { run } = program(() => [{ path: '0', role: 'table', name: 'Invoices', states: [], actions: [] }, ...rows]);
  assert.equal(await run({ action: 'read', text: 'invoice 587' }), '"invoice 587" in the window "Mail", 1 time, with what is beside it:\n    [0/587/0] text "Invoice 587"\n    [0/587/1] text "1761 EUR"');
  assert.match(await run({ action: 'read', text: 'Invoice 999' }), /^\[desktop\] "Invoice 999" does not show in the window "Mail"/);
  assert.match(await run({ action: 'read' }), /: 1201 elements/);
  const scrolled = [{ path: '0', role: 'list item', name: 'Rome', states: ['hidden'], actions: [] }];
  assert.deepEqual(m.windowChanges(scrolled, [{ ...scrolled[0], states: [] }]), { shown: [], gone: [] }, 'scrolled to: no change');
});

test('a path is taken only for the element the model was shown there: not one it made up, nor one that now leads elsewhere', async () => {
  const { requests, run } = program(ms => ms === undefined ? [button('0', 'Delete'), button('1', 'Close')] : [{ path: '0', role: 'window', name: 'Sure?', states: [], actions: [] }, button('1', 'Delete'), button('2', 'Close')]);
  assert.match(await run({ action: 'click', element: '[1]' }), /^\[desktop\] Not done: \[1\] is not a path you were shown in this window\. Read it/);
  await run({ action: 'read' });
  assert.match(await run({ action: 'click', element: '[1]' }), /^Clicked the button "Close"[\s\S]*\[0\] window "Sure\?"/, 'shown by the read');
  assert.match(await run({ action: 'click', element: '[1]' }), /^\[desktop\] Not done: at \[1\] there was the button "Close", and now there is the button "Delete"\. Read the window again\.$/);
  assert.equal(requests.filter(op => op === 'act').length, 1, 'nothing else was clicked');
  assert.match(await run({ action: 'click', element: 'Close' }), /^Clicked the button "Close"/, 'by its name, wherever it is');
  const calculator = [button('0', '9'), button('1', '0'), button('2', '7')];
  assert.equal(m.matchElement(calculator, '0').path, '1', 'the key 0');
  assert.equal(m.matchElement(calculator, '[0]').path, '0');
});

test('a wait for a path is answered at once; a read, and a wait in vain, name the other windows of the program', async () => {
  const both = [{ id: '5:1', app: 'mail', title: 'Mail', pid: 5 }, { id: '5:2', app: 'mail', title: 'Details', pid: 5 }, { id: '9:1', app: 'other', title: 'Private', pid: 9 }];
  const { run } = program(() => [label('0', 'Hello')], { windows: () => both });
  const began = Date.now();
  assert.match(await run({ action: 'wait', text: '[2]' }), /^\[desktop\] \[2\] is a path: wait takes a text/);
  assert.ok(Date.now() - began < 1000);
  assert.match(await run({ action: 'read', window: '5:1' }), /\nOther windows of this program: 5:2 "Details"$/);
  assert.match(await run({ action: 'wait', window: '5:1', text: 'Number', seconds: 0 }), /Other windows of this program: 5:2 "Details"$/);
});

test('a browser that other windows cover has no page: a read and a wait say so at once, and what to do', async () => {
  const desktop = new m.CliDesktop(async () => true, 'win32', async request => request.op === 'windows' ? [{ id: '7:1', app: 'chrome', title: 'Mail', pid: 7 }]
    : { elements: [{ path: '0', role: 'tool bar', name: 'Bar', states: [], actions: [] }], more: 0, covered: true });
  const run = tool => desktop.run({ type: 'desktop', window: 'Mail', ...tool }, signal());
  assert.match(await run({ action: 'read' }), /The page itself is not here: other windows cover this one[\s\S]*Bring it to the front with arrange, then read it again\.$/);
  const began = Date.now();
  assert.match(await run({ action: 'wait', text: 'Sent' }), /^\[desktop\] The page itself is not here: other windows cover/);
  assert.ok(Date.now() - began < 1000, 'it would never come');
});

test('steps written in the same reply as a read do not take paths the model has not seen yet', async t => {
  const { fakeModel, tempDir } = require('./helpers/terminalSession.js');
  const acted = [];
  const desktop = new m.CliDesktop(async () => true, 'linux', async request => {
    if (request.op === 'act') { acted.push(request.path); return { ok: true }; }
    return request.op === 'windows' ? [{ id: '5:1', app: 'mail', title: 'Mail', pid: 5 }] : { elements: [button('0', 'Delete'), button('1', 'Send')], more: 0 };
  });
  let second;
  const { url } = await fakeModel(t, ({ sent }) => {
    const last = sent.messages.at(-1).content;
    if (!/Tool Results/.test(last)) { return { text: 'I read it, then click.\n```desktop\naction: read\nwindow: Mail\n```\n```desktop\naction: click\nwindow: Mail\nelement: [0]\n```' }; }
    second = last;
    return { text: 'Done.' };
  });
  const agent = new m.StandaloneAgent({ cwd: tempDir(t, 'codico-desktop-seen-'), model: 'ollama/test-model', ollamaUrl: url, desktop });
  await agent.run('tidy my mail');
  assert.deepEqual(acted, [], 'the guess was not clicked');
  assert.match(second, /\[0\] button "Delete"[\s\S]*\[desktop\] Not run: click \[0\] was written before you saw what the window shows/);
});

test('a step that opens another window of the program says which', async () => {
  const mail = { id: '5:1', app: 'mail', title: 'Mail', pid: 5 };
  const { run } = program(() => [button('0', 'New')], { windows: pressed => pressed ? [mail, { id: '5:2', app: 'mail', title: 'New message', pid: 5 }, { id: '9:1', app: 'other', title: 'Other', pid: 9 }] : [mail] });
  await run({ action: 'read' });
  assert.match(await run({ action: 'click', window: '5:1', element: 'New' }), /\nOpened: 5:2 "New message"$/);
});

test('wait: until the text shows or goes away, or the window opens or closes; said as failed when it does not in time', async () => {
  const loads = program((_pressed, age) => [label('0', age < 500 ? 'Loading' : 'Order 42 is ready')]);
  assert.match(await loads.run({ action: 'wait', text: 'order 42' }), /^Shown after 0\.\d s:\n\[0\] text "Order 42 is ready"$/);
  const spins = program((_pressed, age) => [label('0', age < 500 ? 'Loading' : 'Ready')]);
  assert.match(await spins.run({ action: 'wait', text: 'Loading', gone: true }), /^"Loading" is not shown any more, after 0\.\d s\.$/);
  const opens = program((_pressed, age) => age < 500 ? null : [label('0', 'Hello')]);
  assert.match(await opens.run({ action: 'wait' }), /^Open after 0\.\d s: 5:1 "Mail" \(mail\)\. Read it with desktop read\.$/);
  const closes = program((_pressed, age) => age < 500 ? [label('0', 'Hello')] : null);
  assert.match(await closes.run({ action: 'wait', gone: true }), /^Closed after 0\.\d s\.$/);

  const never = program(() => [label('0', 'Loading')]);
  assert.equal(await never.run({ action: 'wait', text: 'Ready', seconds: 0 }), '[desktop] "Ready" does not show in the window after 0 s. Read the window to see what it shows.');
  assert.match(await never.run({ action: 'wait', text: 'Loading', gone: true, seconds: 0 }), /^\[desktop\] Still there after 0 s: \[0\] text "Loading"$/);
  assert.match(await program(() => null).run({ action: 'wait', seconds: 0 }), /^\[desktop\] After 0 s: No open window is called "Mail"/);
  const stop = new AbortController();
  setTimeout(() => stop.abort(), 200);
  const began = Date.now();
  assert.equal(await never.run({ action: 'wait', text: 'Ready' }, stop.signal), 'Stopped');
  assert.ok(Date.now() - began < 2000, 'at once');
});

test('on Windows: a real window says what a click changed, what shows later is waited for, and a password is not told', { ...TURN, skip: process.platform !== 'win32' && 'not Windows' }, async t => {
  await desktopTurn(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codico-wait-'));
  const form = path.join(dir, 'form.ps1');
  fs.writeFileSync(form, [
    'Add-Type -AssemblyName System.Windows.Forms',
    '$form = New-Object System.Windows.Forms.Form; $form.Text = "Codico wait test"; $form.Width = 320; $form.Height = 260',
    '$secret = New-Object System.Windows.Forms.TextBox; $secret.AccessibleName = "Password"; $secret.UseSystemPasswordChar = $true; $secret.Text = "hunter2"; $secret.Top = 10',
    '$button = New-Object System.Windows.Forms.Button; $button.Text = "Start"; $button.Top = 40',
    '$label = New-Object System.Windows.Forms.Label; $label.Text = "Idle"; $label.Top = 80; $label.Width = 250',
    '$timer = New-Object System.Windows.Forms.Timer; $timer.Interval = 2500; $timer.Add_Tick({ $timer.Stop(); $label.Text = "Finished: 42" })',
    '$button.Add_Click({ $label.Text = "Working"; $timer.Start() })',
    '$form.Controls.AddRange(@($secret, $button, $label))',
    '[System.Windows.Forms.Application]::Run($form)',
  ].join('\r\n'));
  const desktop = new m.CliDesktop(async () => true);
  t.after(() => { desktop.stopAll(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); });
  const run = tool => desktop.run({ type: 'desktop', window: 'Codico wait test', ...tool }, signal());
  const opening = run({ action: 'open', launch: `powershell -NoProfile -ExecutionPolicy Bypass -File "${form}"` });
  assert.match(await run({ action: 'wait', seconds: 30 }), /^Open after /);
  await opening;
  const read = await run({ action: 'read' });
  assert.match(read, /edit "Password"[^\n]*password/, read);
  assert.doesNotMatch(read, /hunter2/);
  const clicked = await run({ action: 'click', element: 'Start' });
  assert.match(clicked, /Now in the window:\n[^\n]*text "Working"/, clicked);
  assert.match(clicked, /No longer there: text "Idle"/);
  assert.match(await run({ action: 'wait', text: 'Finished' }), /^Shown after [0-3]\.\d s:\n[^\n]*text "Finished: 42"/);
});
