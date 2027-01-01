'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { execFile, spawn } = require('node:child_process');
const execute = require('node:util').promisify(execFile);
const { once } = require('node:events');
const fs = require('node:fs');
const path = require('node:path');
const { setTimeout: delay } = require('node:timers/promises');
const { tempDir, fakeModel } = require('./helpers/terminalSession');
const { devices } = require('../out/standalone/web/server');
const cli = path.resolve(__dirname, '../packages/cli/bin/codico.js');

async function until(get) {
  const end = Date.now() + 30000;
  while (Date.now() < end) {
    const value = await get();
    if (value) return value;
    await delay(150);
  }
  assert.fail('Timed out waiting for the web dashboard');
}

test('pairing replaces old links, expires unused ones and revokes each tab independently', () => {
  const auth = devices();
  const clock = Date.now;
  let now = clock();
  Date.now = () => now;
  try {
    const old = auth.issue();
    const code = auth.issue();
    assert.equal(auth.redeem(old),undefined);
    now += 120000;
    assert.equal(auth.redeem(code),undefined);
    const first = 'Bearer ' + auth.redeem(auth.issue());
    const second = 'Bearer ' + auth.redeem(auth.issue());
    assert.ok(auth.valid(first) && auth.valid(second));
    auth.revoke(first);
    assert.ok(!auth.valid(first) && auth.valid(second));
    now += 8*3600000;
    assert.ok(!auth.valid(second));
  } finally { Date.now = clock; }
});

test('packaged web dashboard pairs once, scopes projects and manages real daemon jobs', async t => {
  const home = tempDir(t,'codico-web-home-');
  const cwd = tempDir(t,'codico-web-project-');
  const other = tempDir(t,'codico-web-other-');
  const hidden = tempDir(t,'codico-web-hidden-');
  const env = {...process.env,HOME:home,USERPROFILE:home,CODICO_CONFIG:path.join(home,'config.json')};
  const run = async (...args) => (await execute(process.execPath,[cli,...args],{env,cwd,timeout:25000})).stdout;
  const { url } = await fakeModel(t,({said,steps}) => {
    if (said.startsWith("[The user's request]")) return {text:'VERDICT: ok'};
    if (said.includes('save note') && steps === 0) return {tool:['write_file',{filepath:'note.txt',content:'hello'}]};
    return {text:'Finished.'};
  });
  fs.writeFileSync(env.CODICO_CONFIG,JSON.stringify({model:'ollama/test-model',ollamaUrl:url}));
  await assert.rejects(run('dashboard','--web','--host','192.0.2.1'),/requires both/);
  await assert.rejects(run('dashboard','--web'),/daemon start/);
  const git = (...args) => execute('git',args,{cwd});
  await git('init');
  fs.writeFileSync(path.join(cwd,'note.txt'),'before');
  await git('add','note.txt');
  await git('-c','user.name=Tester','-c','user.email=test@example.com','commit','-m','init');
  const jobs = path.join(home,'jobs');
  fs.mkdirSync(jobs);
  fs.writeFileSync(path.join(jobs,'private.json'),JSON.stringify({id:'private',task:'secret task',cwd:hidden,args:['agent'],pid:1,started:new Date().toISOString()}));
  const { TaskBoard } = require('../dist/standalone.js');
  new TaskBoard(path.join(home,'boards','included.json'),{workspace:other}).add('lead',{title:'Shared task'});
  new TaskBoard(path.join(home,'boards','hidden.json'),{workspace:hidden}).add('lead',{title:'Other team'});
  await run('daemon','start');
  let server;
  async function open() {
    server = spawn(process.execPath,[cli,'dashboard','--web','--json','--project',other],{env,cwd,stdio:['ignore','pipe','pipe']});
    let stdout = '', stderr = '';
    server.stdout.on('data',x => stdout += x);
    server.stderr.on('data',x => stderr += x);
    await until(() => {
      if (server.exitCode !== null) assert.fail(stderr);
      return stdout.includes('\n');
    });
    const {origin,hash} = new URL(JSON.parse(stdout).url);
    assert.match(origin,/^http:\/\/127\.0\.0\.1:/);
    let authorization = '';
    const post = (body,headers = {}) => fetch(origin + '/api',{method:'POST',
      headers:{'content-type':'application/json',origin,authorization,...headers},body:JSON.stringify(body)});
    const api = async (action,values = {},status = 200) => {
      const result = await post({action,project:0,...values});
      const json = await result.json();
      assert.equal(result.status,status,JSON.stringify(json));
      return json;
    };
    const page = await fetch(origin);
    assert.match(page.headers.get('content-security-policy'),/frame-ancestors 'none'/);
    assert.doesNotMatch(await page.text(),/secret task/);
    const pair = {code:hash.slice(1)};
    await api('snapshot',{},401);
    assert.equal((await post({action:'pair',...pair},{origin:'https://example.org'})).status,403);
    authorization = 'Bearer ' + (await api('pair',pair)).token;
    await api('pair',pair,401);
    assert.equal((await post({action:'snapshot'},{origin:'https://example.org'})).status,403);
    assert.equal((await post({action:'snapshot',text:'x'.repeat(65536)})).status,413);
    return api;
  }
  async function close() {
    if (server && server.exitCode === null && !server.signalCode) {
      const exited = once(server,'exit');
      server.kill();
      await exited;
    }
  }
  try {
    let api = await open();
    const snapshot = await api('snapshot');
    // Windows temp directories can arrive through an 8.3 alias. The server shares canonical paths.
    assert.deepEqual(snapshot.projects,[cwd,other].map(folder => fs.realpathSync.native(folder)));
    assert.deepEqual(snapshot.boards.map(b => b.id),['included']);
    assert.ok(!JSON.stringify(snapshot).includes(path.basename(hidden)));
    assert.ok(!JSON.stringify(snapshot).includes('secret task'));
    await api('changes',{id:'private'},409);
    await api('submit',{task:'hi',project:2},409);
    await api('submit',{task:'hi',access:'auto'},409);
    await api('stop',{},409);
    const draft = await api('create',{task:'first'});
    const edited = await api('edit',{id:draft.id,task:'--auto save note',access:'edit'});
    await api('run',{id:draft.id},409);
    await close();
    api = await open();
    assert.equal((await api('snapshot')).drafts[0].id,edited.id);
    await api('run',{id:edited.id,project:1},409);
    const {id} = await api('run',{id:edited.id});
    await api('run',{id:edited.id},409);
    const ask = await until(async () => (await api('detail',{id})).ask);
    assert.match(ask.description,/note.txt/);
    assert.equal(fs.readFileSync(path.join(cwd,'note.txt'),'utf8'),'before');
    const active = await api('snapshot');
    assert.equal(active.jobs[0].task,'--auto save note');
    assert.ok(!('args' in active.jobs[0]));
    assert.ok(!JSON.stringify(active).includes(JSON.parse(fs.readFileSync(path.join(home,'daemon','owner.json'))).id));
    await api('answer',{id,seq:'stale',approve:true},409);
    await api('answer',{id,seq:ask.seq,approve:true});
    await api('answer',{id,seq:ask.seq,approve:true},409);
    const completed = async id => until(async () => {
      const job = await api('detail',{id});
      if (job.status === 'failed') assert.fail(job.answer);
      return job.status === 'done' && job;
    });
    const done = await completed(id);
    assert.match((await api('changes',{id})).patch,/\+hello/);
    assert.equal((await api('sessions')).sessions[0].id,done.session);
    await api('submit',{task:'continue',resume:done.session,project:1},409);
    const next = await api('submit',{task:'continue',resume:done.session});
    assert.equal((await completed(next.id)).session,done.session);
    const tree = await api('submit',{task:'save note',access:'edit',worktree:true});
    const pending = await until(async () => (await api('detail',{id:tree.id})).ask);
    await api('answer',{id:tree.id,seq:pending.seq,approve:false});
    const result = await completed(tree.id);
    assert.ok(result.reply);
    const original = (await api('snapshot')).jobs.find(j => j.id === tree.id);
    await api('reply',{id:tree.id,started:'old',task:'continue'},409);
    await api('reply',{id:tree.id,started:original.started,task:'continue'});
    assert.equal((await completed(tree.id)).session,result.session);
    assert.equal((await api('changes',{id:tree.id})).patch,'');
    await api('logout');
    await api('snapshot',{},401);
  } finally {
    await close();
    const {approvals} = JSON.parse(await run('daemon','approvals','--json'));
    for (const ask of approvals) await run('daemon','cancel',ask.id).catch(()=>{});
    await run('daemon','stop');
  }
});

const chrome = [process.env.CODICO_CHROME_PATH, '/usr/bin/google-chrome'].find(p => p && fs.existsSync(p));
test('browser pairs over HTTPS, shows approvals on mobile and renders task text safely', {skip: !chrome && 'set CODICO_CHROME_PATH'}, async t => {
  const home = tempDir(t,'codico-web-tls-');
  const cwd = tempDir(t,'codico-web-ui-');
  const env = {...process.env,HOME:home,USERPROFILE:home,CODICO_CONFIG:path.join(home,'config.json')};
  const key = path.join(home,'key.pem'), cert = path.join(home,'cert.pem');
  try { await execute('openssl',['req','-x509','-newkey','rsa:2048','-keyout',key,'-out',cert,'-nodes','-subj','/CN=127.0.0.1','-days','1']); }
  catch (error) { if (error.code === 'ENOENT') return t.skip('openssl unavailable'); throw error; }
  const jobs = path.join(home,'jobs');
  fs.mkdirSync(jobs);
  const started = new Date().toISOString();
  fs.writeFileSync(path.join(jobs,'waiting.json'),JSON.stringify({id:'waiting',task:'Review',args:[],cwd,pid:process.pid,started}));
  fs.writeFileSync(path.join(jobs,'waiting.ask.json'),JSON.stringify({seq:'one',kind:'command',description:'Run tests',command:'npm test',at:started}));
  const daemon = action => execute(process.execPath,[cli,'daemon',action],{env,cwd});
  await daemon('start');
  const server = spawn(process.execPath,[cli,'dashboard','--web','--json','--cert',cert,'--key',key],{env,cwd,stdio:['ignore','pipe','pipe']});
  let browser;
  try {
    let line = '';
    server.stdout.on('data',data => line += data);
    await until(() => line.includes('\n'));
    const {url} = JSON.parse(line);
    assert.match(url,/^https:/);
    browser = await require('playwright-core').chromium.launch({executablePath:chrome});
    const page = await browser.newPage({ignoreHTTPSErrors:true,viewport:{width:1250,height:690}});
    const errors = [];
    page.on('pageerror',error => errors.push(error.message));
    await page.goto(url);
    await page.click('#new');
    assert.equal(new URL(page.url()).hash,'');
    await page.fill('textarea','<img src=x> check this');
    await page.waitForSelector('#session:enabled');
    await page.click('#save');
    await page.waitForSelector('article[draggable=true]');
    assert.equal(await page.locator('article img').count(),0);
    await page.setViewportSize({width:375,height:812});
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= 375));
    await page.getByText('Review command').click();
    await page.getByText('npm test',{exact:true}).waitFor();
    await page.getByText('Approve once').click();
    await page.getByText('Approved',{exact:true}).waitFor();
    await page.click('#detail .close');
    await page.click('#logout');
    await page.waitForSelector('#notice');
    assert.equal(await page.evaluate(() => sessionStorage.getItem('codico')),null);
    assert.deepEqual(errors,[]);
  } finally {
    await browser?.close();
    if (server.exitCode === null && !server.signalCode) {
      const exited = once(server,'exit');
      server.kill();
      await exited;
    }
    await daemon('stop');
  }
});
