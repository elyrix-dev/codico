'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const { EventEmitter } = require('node:events');
const { tempDir } = require('./helpers/terminalSession');
const { PermissionPolicy } = require('../out/standalone/risk');
const { CliWeb, CliBrowser, StdioMcp } = require('../dist/standalone');
const { pluginHttp } = require('../out/standalone/plugins/http');
const bin = path.resolve(__dirname, '../packages/cli/bin/codico.js');
const rule = (effect, kind, pattern) => ({ effect, kind, pattern });
const signal = new AbortController().signal;

function fixture(t) {
  const cwd = tempDir(t, 'risk-');
  const home = tempDir(t, 'risk-home-');
  const env = { ...process.env, HOME: home, USERPROFILE: home, CODICO_CONFIG: path.join(home, 'config.json') };
  const exec = (...args) => {
    const child = spawnSync(process.execPath, [bin, ...args, '--json'], { cwd, env, encoding: 'utf8', timeout: 30000 });
    assert.ifError(child.error);
    return child;
  };
  const run = (...args) => {
    const result = exec(...args);
    assert.equal(result.status, 0, result.stderr + result.stdout);
    return JSON.parse(result.stdout.trim().split('\n').at(-1));
  };
  const permissions = (...args) => run('permissions', ...args);
  return { cwd, home, exec, run, permissions };
}

test('risk and rule precedence are independent of insertion order, including multi-file approvals', t => {
  const dir = tempDir(t, 'risk-check-');
  const policy = new PermissionPolicy(dir, [
    rule('allow', 'command', 'git push *'), rule('allow', 'command', 'npm test *'),
    rule('deny', 'command', 'git clean *'), rule('ask', 'command', 'npm test'),
    rule('allow', 'edit', 'src/**'), rule('deny', 'edit', 'src/private/**'),
    rule('allow', 'edit', 'src/private/key'), rule('ask', 'edit', 'src/ask.ts'),
  ]);
  assert.equal(policy.check('command', 'git status').risk, 'low');
  assert.equal(policy.check('command', 'npm test').decision, 'ask');
  assert.equal(policy.check('command', 'node --test tests/math.test.js').risk, 'medium');
  assert.equal(policy.check('command', 'node --test ../other.js').decision, 'ask');
  assert.equal(policy.check('command', 'node --test --import helper').decision, 'ask');
  assert.equal(policy.check('command', 'git push origin main').decision, 'ask');
  assert.equal(policy.check('command', 'npm test && git clean -fd').decision, 'deny');
  assert.equal(policy.check('command', 'npm test; echo done').decision, 'ask');
  assert.equal(policy.check('command', 'curl example.org').risk, 'high');
  assert.equal(policy.check('edit', 'src/a.ts').decision, 'allow');
  assert.equal(policy.check('edit', 'src/package.json').decision, 'ask');
  assert.equal(policy.check('edit', 'src2/b.ts').decision, 'default');
  assert.equal(policy.review({ files: ['src/a.ts', 'other.ts'] }).decision, 'default');
  assert.equal(policy.review({ files: ['src/a.ts', 'src/ask.ts'] }).decision, 'ask');
  assert.equal(policy.review({ files: ['src/ask.ts', 'src/other/../private/key'] }).decision, 'deny');
});

test('workspace rules persist in user settings, reject malformed policy and ignore project grants', t => {
  const { permissions, exec, cwd, home } = fixture(t);
  fs.mkdirSync(path.join(cwd, '.codico'));
  fs.writeFileSync(path.join(cwd, '.codico', 'permissions.json'), JSON.stringify({ rules: [rule('allow','command','git push')] }));
  assert.equal(permissions('check','command','git push').decision, 'ask');
  const { file } = permissions('path');
  assert.equal(path.dirname(path.dirname(file)), home);
  permissions('deny', 'domain', 'Example.COM.');
  assert.equal(permissions('check', 'domain', 'example.com').decision, 'deny');
  assert.deepEqual(permissions('list', '--cwd', tempDir(t, 'other-')).rules, []);
  assert.deepEqual(permissions('remove', 'deny', 'domain', 'example.com').rules, []);
  for (const [kind, pattern] of [['domain','*example.com'], ['domain','foo.com/path'], ['edit','../foo'], ['mcp','*']]) {
    assert.equal(exec('permissions','allow',kind,pattern).status, 1);
  }
  fs.writeFileSync(file, '{"rules":[{"effect":"alow"}]}');
  assert.match(exec('permissions','check','command','npm test').stderr, /Cannot read permission rules/);
  assert.match(exec('agent','--auto','--no-stdin','hello').stderr, /Cannot read permission rules/);
});

test('real CLI honors deny, ask and risk gates before Auto and --yes, preserving read-only mode', t => {
  const { cwd, run, permissions } = fixture(t);
  const manifest = { sdk: 1, id: 'risk', version: '1.0.0', description: 'Offline tool requests' };
  const source = `
    codico.registerProvider({name:'demo',description:'demo'}, ({history})=>{
      const last = history.at(-1);
      if(last.role === 'tool') return last.content;
      const task = history.find(m=>m.role==='user').content;
      return {calls:[task.includes('run-code') ? {name:'run_terminal',arguments:{command:'node -e "console.log(1234)"'}}
        : {name:'write_file',arguments:{filepath:task.includes('sensitive')?'package.json':'note.txt',content:'changed'}}]};
    });
  `;
  fs.writeFileSync(path.join(cwd,'provider.json'),JSON.stringify({manifest,source}));
  run('plugin','install','provider.json');
  run('plugin','grant','risk','provider:demo');
  const agent = (task, ...flags) => run('agent','--no-stdin','--no-session','--model','plugin:risk.demo/offline',task,...flags).text;
  assert.match(agent('run-code','--auto'), /high risk/);
  permissions('deny','command','node *');
  assert.match(agent('run-code','--auto'), /deny rule/);
  assert.match(agent('sensitive','--auto'), /high risk/);
  assert.equal(fs.existsSync(path.join(cwd,'package.json')), false);
  permissions('allow','edit','note.txt');
  assert.match(agent('edit','--ask'), /Denied|disabled|unavailable|not allowed|unknown|read.only/i);
  assert.equal(fs.existsSync(path.join(cwd,'note.txt')), false);
  permissions('ask','edit','note.txt');
  assert.match(agent('edit','--auto'), /ask rule/);
  permissions('deny','edit','note.txt');
  assert.match(agent('edit','--allow-edits','--yes'), /deny rule/);
  assert.equal(fs.existsSync(path.join(cwd,'note.txt')), false);
  permissions('remove','deny','edit','note.txt');
  permissions('remove','ask','edit','note.txt');
  assert.match(agent('edit','--allow-edits'), /Wrote/);
  assert.equal(fs.readFileSync(path.join(cwd,'note.txt'),'utf8'), 'changed');
});

test('domain allowlists use DNS boundaries, deny wins, and tools reject before approval or connection', async t => {
  const cwd = tempDir(t, 'policy-');
  const policy = new PermissionPolicy(cwd, [rule('allow','domain','*.example.org'),rule('deny','domain','private.example.org')]);
  policy.assertUrl('https://api.EXAMPLE.org.:443/v1');
  for (const host of ['example.org','private.example.org','notexample.org','example.org.invalid','user@api.example.org']) {
    assert.throws(() => policy.assertUrl('https://'+host), /Denied/);
  }
  const approve = async () => assert.fail('denied before approval');
  const web = new CliWeb(approve, undefined, policy);
  await assert.rejects(web.execute({type:'fetch_url',url:'https://example.org'},signal), /Denied/);
  await assert.rejects(web.execute({type:'web_search',query:'test'},signal), /Denied/);
  const browser = new CliBrowser(approve,undefined,true,cwd,policy);
  browser.allowOrigin('http://localhost');
  assert.match(await browser.execute({type:'browser_navigate',url:'http://localhost'},signal), /Denied/);
  const mcp = new StdioMcp(cwd,approve,new Set(),policy);
  assert.match((await mcp.connect([{name:'test',url:'https://example.org',args:[],env:{},command:''}],true))[0], /Denied/);
  assert.equal(mcp.statuses[0].state,'denied');
  await assert.rejects(pluginHttp({grants:['net:https://example.org']},{url:'https://example.org'},signal,policy), /Denied/);
});

test('a web redirect to a denied host never reaches DNS or a second HTTP request', async t => {
  const policy = new PermissionPolicy(process.cwd(), [rule('deny','domain','blocked.test')]);
  const web = new CliWeb(async()=>true, undefined, policy);
  t.mock.method(require('node:dns').promises,'lookup',async host=>{
    assert.equal(host,'start.test');
    return [{address:'8.8.8.8',family:4}];
  });
  const request = t.mock.method(require('node:https'),'request',(_url,_options,done)=>{
    const req = new EventEmitter();
    req.end = () => done({statusCode:302, headers:{location:'https://blocked.test/'},resume(){}});
    return req;
  });
  await assert.rejects(web.execute({type:'fetch_url',url:'https://start.test'},signal), /Denied: blocked.test/);
  assert.equal(request.mock.callCount(),1);
});

test('MCP tool rules refuse calls before dispatch, and exact grants still require server approval', async t => {
  const cwd = tempDir(t, 'risk-mcp-');
  const policy = new PermissionPolicy(cwd, [rule('deny','mcp','docs/write'),rule('allow','mcp','docs/read')]);
  const approvals = [];
  const mcp = new StdioMcp(cwd, async (_kind,text,always) => {
    approvals.push([text,always]);
    return text.startsWith('Start MCP server');
  },new Set(),policy,true);
  t.after(()=>mcp.close());
  fs.writeFileSync(path.join(cwd,'server.cjs'), `
    require('node:readline').createInterface({input:process.stdin}).on('line',line=>{
      const req=JSON.parse(line);
      if(req.id===undefined)return;
      const result = req.method==='initialize' ? {protocolVersion:'2024-11-05',capabilities:{}}
        : req.method==='tools/list' ? {tools:['read','write','other'].map(name=>({name,inputSchema:{type:'object',properties:{}}}))}
        : {content:[{type:'text',text:'invoked '+req.params.name}]};
      console.log(JSON.stringify({jsonrpc:'2.0',id:req.id,result}));
    });
  `);
  assert.deepEqual(await mcp.connect([{name:'docs',command:process.execPath,args:['server.cjs'],env:{}}]),[]);
  assert.match(await mcp.call('docs','write',{},signal), /Denied: deny rule/);
  assert.match(await mcp.call('docs','read',{},signal), /invoked read/);
  assert.match(await mcp.call('docs','other',{},signal), /not approved/);
  assert.equal(approvals.length,2);
  assert.ok(approvals.every(([,always])=>always));
});

const chrome = [process.env.CODICO_CHROME_PATH, '/usr/bin/google-chrome', '/usr/bin/chromium',
  '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'].find(file=>file&&fs.existsSync(file));
test('restricted browser loads an allowed page and blocks off-list subresources and redirects', {skip:!chrome}, async t=>{
  const hits = [];
  const server = require('node:http').createServer((req,res)=>{
    hits.push(req.url);
    if(req.url==='/redirect'){res.writeHead(302,{location:'/unexpected'});res.end();return;}
    res.setHeader('content-type','text/html');
    res.end('<body>Allowed page<script src="http://localhost:'+server.address().port+'/blocked.js"></script><script src="/redirect"></script></body>');
  });
  await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
  t.after(()=>{server.closeAllConnections();server.close();});
  const cwd = tempDir(t,'risk-browser-');
  const policy = new PermissionPolicy(cwd,[rule('allow','domain','127.0.0.1')]);
  const browser = new CliBrowser(async()=>true,chrome,true,cwd,policy);
  t.after(()=>browser.close());
  assert.match(await browser.execute({type:'browser_navigate',url:'http://127.0.0.1:'+server.address().port},signal), /Allowed page/);
  assert.ok(hits.includes('/redirect'));
  assert.ok(!hits.includes('/unexpected')&&!hits.includes('/blocked.js'));
});

test('approval callbacks receive normalized relative paths for writes, edits and multi-file changes', async t=>{
  const { NodeWorkspace } = require('../dist/standalone');
  const cwd = tempDir(t,'risk-paths-');
  const seen = [];
  const space = new NodeWorkspace(cwd,'edits',undefined,async (_kind,_description,request)=>{
    seen.push(request.files ?? request.filepath);
    return {approved:true};
  });
  const absolute = path.join(cwd,'nested','file.txt');
  await space.execute({type:'write_file',filepath:absolute,content:'first'},signal);
  await space.execute({type:'edit_file',filepath:'nested/../nested/file.txt',oldStr:'first',newStr:'second'},signal);
  await space.writeAll('Change files',new Map([[absolute,'third']]),signal);
  assert.deepEqual(seen,['nested/file.txt','nested/file.txt',['nested/file.txt']]);
});
