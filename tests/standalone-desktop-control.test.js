'use strict';
// More of the desktop: context menus and double clicks, scrolling, arranging windows, and the clipboard. With a helper of
// the tests' own; the real one against a Windows Forms window.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { desktopTurn, TURN } = require('./helpers/desktopTurn.js');
const m = require('../dist/standalone.js');

const signal = () => new AbortController().signal;
const call = args => m.nativeToolCallToToolCall({ id: '1', name: 'desktop', arguments: args });

test('the calls: where to, in to or in the action\'s own name; what each needs', () => {
  const tool = (action, more) => ({ type: 'desktop', action, ...more });
  assert.deepEqual(call({ action: 'right_click', window: 'W', element: 'File' }), tool('right_click', { window: 'W', element: 'File' }));
  assert.deepEqual(call({ action: 'double-click', window: 'W', element: 'File' }), tool('double_click', { window: 'W', element: 'File' }));
  assert.deepEqual(call({ action: 'scroll', window: 'W', to: 'Bottom' }), tool('scroll', { window: 'W', to: 'bottom' }));
  assert.deepEqual(call({ action: 'scroll', window: 'W', element: 'Crate 9' }), tool('scroll', { window: 'W', element: 'Crate 9' }));
  assert.deepEqual(call({ action: 'scroll_down', window: 'W' }), tool('scroll', { window: 'W', to: 'down' }));
  assert.deepEqual(call({ action: 'maximize', window: 'W' }), tool('arrange', { window: 'W', to: 'maximize' }));
  assert.deepEqual(call({ action: 'arrange', window: 'W', to: '800x600' }), tool('arrange', { window: 'W', to: '800x600' }));
  assert.deepEqual(call({ action: 'clipboard' }), tool('clipboard'));
  assert.deepEqual(call({ action: 'clipboard', text: ' a b ' }), tool('clipboard', { text: ' a b ' }));
  for (const wrong of [{ action: 'right_click', window: 'W' }, { action: 'scroll', window: 'W' }, { action: 'arrange', window: 'W' }, { action: 'scroll', to: 'down' }]) { assert.equal(call(wrong), null, JSON.stringify(wrong)); }
  assert.deepEqual(m.parseToolCalls('```desktop\naction: scroll\nwindow: W\nto: down\n```'), [tool('scroll', { window: 'W', to: 'down' })]);
});

/** A window with a list; `held`: what is on the clipboard. */
function program({ held = '', closes = true } = {}) {
  const asked = [];
  const requests = [];
  let open = true;
  let loaded = 2;
  const board = { text: held };
  const desktop = new m.CliDesktop(async (_kind, description, always) => { asked.push([description, !!always]); return true; }, 'win32', async request => {
    requests.push(request);
    if (request.op === 'windows') { return open ? [{ id: '3:1', app: 'store', title: 'Store', pid: 3 }] : []; }
    if (request.op === 'read') { return { elements: [...Array.from({ length: loaded }, (_, i) => ({ path: String(i), role: 'text', name: `Crate ${i}`, states: loaded > 2 && i < 2 ? ['hidden'] : [], actions: [] })), { path: '9', role: 'button', name: 'Delete', states: [], actions: ['click'] }], more: 0 }; }
    if (request.op === 'arrange') { if (request.to === 'close' && closes) { open = false; } return { ok: true }; }
    if (request.action === 'scroll') { if (request.text === 'bottom') { loaded = 4; } return { ok: true, at: request.text === 'bottom' ? 100 : 40 }; }
    return { ok: true };
  }, process.env, { read: async () => board.text, write: async text => { board.text = text; return true; } });
  return { asked, requests, board, run: (tool, at = signal()) => desktop.run({ type: 'desktop', window: 'Store', ...tool }, at) };
}

test('a double click is asked as a click is; a right click only opens a menu; what is not read can be clicked by name', async () => {
  const { asked, requests, run } = program();
  assert.match(await run({ action: 'right_click', element: 'Delete' }), /^Right-clicked the button "Delete" in "Store"\./);
  assert.match(await run({ action: 'double_click', element: 'Delete' }), /^Double-clicked the button "Delete"/);
  assert.deepEqual(asked, [['Desktop: right-click the button "Delete" in "Store"', false], ['Desktop: double-click the button "Delete" in "Store"\nIt looks as if it deletes something.', true]]);
  assert.deepEqual(requests.filter(one => one.op === 'act').map(one => one.action), ['right_click', 'double_click']);
});

test('scrolling says where it is and what it loaded, not what only came into view', async () => {
  const { asked, run } = program();
  await run({ action: 'read' });
  assert.match(await run({ action: 'scroll', to: 'bottom' }), /^Scrolled bottom in "Store", to the end\.\nNow in the window:\n\[2\] text "Crate 2"\n\[3\] text "Crate 3"$/);
  assert.match(await run({ action: 'scroll', to: 'down' }), /^Scrolled down in "Store", at 40 %\./);
  assert.match(await run({ action: 'scroll', element: 'Crate 1' }), /^Scrolled to the text "Crate 1" in "Store"/);
  assert.match(await run({ action: 'scroll', to: 'sideways' }), /^\[desktop\] "sideways" is no way to scroll/);
  assert.ok(asked.every(([, always]) => !always), 'nothing in it cannot be taken back');
});

test('arranging windows: closing one is asked every time, and one that stays open is said', async () => {
  const { asked, requests, run } = program();
  assert.equal(await run({ action: 'arrange', to: 'left' }), 'Done: move to the left half of the screen, the window "Store".');
  assert.match(await run({ action: 'arrange', to: '800x600' }), /^Done: resize to 800x600/);
  assert.match(await run({ action: 'arrange', to: 'spin' }), /^\[desktop\] "spin" is no way to arrange a window/);
  assert.equal(await run({ action: 'arrange', to: 'close' }), 'Closed the window "Store".');
  assert.deepEqual(asked.at(-1), ['Desktop: close: the window "Store"\nWhat is not saved in it may be lost.', true]);
  assert.deepEqual(requests.filter(one => one.op === 'arrange').map(one => one.to), ['left', '800x600', 'close']);
  assert.match(await program({ closes: false }).run({ action: 'arrange', to: 'close' }), /^"Store" is still open: it may ask something first\. Read it\.$/);
});

test('the clipboard: reading it is asked every time, putting a text on it is not', async () => {
  const { asked, board, run } = program({ held: 'hunter2' });
  assert.equal(await run({ action: 'clipboard', window: undefined }), 'On the clipboard:\nhunter2');
  assert.match(asked[0][0], /^Desktop: read the clipboard[\s\S]*a password too\.$/);
  assert.equal(asked[0][1], true);
  assert.match(await run({ action: 'clipboard', window: undefined, text: 'Ada' }), /^It is on the clipboard: paste it with key ctrl\+v/);
  assert.equal(board.text, 'Ada');
  assert.equal(asked[1][1], false);
  assert.equal(await program().run({ action: 'clipboard' }), 'There is no text on the clipboard.');

  const tool = (file, out, missing = false) => async given => given === file ? { stdout: Buffer.from(out), ok: true, missing } : { stdout: Buffer.alloc(0), ok: false, missing: true };
  assert.equal(await m.clipboardText('darwin', {}, tool('pbpaste', 'é')), 'é');
  assert.equal(await m.clipboardText('win32', {}, tool('powershell.exe', '\uFEFFé')), 'é');
  assert.equal(await m.clipboardText('linux', { DISPLAY: ':0', WSL_DISTRO_NAME: '' }, tool('xsel', 'x')), 'x');
});

test('on Windows: a real window, its context menu, a double click, its size, and closing it', { ...TURN, skip: process.platform !== 'win32' && 'not Windows' }, async t => {
  await desktopTurn(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codico-control-'));
  const form = path.join(dir, 'form.ps1');
  fs.writeFileSync(form, [
    'Add-Type -AssemblyName System.Windows.Forms',
    '$form = New-Object System.Windows.Forms.Form; $form.Text = "Codico control test"; $form.Width = 400; $form.Height = 320',
    '$list = New-Object System.Windows.Forms.ListBox; $list.AccessibleName = "Files"; $list.Top = 10; $list.Width = 200; $list.Height = 80; 1..40 | ForEach-Object { [void]$list.Items.Add("file $_") }',
    '$label = New-Object System.Windows.Forms.Label; $label.Text = "Nothing yet"; $label.Top = 120; $label.Width = 300',
    '$menu = New-Object System.Windows.Forms.ContextMenuStrip; [void]$menu.Items.Add("Archive"); $list.ContextMenuStrip = $menu',
    '$menu.Add_ItemClicked({ $label.Text = "Archived" }); $list.Add_DoubleClick({ $label.Text = "Opened " + $list.SelectedItem })',
    '$form.Controls.AddRange(@($list, $label))',
    '[System.Windows.Forms.Application]::Run($form)',
  ].join('\r\n'));
  const desktop = new m.CliDesktop(async () => true);
  t.after(() => { desktop.stopAll(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); });
  const run = tool => desktop.run({ type: 'desktop', window: 'Codico control test', ...tool }, signal());
  const opening = run({ action: 'open', launch: `powershell -NoProfile -ExecutionPolicy Bypass -File "${form}"` });
  assert.match(await run({ action: 'wait', seconds: 30 }), /^Open after /);
  await opening;
  await run({ action: 'read' });
  const menu = await run({ action: 'right_click', element: 'file 2' });
  assert.match(menu, /menu item "Archive"/, menu);
  const chosen = await run({ action: 'click', element: 'Archive' });
  assert.match(chosen, /text "Archived"/, chosen);
  // Each where it is, down the list too, whatever the scale of the screen: never the row beside
  for (const n of [3, 5, 1, 30]) {
    const opened = await run({ action: 'double_click', element: `file ${n}` });
    assert.match(opened, new RegExp(`text "Opened file ${n}"`), opened);
  }
  await run({ action: 'read' });
  assert.match(await run({ action: 'scroll', element: '[0]', to: 'bottom' }), /^Scrolled bottom, at the list "Files" in "Codico control test", to the end\./);
  assert.match(await run({ action: 'arrange', to: '500x400' }), /^Done: resize to 500x400/);
  assert.match(await run({ action: 'arrange', to: 'close' }), /^Closed the window/);
});
