'use strict';
// The lines a read asks for, under the names models give them, and what is said of anything else.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const m = require('../dist/standalone.js');

const native = args => m.nativeToolCallToToolCall({ name: 'read_file', arguments: { filepath: 'a.js', ...args } });
const written = (...lines) => m.parseToolCalls(['```read_file', 'filepath: a.js', ...lines, '```', ''].join('\n'))[0];
const range = (startLine, endLine, ignored) => ({ type: 'read_file', filepath: 'a.js', ...(startLine ? { startLine } : {}), ...(endLine ? { endLine } : {}), ...(ignored ? { ignored } : {}) });

test('start_line and end_line, offset and limit, view_range and lines: the same lines, native or written', () => {
  const cases = [
    [{}, range()], [{ start_line: 160, end_line: 190 }, range(160, 190)], [{ startLine: 160 }, range(160)], [{ end_line: 20 }, range(0, 20)],
    [{ offset: 160 }, range(160)], [{ offset: 160, limit: 31 }, range(160, 190)], [{ limit: 50 }, range(0, 50)], [{ offset: 0, limit: 10 }, range(0, 10)],
    [{ start_line: 5, limit: 3 }, range(5, 7)], [{ start_line: 5, end_line: 6, limit: 30 }, range(5, 6)], [{ lines: '160-190' }, range(160, 190)],
  ];
  for (const [args, expected] of cases) {
    assert.deepEqual(native(args), expected, JSON.stringify(args));
    assert.deepEqual(written(...Object.entries(args).map(([name, value]) => `${name}: ${value}`)), expected, JSON.stringify(args));
  }
  assert.deepEqual(native({ view_range: [160, 190] }), range(160, 190));
  assert.deepEqual(native({ view_range: [160, -1] }), range(160));
  assert.deepEqual(written('view_range: [160, 190]'), range(160, 190));
  assert.deepEqual(native({ offset: '160', limit: '31' }), range(160, 190), 'numbers as text');
});

test('what read_file does not have is named; a placeholder left from the example is not', () => {
  assert.deepEqual(native({ pages: '3', start_line: 'ten' }), range(0, 0, ['pages: 3', 'start_line: ten']));
  assert.deepEqual(written('pages: 3', 'offset: 7'), range(7, 0, ['pages: 3']));
  assert.deepEqual(written('start_line: <optional first line>', 'end_line: <optional last line>', 'offset:'), range());
});

test('the end of a long file, asked for by offset; what was not used is said with the result', async t => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codico-range-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  fs.writeFileSync(path.join(dir, 'a.js'), Array.from({ length: 190 }, (_, i) => `line ${i + 1}`).join('\n'));
  const workspace = new m.NodeWorkspace(dir, 'read', async () => true);
  const read = tool => workspace.execute(tool, new AbortController().signal);
  const end = await read(written('offset: 160'));
  assert.match(end, /^\[read_file: a\.js lines 160–190 of 190\]\n160\tline 160\n[\s\S]*190\tline 190$/);
  assert.match(await read(written('offset: 160', 'pages: 3')), /190\tline 190\n\[Not used: pages: 3\. read_file takes filepath, start_line and end_line\.\]$/);
});
