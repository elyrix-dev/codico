'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const net = require('node:net');
const { execFile } = require('node:child_process');
const execute = require('node:util').promisify(execFile);
const { setTimeout: delay } = require('node:timers/promises');
const { tempDir, fakeModel } = require('./helpers/terminalSession');
const cli = path.resolve(__dirname, '../packages/cli/bin/codico.js');

async function until(get, description) {
  const end = Date.now()+30000;
  while (Date.now()<end) {
    const value = await get();
    if (value) return value;
    await delay(150);
  }
  assert.fail('Timed out waiting for '+description);
}

function fixture(t) {
  const home = tempDir(t, 'codico-daemon-home-');
  const cwd = tempDir(t, 'codico-daemon-a-');
  const other = tempDir(t, 'codico-daemon-b-');
  const env = {...process.env, HOME:home, USERPROFILE:home, CODICO_CONFIG:path.join(home,'config.json')};
  const run = async (...args) => (await execute(process.execPath,[cli,...args],{env,cwd,timeout:25000})).stdout;
  const daemon = async (...args) => JSON.parse(await run('daemon', ...args, '--json'));
  const owner = () => JSON.parse(fs.readFileSync(path.join(home,'daemon','owner.json'),'utf8'));
  // Poll the same authenticated transport without a fresh Node process for every observation.
  const poll = action => require('../out/standalone/daemonTransport').request(owner(),{action,args:[],cwd,filter:false});
  return {home,cwd,other,run,daemon,owner,poll};
}

test('packaged daemon owns one local endpoint, authenticates requests and recovers after a crash', async t=>{
  const {home,daemon,owner} = fixture(t);
  assert.deepEqual(await daemon('status'),{running:false});
  try {
    const [one,two] = await Promise.all([daemon('start'),daemon('start')]);
    assert.equal(one.pid,two.pid);
    const record = owner();
    assert.equal(record.pid,one.pid);
    assert.ok(!JSON.stringify(one).includes(record.id));
    if(process.platform!=='win32') assert.equal(fs.statSync(path.join(home,'daemon','owner.json')).mode & 0o077,0);
    await new Promise((resolve,reject)=>{
      const socket=net.createConnection({host:'127.0.0.1',port:record.port});
      socket.once('data',()=>socket.write('{"action":"stop"}\n'));
      socket.on('error',error=>{if(error.code!=='ECONNRESET')reject(error);});
      socket.on('close',resolve);
    });
    assert.equal((await daemon('status')).pid,one.pid);
    process.kill(one.pid,'SIGKILL');
    await until(async()=>!(await daemon('status')).running,'crashed daemon to disconnect');
    assert.equal((await daemon('start')).running,true);
    assert.notEqual(owner().id,record.id);
  } finally {await daemon('stop');}
  assert.deepEqual(await daemon('status'),{running:false});
});

test('daemon keeps jobs and approvals across restart, shares session history and respects workspace policy', async t=>{
  const {cwd,other,run,daemon,poll} = fixture(t);
  const {url,requests} = await fakeModel(t,({said,steps})=>{
    if (said.startsWith("[The user's request]")) return {text:'VERDICT: ok'};
    if (said.includes('save note') && steps===0) return {tool:['write_file',{filepath:'note.txt',content:'hello'}]};
    return {text:'I finished.'};
  });
  const flags=['--model','ollama/test-model','--ollama-url',url];
  const done = async id => until(async()=>{
    const job = (await poll('jobs')).jobs.find(j=>j.id===id);
    if (job?.status==='failed'||job?.status==='ended') assert.fail(await run('jobs','show',id));
    return job?.status==='done'&&job;
  }, 'job '+id);
  await daemon('start');
  try {
    const {job} = await daemon('submit','save note',...flags,'--allow-edits');
    const question = await until(async()=>(await poll('approvals')).approvals[0],'approval');
    assert.equal(question.id,job.id);
    assert.equal(question.kind,'write');
    assert.match(question.description,/note.txt/);
    assert.ok(!fs.existsSync(path.join(cwd,'note.txt')));
    const agents = (await daemon('agents')).agents;
    assert.ok(agents.some(a=>a.job===job.id&&a.source==='agent'));
    assert.equal((await daemon('approvals','--cwd',other)).approvals.length,0);
    await daemon('restart');
    assert.equal((await daemon('approvals')).approvals[0].seq,question.seq);
    await assert.rejects(daemon('answer',job.id,'old-sequence','yes'),/expired or changed/);
    assert.equal((await daemon('answer',job.id,question.seq,'yes')).approved,true);
    await assert.rejects(daemon('answer',job.id,question.seq,'no'),/expired|changed|answered/);
    const first = await done(job.id);
    assert.equal(fs.readFileSync(path.join(cwd,'note.txt'),'utf8'),'hello');
    assert.ok(first.session);
    await daemon('reply',job.id,'read the note');
    assert.equal((await done(job.id)).session,first.session);
    await run('permissions','deny','edit','note.txt','--cwd',other);
    const denied = await daemon('submit','save note',...flags,'--auto','--cwd',other);
    await done(denied.job.id);
    assert.ok(!fs.existsSync(path.join(other,'note.txt')));
    assert.ok(requests.some(req=>req.messages.some(m=>m.role==='tool'&&/deny rule/.test(m.content))));
    assert.equal((await daemon('sessions','--cwd',other)).sessions.length,1);
    const sessions=(await daemon('sessions')).sessions;
    assert.equal(sessions.length,2);
    assert.ok(sessions.every(s=>!('history' in s)));
    const resumed=await daemon('submit','continue reading',...flags,'--resume',first.session);
    assert.equal((await done(resumed.job.id)).session,first.session);
    assert.equal((await daemon('jobs','--cwd',other)).jobs.length,1);
    fs.writeFileSync(path.join(cwd,'note.txt'),'before');
    const cancel=await daemon('submit','save note',...flags,'--allow-edits');
    await until(async()=>(await poll('approvals')).approvals.length,'second approval');
    assert.equal((await daemon('cancel',cancel.job.id)).cancelling,true);
    await until(async()=>!(await poll('approvals')).approvals.length,'approval to disappear on cancel');
    assert.equal(fs.readFileSync(path.join(cwd,'note.txt'),'utf8'),'before');
  } finally {
    for(const ask of (await daemon('approvals')).approvals) await daemon('cancel',ask.id).catch(()=>{});
    await daemon('stop');
  }
});

test('schedules run detached across projects, with one dispatch per scheduled minute', async t=>{
  const {daemon,run,other,poll} = fixture(t);
  const {url} = await fakeModel(t,()=>({text:'scheduled'}));
  await run('schedule','add','* * * * *','read local files','--model','ollama/test-model','--ollama-url',url,'--cwd',other);
  await daemon('start');
  try {
    const {schedules} = await daemon('schedules');
    assert.equal(schedules.length,1);
    assert.ok(schedules[0].lastRun);
    assert.equal(schedules[0].cwd,other);
    assert.equal(schedules[0].args,undefined);
    await daemon('restart');
    const {jobs}=await daemon('jobs');
    assert.ok(jobs.length>=1);
    assert.ok(jobs.every(j=>j.schedule===schedules[0].id));
    const slots = new Set(jobs.map(j=>j.started.slice(0,16)));
    assert.equal(slots.size,jobs.length);
    await until(async()=>(await poll('jobs')).jobs.every(j=>j.status==='done'),'scheduled job to finish');
  } finally {await daemon('stop');}
});

test('interrupt targets one turn and cannot stop the next turn of a foreground agent', async t=>{
  const {daemon,poll,home,cwd} = fixture(t);
  const prior = process.env.CODICO_CONFIG;
  process.env.CODICO_CONFIG=path.join(home,'config.json');
  const {announceAgents} = require('../out/standalone/daemonPresence');
  let withdraw;
  try {
    await daemon('start');
    let controller = new AbortController();
    withdraw=announceAgents(()=>[{source:'chat',cwd,state:'working',model:'test',
      signal:controller.signal,interrupt:()=>controller.abort()}]);
    const [agent]=(await poll('agents')).agents;
    assert.ok(agent.turn);
    assert.equal((await daemon('interrupt',agent.turn)).interrupting,agent.turn);
    await until(()=>controller.signal.aborted,'turn interruption');
    controller=new AbortController();
    await until(async()=>(await poll('agents')).agents[0]?.turn,'next turn');
    await assert.rejects(daemon('interrupt',agent.turn),/No matching active turn/);
    assert.equal(controller.signal.aborted,false);
  } finally {
    withdraw?.();
    if(prior===undefined) delete process.env.CODICO_CONFIG;
    else process.env.CODICO_CONFIG=prior;
    await daemon('stop');
  }
});
