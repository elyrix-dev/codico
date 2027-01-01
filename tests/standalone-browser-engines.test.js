'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const exec = require('node:util').promisify(require('node:child_process').execFile);
const { CliBrowser, parseCliArgs } = require('../packages/cli');
const { jobFlags } = require('../out/standalone/cli');
const { browserExecutable } = require('../out/standalone/browserEngine');
const { PermissionPolicy } = require('../out/standalone/risk');
const { tempDir, fakeModel } = require('./helpers/terminalSession');

const bin = path.resolve(__dirname, '../packages/cli/bin/codico.js');
const signal = new AbortController().signal;
const allow = async () => true;
const engines = { chromium:/Chrome\//, firefox:/Firefox\//, webkit:/Version\/.*Safari\// };

test('browser selection is explicit and survives worker flags while the old SDK signature keeps Chromium', () => {
  assert.equal(new CliBrowser(allow,'my-chrome').engine,'chromium');
  assert.equal(new CliBrowser(allow).engine,'chromium');
  assert.throws(() => new CliBrowser(allow,{engine:'constructor'}),/Browser engine/);
  assert.throws(() => parseCliArgs(['agent','check','--browser-engine','webkit']),/requires --allow-browser/);
  assert.throws(() => parseCliArgs(['agent','check','--allow-browser','--browser-engine','safari']),/Browser engine/);
  for (const engine of Object.keys(engines)) {
    const opts = parseCliArgs(['agent','check','--allow-browser','--browser-local','--browser-engine',engine,'--browser-path','custom']);
    assert.equal(opts.browserEngine,engine);
    const worker = parseCliArgs(['agent','again',...jobFlags(opts)]);
    assert.ok(worker.allowBrowser && worker.browserLocal);
    assert.equal(worker.browserEngine,engine);
    assert.equal(worker.browserPath,path.resolve('custom'));
  }
});

test('each engine has its own executable override', t => {
  for (const [name,engine] of [['CHROME','chromium'],['FIREFOX','firefox'],['WEBKIT','webkit']]) {
    const key = 'CODICO_'+name+'_PATH';
    const old = process.env[key];
    t.after(() => { if (old === undefined) delete process.env[key]; else process.env[key] = old; });
    process.env[key] = '/custom/' + engine;
  }
  for (const engine of Object.keys(engines)) assert.equal(browserExecutable(engine),'/custom/'+engine);
  delete process.env.CODICO_FIREFOX_PATH;
  assert.equal(browserExecutable('firefox'),undefined);
});

test('the packaged CLI previews matching browser downloads and validates the saved preference', async t => {
  const cwd = tempDir(t,'codico-browser-config-');
  const env = {...process.env,CODICO_CONFIG:path.join(cwd,'config.json')};
  const run = async (...args) => (await exec(process.execPath,[bin,...args],{cwd,env,timeout:30000})).stdout;
  const preview = await run('browser','install','firefox','webkit','--dry-run');
  assert.match(preview,/Firefox/i);
  assert.match(preview,/WebKit/i);
  await assert.rejects(run('browser','install','--help-me'),/Browser engine/);
  await run('config','set','browserEngine','webkit');
  await assert.rejects(run('config','set','browserEngine','other'),/Browser engine/);
  assert.equal((await run('config','get','browserEngine')).trim(),'webkit');
});

test('policy and approval run before launching, with no silent fallback to another engine', async t => {
  const folder = tempDir(t,'codico-browser-missing-');
  for (const engine of Object.keys(engines)) {
    let calls = 0;
    const browser = new CliBrowser(async () => ++calls > 1, {engine,executablePath:path.join(folder,'missing')});
    t.after(() => browser.close());
    const navigate = url => browser.execute({type:'browser_navigate',url},signal);
    assert.match(await navigate('file:///example'),/^Denied/);
    assert.match(await navigate('http://127.0.0.1:8000'),/^Denied/);
    assert.equal(calls,0);
    browser.allowOrigin('http://127.0.0.1:8000');
    assert.match(await navigate('http://user:pass@127.0.0.1:8000'),/^Denied/);
    assert.match(await browser.execute({type:'browser_screenshot',baseline:'../wrong'},signal),/^Denied/);
    assert.equal(calls,0);
    assert.match(await navigate('http://127.0.0.1:8000'),/not approved/);
    await assert.rejects(navigate('http://127.0.0.1:8000'),new RegExp('Cannot launch '+engine+'.*missing'));
  }
});

async function fixture(t) {
  const hits = [];
  const server = http.createServer((req,res) => {
    hits.push(req.url);
    if (req.url === '/redirect') { res.writeHead(302,{location:'/unexpected'}); res.end(); return; }
    res.setHeader('content-type','text/html');
    res.end('<body><h1>Test app</h1><p id="engine"></p><input id="name"><button id="submit">Add</button><output></output>' +
      '<script>document.querySelector("#engine").textContent=navigator.userAgent;' +
      'document.querySelector("#submit").onclick=()=>{document.querySelector("output").textContent=' +
      'document.querySelector("#name").value + prompt("Suffix?")};</script>' +
      (req.url === '/policy' ? '<script src="/redirect"></script><script src="http://localhost:'+server.address().port+'/blocked"></script>' : '') +
      '</body>');
  });
  await new Promise(resolve => server.listen(0,'127.0.0.1',resolve));
  t.after(() => {server.closeAllConnections();server.close();});
  return {origin:'http://127.0.0.1:'+server.address().port,hits};
}

const live = {skip: process.env.CODICO_TEST_BROWSER_ENGINES !== '1' && 'set CODICO_TEST_BROWSER_ENGINES=1 with all Playwright engines installed'};
for (const [engine,ua] of Object.entries(engines)) {
  test(engine+' drives the page and compares its own visual baselines under a domain policy',live,async t => {
    const folder = tempDir(t,'codico-browser-'+engine+'-');
    const {origin,hits} = await fixture(t);
    const policy = new PermissionPolicy(folder,[{kind:'domain',effect:'allow',pattern:'127.0.0.1'}]);
    const browser = new CliBrowser(allow,{engine,executablePath:browserExecutable(engine)},false,folder,policy);
    t.after(() => browser.close());
    const run = (type,args = {}) => browser.execute({type,...args},signal);
    browser.allowOrigin(origin);
    assert.match(await run('browser_navigate',{url:'http://localhost:8000'}),/^Denied/);
    assert.match(await run('browser_navigate',{url:origin+'/policy'}),ua);
    assert.ok(hits.includes('/redirect'));
    assert.ok(!hits.includes('/unexpected') && !hits.includes('/blocked'));
    assert.match(await run('browser_type',{selector:'#name',text:'Codico'}),/Typed/);
    assert.match(await run('browser_click',{selector:'#submit',dialog:'!'}),/Suffix/);
    assert.match(await run('browser_expect',{selector:'output',text:'Codico!'}),/PASSED/);
    assert.match(await run('browser_get_text',{selector:'output'}),/Codico!/);
    const snapshot = {selector:'#submit',baseline:'submit'};
    assert.match(await run('browser_screenshot',snapshot),/Saved the baseline/);
    const file = path.join(folder,'.codico','visual',engine==='chromium'?'':engine,'submit.png');
    assert.equal(fs.readFileSync(file).toString('ascii',1,4),'PNG');
    assert.match(await run('browser_screenshot',snapshot),/no pixel differs/);
    await run('browser_close');
    assert.match(await run('browser_expect',{text:'Codico'}),/no page is open/);
  });
}

test('packaged CLI uses the configured engine, lets the flag win and never turns on browser access by default',live,async t => {
  const cwd = tempDir(t,'codico-browser-cli-');
  const {origin} = await fixture(t);
  const {url,requests} = await fakeModel(t,({steps,sent}) => {
    if (!sent.tools.some(tool => tool.function.name==='browser_navigate')) return {text:'disabled'};
    if (!steps) return {tool:['browser_navigate',{url:origin}]};
    return {text:'finished'};
  });
  const env = {...process.env,CODICO_CONFIG:path.join(cwd,'config.json')};
  fs.writeFileSync(env.CODICO_CONFIG,JSON.stringify({browserEngine:'firefox'}));
  const run = async (...args) => {
    const {stdout} = await exec(process.execPath,[bin,'agent','open site','--model','ollama/test-model','--ollama-url',url,
      '--no-stdin','--no-session','--json','--yes',...args],{cwd,env,timeout:40000});
    return stdout.trim().split('\n').map(line => JSON.parse(line));
  };
  assert.equal((await run()).at(-1).text,'disabled');
  for (const engine of ['firefox','webkit']) {
    const events = await run('--allow-browser','--browser-local',...(engine==='firefox'?[]:['--browser-engine',engine]));
    assert.match(events.find(e => e.type==='toolResult').text,engines[engine]);
    assert.match(requests.at(-1).messages[0].content,new RegExp('Browser tools run in '+engine));
  }
});
