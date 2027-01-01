'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const fs = require('node:fs');
const { execFile } = require('node:child_process');
const execute = require('node:util').promisify(execFile);
const { fakeModel, tempDir } = require('./helpers/terminalSession');
const { createCodicoAgent, parseCliArgs } = require('../packages/cli');
const cli = path.resolve(__dirname, '../packages/cli/bin/codico.js');
const schema = {
  type: 'object', additionalProperties: false, required: ['items'],
  properties: { items: { type: 'array', minItems: 1, items: { $ref: '#/definitions/item' } } },
  definitions: { item: { type: 'integer', minimum: 1 } },
};

async function fixture(t, respond) {
  const cwd = tempDir(t, 'codico-output-');
  const home = tempDir(t, 'codico-output-home-');
  const { url, requests } = await fakeModel(t, respond);
  const env = {...process.env, HOME: home, USERPROFILE: home, CODICO_CONFIG: path.join(home, 'config.json')};
  const run = async (...args) => {
    const child = execute(process.execPath, [cli, 'agent', '--model', 'ollama/test-model', '--ollama-url', url,
      '--no-stdin', 'Extract items', ...args], {env, cwd: home, timeout: 30000});
    return child.then(result => ({...result,code:0}), error => error);
  };
  return {cwd,requests,run:(...args) => run('--cwd',cwd,...args)};
}

test('schema options only apply to one-shot tasks and reject ambiguous input', () => {
  for (const args of [
    ['chat','--json-schema','{}'], ['pipeline','run','test','--json-schema','{}'],
    ['agent','task','--schema-retries','1'], ['agent','task','--json-schema','{}','--schema-retries','4'],
    ['agent','task','--json-schema','{}','--json-schema-file','other.json'],
  ]) assert.throws(() => parseCliArgs(args), /schema/i);
});

test('one-shot schema output is only one JSON value, with no tool chatter or extra requests', async t => {
  const {cwd,requests,run} = await fixture(t, ({steps}) => steps === 0
    ? {tool:['read_file',{filepath:'example.txt'}]} : {text:'```json\n{ "items": [1, 2] }\n```'});
  fs.writeFileSync(path.join(cwd,'example.txt'),'1, 2');
  fs.writeFileSync(path.join(cwd,'output.json'),'\uFEFF'+JSON.stringify(schema));
  const result = await run('--json-schema-file','output.json');
  assert.equal(result.code,0,result.stderr);
  assert.equal(result.stdout,'{"items":[1,2]}\n');
  assert.equal(requests.length,2);
  assert.match(requests[0].messages[0].content,/JSON Schema/);
  assert.match(requests[0].messages[0].content,/#\/definitions\/item/);
  assert.ok(requests[1].messages.some(m => m.role === 'tool' && m.content.includes('1, 2')));
});

test('JSONL ends with validated data and counts corrections without repeating tools', async t => {
  const {requests,run} = await fixture(t, ({sent}) => ({
    text: sent.tools?.length ? '{"items":["2"]}' : '{"items":[2]}',
    usage: {prompt_tokens:100,completion_tokens:10,total_tokens:110},
  }));
  const result = await run('--json','--json-schema',JSON.stringify(schema));
  assert.equal(result.code,0,result.stdout+result.stderr);
  const events = result.stdout.trim().split('\n').map(line => JSON.parse(line));
  const final = events.at(-1);
  assert.equal(final.type,'run_result');
  assert.ok(final.ok && final.session);
  assert.deepEqual(final.structured_output,{items:[2]});
  assert.equal(final.text,'{"items":[2]}');
  assert.equal(final.steps,2);
  assert.equal(final.usage.promptTokens,200);
  assert.equal(requests.length,2);
  assert.match(requests[1].messages.at(-1).content,/\/items\/0/);
  assert.ok(!requests[1].tools?.length);
  assert.deepEqual(events.filter(e => e.type === 'text').map(e => e.text),[final.text]);
});

test('bad schemas fail before any model request or worktree creation', async t => {
  const {requests,run} = await fixture(t, () => ({text:'unexpected'}));
  for (const raw of ['@missing.json','{','[]','{"type":"unknown"}','{"$ref":"https://example.org/schema"}','{"$async":true}']) {
    const result = await run('--json-schema',raw,'--worktree');
    assert.equal(result.code,64);
    assert.match(result.stderr,/schema/i);
    assert.equal(result.stdout,'');
  }
  assert.equal(requests.length,0);
});

test('schema errors fail scripts cleanly, never emitting a candidate as a final answer', async t => {
  const {cwd,requests,run} = await fixture(t, () => ({text:'{"items":[-1]}'}));
  fs.writeFileSync(path.join(cwd,'output.json'),JSON.stringify(schema));
  const failed = await run('--json-schema','@output.json','--json','--schema-retries','0');
  assert.equal(failed.code,1);
  const events = failed.stdout.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(events.at(-1).type,'run_result');
  assert.equal(events.at(-1).ok,false);
  assert.match(events.at(-1).error,/\/items\/0/);
  assert.ok(!('structured_output' in events.at(-1)));
  assert.equal(events.at(-1).text,'');
  assert.equal(requests.length,1);
  const plain = await run('--json-schema',JSON.stringify(schema),'--max-steps','1');
  assert.equal(plain.code,1);
  assert.equal(plain.stdout,'');
  assert.match(plain.stderr,/validation/);
  assert.equal(requests.length,2);
});

function agent(t, responses, options = {}) {
  const calls = [], events = [];
  const instance = createCodicoAgent({
    cwd:tempDir(t,'codico-sdk-output-'),model:'test',onEvent:event => events.push(event),
    outputSchema:schema, ...options,
    async *stream(history, tools) {
      calls.push({tools,history});
      const answer = responses.shift();
      if (typeof answer === 'string') yield { type:'content', text:answer };
      else yield* answer;
    },
  });
  return {instance, calls, events};
}

test('SDK preserves parsed data, null and false, validates 2020-12 and clears stale results', async t => {
  const outputSchema = { $schema:'https://json-schema.org/draft/2020-12/schema', anyOf:[
    { type:'array', prefixItems:[{type:'string',format:'email'}], minItems:1, items:false },
    { type:'null' }, { type:'boolean' },
  ] };
  const {instance} = agent(t,['["me@example.com"]','null','false','["bad"]'],{outputSchema,schemaRetries:0});
  assert.deepEqual(await instance.runStructured('extract'),['me@example.com']);
  assert.equal(await instance.runStructured('extract'),null);
  assert.equal(await instance.run('extract'),'false');
  assert.equal(instance.lastStructuredOutput,false);
  await assert.rejects(instance.runStructured('invalid'),/email/);
  assert.equal(instance.lastStructuredOutput,undefined);
});

test('structured SDK accepts JSON resembling a tool as data and rejects native calls during corrections', async t => {
  const data = {name:'write_file',arguments:{filepath:'skip.txt',content:'skip'}};
  const {instance,events,calls} = agent(t,[JSON.stringify(data),'not JSON',[{type:'native_tool',call:{id:'1',...data}}]],
    {permissions:'all',approve:async()=>true,outputSchema:{type:'object'}});
  assert.deepEqual(await instance.runStructured('report'),data);
  await assert.rejects(instance.run('wrong format'),/correction/);
  assert.equal(calls[2].tools.length,0);
  assert.ok(!events.some(e => ['toolStart','delta'].includes(e.type)));
  assert.ok(!fs.existsSync(path.join(instance.workspace.cwd,'skip.txt')));
});

test('SDK retries stay bounded, respect usage budgets and never coerce or silently strip fields', async t => {
  const {instance,calls} = agent(t,['{"items":[2],"extra":1}','{"items":["2"]}','{} {"items":[3]}'],{schemaRetries:2});
  await assert.rejects(instance.run('extract'),/one complete JSON/);
  assert.equal(calls.length,3);
  assert.equal(instance.lastStructuredOutput,undefined);
  const budgeted = agent(t,['bad',[{type:'usage',promptTokens:10},{type:'content',text:'{"items":[1]}'}]],{budget:{tokens:8}});
  await assert.rejects(budgeted.instance.run('extract'),/budget/);
  const unconfigured = agent(t,[],{outputSchema:undefined});
  await assert.rejects(unconfigured.instance.runStructured('extract'),/requires outputSchema/);
  assert.equal(unconfigured.calls.length,0);
});

test('only the lead is constrained, helpers may answer with prose', async t => {
  const {instance,calls} = agent(t,[
    [{type:'native_tool',call:{id:'delegate1',name:'delegate',arguments:{task:'Inspect code'}}}],
    'Found two items.',
    '{"items":[1,2]}',
  ]);
  assert.deepEqual(await instance.runStructured('extract'),{items:[1,2]});
  assert.equal(calls.length,3);
  assert.ok(calls[2].history.some(m => m.role==='tool' && m.content.includes('Found two items.')));
});

test('streamed schema answers withhold invalid candidates and respect cancellation during repair', async t => {
  const {instance} = agent(t,['bad','{"items":[3]}']);
  const events = [];
  for await (const event of instance.runStream('extract')) events.push(event);
  assert.deepEqual(events.filter(e => e.type==='text' || e.type==='delta').map(e => e.text),['{"items":[3]}']);
  const controller = new AbortController();
  const stopped = createCodicoAgent({cwd:instance.workspace.cwd,model:'test',outputSchema:schema,
    async *stream(_history,tools) {
      if (!tools.length) controller.abort();
      yield {type:'content',text:tools.length?'bad':'{"items":[3]}'};
    }});
  await assert.rejects(stopped.runStructured('extract',controller.signal),/abort|stopped/i);
  assert.equal(stopped.lastStructuredOutput,undefined);
});

test('daemon workers resolve schema files in the submitted project and retain parsed job results', async t => {
  const cwd = tempDir(t,'codico-schema-project-');
  const home = tempDir(t,'codico-schema-daemon-');
  const {url} = await fakeModel(t,() => ({text:'{"items":[42]}'}));
  const env = {...process.env,HOME:home,USERPROFILE:home,CODICO_CONFIG:path.join(home,'config.json')};
  const command = async (...args) => JSON.parse((await execute(process.execPath,[cli,...args,'--json'],{env,cwd:home,timeout:30000})).stdout);
  fs.writeFileSync(path.join(cwd,'items.json'),JSON.stringify(schema));
  await command('daemon','start');
  try {
    const {job} = await command('daemon','submit','extract','--cwd',cwd,'--model','ollama/test-model','--ollama-url',url,
      '--json-schema-file','items.json','--schema-retries','0');
    const end = Date.now()+30000;
    let state;
    do {
      await new Promise(resolve => setTimeout(resolve,200));
      state = await command('jobs','show',job.id);
    } while (state.status==='running' && Date.now()<end);
    assert.equal(state.status,'done',JSON.stringify(state));
    assert.deepEqual(state.result.structured_output,{items:[42]});
  } finally { await command('daemon','stop'); }
});
