'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { tempDir } = require('./helpers/terminalSession');
const bin = path.resolve(__dirname, '../packages/cli/bin/codico.js');
const sample = path.resolve(__dirname, '../examples/plugins/workbench');

function fixture(t) {
  const cwd = tempDir(t, 'codico-sdk-');
  const home = tempDir(t, 'codico-sdk-home-');
  const env = { ...process.env, HOME: home, USERPROFILE: home, CODICO_CONFIG: path.join(home, 'config.json') };
  const exec = (...args) => {
    const child = spawnSync(process.execPath, [bin, ...args], { encoding: 'utf8', env, cwd, timeout: 15000 });
    assert.ifError(child.error);
    return child;
  };
  const plugin = (...args) => {
    const result = exec('plugin', ...args, '--json');
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout);
  };
  const denied = (...args) => {
    const result = exec('plugin', ...args, '--json');
    assert.equal(result.status, 1, result.stdout + result.stderr);
    return JSON.parse(result.stderr).error;
  };
  const bundle = (source, extra = {}) => {
    const manifest = { sdk: 1, id: 'spec', version: '1.0.0', description: 'Test fixture', ...extra };
    const file = path.join(cwd, 'spec.json');
    fs.writeFileSync(file, JSON.stringify({ manifest, source }));
    return file;
  };
  const agent = (model, ...flags) => {
    const result = exec('agent', '--no-stdin', '--no-session', '--json', '--model', model, 'Hello Codico', ...flags);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return result.stdout.trim().split('\n').map(line => JSON.parse(line));
  };
  return { cwd, home, env, exec, plugin, denied, bundle, agent };
}

test('Plugin bundles round-trip, isolate workspaces, pin installed code and reset grants on update', t => {
  const { plugin, denied, cwd } = fixture(t);
  const pkg = plugin('pack', sample, 'workbench.json');
  assert.equal(pkg.entries.length, 5);
  assert.deepEqual(plugin('install', 'workbench.json'), pkg);
  assert.match(denied('run', 'workbench.slug'), /permission denied/);
  assert.match(denied('grant', 'workbench', 'command:slug', 'all'), /exact/);
  assert.deepEqual(plugin('show', 'workbench').grants, []);
  plugin('grant', 'workbench', 'command:slug', 'integration:ticket');
  const copy = path.join(cwd, 'workbench.json');
  const data = JSON.parse(fs.readFileSync(copy));
  data.source = data.source.replace('slug(args)', '"changed"');
  fs.writeFileSync(copy, JSON.stringify(data));
  assert.equal(plugin('run', 'workbench.slug', 'Hello', 'World'), 'hello-world');
  assert.deepEqual(plugin('call', 'workbench.ticket', '{"id":7,"title":"Fix"}'), { label: '[7] Fix' });
  assert.deepEqual(plugin('list', '--cwd', tempDir(t, 'codico-peer-')), []);
  plugin('revoke', 'workbench', 'command:slug');
  assert.match(denied('run', 'workbench.slug'), /permission denied/);
  const updated = plugin('update', copy);
  assert.notEqual(updated.sha256, pkg.sha256);
  assert.deepEqual(updated.grants, []);
  plugin('remove', 'workbench');
  assert.deepEqual(plugin('list'), []);
});

test('Plugin provider receives only granted tools and completes a native call through the agent', t => {
  const { plugin, agent, exec } = fixture(t);
  const model = 'plugin:workbench.demo/local';
  plugin('install', sample);
  const result = exec('agent', '--no-stdin', '--no-session', '--model', model, '--yes', 'Hi');
  assert.notEqual(result.status, 0);
  assert.match(result.stderr + result.stdout, /permission denied/);
  plugin('grant', 'workbench', 'provider:demo');
  assert.match(agent(model).at(-1).text, /Grant tool/);
  plugin('grant', 'workbench', 'tool:slug');
  const events = agent(model);
  assert.equal(events.find(e => e.type === 'toolResult').text, 'hello-codico');
  assert.equal(events.at(-1).text, 'Slug is hello-codico');
});

test('Plugin before hooks veto changes, after hooks see the result and turn integrations run', t => {
  const { plugin, agent, bundle, cwd } = fixture(t);
  plugin('install', bundle(`
    codico.registerProvider({name:'demo',description:'demo'}, ({history}) => {
      const last = history.at(-1);
      return last.role === 'tool' ? last.content : {calls:[{name:'write_file',arguments:{filepath:'note.txt',content:'hello'}}]};
    });
    codico.registerHook({name:'guard',description:'guard',event:'beforeEdit'}, ({subject}) => subject === 'note.txt' ? 'protected' : '');
    codico.registerHook({name:'audit',description:'audit',event:'afterEdit'}, ({output}) => 'checked ' + output);
    codico.registerIntegration({name:'summary',description:'summary',event:'turnEnd'}, ({steps}) => {throw Error('notified ' + steps)});
  `));
  plugin('grant', 'spec', 'provider:demo', 'hook:guard', 'hook:audit', 'integration:summary');
  const run = () => agent('plugin:spec.demo/model', '--allow-commands', '--yes');
  const denied = run();
  assert.match(denied.at(-1).text, /Denied: spec.guard: protected/);
  assert.equal(fs.existsSync(path.join(cwd, 'note.txt')), false);
  assert.ok(denied.some(e => e.text?.includes('notified 2')));
  plugin('revoke', 'spec', 'hook:guard');
  assert.match(run().at(-1).text, /checked Wrote/);
  assert.equal(fs.readFileSync(path.join(cwd, 'note.txt'), 'utf8'), 'hello');
});

test('Plugin guest has no Node globals, limits loops and rejects network before dispatch', t => {
  const { plugin, denied, bundle } = fixture(t);
  plugin('install', bundle(`
    codico.registerCommand({name:'globals',description:'globals'}, async () => [typeof process, typeof require, typeof fetch, typeof Buffer]);
    codico.registerCommand({name:'loop',description:'loop'}, () => {while(true){}});
    codico.registerIntegration({name:'api',description:'api',event:'manual'}, async request => await codico.http(request));
  `, { network: ['https://localhost'] }));
  plugin('grant', 'spec', 'command:globals', 'command:loop', 'integration:api');
  assert.deepEqual(plugin('run', 'spec.globals'), Array(4).fill('undefined'));
  assert.match(denied('run', 'spec.loop'), /limit/);
  const request = data => denied('call', 'spec.api', JSON.stringify(data));
  assert.match(request({ url: 'https://localhost/' }), /Missing plugin permission net/);
  plugin('grant', 'spec', 'net:https://localhost');
  assert.match(request({ url: 'https://localhost.other.com/' }), /Missing plugin permission net/);
  assert.match(request({ url: 'https://localhost/', bearer: true }), /Missing plugin permission token/);
  assert.match(request({ url: 'https://localhost/' }), /loopback/);
});

test('Plugin packages reject unsupported versions, bad names, duplicate entries and modified snapshots', t => {
  const { plugin, denied, bundle, home } = fixture(t);
  const source = "codico.registerCommand({name:'ok',description:'ok'}, () => 'ok');";
  assert.match(denied('check', bundle(source, { sdk: 2 })), /sdk/);
  assert.match(denied('install', bundle(source, { id: '../oops' })), /id/);
  assert.match(denied('install', bundle(source + source)), /Duplicate/);
  plugin('install', bundle(source));
  plugin('grant', 'spec', 'command:ok');
  const root = path.join(home, 'plugins');
  const file = path.join(root, fs.readdirSync(root)[0], 'pkg-spec.json');
  const data = JSON.parse(fs.readFileSync(file));
  fs.writeFileSync(file, JSON.stringify({ ...data, source: source + ' ' }));
  assert.match(denied('run', 'spec.ok'), /Invalid plugin snapshot/);
});

test('Plugin slash commands work in chat and revocation reaches an open session', async t => {
  const { start, fakeModel, KEYS } = require('./helpers/terminalSession');
  const { plugin, cwd, home } = fixture(t);
  plugin('install', sample);
  plugin('grant', 'workbench', 'command:slug');
  const { url, requests } = await fakeModel(t, () => ({ text: 'unexpected model call' }));
  const cli = start(t, { url, cwd, home, env: { CODICO_CONFIG: path.join(home, 'config.json') } });
  await cli.until(/\? shortcuts/);
  await cli.type('/workbench.slug Fresh Start', KEYS.enter);
  await cli.until(/fresh-start/);
  plugin('revoke', 'workbench');
  await cli.type('/workbench.slug New Title', KEYS.enter);
  await cli.until(/permission revoked/);
  assert.equal(requests.length, 0);
});

test('Plugin HTTPS forwards only a granted bearer token and resumes async handlers with data', t => {
  const { plugin, bundle, home, env } = fixture(t);
  const mock = path.join(home, 'mock.cjs');
  fs.writeFileSync(mock, `
    const { EventEmitter } = require('node:events');
    const { Readable } = require('node:stream');
    const assert = require('node:assert/strict');
    require('node:dns').promises.lookup = async () => [{ address: '1.1.1.1', family: 4 }];
    require('node:https').request = (url, opts, done) => {
      assert.equal(url.origin, 'https://service.test');
      assert.equal(opts.headers.Authorization, 'Bearer fixture-only');
      assert.equal(typeof opts.lookup, 'function');
      const req = new EventEmitter();
      req.end = body => done(Object.assign(Readable.from([Buffer.from(body)]), {statusCode: 202}));
      return req;
    };
  `);
  env.NODE_OPTIONS = '--require ' + JSON.stringify(mock);
  env.CODICO_PLUGIN_SPEC_TOKEN = 'fixture-only';
  plugin('install', bundle(`
    codico.registerIntegration({name:'send', description:'send', event:'manual'}, async input => {
      const result = await codico.http({url:'https://service.test/report', method:'POST', bearer:true, body:JSON.stringify(input)});
      return { status: result.status, message: JSON.parse(result.body).message };
    });
  `, { network: ['https://service.test'] }));
  plugin('grant', 'spec', 'integration:send', 'net:https://service.test', 'token:https://service.test');
  assert.deepEqual(plugin('call', 'spec.send', '{"message":"hello"}'), { status: 202, message: 'hello' });
});
