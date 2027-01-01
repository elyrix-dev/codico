'use strict';
// Images the agent looks at by itself: a file of the project, the page in the browser. What can be sent, how many stay in
// the conversation, and what a model that sees none is told.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const m = require('../dist/standalone.js');
const { fakeModel, tempDir } = require('./helpers/terminalSession.js');

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGNgAAACAAAB4iG8MwAAAABJRU5ErkJggg==', 'base64');
const chrome = [process.env.CODICO_CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
  'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe', 'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'].find(file => file && fs.existsSync(file));

/** The first bytes of an image of each kind, 640 by 480. */
function headers() {
  const png = Buffer.from(PNG); png.writeUInt32BE(640, 16); png.writeUInt32BE(480, 20);
  const gif = Buffer.alloc(40); gif.write('GIF89a', 0, 'latin1'); gif.writeUInt16LE(640, 6); gif.writeUInt16LE(480, 8);
  const jpeg = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 4, 1, 2, 0xff, 0xc0, 0, 11, 8, 0x01, 0xe0, 0x02, 0x80, 1, 1, 0x11, 0]), Buffer.alloc(20)]);
  const riff = kind => { const b = Buffer.alloc(40); b.write('RIFF', 0, 'latin1'); b.write('WEBP' + kind, 8, 'latin1'); return b; };
  const vp8x = riff('VP8X'); vp8x.writeUIntLE(639, 24, 3); vp8x.writeUIntLE(479, 27, 3);
  const vp8l = riff('VP8L'); vp8l.writeUInt32LE((639 | (479 << 14)) >>> 0, 21);
  const vp8 = riff('VP8 '); vp8.writeUInt16LE(640, 26); vp8.writeUInt16LE(480, 28);
  return { png: [png, 'image/png'], gif: [gif, 'image/gif'], jpeg: [jpeg, 'image/jpeg'], vp8x: [vp8x, 'image/webp'], vp8l: [vp8l, 'image/webp'], vp8: [vp8, 'image/webp'] };
}

test('what can be looked at: each kind by its bytes, whatever its name; not one too large, nor what is no image', () => {
  for (const [kind, [data, type]] of Object.entries(headers())) { assert.deepEqual(m.imageSize(data), { type, width: 640, height: 480 }, kind); }
  assert.equal(m.picture(headers().png[0], 'logo.png').what, 'logo.png (640x480)');
  assert.match(m.picture(headers().gif[0], 'misnamed.png').url, /^data:image\/gif;base64,/, 'its own type, not the name\'s');
  const wide = Buffer.from(PNG); wide.writeUInt32BE(9000, 16);
  assert.match(m.picture(wide, 'x').problem, /^it is 9000x1, and an image can have 8,000 pixels/);
  assert.match(m.picture(Buffer.alloc(6 * 1024 * 1024), 'x').problem, /^it is 6\.0 MB/);
  assert.match(m.picture(Buffer.from('<html>this is not an image at all</html>'), 'x').problem, /no image/);
  assert.equal(m.imageType('a/Logo.PNG'), 'image/png');
  assert.equal(m.imageType('icon.svg'), undefined, 'an svg is text');
});

/** An agent in a project with images; `steps`: what its model does; `seen`: the images and the last message of each request. */
async function looking(t, steps, options = {}) {
  const cwd = tempDir(t, 'codico-images-');
  for (const name of ['one', 'two', 'three', 'four', 'five', 'six', 'seven']) { fs.writeFileSync(path.join(cwd, `${name}.png`), PNG); }
  fs.writeFileSync(path.join(cwd, 'broken.png'), 'not an image, whatever its name says it is');
  fs.writeFileSync(path.join(cwd, 'icon.svg'), '<svg xmlns="http://www.w3.org/2000/svg"></svg>');
  const seen = [];
  const { url } = await fakeModel(t, ({ sent }) => {
    const parts = sent.messages.flatMap(message => Array.isArray(message.content) ? message.content : []);
    seen.push({ images: parts.filter(part => part.type === 'image_url').length, texts: parts.filter(part => part.type === 'text').map(part => part.text), all: JSON.stringify(sent.messages), tools: sent.tools });
    return steps[seen.length - 1] ?? { text: 'Done.' };
  });
  const results = [];
  const agent = new m.StandaloneAgent({ cwd, model: 'ollama/test-model', ollamaUrl: url, maxSteps: 20, onEvent: event => { if (event.type === 'toolResult') { results.push(event); } }, ...options });
  return { agent, seen, results };
}
const read = filepath => ({ tool: ['read_file', { filepath }] });

test('the agent opens an image of the project and is given it, with its name; a broken one is said, an svg is read', async t => {
  const { agent, seen, results } = await looking(t, [read('one.png'), read('broken.png'), read('icon.svg')]);
  await agent.run('what is in one.png?');
  assert.match(results[0].text, /^\[read_file: one\.png\] The image follows, 1x1\.$/);
  assert.equal(seen[1].images, 1);
  assert.ok(seen[1].texts.some(text => text.trim() === 'one.png (1x1):'), 'what it is, beside it');
  assert.match(results[1].text, /^Binary file: broken\.png cannot be looked at: it is no image that can be read/);
  assert.equal(results[1].ok, false);
  assert.match(results[2].text, /<svg/);
  assert.match(seen[0].tools.find(tool => tool.function.name === 'read_file').function.description, /An image \(png, jpg, gif, webp\) is given to you to look at/);
});

test('five images of earlier steps stay at most; the older ones are named, and what the person attached stays', async t => {
  const names = ['one', 'two', 'three', 'four', 'five', 'six', 'seven'];
  const { agent, seen } = await looking(t, names.map(name => read(`${name}.png`)));
  await agent.run('compare them with this', new AbortController().signal, [`data:image/png;base64,${PNG.toString('base64')}`]);
  assert.deepEqual(seen.map(one => one.images), [1, 2, 3, 4, 5, 6, 6, 6], 'the one attached, and five');
  assert.match(seen.at(-1).all, /not kept: one\.png \(1x1\)\. Take or read one again to see it\./);
  assert.ok(!/not kept: [^"]*seven/.test(seen.at(-1).all));
});

test('a model that takes no images is told so, without the image being read', async t => {
  const agent = new m.StandaloneAgent({ cwd: tempDir(t, 'codico-images-'), model: 'chatgpt/gpt-5' });
  const result = await agent.executeTool({ type: 'read_file', filepath: 'one.png' }, new AbortController().signal);
  assert.match(result, /^Binary file: one\.png is an image\. This model cannot see images\. Tell the user/);
});

test('the browser shows the page to the model, and what differs from its saved look', { skip: !chrome && 'no Chrome or Chromium here' }, async t => {
  let colour = 'green';
  const server = http.createServer((_request, response) => { response.setHeader('content-type', 'text/html'); response.end(`<body style="margin:0"><div id="box" style="width:120px;height:80px;background:${colour}"></div></body>`); });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections?.(); server.close(); });
  const url = `http://127.0.0.1:${server.address().port}/`;
  const browser = new m.CliBrowser(async () => true, chrome, true, tempDir(t, 'codico-images-page-'));
  t.after(() => browser.close());
  const run = tool => browser.execute(tool, new AbortController().signal);
  await run({ type: 'browser_navigate', url });
  assert.match(await run({ type: 'browser_screenshot' }), /^The picture of the page follows, \d+x\d+\. It is saved too: /);
  const [page] = browser.pictures();
  assert.ok(page.what.startsWith(`the page ${url}`), page.what);
  assert.match(page.url, /^data:image\/png;base64,/);
  assert.match(await run({ type: 'browser_screenshot', selector: '#box' }), /^The picture of the element follows, 120x80\./);
  assert.equal(browser.pictures().length, 1);
  await run({ type: 'browser_screenshot', baseline: 'box', selector: '#box' });
  assert.deepEqual(browser.pictures(), [], 'saved, and nothing to see');
  colour = 'red';
  await run({ type: 'browser_navigate', url });
  assert.match(await run({ type: 'browser_screenshot', baseline: 'box', selector: '#box' }), /differs/);
  assert.match(browser.pictures()[0].what, /^the element compared with the baseline box, its differences in red/);
});
