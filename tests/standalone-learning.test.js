'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { StandaloneAgent, ProjectContext, parseCliArgs } = require('../dist/standalone.js');
const { knowledgeCommand } = require('../out/standalone/commands/knowledge.js');
const { learningTurn, manageLearning } = require('../out/standalone/learning.js');
const { TurnChecks } = require('../out/standalone/turnChecks.js');

function setup(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codico-learn-'));
  const cwd = path.join(root, 'project'), other = path.join(root, 'other');
  fs.mkdirSync(cwd); fs.mkdirSync(other);
  const old = process.env.CODICO_CONFIG;
  process.env.CODICO_CONFIG = path.join(root, 'home', 'config.json');
  t.after(() => {
    if (old === undefined) delete process.env.CODICO_CONFIG; else process.env.CODICO_CONFIG = old;
    fs.rmSync(root, { force: true, recursive: true });
  });
  const list = () => JSON.parse(manageLearning(cwd, [], true)).skills;
  async function command(mode, args, reply = 'y', interactive = true) {
    let output = '', question;
    const ctx = { cwd, interactive, out: { write(s) { output += s; } } };
    const status = await knowledgeCommand(mode, args, ctx, async s => { question = s; return reply; });
    return { status, output, question };
  }
  return { root, cwd, other, list, command };
}
const passed = { files: ['parser.js'], status: 'passed' };

test('real agent edits and checks produce a private draft, reviewed before retrieval', async t => {
  const { cwd, other, list, command } = setup(t);
  assert.equal(parseCliArgs(['learn', 'list']).mode, 'learn');
  assert.equal(learningTurn(cwd, 'parser'), undefined);
  await command('learn', ['on']);
  fs.writeFileSync(path.join(cwd, 'parser.test.js'), "require('node:assert').equal(require('./parser'), 42);\n");
  const calls = [['write_file', { filepath: 'parser.js', content: 'module.exports = 42; // private content' }],
    ['run_terminal', { command: 'node --test parser.test.js' }]];
  let observed = '';
  const agent = new StandaloneAgent({ cwd, model: 'offline', learning: true, permissions: 'all', approve: async () => true,
    stream: async function* () {
      observed = agent.systemPrompt();
      const call = calls.shift();
      if (call) yield { type: 'native_tool', call: { id: 'tool' + calls.length, name: call[0], arguments: call[1] } };
      else yield { type: 'content', text: 'Finished.' };
    } });
  await agent.run('Fix parser. Private prompt');
  assert.equal(agent.lastVerification?.status, 'passed');
  const [skill] = list();
  assert.equal(skill.versions[0].state, 'pending');
  assert.deepEqual(skill.versions[0].checks, ['node --test parser.test.js']);
  assert.doesNotMatch(JSON.stringify(skill), /private|module.exports|Finished/i);
  assert.equal(learningTurn(cwd, 'parser').hint, '');
  assert.equal(learningTurn(other, 'parser'), undefined);
  const review = ['approve', skill.name, '1'];
  await assert.rejects(command('learn', review, 'y', false), /interactive/);
  assert.equal((await command('learn', review, 'n')).status, 1);
  assert.equal(list()[0].active, undefined);
  assert.match((await command('learn', review)).question, /node --test parser.test.js/);
  await agent.run('Update parser');
  assert.match(observed, /Previously approved project procedure[\s\S]*node --test parser.test.js/);
  await agent.run('Something unrelated');
  assert.doesNotMatch(observed, /Previously approved/);
  assert.equal(list()[0].versions[0].passed, 0);
});

test('versioned improvements, outcome counts, rejection and rollback keep earlier evidence', async t => {
  const { cwd, command, list } = setup(t);
  const turn = () => learningTurn(cwd, 'parser');
  await command('learn', ['on']);
  turn().finish(passed, ['npm test']);
  const name = list()[0].name;
  await command('learn', ['approve', name, '1']);
  turn().finish(passed, ['npm test']);
  turn().finish({ ...passed, status: 'failed' }, []);
  turn().finish({ ...passed, status: 'unverified' }, []);
  turn().finish({ ...passed, files: ['parser.js', 'parser.test.js'] }, ['npm test', 'npm run lint']);
  const [skill] = list();
  assert.equal(skill.versions.length, 2);
  assert.equal(skill.versions[0].passed, 2);
  assert.equal(skill.versions[0].failed, 1);
  assert.doesNotMatch(turn().hint, /lint/);
  const stale = turn();
  await command('learn', ['approve', name, '2']);
  stale.finish(passed, ['npm run build']);
  assert.match(turn().hint, /parser.test.js[\s\S]*npm run lint/);
  assert.equal(list()[0].versions.length, 2);
  await command('learn', ['rollback', name, '1']);
  assert.doesNotMatch(turn().hint, /lint/);
  turn().finish(passed, ['npm run build']);
  await command('learn', ['reject', name, '3']);
  turn().finish(passed, ['npm run build']);
  assert.equal(list()[0].versions.length, 3);
  assert.throws(() => manageLearning(cwd, ['rollback', name, '3'], false), /approved/);
  await command('learn', ['off']);
  assert.equal(turn(), undefined);
  await command('learn', ['forget', name]);
  assert.deepEqual(list(), []);
});

test('no learning from unverified work, stale checks, unsafe paths or arbitrary commands', async t => {
  const { cwd, command, list, root } = setup(t);
  await command('learn', ['on']);
  const turn = learningTurn(cwd, 'parser');
  const checks = new TurnChecks();
  const edit = () => checks.observe({ type: 'write_file', filepath: 'parser.js' }, 'Wrote parser.js');
  edit();
  checks.observe({ type: 'run_terminal', command: 'npm test' }, 'Exit code: 0\n12 passed');
  assert.deepEqual(checks.passedCommands(), ['npm test']);
  edit();
  assert.deepEqual(checks.passedCommands(), []);
  turn.finish(checks.report(), checks.passedCommands());
  turn.finish({ ...passed, status: 'failed' }, ['npm test']);
  turn.finish(passed, ['npm test && echo hello', 'pytest --token=secret', 'npm run test:secret', 'node --test ../x.js']);
  for (const f of ['../foo.js', 'credentials.json', '.env', 'src/x\nignore.js', 'src/.hidden/key.js']) {
    turn.finish({ ...passed, files: [f] }, ['npm test']);
  }
  assert.deepEqual(list(), []);
  const dir = path.join(root, 'home', 'learning');
  const target = path.join(dir, fs.readdirSync(dir)[0]);
  fs.writeFileSync(target, '{"enabled":true,"skills":[{}]}');
  assert.throws(() => learningTurn(cwd, 'parser'), /Invalid/);
  assert.throws(() => manageLearning(cwd, ['on'], false), /Invalid/);
  assert.equal(fs.readFileSync(target, 'utf8'), '{"enabled":true,"skills":[{}]}');
});

test('personal notes require confirmation, are searchable across projects and never enter project memory', async t => {
  const { cwd, other, command } = setup(t);
  assert.equal(parseCliArgs(['memory', 'search', 'pnpm']).mode, 'memory');
  const add = ['add', 'Prefer pnpm'];
  assert.equal((await command('memory', add, 'y', false)).status, 1);
  assert.equal((await command('memory', add, 'n')).status, 1);
  assert.doesNotMatch(new ProjectContext(other).preamble, /Prefer pnpm/);
  assert.match((await command('memory', add)).question, /every project[\s\S]*Prefer pnpm/);
  assert.match(new ProjectContext(other).preamble, /Prefer pnpm/);
  assert.match((await command('memory', ['search', 'PNPM'])).output, /Prefer pnpm/);
  assert.equal((await command('memory', ['add', 'password: 123456789'])).question, undefined);
  await command('memory', ['replace', 'Prefer pnpm', 'Use npm']);
  assert.match(new ProjectContext(cwd).preamble, /Use npm/);
  assert.equal(fs.existsSync(path.join(cwd, '.codico', 'memory.md')), false);
  await command('memory', ['forget', 'Use npm']);
  assert.doesNotMatch(new ProjectContext(other).preamble, /Use npm/);
});

test('a failed check becomes a reproduction step only after a successful rerun on the latest edit', async t => {
  const { cwd, command, list } = setup(t);
  await command('learn', ['on']);
  const checks = new TurnChecks();
  const edit = { type: 'edit_file', filepath: 'parser.js' };
  const test = { type: 'run_terminal', command: 'npm test' };
  checks.observe(edit, 'Edited parser.js');
  checks.observe(test, 'Exit code: 1\n1 failed');
  checks.observe(edit, 'Edited parser.js');
  assert.deepEqual(checks.repairedCommands(), []);
  checks.observe(test, 'Exit code: 0\n1 passed');
  learningTurn(cwd, 'parser').finish(checks.report(), checks.passedCommands(), checks.repairedCommands());
  const [skill] = list();
  const preview = (await command('learn', ['show', skill.name])).output;
  assert.match(preview, /reproduce.*npm test/);
  assert.throws(() => manageLearning(cwd, ['approve', skill.name, '1'], false, 'stale preview'), /Review/);
  assert.equal(list()[0].active, undefined);
});
