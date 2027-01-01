'use strict';
// Several changes to a file in one edit_file call: written natively or as text, all made or none, in the CLI and in the extension.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const Module = require('node:module');
const m = require('../dist/standalone.js');

const signal = new AbortController().signal;
const native = args => m.nativeToolCallToToolCall({ name: 'edit_file', arguments: args });
const written = (...lines) => m.parseToolCalls(['I change it.', '```edit_file', 'filepath: a.js', ...lines, '```', ''].join('\n'));
const edit = (...pairs) => { const [first, ...more] = pairs.map(([oldStr, newStr]) => ({ oldStr, newStr })); return { type: 'edit_file', filepath: 'a.js', ...first, ...(more.length ? { more } : {}) }; };
function workspace(t, text, review = async () => ({ approved: true })) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codico-edits-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'a.js');
  fs.writeFileSync(file, text);
  return { space: new m.NodeWorkspace(dir, 'edits', async () => true, review), read: () => fs.readFileSync(file, 'utf8') };
}
const numbered = (count, eol = '\n') => Array.from({ length: count }, (_, i) => `line ${i + 1};`).join(eol) + eol;

test('a native call: one change, a list of them, or both; a list that is not one makes none', () => {
  assert.deepEqual(native({ filepath: 'a.js', old_str: 'a', new_str: 'b' }), edit(['a', 'b']));
  const list = [{ old_str: 'a', new_str: 'b' }, { old_str: 'c', new_str: '' }];
  assert.deepEqual(native({ filepath: 'a.js', edits: list }), edit(['a', 'b'], ['c', '']));
  assert.deepEqual(native({ filepath: 'a.js', edits: JSON.stringify(list) }), edit(['a', 'b'], ['c', '']), 'the list as text');
  assert.deepEqual(native({ filepath: 'a.js', old_str: 'x', new_str: 'y', edits: list }), edit(['x', 'y'], ['a', 'b'], ['c', '']));
  assert.deepEqual(native({ filepath: 'a.js', edits: [{ old_string: 'a', new_string: 'b' }] }), edit(['a', 'b']), 'as Claude Code names them');
  for (const args of [{}, { edits: [] }, { edits: 'nonsense' }, { edits: [...list, { old_str: 'd' }] }, { old_str: 'a' }]) { assert.equal(native({ filepath: 'a.js', ...args }), null, JSON.stringify(args)); }
});

test('a call written as text: old_str and new_str repeated; what only looks like it stays text of the file', () => {
  assert.deepEqual(written('old_str:', 'a', 'new_str:', 'b', 'old_str:', 'c', 'd', 'new_str:', 'e'), [edit(['a', 'b'], ['c\nd', 'e'])]);
  assert.deepEqual(written('old_str: a', 'new_str: b', 'old_str: c', 'new_str: d'), [edit(['a', 'b'], ['c', 'd'])]);
  assert.deepEqual(written('old_str:', 'a', 'new_str:', 'b', '', 'old_str:', 'c', 'new_str:', 'd'), [edit(['a', 'b'], ['c', 'd'])], 'a blank line sets two edits apart');
  assert.deepEqual(written('old_str:', 'a', '', 'new_str:', 'b', '', 'old_str:', 'c', 'new_str:', 'd'), [edit(['a\n', 'b\n'], ['c', 'd'])], 'unless the old text ends with one too');
  assert.deepEqual(written('old_str:', 'a', 'new_str:', 'old_str: is a field', 'b'), [edit(['a', 'old_str: is a field\nb'])], 'no new_str after it');
  assert.deepEqual(written('old_str:', 'a', 'new_str:', 'b', 'old_str:', 'c', 'new_str:'), [edit(['a', 'b'], ['c', ''])], 'the last one removes');
  const invoke = '<invoke name="edit_file">\n<parameter name="filepath">a.js</parameter>\n<parameter name="edits">[{"old_str":"a","new_str":"b"},{"old_str":"c","new_str":"d"}]</parameter>\n</invoke>';
  assert.deepEqual(require('../out/xmlToolCalls.js').writtenToolCalls(invoke, 0, true).map(call => call.tool), [edit(['a', 'b'], ['c', 'd'])]);
});

test('the CLI makes them in order with one approval, and shows each place; line ends stay as they are', async t => {
  const asked = [];
  for (const eol of ['\n', '\r\n']) {
    const { space, read } = workspace(t, numbered(60, eol), async (kind, description, request) => { asked.push({ description, request }); return { approved: true }; });
    const result = await space.execute(edit(['line 50;', 'fifty;'], ['line 5;\nline 6;', 'five;\nand a half;\nsix;'], ['five;', 'FIVE;']), signal);
    assert.match(result, /^Edited a\.js with 3 edits, at lines 51, 5, 5\n/);
    assert.match(result, /5\tFIVE;\n6\tand a half;\n7\tsix;[\s\S]*\n…\n48\tline 47;[\s\S]*51\tfifty;/);
    assert.equal(read(), numbered(60, eol).replace('line 50;', 'fifty;').replace(`line 5;${eol}line 6;`, ['FIVE;', 'and a half;', 'six;'].join(eol)));
  }
  assert.equal(asked.length, 2, 'asked once for each call');
  assert.match(asked[0].description, /^Edit a\.js\n[\s\S]*\+FIVE;[\s\S]*\+fifty;/);
});

test('one that cannot be made: none is, and each problem is told with its number', async t => {
  const { space, read } = workspace(t, numbered(8));
  const before = read();
  const result = await space.execute(edit(['line 1;', 'one;'], ['missing', 'x'], ['line', 'x'], ['line 1;', 'again']), signal);
  assert.match(result, /^Edit rejected: none of the 4 edits was made\. Edit 2: old_str must match exactly once\. Read the current lines.* Edit 3: old_str must match exactly once\. Include unique.* Edit 4: .*in the text the ones before it left/);
  assert.equal(read(), before);
  assert.match(await space.execute(edit(['missing', 'x']), signal), /^Edit rejected: old_str must match exactly once\. Read the current lines/, 'a single one is told as before');
  const denied = workspace(t, numbered(8), async () => ({ approved: false }));
  assert.match(await denied.space.execute(edit(['line 1;', 'one;'], ['line 2;', 'two;']), signal), /^Denied:/);
  assert.equal(denied.read(), before);
});

test('a project hook sees the text of every change', () => {
  const { hookInput } = require('../out/hooks.js');
  const { json } = hookInput({ event: 'beforeEdit', command: 'x' }, edit(['a', 'b'], ['c', 'SECRET']));
  assert.deepEqual([json.oldText, json.newText, json.edits], ['a\nc', 'b\nSECRET', [{ oldText: 'a', newText: 'b' }, { oldText: 'c', newText: 'SECRET' }]]);
  assert.equal('edits' in hookInput({ event: 'beforeEdit', command: 'x' }, edit(['a', 'b'])).json, false);
});

test('held for review, they are one change of the file', async t => {
  const { space, read } = workspace(t, numbered(8));
  space.held = new Map();
  assert.match(await space.execute(edit(['line 1;', 'one;'], ['line 8;', 'eight;']), signal), /^Held a\.js for review[\s\S]*1\tone;[\s\S]*8\teight;/);
  assert.equal(read(), numbered(8));
  assert.equal(space.heldChanges()[0].proposed, numbered(8).replace('line 1;', 'one;').replace('line 8;', 'eight;'));
});

test('two versions of a file as one edit: what changed, with enough around it to be found once', () => {
  const check = (before, after) => { const one = m.asOneEdit(before, after); assert.equal(before.split(one.oldStr).length, 2, 'found once'); assert.equal(before.replace(one.oldStr, () => one.newStr), after); return one; };
  assert.deepEqual(check('a\nb\nc\nd\n', 'a\nB\nC\nd\n'), { oldStr: 'b\nc', newStr: 'B\nC' });
  check('x\n\nx\n\nx\n', 'x\n\nx\nnew\n\nx\n');
  check('a\na\na\na\n', 'a\na\nb\na\n');
  check('only', '');
  check('a\nb\n', 'start\na\nb\n');
});

test('the extension: one card with the whole change, one undo, and nothing written when an edit cannot be made', async t => {
  const files = new Map([['a.js', numbered(40, '\r\n')]]);
  const load = Module._load;
  const text = bytes => Buffer.from(bytes).toString('utf8');
  const stubs = {
    vscode: { workspace: { getConfiguration: () => ({ get: (_key, fallback) => fallback }) }, EventEmitter: class { event() {} fire() {} }, Uri: {} },
    './workspaceSecurity': { resolveWorkspaceToolPath: async name => ({ uri: name }), filterAllowedWorkspaceUris: async list => list },
    './workspaceText': { readCurrentBytes: async uri => files.has(uri) ? Buffer.from(files.get(uri)) : null, writeCurrentBytes: async (uri, bytes) => { files.set(uri, text(bytes)); }, revealFile: async () => {}, sameBytes: () => true },
  };
  Module._load = function (request, parent, isMain) { return stubs[request] ?? load.call(this, request, parent, isMain); };
  t.after(() => { Module._load = load; });
  const { WorkspaceTools } = require('../out/workspaceTools.js');
  const cards = [], undone = [], posted = [];
  let answer = { granted: true };
  const tools = new WorkspaceTools({
    post: message => posted.push(message), editsMode: () => false, fileWritten: () => {}, evaluationMode: () => false,
    approvals: { askWrite: async card => { cards.push(card); return answer; } },
    undo: { push: step => undone.push(step), state: {} }, passport: () => ({ recordChange: () => {}, acceptance: { criteria: [1] } }),
  });
  const result = await tools.editFile(edit(['line 30;', 'thirty;'], ['  line 2;', 'two;']), 'm1');
  assert.match(result, /^\[edit_file: a\.js\] Edit applied successfully \(2 edits, at lines 30, 2\)\.\nResult[\s\S]*2\ttwo;[\s\S]*\n…\n[\s\S]*30\tthirty;/);
  const now = numbered(40, '\r\n').replace('line 30;', 'thirty;').replace('line 2;', 'two;');
  assert.equal(files.get('a.js'), now);
  assert.equal(cards.length, 1);
  assert.match(cards[0].diff, /\+two;[\s\S]*\+thirty;/);
  assert.equal(undone.length, 1);

  const failed = await tools.editFile(edit(['line 1;', 'one;'], ['line 39;\nline 41;', 'x']), 'm2');
  assert.match(failed, /^\[edit_file: a\.js\] ERROR: none of the 2 edits was made\. Edit 2: old_str was not found\.[\s\S]*Current source near edit 2:[\s\S]*39: line 39;/);
  assert.deepEqual([files.get('a.js'), cards.length, undone.length], [now, 1, 1]);

  // The user corrects the change on its card: their text is written
  answer = { granted: true, editedContent: 'one;\nmine;' };
  assert.match(await tools.editFile(edit(['line 1;', 'one;'], ['two;', 'TWO;']), 'm3'), /Edit applied successfully\.\nResult \(lines/);
  assert.ok(files.get('a.js').startsWith('one;\r\nmine;\r\nline 3;'));
});
