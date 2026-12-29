'use strict';
// The agents of a team talk to each other and to the lead, without going through it: a question, its answer, a message
// to the lead that ends its wait. The agents follow a script instead of a model.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const m = require('../dist/standalone.js');

function tempDir(t, prefix) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 }));
  return dir;
}

/**
 * A team whose agents follow `scripts[name]`. A script gets its messages as they come (`next` waits for one),
 * can see the others (`roster`) and send (`send`); what it returns is its report.
 */
function makeTeam(t, scripts) {
  const home = tempDir(t, 'codico-peers-');
  const told = [];
  const team = new m.Team({
    checkpoints: new m.Checkpoints(home, path.join(home, 'store')), folder: path.join(home, 'agents'), most: () => 4, model: role => `model-for-${role}`,
    runner(agent) {
      const inbox = [];
      let arrived;
      return {
        steer(text) { inbox.push(text); arrived?.(); },
        takePendingSteers: () => inbox.splice(0),
        run: text => scripts[agent.name]({
          text, inbox,
          next: () => new Promise(resolve => { if (inbox.length) { resolve(); } else { arrived = resolve; } }),
          roster: () => team.memberCall(agent, { type: 'team', action: 'agents' }),
          send: (worker, said) => team.memberCall(agent, { type: 'team', action: 'send', worker, text: said }),
          call: args => team.memberCall(agent, { type: 'team', ...args }),
        }),
      };
    },
    approve: async () => ({ approved: true }), allowed: () => undefined, brought: () => {}, changed: () => {}, say: () => {},
    told: (from, to, text) => told.push([from.name, to, text]),
  });
  t.after(() => team.close());
  return { team, told };
}
const lead = (team, args) => team.run({ type: 'team', ...args }, new AbortController().signal);
const start = (team, name, text) => lead(team, { action: 'start', role: 'explorer', name, text });

test('the agents of a team see each other and talk: a question, its answer, and a message to the lead that ends its wait', async t => {
  const seen = {};
  const { team, told } = makeTeam(t, {
    async backend({ next, inbox, send }) {
      await next();
      seen.question = inbox.shift();
      seen.answered = await send('frontend', 'Port 4100, under /api.');
      return 'Serves the API on port 4100.';
    },
    async frontend({ roster, send, next, inbox }) {
      seen.roster = await roster();
      seen.asked = await send('backend', 'Which port does the API use?');
      await next();
      seen.answer = inbox.shift();
      await send('lead', 'The API is on port 4100; the client uses it.');
      return 'The client calls the API on port 4100.';
    },
  });
  await start(team, 'backend', 'Serve the API.');
  await start(team, 'frontend', 'Write the client of the API.');
  const waited = await lead(team, { action: 'wait' });

  assert.match(seen.roster, /^\[team agents\] The lead is "lead"\.\n- backend \(explorer\): working\. Its task: Serve the API\./);
  assert.doesNotMatch(seen.roster, /- frontend/, 'not itself');
  assert.match(seen.asked, /^\[team send\] Sent to backend: it reads it at its next step\./);
  assert.match(seen.question, /^\[From frontend \(explorer\)\]\nWhich port does the API use\?\n\(If it asks something, answer with team send to "frontend"\.\)$/);
  assert.match(seen.answer, /^\[From backend \(explorer\)\]\nPort 4100, under \/api\./);
  assert.match(waited, /Messages from your agents \(answer with message\):\n- frontend \(explorer\): The API is on port 4100; the client uses it\./);
  assert.deepEqual(told.map(([from, to]) => `${from}→${to}`), ['frontend→backend', 'backend→frontend', 'frontend→lead']);
  const backend = team.find('backend');
  assert.ok(backend.talk.blocks.some(block => block.kind === 'you' && /\[From frontend\] Which port/.test(block.text)), 'in its conversation, for /agents');
  // Read once: the next call has none
  assert.doesNotMatch(await lead(team, { action: 'agents' }), /Messages from your agents/);
});

test('an agent that has finished reads no more messages, a name that is none is said, the lead gets its messages with any call, and talk has its limit', async t => {
  const seen = {};
  let release;
  const { team } = makeTeam(t, {
    async docs() { return 'Read the docs: they cover the API.'; },
    async asker({ send, call }) {
      seen.finished = await send('docs', 'Do the docs cover the API?');
      seen.nobody = await send('nobody', 'Hello?');
      seen.empty = await send('docs', '  ');
      seen.self = await send('asker', 'Me?');
      seen.notMine = await call({ action: 'start', name: 'more', text: 'More work.' });
      await send('lead', 'Done reading.');
      await new Promise(resolve => { release = resolve; });
      return 'Asked around.';
    },
    async chatty({ send }) {
      const answers = [];
      for (let i = 0; i < 101; i++) { answers.push(await send('lead', `message ${i}`)); }
      seen.last = answers.at(-1);
      return 'Talked.';
    },
  });
  await start(team, 'docs', 'Read the docs.');
  await lead(team, { action: 'wait', workers: ['docs'] });
  await start(team, 'asker', 'Ask the others.');
  while (!release) { await new Promise(resolve => setTimeout(resolve, 10)); }

  assert.match(seen.finished, /^\[team send\] docs has finished, and reads no more messages\. Its report: Read the docs: they cover the API\. If you need more from it, tell the lead\./);
  assert.match(seen.nobody, /^\[team send\] ERROR: no agent "nobody"\. The lead is "lead"\.\n- docs \(explorer\): finished\./);
  assert.match(seen.empty, /ERROR: give the message in "text"\./);
  assert.match(seen.self, /ERROR: that is you\./);
  assert.match(seen.notMine, /ERROR: you can use "agents", "send", "tasks" and "task"\. The lead starts the agents/);
  assert.match(team.unfinished(), /asker is still working\.[\s\S]*A message from your agents waits for you: team \(action agents\) shows it\./);
  const roster = await lead(team, { action: 'agents' });
  assert.match(roster, /^\[team agents\] The agents:\n- docs \(explorer\): finished\. Its task: Read the docs\.\n  Its report: Read the docs: they cover the API\.\n- asker \(explorer\): working/);
  assert.match(roster, /Messages from your agents \(answer with message\):\n- asker \(explorer\): Done reading\.$/);
  release();
  await lead(team, { action: 'wait', workers: ['asker'] });

  // What it sends comes with the lead's calls: the start itself, the wait it ends, and the next one
  const started = await start(team, 'chatty', 'Talk a lot.');
  const first = await lead(team, { action: 'wait', workers: ['chatty'] });
  while (team.find('chatty').state !== 'done') { await new Promise(resolve => setTimeout(resolve, 10)); }
  assert.match(seen.last, /ERROR: 100 messages have been sent in this team, which is the most/);
  const rest = await lead(team, { action: 'agents' });
  const count = text => (text.match(/- chatty \(explorer\): message \d+/g) ?? []).length;
  assert.equal(count(started) + count(first) + count(rest), 99, 'asker\'s message counts too: 100 in all, each read once');
});

test('what an agent of a team is given: the two actions, and who it is', () => {
  assert.deepEqual(m.MEMBER_TEAM_DEFINITION.inputSchema.properties.action.enum, ['agents', 'send', 'tasks', 'task']);
  assert.equal(m.MEMBER_TEAM_DEFINITION.name, 'team');
  assert.match(m.memberPrompt('backend'), /^\[Team\]\nYou are "backend"\. With the team tool you see the other agents/);
  assert.match(m.leadPrompt(4), /The agents can talk to each other .* and to you\. Their messages to you come with wait; answer with message\./);
});
