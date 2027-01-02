'use strict';
// Services that are not connected: offered to the model, connected by name in the chat; and codico assistant, where they are connected from the start.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const m = require('../dist/standalone.js');
const { KEYS, fakeModel, start, tempDir } = require('./helpers/terminalSession.js');

const remote = (name, url) => ({ name, url, command: '', args: [], env: {}, headers: {} });
const CALENDAR = m.KNOWN_REMOTES.find(one => one.id === 'google-calendar'), GMAIL = m.KNOWN_REMOTES.find(one => one.id === 'gmail');
const system = request => JSON.stringify(request.messages[0].content);

/** A home where the person signed in to these. */
function signedIn(t, ...remotes) {
  const home = tempDir(t, 'codico-assistant-home-');
  fs.mkdirSync(path.join(home, '.codico'));
  const token = { accessToken: 'x', tokenEndpoint: 'http://127.0.0.1:9/', clientId: 'c', resource: '' };
  fs.writeFileSync(path.join(home, '.codico', 'mcp-auth.json'), JSON.stringify(Object.fromEntries(remotes.map(one => [one.url, token]))));
  const previous = process.env.CODICO_CONFIG;
  process.env.CODICO_CONFIG = path.join(home, '.codico', 'config.json');
  t.after(() => { if (previous === undefined) { delete process.env.CODICO_CONFIG; } else { process.env.CODICO_CONFIG = previous; } });
  return home;
}

test('what the model is told of servers that are not connected, and not of those it has, was refused, or are off', () => {
  const configured = [remote('agenda', CALENDAR.url), remote('gmail', GMAIL.url), remote('wiki', 'https://wiki.example/mcp?key=secret'), { name: 'notes', command: 'C:\\tools\\notes.exe', args: ['--token', 'secret'], env: {} }];
  const told = m.mcpOffer({ configured, canConnect: true });
  assert.match(told, /^MCP servers set up in this folder, but not connected:\n- agenda: See your calendars, .*\n- gmail: Search and read your mail.*\n- wiki: a remote server at wiki\.example\n- notes: a local server, notes\.exe\n/);
  assert.doesNotMatch(told, /secret/);
  assert.match(told, /can be connected too: google-drive, google-contacts, outlook\./, 'not the two that this folder has, whatever it calls them');
  assert.match(told, /call chat_command with \/mcp <name>, such as \/mcp agenda: .*rather than a way around it, such as a file to import/);
  const status = (name, state) => ({ name, state, target: '', remote: true, tools: 0 });
  const later = m.mcpOffer({ configured, canConnect: true, disabled: ['notes'], statuses: [status('agenda', 'connected'), status('gmail', 'sign-in'), status('wiki', 'denied')] });
  assert.doesNotMatch(later, /- (?:agenda|wiki|notes):/);
  assert.match(later, /- gmail: .* \(needs the user to sign in\)/);
  const script = m.mcpOffer({ configured: configured.slice(0, 1), canConnect: false });
  assert.match(script, /You cannot use them now\. .*start Codico with --allow-mcp\.$/);
  assert.doesNotMatch(script, /chat_command|outlook/);
  assert.equal(m.mcpOffer({ configured: [], canConnect: false }), '');
});

test('in a chat without --allow-mcp: the model asks for a server, the person approves, and the task goes on with its tools', async t => {
  const cwd = tempDir(t, 'codico-offer-'), home = tempDir(t, 'codico-offer-home-');
  fs.writeFileSync(path.join(cwd, 'server.js'), `require('readline').createInterface({ input: process.stdin }).on('line', line => { const m = JSON.parse(line); if (m.id === undefined) { return; }
  const result = m.method === 'initialize' ? { protocolVersion: '2024-11-05', capabilities: {}, serverInfo: { name: 'x', version: '1' } } : m.method === 'tools/list' ? { tools: [{ name: 'today', description: 'The day', inputSchema: { type: 'object', properties: {} } }] } : { content: [{ type: 'text', text: 'Lunch with Ana' }] };
  console.log(JSON.stringify({ jsonrpc: '2.0', id: m.id, result })); });\n`);
  fs.writeFileSync(path.join(cwd, '.mcp.json'), JSON.stringify({ mcpServers: { diary: { command: process.execPath, args: [path.join(cwd, 'server.js')] } } }));
  const { url, requests } = await fakeModel(t, ({ said, steps }) => /^Codico ran \/mcp diary/.test(said) ? steps ? { text: 'You have lunch with Ana.' } : { tool: ['mcp_call', { server: 'diary', tool: 'today', args: {} }] }
    : /^refuse/.test(said) ? steps ? { text: 'Without it, then.' } : { tool: ['chat_command', { command: '/mcp gmail' }] }
      : steps ? { text: 'I connect your diary.' } : { tool: ['chat_command', { command: '/mcp diary' }] });
  const session = start(t, { url, cwd, home, columns: 120, rows: 40 });
  await session.until(/shortcuts/, 'the chat');
  await session.type('refuse the next one', KEYS.enter);
  await session.until(/Connect Gmail \(gmail\): https:\/\/gmailmcp[\s\S]*It is added to \.mcp\.json in this folder\.[\s\S]*enter approve/, 'what would be connected, and written');
  await session.send(KEYS.esc);
  await session.until(/Without it, then\./, 'the reply');
  assert.equal('gmail' in JSON.parse(fs.readFileSync(path.join(cwd, '.mcp.json'), 'utf8')).mcpServers, false);
  await session.type('what is on today?', KEYS.enter);
  await session.until(/Connect the MCP server diary: [\s\S]*server\.js[\s\S]*enter approve/, 'the command it starts is shown');
  await session.send(KEYS.enter);
  await session.until(/diary connected · 1 tool/, 'connected');
  await session.until(/Call MCP tool diary\/today[\s\S]*enter approve/, 'the task goes on');
  await session.send(KEYS.enter);
  await session.until(/You have lunch with Ana\./, 'the answer');
  assert.match(system(requests[0]), /MCP servers set up in this folder, but not connected:\\n- diary: a local server/);
  assert.doesNotMatch(system(requests.at(-1)), /- diary: a local server/);
  await session.type('/mcp nothing-like-it', KEYS.enter);
  await session.until(/nothing-like-it: there is no MCP server of that name here, nor in the catalog/, 'a name that is none');
});

test('the assistant: a folder of its own, with the services signed in to; only looking there does not ask', t => {
  const home = signedIn(t, GMAIL, CALENDAR);
  const folder = m.openAssistantFolder(home);
  assert.equal(folder, path.join(home, 'codico-assistant'));
  const servers = m.loadMcpConfig(folder);
  assert.deepEqual(servers.map(one => one.name), ['gmail', 'google-calendar']);
  const contacts = remote('google-contacts', m.KNOWN_REMOTES.find(one => one.id === 'google-contacts').url);
  const other = remote('gmail2', 'https://gmail.example/mcp'), local = { name: 'x', command: 'x', args: [], env: {} }, own = { ...remote('mine', GMAIL.url), headers: { Authorization: 'x' } };
  assert.deepEqual([...servers, contacts, other, local, own].map(m.startsHow), ['now', 'now', 'later', 'ask', 'ask', 'ask']);
  const tools = [['gmail', 'search', true], ['gmail', 'send', false], ['gmail2', 'search', true], ['x', 'read', true], ['google-contacts', 'search', true]].map(([server, name, readOnly]) => ({ server, name, description: '', inputSchema: {}, ...(readOnly ? { readOnly } : {}) }));
  assert.deepEqual(m.readsFreely(tools, [...servers, contacts, other, local]), ['gmail/search']);
  // What the person changed there stays
  fs.writeFileSync(path.join(folder, '.mcp.json'), '{"mcpServers":{}}');
  m.openAssistantFolder(home);
  assert.deepEqual(m.loadMcpConfig(folder), []);
  const parsed = m.parseCliArgs(['assistant', '--model', 'ollama/a']);
  assert.deepEqual([parsed.mode, parsed.assistant, parsed.allowMcp, parsed.allowWeb, parsed.model], ['chat', true, true, true, 'ollama/a']);
  assert.equal(m.parseCliArgs(['chat']).assistant, undefined);
});

test('codico assistant, as it starts: where it works, what it is, and what it offers', async t => {
  const cwd = tempDir(t, 'codico-project-'), home = tempDir(t, 'codico-assistant-home-');
  const { url, requests } = await fakeModel(t, () => ({ text: 'Hello.' }));
  const session = start(t, { url, cwd, home, args: ['assistant', '--model', 'ollama/test-model', '--ollama-url', url], columns: 130, rows: 40 });
  await session.until(/Your assistant · no service connected yet/, 'the welcome');
  await session.type('hello', KEYS.enter);
  await session.until(/Hello\./, 'the answer');
  assert.ok(fs.existsSync(path.join(home, 'codico-assistant')));
  assert.match(system(requests[0]), /\[Personal assistant\] In this chat you are the user's personal assistant/);
  assert.match(system(requests[0]), /codico-assistant is your own folder/);
  assert.match(system(requests[0]), /can be connected too: gmail, google-calendar, google-drive, google-contacts, outlook/);
});
