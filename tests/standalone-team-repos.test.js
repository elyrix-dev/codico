'use strict';
// A team across several repositories in the standalone CLI: an app and the SDK it uses, each with an agent of its own;
// the agents' work tested side by side without touching the repositories, then published as linked pull requests.
// The agents follow a script instead of a model; git is real, GitHub a local stand-in.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const cp = require('node:child_process');
const m = require('../dist/standalone.js');

const hasGit = cp.spawnSync('git', ['--version']).status === 0;
const needsGit = { skip: !hasGit && 'git is not installed' };
const sh = (cwd, ...args) => cp.execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });

/** What a test leaves is undone last made, first undone: the team closes before its folders go. */
const cleanups = new WeakMap();
function cleanup(t, undo) {
  if (!cleanups.has(t)) {
    const stack = [];
    cleanups.set(t, stack);
    t.after(async () => { while (stack.length) { try { await stack.pop()(); } catch { /* the next one still runs */ } } });
  }
  cleanups.get(t).push(undo);
}
function tempDir(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  cleanup(t, () => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

/** app uses @acme/sdk from ../sdk; both are git repositories whose origin is on github.com (pushes go to local bare ones). */
function workspace(t) {
  const parent = tempDir(t, 'codico-repos-');
  const make = (name, files) => {
    const dir = path.join(parent, name);
    const bare = path.join(parent, `${name}.git`);
    fs.mkdirSync(dir);
    sh(parent, 'init', '-q', '--bare', '-b', 'main', bare);
    sh(dir, 'init', '-q', '-b', 'main');
    sh(dir, 'config', 'user.email', 't@example.com');
    sh(dir, 'config', 'user.name', 'T');
    sh(dir, 'config', 'core.autocrlf', 'false');
    for (const [file, text] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(dir, file)), { recursive: true }); fs.writeFileSync(path.join(dir, file), text); }
    sh(dir, 'add', '-A');
    sh(dir, 'commit', '-q', '-m', 'first');
    sh(dir, 'remote', 'add', 'origin', `https://github.com/acme/${name}.git`);
    sh(dir, 'config', `url.${bare.replace(/\\/g, '/')}.insteadOf`, `https://github.com/acme/${name}.git`);
    sh(dir, 'push', '-q', 'origin', 'main');
    return { dir, bare };
  };
  const sdk = make('sdk', { 'package.json': JSON.stringify({ name: '@acme/sdk', main: 'index.js' }), 'index.js': 'module.exports = () => 1;\n' });
  const app = make('app', { 'package.json': JSON.stringify({ name: 'app', dependencies: { '@acme/sdk': 'file:../sdk' } }), 'main.js': "console.log('answer', require('../sdk')());\n" });
  return { parent, app, sdk };
}

/** A team whose agents follow `act` instead of a model, across the repositories given. */
function makeTeam(t, w, act, host = {}) {
  const home = tempDir(t, 'codico-team-home-');
  const said = [];
  const stores = new Map();
  const checkpoints = new m.Checkpoints(w.app.dir, path.join(home, 'store-app'));
  const team = new m.Team({
    checkpoints, folder: path.join(home, 'agents'), most: () => 4, model: role => `model-for-${role}`,
    runner(agent, folder, onEvent) {
      return {
        steer() {}, takePendingSteers: () => [],
        async run(text) { onEvent({ type: 'toolStart', callId: 'c', tool: 'write_file', text: 'a file' }); return act(agent, folder, text); },
      };
    },
    approve: async () => ({ approved: true }),
    allowed: () => undefined,
    brought: (files, root) => said.push(['brought', files, root]),
    changed: () => {}, say: () => {},
    repositories: () => [{ name: 'app', root: w.app.dir }, { name: 'sdk', root: w.sdk.dir }],
    checkpointsFor: root => {
      if (root === w.app.dir) { return checkpoints; }
      if (!stores.has(root)) { stores.set(root, new m.Checkpoints(root, path.join(home, `store-${path.basename(root)}`))); }
      return stores.get(root);
    },
    runCommand: async (command, cwd) => {
      const run = cp.spawnSync(command, { cwd, shell: true, encoding: 'utf8' });
      return { exitCode: run.status, output: `${run.stdout}${run.stderr}` };
    },
    ...host,
  });
  cleanup(t, () => team.close());
  return { team, said, home };
}
const call = (team, args) => team.run({ type: 'team', ...args }, new AbortController().signal);

/** The SDK's developer makes it answer 2; the app's makes it print a sum. */
const DEVELOPERS = (agent, folder) => {
  if (agent.name === 'sdk-dev') { fs.writeFileSync(path.join(folder, 'index.js'), 'module.exports = () => 2;\n'); return 'The SDK now answers 2.'; }
  fs.writeFileSync(path.join(folder, 'sum.js'), "console.log('sum', require('../sdk')() + 1);\n");
  return 'Added sum.js.';
};

async function twoAgents(t, w, host) {
  const made = makeTeam(t, w, DEVELOPERS, host);
  assert.match(await call(made.team, { action: 'start', role: 'developer', name: 'sdk-dev', repo: 'sdk', text: 'Make the SDK answer 2.' }), /^\[team start\] Started sdk-dev \(developer, in sdk\)\./);
  assert.match(await call(made.team, { action: 'start', role: 'developer', name: 'app-dev', text: 'Add sum.js.' }), /^\[team start\] Started app-dev \(developer\)\./);
  const waited = await call(made.team, { action: 'wait' });
  assert.match(waited, /### sdk-dev \(developer, in sdk\): finished/);
  assert.match(waited, /### app-dev \(developer\): finished/);
  return made;
}

test('the repositories of a team: the project, codico.repositories of .vscode/settings.json, then those added; others are left out', needsGit, async t => {
  const w = workspace(t);
  const web = path.join(w.parent, 'web');
  fs.mkdirSync(web);
  sh(web, 'init', '-q');
  fs.mkdirSync(path.join(w.app.dir, '.vscode'));
  fs.writeFileSync(path.join(w.app.dir, '.vscode', 'settings.json'), '{\n  // the SDK this app uses\n  "codico.repositories": ["../sdk", "../not-a-repository",],\n}\n');
  const repos = await m.teamRepositories(path.join(w.app.dir), [web]);
  assert.deepEqual(repos.map(r => r.name), ['app', 'sdk', 'web']);
  // git names folders in full where the temporary folder may be in Windows' short form (C:\Users\RUNNER~1)
  const native = dir => fs.realpathSync.native(dir).toLowerCase();
  assert.equal(native(repos[1].root), native(w.sdk.dir));
  assert.deepEqual(await m.teamRepositories(w.parent), [], 'a folder that is no repository has none');
});

test('an agent works in another repository: its copy is of that repository, and its work goes there', needsGit, async t => {
  const w = workspace(t);
  const { team, said } = await twoAgents(t, w);
  assert.equal(fs.readFileSync(path.join(w.sdk.dir, 'index.js'), 'utf8'), 'module.exports = () => 1;\n', 'nothing reached the SDK yet');
  assert.match(await call(team, { action: 'merge', worker: 'sdk-dev' }), /Brought in sdk-dev's work \(into sdk\): index\.js/);
  assert.equal(fs.readFileSync(path.join(w.sdk.dir, 'index.js'), 'utf8'), 'module.exports = () => 2;\n');
  assert.equal(fs.existsSync(path.join(w.app.dir, 'index.js')), false, 'nor in the app');
  assert.deepEqual(said.find(entry => entry[0] === 'brought'), ['brought', ['index.js'], w.sdk.dir]);
  assert.match(await call(team, { action: 'start', role: 'tester', name: 'x', repo: 'nope', text: 'Test it.' }), /ERROR: no repository "nope"\. The repositories: app, sdk\./);
});

test('integrate: every repository side by side with the agents\' work in, the tests run there, and the repositories stay as they are', needsGit, async t => {
  const w = workspace(t);
  const { team } = await twoAgents(t, w);
  const result = await call(team, { action: 'integrate', command: 'node sum.js' });
  assert.match(result, /^\[team integrate\] Integrated test PASSED: `node sum\.js` in app, with every repository side by side in /);
  assert.match(result, /\napp: with app-dev's work\nsdk: with sdk-dev's work\n/);
  assert.match(result, /Output:\nsum 3/, 'the app ran against the SDK as its agent changed it');
  assert.equal(fs.readFileSync(path.join(w.sdk.dir, 'index.js'), 'utf8'), 'module.exports = () => 1;\n', 'the repositories are as they were');
  assert.equal(fs.existsSync(path.join(w.app.dir, 'sum.js')), false);
  assert.match(await call(team, { action: 'integrate', command: 'node -e "process.exit(3)"', repo: 'sdk' }), /Integrated test FAILED \(exit 3\): `node -e "process\.exit\(3\)"` in sdk/);
});

test('publish: each agent\'s work as a branch, the dependency first, as draft pull requests that link each other', needsGit, async t => {
  const w = workspace(t);
  const github = { created: [], updated: [] };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', chunk => { raw += chunk; });
    req.on('end', () => {
      const url = new URL(req.url, 'http://x');
      const json = (value, status = 200) => { res.writeHead(status, { 'content-type': 'application/json' }); res.end(JSON.stringify(value)); };
      let match;
      if ((match = /^\/repos\/acme\/(\w+)$/.exec(url.pathname))) { return json({ default_branch: 'main' }); }
      if ((match = /^\/repos\/acme\/(\w+)\/pulls$/.exec(url.pathname)) && req.method === 'GET') { return json([]); }
      if ((match = /^\/repos\/acme\/(\w+)\/pulls$/.exec(url.pathname)) && req.method === 'POST') {
        const input = JSON.parse(raw);
        github.created.push({ repo: match[1], ...input });
        const number = github.created.filter(pr => pr.repo === match[1]).length;
        return json({ number, html_url: `https://github.com/acme/${match[1]}/pull/${number}` }, 201);
      }
      if ((match = /^\/repos\/acme\/(\w+)\/pulls\/(\d+)$/.exec(url.pathname)) && req.method === 'PATCH') { github.updated.push({ repo: match[1], number: Number(match[2]), body: JSON.parse(raw).body }); return json({}); }
      json({ message: 'Not Found' }, 404);
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  cleanup(t, () => { server.closeAllConnections(); server.close(); });
  const api = { protocol: 'http:', host: '127.0.0.1', port: server.address().port };
  const plans = [];
  let agree = false;
  const { team } = await twoAgents(t, w, {
    github: root => m.repositoryGitHub(root, { api, token: 'T' }),
    approvePublish: async plan => { plans.push(plan); return agree; },
  });
  assert.equal(await call(team, { action: 'publish' }), '[team publish] The user declined publishing. Nothing was pushed.');
  assert.equal(github.created.length, 0);
  assert.match(plans[0], /^Push 2 branches and open 2 linked draft pull requests, in this order:\n1\. acme\/sdk: sdk-dev's work as codico\/sdk-dev-\w+, into main\n {5}index\.js \+1 -1\n2\. acme\/app: app-dev's work as codico\/app-dev-\w+, into main\n {5}sum\.js \+1 -0$/);
  agree = true;
  const published = await call(team, { action: 'publish' });
  assert.match(published, /^\[team publish\] Opened 2 linked draft pull requests, to be merged in this order:\n1\. https:\/\/github\.com\/acme\/sdk\/pull\/1 \(sdk\)\n2\. https:\/\/github\.com\/acme\/app\/pull\/1 \(app\)$/);
  assert.deepEqual(github.created.map(pr => [pr.repo, pr.base, pr.draft]), [['sdk', 'main', true], ['app', 'main', true]]);
  const sdkBranch = github.created[0].head;
  assert.equal(sh(w.sdk.bare, 'show', `${sdkBranch}:index.js`), 'module.exports = () => 2;\n', 'the SDK\'s work was pushed as its branch');
  assert.equal(sh(w.app.bare, 'show', `${github.created[1].head}:sum.js`), "console.log('sum', require('../sdk')() + 1);\n");
  const bodies = Object.fromEntries(github.updated.map(update => [update.repo, update.body]));
  assert.match(bodies.sdk, /Part of one change across 2 repositories[\s\S]*\*\*Merge this one first\*\*/);
  assert.match(bodies.app, /\*\*Depends on\*\* acme\/sdk#1: merge it first/);
  assert.equal(fs.readFileSync(path.join(w.sdk.dir, 'index.js'), 'utf8'), 'module.exports = () => 1;\n', 'the checkouts stay as they are');
  assert.equal(sh(w.app.dir, 'rev-parse', '--abbrev-ref', 'HEAD').trim(), 'main');
  assert.equal(sh(w.sdk.dir, 'worktree', 'list').trim().split('\n').length, 1, 'no worktree is left behind');
});

test('publish takes one agent per repository: two in the same one are named, or one\'s work goes into the other\'s', needsGit, async t => {
  const w = workspace(t);
  const { team } = makeTeam(t, w, (agent, folder) => { fs.writeFileSync(path.join(folder, `${agent.name}.txt`), 'x\n'); return 'done'; },
    { github: async () => ({ error: 'not used' }), approvePublish: async () => true });
  await call(team, { action: 'start', name: 'one', text: 'One.' });
  await call(team, { action: 'start', name: 'two', text: 'Two.' });
  await call(team, { action: 'wait' });
  assert.match(await call(team, { action: 'publish' }), /ERROR: one agent per repository can be published, and one and two both worked in app/);
});
