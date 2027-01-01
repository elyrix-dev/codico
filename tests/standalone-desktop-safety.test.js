'use strict';
// What desktop control asks every time, in Auto mode too: steps that look as if they send, pay, delete or confirm
// something. And the key that stops Codico from any window.
const test = require('node:test');
const assert = require('node:assert/strict');
const cp = require('node:child_process');
const { desktopTurn, TURN } = require('./helpers/desktopTurn.js');
const m = require('../dist/standalone.js');
const { KEYS, fakeModel, start, tempDir } = require('./helpers/terminalSession.js');

const signal = () => new AbortController().signal;
const control = (name, role = 'button') => ({ path: '0', role, name, states: [], actions: ['click'] });
const field = (name, value) => ({ path: '1', role: 'edit', name, value, states: ['focused'], actions: ['type'] });

test('a control is told by its name, in several languages: whole words, whatever their accents and case', () => {
  const kinds = {
    sends: ['Send', 'Envoyer (Ctrl-Enter)', 'Absenden', 'PUBLIER', 'Enviar mensaje', 'Invia', 'Verzenden', 'Submit review'],
    pays: ['Pay now', 'Passer la commande', 'Zahlungspflichtig bestellen', 'Überweisen', 'Comprar ahora', 'Place order', 'Acquista'],
    deletes: ['Delete forever', 'Supprimer définitivement', 'Löschen', 'loschen', 'Vider la corbeille', 'Eliminar', 'Apagar', 'Verwijderen'],
    confirms: ['OK', 'Oui', 'Yes, I am sure', 'Confirmer', 'Sí', 'Ja'],
  };
  for (const [what, names] of Object.entries(kinds)) { for (const name of names) { assert.match(m.riskyControl(control(name)) ?? '', new RegExp(what), name); } }
  for (const name of ['Messages envoyés', 'Nouveau message', 'Sent', 'Fermer', 'Nouvel onglet', 'Settings', 'Reply', 'Payment history', 'Brouillons', 'Posts', 'Book', 'Joker', 'Cancel']) {
    assert.equal(m.riskyControl(control(name)), undefined, name);
  }
  assert.match(m.riskyControl(control('')), /no name/, 'a button that does not say what it does');
  assert.equal(m.riskyControl(control('', 'pane')), undefined);
});

test('keys: those that move, select or type go unasked; those that may send, delete or do anything else ask', () => {
  const risk = (keys, focused) => m.riskyKeys(m.parseKeys(keys), focused);
  for (const keys of ['tab tab', 'escape', 'down down', 'shift+tab', 'ctrl+a ctrl+c', 'cmd+v', 'f5', 'ctrl+home', 'pagedown']) { assert.equal(risk(keys), undefined, keys); }
  for (const keys of ['h i', 'backspace', 'delete', 'space']) { assert.equal(risk(keys, field('Subject')), undefined, `${keys} in a field`); }
  assert.equal(risk('enter', field('Barre d\'adresse et de recherche')), undefined, 'a search');
  assert.match(risk('ctrl+enter', field('Search')), /sends the message/);
  assert.match(risk('enter', field('Message')), /may send or confirm what was typed/);
  assert.match(risk('enter', control('Supprimer')), /deletes/, 'a button with the focus: what it does');
  assert.match(risk('space', control('Send')), /sends/);
  assert.match(risk('enter'), /may send or confirm/);
  assert.match(risk('tab enter', field('Search')), /may send or confirm/, 'after Tab, what has the focus is not known');
  assert.match(risk('delete', control('report.docx', 'list item')), /may delete what is selected/);
  assert.match(risk('#', { ...control('Inbox', 'document'), actions: [] }), /shortcut for anything/, 'Gmail deletes with #');
  for (const keys of ['ctrl+d', 'alt+s', 'shift+alt+d', 'ctrl+alt+x']) { assert.match(risk(keys, field('Message')), /not known/, keys); }
});

/** A mail program: a message filled in, its Send button and a tab. `asked`: what is asked, and whether it is every time. */
function mail(answer = true) {
  const asked = [];
  const requests = [];
  const elements = [{ path: '0', role: 'edit', name: 'Address and search bar', value: 'https://mail.example', states: [], actions: ['type'] },
    { path: '1', role: 'edit', name: 'To', value: 'ada@example.com', states: [], actions: ['type'] }, { path: '2', role: 'edit', name: 'Subject', value: 'Hello', states: ['focused'], actions: ['type'] },
    { path: '3', role: 'edit', name: 'Cc', value: '', states: [], actions: ['type'] }, { path: '4', role: 'button', name: 'Send', states: [], actions: ['click'] }, { path: '5', role: 'button', name: 'Close', states: [], actions: ['click'] }];
  const desktop = new m.CliDesktop(async (kind, description, always) => { asked.push([description, !!always]); return answer; }, 'linux', async request => {
    requests.push(request.op);
    return request.op === 'windows' ? [{ id: '1', app: 'mail', title: 'New message', pid: 1 }] : request.op === 'read' ? { elements, more: 0 } : { ok: true };
  });
  return { asked, requests, desktop, run: (tool, at = signal()) => desktop.run({ type: 'desktop', window: 'New message', ...tool }, at) };
}

test('a step that sends is asked every time, saying why and what is filled in; the others as their kind is', async () => {
  const { asked, run } = mail();
  await run({ action: 'click', element: 'Close' });
  await run({ action: 'type', element: 'Subject', text: 'Hello' });
  assert.match(await run({ action: 'click', element: 'Send' }), /^Clicked the button "Send"/);
  assert.match(await run({ action: 'key', keys: 'ctrl+enter' }), /^Pressed ctrl\+enter/);
  await run({ action: 'key', keys: 'tab' });
  assert.deepEqual(asked, [
    ['Desktop: click the button "Close" in "New message"', false],
    ['Desktop: type "Hello" into the edit "Subject" in "New message"', false],
    ['Desktop: click the button "Send" in "New message"\nIt looks as if it sends or publishes something.\nTo: ada@example.com\nSubject: Hello', true],
    ['Desktop: press ctrl+enter in "New message"\nThis shortcut sends the message in many programs.\nTo: ada@example.com\nSubject: Hello', true],
    ['Desktop: press tab in "New message"', false],
  ]);

  const refused = mail(false);
  assert.match(await refused.run({ action: 'click', element: 'Send' }), /^Denied/);
  assert.ok(!refused.requests.includes('act'), 'nothing was clicked');
});

test('stopped while it asks or reads, nothing is clicked or pressed', async () => {
  const { desktop, requests, run } = mail();
  let used = 0;
  desktop.using = () => { used++; };
  for (const tool of [{ action: 'click', element: 'Close' }, { action: 'key', keys: 'ctrl+enter' }]) {
    const stopped = new AbortController();
    stopped.abort();
    assert.equal(await run(tool, stopped.signal), 'Stopped');
  }
  assert.ok(!requests.includes('act') && !requests.includes('keys'));
  assert.equal(used, 2, 'the host is told of each step: it watches for the stop key from the first one');
});

const PRESS = codes => ['$native = Add-Type -PassThru -Namespace CodicoTest -Name Keys -MemberDefinition \'[DllImport("user32.dll")] public static extern void keybd_event(byte key, byte scan, uint flags, System.IntPtr extra);\'',
  ...codes.map(code => `$native::keybd_event(${code}, 0, 0, [IntPtr]::Zero)`), 'Start-Sleep -Milliseconds 250',
  ...[...codes].reverse().map(code => `$native::keybd_event(${code}, 0, 2, [IntPtr]::Zero)`)].join('\n');
const press = codes => new Promise(resolve => cp.execFile('powershell', ['-NoProfile', '-NonInteractive', '-Command', PRESS(codes)], { windowsHide: true }, resolve));
const pause = ms => new Promise(resolve => setTimeout(resolve, ms));

test('the stop keys are seen whatever window is in front: all of them together, once each time', { ...TURN, skip: process.platform !== 'win32' && 'not Windows' }, async t => {
  await desktopTurn(t);
  // F23 and F24: on no keyboard, and nothing uses them
  const [F23, F24] = [0x86, 0x87];
  let stops = 0;
  const watch = m.watchStopKey(() => { stops++; }, [F23, F24]);
  // The watcher keeps no program running: the test does, while it waits for it
  const alive = setInterval(() => undefined, 1000);
  t.after(() => { clearInterval(alive); watch.close(); });
  assert.equal(await watch.ready, true);
  await press([F23]);
  await pause(200);
  assert.equal(stops, 0, 'one of them is not enough');
  await press([F23, F24]);
  await pause(200);
  assert.equal(stops, 1);
  await press([F24, F23]);
  await pause(200);
  assert.equal(stops, 2, 'and again');
});

test('on other systems there is no stop key from any window: Esc in the terminal', { skip: process.platform === 'win32' && 'Windows has one' }, () => {
  assert.equal(m.watchStopKey(() => undefined), undefined);
});

// The real keys, which every Codico at work on this desktop would take as said to it: in CI, or when asked for
test('in the chat: the keys stop the request while Codico works in other windows, and the chat goes on',
  { ...TURN, skip: (process.platform !== 'win32' || !(process.env.CI || process.env.CODICO_TEST_KEYS)) && 'Windows, in CI or with CODICO_TEST_KEYS=1' }, async t => {
    await desktopTurn(t);
    const { url } = await fakeModel(t, async ({ said, steps }) => {
      if (!/^look/.test(said)) { return { text: `The answer to ${said}.` }; }
      if (!steps) { return { tool: ['desktop', { action: 'windows' }] }; }
      await pause(20_000);
      return { text: 'Too late.' };
    });
    const session = start(t, { url, cwd: tempDir(t, 'codico-stop-'), home: tempDir(t, 'codico-stop-home-'), columns: 120,
      args: ['--model', 'ollama/test-model', '--ollama-url', url, '--auto', '--allow-desktop'] });
    await session.until(/\? shortcuts/, 'the chat');
    await session.type('look at my windows', KEYS.enter);
    await session.until(/Codico is using your desktop · Ctrl\+Alt\+Esc stops it from any window/, 'how to stop it', 30_000);
    await press([0x11, 0x12, 0x1B]);
    await session.until(/Ctrl\+Alt\+Esc: stopped[\s\S]*Interrupted/, 'the stop');
    await session.type('hello', KEYS.enter);
    await session.until(/The answer to hello\./, 'the chat going on');
  });
