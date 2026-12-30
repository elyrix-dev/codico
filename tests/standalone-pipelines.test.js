'use strict';
// Pipelines: work of several steps in a file, run again without a lead model. Each step an agent with a role and a
// task, in the order they wait for each other; then their work comes in and the check runs.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const cp = require('node:child_process');
const m = require('../dist/standalone.js');
const { fakeModel } = require('./helpers/terminalSession.js');

const CLI = path.join(__dirname, '..', 'packages', 'cli', 'bin', 'codico.js');

function tempDir(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}
/** A pipeline file in the project's .codico/pipelines (the text as given: comments are allowed). */
function writePipeline(project, name, text) {
  const folder = path.join(project, '.codico', 'pipelines');
  fs.mkdirSync(folder, { recursive: true });
  const file = path.join(folder, `${name}.json`);
  fs.writeFileSync(file, typeof text === 'string' ? text : JSON.stringify(text, null, 2));
  return file;
}

const FEATURE = `{
  // Build, test, document, review
  "description": "Build a feature, test it, document it",
  "inputs": { "feature": "What to build", "area": { "default": "src" } },
  "steps": [
    { "id": "build", "role": "developer", "task": "Build \${feature} in \${area}." },
    { "id": "test", "role": "tester", "from": "build", "task": "Test \${feature}." },
    { "id": "docs", "role": "writer", "after": ["build"], "task": "Document \${feature}." },
    { "id": "review", "role": "reviewer", "after": "test, docs", "task": "Review \${feature}." },
  ],
  "check": "npm test",
}`;

test('a pipeline file: its inputs and steps read and checked, and what is wrong in one said with where', t => {
  const project = tempDir(t, 'codico-pipeline-');
  const pipeline = m.readPipeline(writePipeline(project, 'feature', FEATURE));
  assert.equal(pipeline.name, 'feature');
  assert.deepEqual(pipeline.inputs, { feature: { description: 'What to build', required: true }, area: { default: 'src' } });
  assert.deepEqual(pipeline.steps.map(step => [step.id, step.role, step.after.join(' '), step.from ?? '']),
    [['build', 'developer', '', ''], ['test', 'tester', '', 'build'], ['docs', 'writer', 'build', ''], ['review', 'reviewer', 'test docs', '']]);
  assert.deepEqual(pipeline.merge, ['build', 'test', 'docs'], 'by default, each step that writes');
  assert.equal(pipeline.check, 'npm test');
  assert.match(m.describePipeline(pipeline).join('\n'), /Inputs:\n  feature \(needed\) · What to build\n  area \(default: src\)\nSteps:\n  build \(developer\): Build \$\{feature\} in \$\{area\}\.\n  test \(tester\) after build, from build's work: Test/);

  const wrong = (steps, more = {}) => () => m.readPipeline(writePipeline(project, 'wrong', { inputs: { x: 'An input' }, steps, ...more }));
  assert.throws(wrong([]), /"steps" lists what is done, at least one/);
  assert.throws(wrong([{ id: 'a', task: 'A.' }, { id: 'a', task: 'B.' }]), /two steps are named "a"/);
  assert.throws(wrong([{ id: 'a', role: 'architect', task: 'A.' }]), /step a: "role" is one of developer, tester, writer, explorer, reviewer/);
  assert.throws(wrong([{ id: 'a', task: 'A.', after: ['b'] }, { id: 'b', task: 'B.' }]), /step a: "after" names "b", which is not a step before it/);
  assert.throws(wrong([{ id: 'a', task: 'A.', from: 'z' }]), /step a: "from" names "z", which is not a step before it/);
  assert.throws(wrong([{ id: 'a', task: 'Use ${y}.' }]), /step a: \$\{y\} is not one of the inputs \(x\)/);
  assert.throws(wrong([{ id: 'a', task: 'A.' }], { merge: ['b'] }), /"merge" names "b", which is not a step/);
  assert.throws(wrong([{ id: 'a' }]), /step a: "task" says what its agent does/);
  assert.throws(() => m.readPipeline(writePipeline(project, 'broken', '{ "steps": [')), /it is not valid JSON/);
  assert.deepEqual(m.readPipeline(writePipeline(project, 'none', { steps: [{ id: 'a', task: 'A.' }], merge: 'none' })).merge, []);
});

test('the pipelines there are, the project\'s before your own, and a run\'s inputs: given, by default, or missing', t => {
  const project = tempDir(t, 'codico-pipeline-');
  const home = tempDir(t, 'codico-pipeline-home-');
  const before = process.env.CODICO_CONFIG;
  process.env.CODICO_CONFIG = path.join(home, 'config.json');
  t.after(() => { if (before === undefined) { delete process.env.CODICO_CONFIG; } else { process.env.CODICO_CONFIG = before; } });
  writePipeline(home, 'feature', { description: 'Mine', steps: [{ id: 'a', task: 'A.' }] });
  fs.renameSync(path.join(home, '.codico', 'pipelines'), path.join(home, 'pipelines'));
  writePipeline(home, 'release', { description: 'Release it', steps: [{ id: 'a', task: 'A.' }] });
  fs.renameSync(path.join(home, '.codico', 'pipelines', 'release.json'), path.join(home, 'pipelines', 'release.json'));
  writePipeline(project, 'feature', FEATURE);
  writePipeline(project, 'broken', '{');
  assert.deepEqual(m.listPipelines(project).map(item => `${item.name}: ${item.description ?? item.error.slice(0, 20)}`),
    ['broken: it is not valid JSON', 'feature: Build a feature, test it, document it', 'release: Release it']);
  assert.throws(() => m.loadPipeline('nothing', project), /no pipeline "nothing": there are broken, feature, release\./);

  const pipeline = m.loadPipeline('feature', project);
  assert.deepEqual(m.pipelineInputs(pipeline, m.parseInputPairs(['feature=dark mode=on'])), { feature: 'dark mode=on', area: 'src' });
  assert.throws(() => m.pipelineInputs(pipeline, {}), /feature needs feature \(What to build\): give it with --input feature=…/);
  assert.throws(() => m.pipelineInputs(pipeline, { feature: 'x', colour: 'red' }), /"colour" is not an input of feature: its inputs are feature, area/);
  assert.throws(() => m.parseInputPairs(['feature']), /an input is key=value: "feature" is not/);
});

test('a run: the steps in the order they wait for each other, each told what the ones before found; a step that fails stops what waits for it', async t => {
  const home = tempDir(t, 'codico-pipeline-team-');
  const briefs = {};
  const team = new m.Team({
    checkpoints: new m.Checkpoints(home, path.join(home, 'store')), folder: path.join(home, 'agents'), most: () => 2, model: () => 'model',
    runner(agent) {
      return {
        steer() {}, takePendingSteers: () => [],
        async run(text) {
          briefs[agent.name] = text;
          if (agent.name === 'flaky') { throw new Error('the network was down'); }
          return `${agent.name} found what it looked for.`;
        },
      };
    },
    approve: async () => ({ approved: true }), allowed: () => undefined, brought: () => {}, changed: () => {}, say: () => {},
  });
  t.after(() => team.close());
  const project = tempDir(t, 'codico-pipeline-');
  const survey = m.readPipeline(writePipeline(project, 'survey', {
    inputs: { topic: 'What to look at' },
    steps: [{ id: 'scan', role: 'explorer', task: 'Look at ${topic}.' }, { id: 'sum', role: 'reviewer', after: ['scan'], task: 'Sum up ${topic}.' }],
    check: 'node -e "process.exit(0)"',
  }));
  const checked = [];
  const said = [];
  const result = await m.runPipeline(survey, { topic: 'auth' }, team, { check: async command => { checked.push(command); return { exitCode: 0, output: 'ok' }; }, say: line => said.push(line) }, new AbortController().signal);
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.deepEqual(result.steps.map(step => `${step.id}:${step.status}:${step.agent}`), ['scan:done:scan', 'sum:done:sum']);
  assert.equal(result.steps[1].report, 'sum found what it looked for.');
  assert.match(briefs.sum, /Sum up auth\.\n\nThe tasks this one waited for are done\. What they found:\n- t1 scan: scan found what it looked for\.$/);
  assert.deepEqual(checked, ['node -e "process.exit(0)"']);
  assert.deepEqual(result.check, { command: 'node -e "process.exit(0)"', exitCode: 0, output: 'ok' });
  assert.deepEqual(said, ['checking: node -e "process.exit(0)"']);

  const failing = m.readPipeline(writePipeline(project, 'failing', { steps: [{ id: 'flaky', role: 'explorer', task: 'Fetch.' }, { id: 'use', role: 'explorer', after: ['flaky'], task: 'Use it.' }] }));
  const failed = await m.runPipeline(failing, {}, team, {}, new AbortController().signal);
  assert.equal(failed.ok, false);
  assert.deepEqual(failed.steps.map(step => `${step.id}:${step.status}`), ['flaky:failed', 'use:todo']);
  assert.match(failed.steps[0].report, /It failed: the network was down/);
  assert.match(m.pipelineSummary(failing, failed, { green: s => s, red: s => s, yellow: s => s, gray: s => s, bold: s => s }).join('\n'),
    /^Pipeline failing did not finish\n  ✗ flaky \(explorer\) · failed · It failed: the network was down\n  ○ use \(explorer\) · not run$/);
});

test('codico pipeline: list, show, and run with its inputs, its steps\' agents and the check, and an exit code that says how it went', async t => {
  const { url } = await fakeModel(t, ({ said }) => {
    if (/^\[Agent: explorer\]/.test(said)) { return { text: 'Two modules: api and web.' }; }
    if (/^\[Agent: reviewer\]/.test(said)) { return { text: 'All in order.' }; }
    return { text: 'A short answer.' };
  });
  const project = tempDir(t, 'codico-pipeline-cli-');
  const home = tempDir(t, 'codico-pipeline-cli-home-');
  writePipeline(project, 'survey', {
    description: 'Survey the code',
    inputs: { topic: 'What to look at' },
    steps: [{ id: 'scan', role: 'explorer', task: 'Look at ${topic}.' }, { id: 'sum', role: 'reviewer', after: ['scan'], task: 'Sum up ${topic}.' }],
    check: 'node --version',
  });
  // Run alongside: the fake model answers from this process, which a synchronous run would hold up
  const run = (...args) => new Promise(resolve => {
    const child = cp.spawn(process.execPath, [CLI, 'pipeline', ...args], {
      cwd: project, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, HOME: home, USERPROFILE: home, CODICO_CONFIG: path.join(home, '.codico', 'config.json'), CODICO_MODEL: '', NO_COLOR: '1' },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const timer = setTimeout(() => child.kill(), 120_000);
    child.on('close', status => { clearTimeout(timer); resolve({ status, stdout, stderr }); });
  });
  const model = ['--model', 'ollama/test-model', '--ollama-url', url];

  const listed = await run('list');
  assert.equal(listed.status, 0, listed.stderr);
  assert.match(listed.stdout, /^survey · Survey the code$/m);
  assert.match((await run('show', 'survey')).stdout, /Steps:\n  scan \(explorer\): Look at \$\{topic\}\.\n  sum \(reviewer\) after scan: Sum up \$\{topic\}\.\nBrought in: nothing\nCheck: node --version/);
  assert.match((await run('--help')).stdout, /^Usage: codico pipeline list \| show <name> \| run <name>/);

  const missing = await run('run', 'survey', ...model);
  assert.equal(missing.status, 64);
  assert.match(missing.stderr, /codico: pipeline: survey needs topic \(What to look at\): give it with --input topic=…/);
  assert.equal((await run('run', 'nothing', ...model)).status, 64);

  // Without --auto, the check is a command that nobody approved: not run, and the run did not finish
  const asked = await run('run', 'survey', '--input', 'topic=auth', ...model, '--json');
  assert.equal(asked.status, 1, asked.stderr);
  const lines = asked.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.deepEqual(lines.filter(line => line.type === 'agent_scheduled').map(line => `${line.name}:${line.task}`), ['scan:t1', 'sum:t2']);
  const result = lines.at(-1);
  assert.equal(result.type, 'pipeline_result');
  assert.deepEqual(result.steps.map(step => `${step.id}:${step.status}`), ['scan:done', 'sum:done']);
  assert.equal(result.steps[1].report, 'All in order.');
  assert.equal(result.check.declined, true);
  assert.equal(result.ok, false);

  const done = await run('run', 'survey', '--input', 'topic=auth', ...model, '--auto');
  assert.equal(done.status, 0, done.stderr);
  assert.match(done.stderr, /▶ Pipeline survey · 2 steps[\s\S]*✓ scan \(explorer\) · done · Two modules: api and web\.\n\s+✓ sum \(reviewer\) · done · All in order\.\n\s+✓ check: node --version · exit 0/);
});

test('in the chat: /pipeline lists them, and /pipeline <name> key=value runs one with the conversation\'s team', async t => {
  const { KEYS, start, tempDir: dir } = require('./helpers/terminalSession.js');
  const { url } = await fakeModel(t, ({ said }) => {
    if (/^\[Agent: explorer\]/.test(said)) { return { text: 'Two modules: api and web.' }; }
    return { text: `The answer to ${said}.` };
  });
  const project = dir(t, 'codico-pipeline-chat-');
  writePipeline(project, 'survey', { description: 'Survey the code', inputs: { topic: 'What to look at' }, steps: [{ id: 'scan', role: 'explorer', task: 'Look at ${topic}.' }] });
  const session = start(t, { url, cwd: project, home: dir(t, 'codico-pipeline-chat-home-'), columns: 120 });
  await session.until(/\? shortcuts/, 'the chat');
  await session.type('/pipeline', KEYS.enter);
  await session.until(/survey · Survey the code\s+\/pipeline <name> key=value… runs one\./, 'the list');
  await session.type('/pipeline survey', KEYS.enter);
  await session.until(/survey needs topic \(What to look at\): give it with --input topic=…/, 'an input missing');
  await session.type('/pipeline survey topic="the api"', KEYS.enter);
  await session.until(/▶ Pipeline survey · 1 step[\s\S]*▶ scan starts on t1[\s\S]*Pipeline survey done\s+✓ scan \(explorer\) · done · Two modules: api and web\./, 'the run');
  await session.type('/tasks', KEYS.enter);
  await session.until(/✓ t1 scan · scan · runs by itself: explorer · done/, 'its task on the board of the conversation');
});
