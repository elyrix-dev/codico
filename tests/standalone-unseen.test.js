'use strict';
// A reply that writes its calls as text may go on with changes made from results it has not seen: it is read only up to there.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { StandaloneAgent } = require('../dist/standalone.js');

const say = text => ({ type: 'content', text });
const native = (name, args) => ({ type: 'native_tool', call: { name, arguments: args } });
const fence = (name, ...lines) => ['```' + name, ...lines, '```', ''].join('\n');
const read = file => fence('read_file', `filepath: ${file}`);
const write = (file, text = 'new') => fence('write_file', `filepath: ${file}`, 'content:', text);
const edit = (file, from, to) => fence('edit_file', `filepath: ${file}`, 'old_str:', from, 'new_str:', to);
const run = command => fence('run_terminal', `command: ${command}`);
const invoke = (name, args) => `<invoke name="${name}">\n${Object.entries(args).map(([key, value]) => `<parameter name="${key}">${value}</parameter>\n`).join('')}</invoke>\n`;

/** An agent that gets `replies`, each a list of pieces of text or calls. `yielded`: how many pieces of each were read. */
function agentWith(t, replies, config = {}) {
  const cwd = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'codico-unseen-')));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));
  fs.writeFileSync(path.join(cwd, 'a.txt'), 'one\n');
  fs.writeFileSync(path.join(cwd, 'b.txt'), 'two\n');
  const events = [], seen = [], yielded = [];
  const agent = new StandaloneAgent({ cwd, model: 'offline', permissions: 'all', approve: async () => true, onEvent: event => events.push(event),
    stream: async function* (history) {
      const reply = replies[seen.length];
      assert.ok(reply, 'unexpected extra model request');
      seen.push(structuredClone(history));
      const at = yielded.push(0) - 1;
      for (const piece of reply) { yielded[at]++; yield typeof piece === 'string' ? say(piece) : piece; }
    }, ...config });
  const at = name => path.join(cwd, name);
  return { agent, events, seen, yielded, started: () => events.filter(event => event.type === 'toolStart').map(event => `${event.tool} ${event.text}`.trim()),
    text: name => fs.existsSync(at(name)) ? fs.readFileSync(at(name), 'utf8') : undefined, last: index => JSON.stringify(seen[index].at(-1).content) };
}

test('a change written after a read is not made: the reply ends there, and the model goes on from the real result', async t => {
  for (const change of [write('a.txt', 'made up'), write('notes.md', 'made up'), edit('a.txt', 'one', 'made up'), run('node build.js'), fence('remember', 'note: made up')]) {
    const { agent, started, seen, yielded, last, text } = agentWith(t, [['I look first.\n', read('a.txt'), change, 'The file is changed.\n', read('b.txt'), 'And so on.'], ['Now I know.']]);
    assert.equal(await agent.run('change it'), 'Now I know.', change);
    assert.deepEqual(started(), ['read_file a.txt'], change);
    assert.ok(yielded[0] <= 3, 'what follows is not waited for');
    assert.equal(text('a.txt'), 'one\n');
    assert.match(last(1), /one[\s\S]*Your reply was read only up to \w+[\s\S]*before you saw the results above, so it did not run/);
    assert.doesNotMatch(JSON.stringify(seen[1]), /made up|build\.js",|The file is changed/, 'the reply is kept as far as it was read');
  }
});

test('results a reply makes up after its calls end it, in the forms models write them', async t => {
  for (const made of ['<function_results>\nmade up\n</function_results>\n', '<result name="read_file">made up</result>\n', '[Tool Results]\nmade up\n', '[{"type":"text","text":"made up"}]\n']) {
    const { agent, events, started, last, yielded } = agentWith(t, [[invoke('read_file', { filepath: 'a.txt' }), '\n\n', made, invoke('read_file', { filepath: 'b.txt' }), 'It says made up.'], ['It says one.']]);
    assert.equal(await agent.run('what does it say?'), 'It says one.');
    assert.deepEqual(started(), ['read_file a.txt'], made);
    assert.equal(yielded[0], 3);
    assert.match(last(1), /your reply went on with results it made up[\s\S]*real results are above/);
    assert.ok(!events.some(event => /made up/.test(event.text ?? '') && event.type !== 'usage'), 'nor shown');
  }
});

test('a file being written whole after a read is not waited for to its end', async t => {
  for (const opening of ['```write_file\nfilepath: a.txt\ncontent:\n', '<invoke name="write_file">\n<parameter name="filepath">a.txt</parameter>\n<parameter name="content">']) {
    const { agent, yielded, started } = agentWith(t, [[read('a.txt'), opening, ...Array.from({ length: 50 }, (_, i) => `line ${i}\n`)], ['ok']]);
    await agent.run('rewrite it');
    assert.ok(yielded[0] <= 3, `${yielded[0]} pieces read`);
    assert.deepEqual(started(), ['read_file a.txt']);
  }
});

test('what rests on nothing unseen runs in one reply as before', async t => {
  const { agent, started, text } = agentWith(t, [
    [read('a.txt'), read('b.txt'), run('git status'), run('node --test none.test.js')],
    [edit('a.txt', 'one', 'ONE'), read('a.txt'), edit('b.txt', 'two', 'TWO'), write('c.txt', 'three'), run('node -e 0')],
    [read('b.txt'), fence('list_directory', 'dirpath: .'), edit('a.txt', 'ONE', 'one')],
    [fence('list_directory', 'dirpath: .'), write('d.txt')],
    ['done'],
  ]);
  await agent.run('work');
  assert.equal(started().length, 14, started().join('\n'));
  assert.deepEqual(['a.txt', 'b.txt', 'c.txt', 'd.txt'].map(text), ['one\n', 'TWO\n', 'three', 'new'].map(value => value));
});

test('a model that goes on doing so is held twice, then let through: the task does not stall', async t => {
  const look = n => fence('search_files', `pattern: word${n}`);
  const { agent, started, text } = agentWith(t, [[look(1), write('x.txt')], [look(2), write('x.txt')], [look(3), write('x.txt'), '[Tool Results]\nmade up\n', write('y.txt')], ['done']]);
  await agent.run('work');
  assert.deepEqual(started().map(step => step.split(' ')[0]), ['search_files', 'search_files', 'search_files', 'write_file']);
  assert.equal(text('x.txt'), 'new');
  assert.equal(text('y.txt'), undefined, 'what follows a made-up result is never run');
});

test('native calls: only a file written whole in the reply that first reads it is held, and the commands after it', async t => {
  const { agent, started, seen, text } = agentWith(t, [
    [native('read_file', { filepath: 'a.txt' }), native('write_file', { filepath: './a.txt', content: 'x' }), native('write_file', { filepath: 'new.txt', content: 'y' }), native('run_terminal', { command: 'node --test' })],
    [native('write_file', { filepath: 'a.txt', content: 'x' })], [say('done')]]);
  await agent.run('work');
  assert.deepEqual(started(), ['read_file a.txt', 'write_file new.txt', 'write_file a.txt']);
  assert.deepEqual(seen[1].filter(message => message.role === 'tool').map(message => message.content.slice(0, 60)),
    ['[read_file: a.txt lines 1–2 of 2]\n1\tone\n2\t', 'Not run: ./a.txt was written before you saw what it holds. I', 'Wrote new.txt (1 bytes)', 'Not run: it comes after the change to ./a.txt, which was not'].map(line => line.slice(0, 60)));
  assert.equal(text('a.txt'), 'x');
});

test('an MCP tool that changes something waits for what was read; one that only reads does not', async t => {
  const calls = [];
  const mcp = { tools: [{ server: 'mail', name: 'search', readOnly: true }, { server: 'mail', name: 'send' }], prompt: '', call: async (server, tool) => { calls.push(tool); return `result of ${tool}`; } };
  const mail = tool => fence('mcp_call', 'server: mail', `tool: ${tool}`, `args: {"q":"${tool}"}`);
  const { agent, last } = agentWith(t, [[mail('search'), read('a.txt'), mail('send')], [mail('send')], ['sent']], { mcp });
  await agent.run('answer the mail');
  assert.deepEqual(calls, ['search', 'send']);
  assert.match(last(1), /read only up to mcp_call mail\/send/);
});

test('a reply that Codico stopped reading counts towards the budget, by an estimate', async t => {
  const { agent, events } = agentWith(t, [[read('a.txt'), write('a.txt'), 'x'], ['ok', { type: 'usage', promptTokens: 10, completionTokens: 1, totalTokens: 11 }]]);
  await agent.run('work');
  const used = events.filter(event => event.type === 'usage');
  assert.equal(used.length, 2);
  assert.ok(used[0].promptTokens > 500 && used[0].completionTokens > 10);
  assert.equal(agent.spent.tokens, used[0].promptTokens + used[0].completionTokens + 11);
});
