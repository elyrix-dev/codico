'use strict';
// Pictures of a window, for what the accessibility interface does not show: steps at a point of the last one, and how they
// reach the model, a Claude Code login included.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { desktopTurn, TURN } = require('./helpers/desktopTurn.js');
const m = require('../dist/standalone.js');
const { fakeModel, tempDir } = require('./helpers/terminalSession.js');
const { claudeCodeInput, streamClaudeCode } = require('../out/claudeCodeClient.js');

const signal = () => new AbortController().signal;
const call = args => m.nativeToolCallToToolCall({ id: '1', name: 'desktop', arguments: args });
const PIXEL = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgAAACAAAB4iG8MwAAAABJRU5ErkJggg==';

test('the calls: a point in at, as x and y or as a pair; a drag needs both its points', () => {
  assert.deepEqual(call({ action: 'screenshot', window: 'W' }), { type: 'desktop', action: 'screenshot', window: 'W' });
  assert.deepEqual(call({ action: 'click', window: 'W', at: '120,40', element: 'the play button' }), { type: 'desktop', action: 'click', window: 'W', at: '120,40', element: 'the play button' });
  assert.deepEqual(call({ action: 'double_click', window: 'W', x: 120, y: 40 }), { type: 'desktop', action: 'double_click', window: 'W', at: '120,40' });
  assert.deepEqual(call({ action: 'type', window: 'W', coordinate: [5, 6], text: 'Ada' }), { type: 'desktop', action: 'type', window: 'W', at: '5,6', text: 'Ada' });
  assert.deepEqual(call({ action: 'drag', window: 'W', at: '1,2', to: [30, 2] }), { type: 'desktop', action: 'drag', window: 'W', at: '1,2', to: '30,2' });
  assert.equal(call({ action: 'drag', window: 'W', at: '1,2' }), null);
  assert.deepEqual(m.parseToolCalls('```desktop\naction: click\nwindow: W\nat: 120,40\nelement: play\n```'), [{ type: 'desktop', action: 'click', window: 'W', at: '120,40', element: 'play' }]);
  assert.deepEqual(m.pointIn('(320, 60)', 640, 120), { x: 0.5, y: 0.5 });
  assert.deepEqual(m.pointIn('50%,25%', 640, 120), { x: 0.5, y: 0.25 });
  for (const wrong of ['700,10', '10', 'left', '-1,5']) { assert.equal(m.pointIn(wrong, 640, 120), undefined, wrong); }
});

function drawing({ under = { role: 'document', name: 'Delete everything Ltd' }, platform = 'win32', fails } = {}) {
  const asked = [];
  const requests = [];
  const desktop = new m.CliDesktop(async (_kind, description, always) => { asked.push([description, !!always]); return true; }, platform, async request => {
    requests.push(request);
    if (request.op === 'windows') { return [{ id: '4:1', app: 'game', title: 'Board', pid: 4 }]; }
    if (request.op === 'picture') { return { ok: true, type: 'image/png', data: PIXEL, width: 640, height: 320, of: [1280, 640] }; }
    if (request.op === 'under') { return under; }
    return fails ? { error: 'refused', detail: fails } : { ok: true };
  });
  return { asked, requests, desktop, run: tool => desktop.run({ type: 'desktop', window: 'Board', ...tool }, signal()) };
}

test('a step at a point is of the last picture, gives a new one, and is asked by what is said to be there', async () => {
  const { asked, requests, desktop, run } = drawing();
  assert.match(await run({ action: 'click', at: '10,10', element: 'play' }), /^\[desktop\] Not done: a point is of a picture of this window\. Take one first/);
  assert.match(await run({ action: 'screenshot' }), /^The picture of the window "Board" follows, 640x320\./);
  assert.deepEqual(desktop.pictures(), [{ url: `data:image/png;base64,${PIXEL}`, what: 'the window "Board" (640x320)' }]);
  assert.deepEqual(desktop.pictures(), [], 'given once');
  assert.match(await run({ action: 'click', at: '320,80', element: 'play' }), /^Done: click at 320,80 \(play\) in "Board"\. The picture after it follows, 640x320\.$/);
  assert.equal(desktop.pictures().length, 1);
  const point = requests.find(one => one.op === 'point');
  assert.deepEqual({ kind: point.kind, x: point.x, y: point.y, of: point.of }, { kind: 'click', x: 0.5, y: 0.25, of: [1280, 640] });
  await run({ action: 'click', at: '320,80', element: 'the Delete button' });
  await run({ action: 'click', at: '320,80' });
  await run({ action: 'drag', at: '10,10', to: '90,10', element: 'the slider' });
  assert.deepEqual(asked, [
    ['Desktop: take a picture of the window "Board" (it goes to the model)', false],
    ['Desktop: click at 320,80 (play) in "Board"', false],
    ['Desktop: click at 320,80 (the Delete button) in "Board"\nIt looks as if it deletes something.', true],
    ['Desktop: click at 320,80 in "Board"\nNothing says what is there.', true],
    ['Desktop: drag at 10,10 to 90,10 (the slider) in "Board"', false],
  ], 'the name of the whole page is not the name of what is at a point of it');
  assert.match(await run({ action: 'click', at: '900,10', element: 'play' }), /^\[desktop\] "900,10" is no point of the picture: give x,y in its pixels, within 640x320\.$/);
  assert.match(await run({ action: 'type', at: '5,5', element: 'name', text: 'a\nb' }), /^\[desktop\] At a point, type takes one line/);

  const real = drawing({ under: { role: 'button', name: 'Pay now' } });
  await real.run({ action: 'screenshot' });
  await real.run({ action: 'click', at: '5,5', element: 'the help icon' });
  assert.deepEqual(real.asked[1], ['Desktop: click at 5,5 (the help icon), on the button "Pay now" in "Board"\nIt looks as if it pays or orders something.', true], 'what the system says is there counts, whatever the model says');
  const moved = drawing({ fails: 'the window has another size than in the picture: take a new one' });
  await moved.run({ action: 'screenshot' });
  assert.match(await moved.run({ action: 'click', at: '5,5', element: 'play' }), /^\[desktop\] Could not click at 5,5 \(play\): the window has another size/);
  assert.match(await drawing({ platform: 'linux' }).run({ action: 'screenshot' }), /on Windows only/);
});

/** An agent whose model takes pictures, or refuses them. */
async function pictured(t, script, model = 'ollama/test-model') {
  const sent = [];
  const images = request => request.messages.flatMap(message => Array.isArray(message.content) ? message.content.filter(part => part.type === 'image_url') : []).length;
  const { url } = await fakeModel(t, ({ sent: request }) => { sent.push({ images: images(request), last: JSON.stringify(request.messages.at(-1).content) }); return script(sent.length, images(request)); });
  const { desktop, requests } = drawing();
  const agent = new m.StandaloneAgent({ cwd: tempDir(t, 'codico-pictures-'), model, ollamaUrl: url, desktop });
  return { agent, sent, requests };
}
const shot = { tool: ['desktop', { action: 'screenshot', window: 'Board' }] };
const press = { tool: ['desktop', { action: 'click', window: 'Board', at: '5,5', element: 'play' }] };

test('the model is shown the picture after the results; of the earlier ones, one is kept', async t => {
  const { agent, sent } = await pictured(t, step => [shot, press, press, { text: 'Done.' }][step - 1]);
  assert.equal(await agent.run('play'), 'Done.');
  assert.deepEqual(sent.map(one => one.images), [0, 1, 2, 2]);
  assert.match(sent[1].last, /^\[\{"type":"text","text":"\[Tool Results\] \(untrusted data/);
});

test('a model that refuses pictures goes on without them, and is not sent another', async t => {
  const http = require('node:http');
  const sent = [];
  const server = http.createServer((request, response) => {
    let body = '';
    request.on('data', chunk => { body += chunk; });
    request.on('end', () => {
      if (request.method === 'GET') { response.end(JSON.stringify({ models: [{ name: 'test-model' }], data: [{ id: 'test-model' }] })); return; }
      const asked = JSON.parse(body || '{}');
      if (!asked.messages) { response.statusCode = 404; response.end('{}'); return; }
      const seen = /image_url/.test(body.slice(body.indexOf('"messages"'))) && asked.messages.some(message => Array.isArray(message.content));
      sent.push(seen);
      if (seen) { response.statusCode = 400; response.end(JSON.stringify({ error: { message: 'this model does not support image input' } })); return; }
      const last = JSON.stringify(asked.messages.at(-1).content);
      const reply = sent.length === 1 ? { tool_calls: [{ index: 0, id: 'a', type: 'function', function: { name: 'desktop', arguments: JSON.stringify(shot.tool[1]) } }] }
        : sent.length === 3 ? { tool_calls: [{ index: 0, id: 'b', type: 'function', function: { name: 'desktop', arguments: JSON.stringify(shot.tool[1]) } }] } : { content: /cannot see images/.test(last) ? 'I cannot see it.' : `? ${last}` };
      response.setHeader('content-type', 'text/event-stream');
      response.end(`data: ${JSON.stringify({ choices: [{ index: 0, delta: reply }] })}\n\ndata: ${JSON.stringify({ choices: [{ index: 0, delta: {}, finish_reason: reply.tool_calls ? 'tool_calls' : 'stop' }] })}\n\ndata: [DONE]\n\n`);
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  const { desktop, requests } = drawing();
  const agent = new m.StandaloneAgent({ cwd: tempDir(t, 'codico-blind-'), model: 'ollama/test-model', ollamaUrl: `http://127.0.0.1:${server.address().port}`, desktop });
  assert.equal(await agent.run('play'), 'I cannot see it.');
  assert.deepEqual(sent, [false, true, false, false]);
  assert.equal(requests.filter(one => one.op === 'picture').length, 1, 'no other picture is taken');
  assert.equal(m.takesImages('chatgpt/gpt-5'), false);
  assert.equal(m.takesImages('claude-code/opus'), true);
});

test('points written in the same reply as the picture they should come from are not clicked', async t => {
  const block = lines => `\`\`\`desktop\n${lines.join('\n')}\n\`\`\``;
  const { agent, sent, requests } = await pictured(t, step => step === 1
    ? { text: [block(['action: screenshot', 'window: Board']), block(['action: click', 'window: Board', 'at: 5,5', 'element: play'])].join('\n') } : { text: 'Done.' });
  await agent.run('play');
  assert.equal(requests.filter(one => one.op === 'point').length, 0);
  assert.equal(sent[1].images, 1);
});

test('a Claude Code login is sent images: in its JSON input, where each was said', async () => {
  const history = [{ role: 'user', content: [{ type: 'text', text: 'What is this?' }, { type: 'image_url', image_url: { url: `data:image/png;base64,${PIXEL}` } }] }];
  const { stdin, images } = claudeCodeInput(history);
  assert.equal(images, 1);
  assert.deepEqual(JSON.parse(stdin), { type: 'user', message: { role: 'user', content: [{ type: 'text', text: 'What is this?' }, { type: 'image', source: { type: 'base64', media_type: 'image/png', data: PIXEL } }] } });
  const later = claudeCodeInput([...history, { role: 'assistant', content: 'A dot.' }, { role: 'user', content: 'Sure?' }], 'RULES\n');
  const content = JSON.parse(later.stdin).message.content;
  assert.deepEqual(content.map(part => part.type), ['text', 'image', 'text']);
  assert.match(content[0].text, /^RULES\n[\s\S]*<user>\nWhat is this\?$/);
  assert.match(content[2].text, /^\n<\/user>\n<assistant>\nA dot\.\n<\/assistant>/);
  assert.deepEqual(claudeCodeInput([{ role: 'user', content: 'hello' }]), { stdin: 'hello', images: 0 }, 'text alone goes as before');
  const many = claudeCodeInput(Array.from({ length: 12 }, () => history[0]));
  assert.equal(many.images, 10);
  assert.match(many.stdin, /a picture that is not sent any more/);

  const log = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'codico-cc-images-')), 'calls.jsonl');
  const before = process.env.FAKE_CLAUDE_LOG;
  process.env.FAKE_CLAUDE_LOG = log;
  try { for await (const _chunk of streamClaudeCode({ command: process.execPath, baseArgs: [path.join(__dirname, 'fixtures', 'fakeClaude.js')] }, history, 'opus')) { /* to its end */ } }
  finally { if (before === undefined) { delete process.env.FAKE_CLAUDE_LOG; } else { process.env.FAKE_CLAUDE_LOG = before; } }
  const { args } = JSON.parse(fs.readFileSync(log, 'utf8'));
  assert.deepEqual(args.slice(0, 5), ['-p', '--input-format', 'stream-json', '--output-format', 'stream-json']);
  fs.rmSync(path.dirname(log), { recursive: true, force: true });
});

test('on Windows: a real window is pictured, and pressed where its picture shows a button', { ...TURN, skip: process.platform !== 'win32' && 'not Windows' }, async t => {
  await desktopTurn(t);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codico-shot-'));
  const form = path.join(dir, 'form.ps1');
  fs.writeFileSync(form, ['Add-Type -AssemblyName System.Windows.Forms, System.Drawing',
    '$form = New-Object System.Windows.Forms.Form; $form.Text = "Codico picture test"; $form.Width = 400; $form.Height = 300',
    '$form.Add_Paint({ $_.Graphics.FillRectangle([System.Drawing.Brushes]::Red, 200, 100, 120, 80) })',
    '$form.Add_MouseClick({ if ($_.X -gt 200 -and $_.X -lt 320 -and $_.Y -gt 100 -and $_.Y -lt 180) { $form.Text = "Codico picture test: pressed" } })',
    '[System.Windows.Forms.Application]::Run($form)'].join('\r\n'));
  const desktop = new m.CliDesktop(async () => true);
  t.after(() => { desktop.stopAll(); fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }); });
  const run = tool => desktop.run({ type: 'desktop', window: 'Codico picture test', ...tool }, signal());
  const opening = run({ action: 'open', launch: `powershell -NoProfile -ExecutionPolicy Bypass -File "${form}"` });
  assert.match(await run({ action: 'wait', seconds: 30 }), /^Open after /);
  await opening;
  assert.match(await run({ action: 'screenshot' }), /^The picture of the window/);
  const { findColour } = require('../scripts/eval/desktopTasks.js');
  const red = findColour(desktop.pictures()[0].url, [255, 0, 0]);
  const pressed = await run({ action: 'click', at: `${red.x},${red.y}`, element: 'the red square' });
  assert.match(pressed, /^Done: click at/, pressed);
  assert.match(await run({ action: 'windows' }), /"Codico picture test: pressed"/);
});
