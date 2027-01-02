'use strict';
// Remote MCP servers as Google runs Gmail's: no session, a sign-in with the person's own client ID, and a question
// for the person in the middle of a call. A stand-in server plays Google; nothing here reaches it.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const m = require('../dist/standalone.js');

function tempDir(t, prefix) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function isolatedHome(t) {
  const home = tempDir(t, 'codico-home-');
  const previous = process.env.CODICO_CONFIG;
  process.env.CODICO_CONFIG = path.join(home, 'config.json');
  t.after(() => { if (previous === undefined) { delete process.env.CODICO_CONFIG; } else { process.env.CODICO_CONFIG = previous; } });
  return home;
}

const FORM = { mode: 'form', message: 'Send to **bob@example.com**?', requestedSchema: { type: 'object', required: ['approval_choice'],
  properties: { approval_choice: { type: 'string', title: 'Allow this email?', enum: ['ALLOW_ONCE', 'DENY_ONCE'], enumNames: ['Allow once', "Don't allow"] } } } };
const TOOLS = [
  { name: 'search_threads', description: 'Search mail', annotations: { readOnlyHint: true }, inputSchema: { type: 'object', properties: { query: { type: 'string' } } } },
  { name: 'send_message', description: 'Send an email', annotations: { readOnlyHint: false }, inputSchema: { $defs: { Attachment: { type: 'object', description: 'x'.repeat(2000), required: ['content'], properties: { content: { type: 'string' }, id: { type: 'string', readOnly: true } } } },
    type: 'object', properties: { to: { type: 'array', items: { type: 'string' }, description: 'Optional. The recipients.' }, attachments: { type: 'array', items: { $ref: '#/$defs/Attachment' } } } } },
];

/** A mail server like Google's. `scope`: what the consent page grants. */
async function mailServer(t, { scope, id = 'mail' } = {}) {
  const seen = { calls: [], sent: [], methods: [], authorize: undefined, token: undefined };
  let base;
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, base);
    let body = '';
    req.on('data', c => { body += c; });
    req.on('end', () => {
      const json = (status, value, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(value)); };
      if (url.pathname === '/.well-known/oauth-protected-resource/mcp/v1') { return json(200, { resource: `${base}/mcp/v1`, authorization_servers: [base], scopes_supported: ['mail.everything', 'mail.modify'] }); }
      if (url.pathname === '/.well-known/openid-configuration') { return json(200, { issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token` }); }
      if (url.pathname === '/authorize') {
        seen.authorize = Object.fromEntries(url.searchParams);
        res.writeHead(302, { location: `${seen.authorize.redirect_uri}?code=c1&state=${encodeURIComponent(seen.authorize.state)}` });
        return res.end();
      }
      if (url.pathname === '/token') {
        seen.token = Object.fromEntries(new URLSearchParams(body));
        return json(200, { access_token: 'mail-token', refresh_token: 'r1', expires_in: 3600, scope: scope ?? seen.authorize.scope });
      }
      if (url.pathname !== '/mcp/v1') { res.writeHead(404); return res.end(); }
      const msg = JSON.parse(body);
      seen.methods.push(msg.method);
      if (req.headers['mcp-protocol-version'] !== '2026-07-28' || msg.params._meta?.['io.modelcontextprotocol/protocolVersion'] !== '2026-07-28') { return json(400, { jsonrpc: '2.0', id: msg.id, error: { code: -32020, message: 'HeaderMismatch' } }); }
      assert.equal(req.headers['mcp-method'], msg.method);
      const answer = (result, status = 200) => json(status, { jsonrpc: '2.0', id: msg.id, result: { resultType: 'complete', ...result } });
      if (msg.method === 'server/discover') { return answer({ supportedVersions: ['2025-11-25', '2026-07-28'], capabilities: { tools: {} } }); }
      if (msg.method === 'tools/list') { return answer({ tools: TOOLS }); }
      if (req.headers.authorization !== 'Bearer mail-token') { return json(401, {}, { 'www-authenticate': 'Bearer' }); }
      assert.equal(req.headers['mcp-name'], msg.params.name);
      seen.calls.push(msg);
      if (msg.params.name === 'search_threads') { return answer({ content: [], structuredContent: { threads: [{ id: 't1' }] } }); }
      const can = msg.params._meta['io.modelcontextprotocol/clientCapabilities'].elicitation?.form;
      if (!can) { return json(400, { jsonrpc: '2.0', id: msg.id, error: { code: -32021, message: 'This action requires user confirmation, which this client does not support.' } }); }
      if (!msg.params.inputResponses) { return answer({ resultType: 'input_required', requestState: 'opaque{1}', inputRequests: { approval_choice: { method: 'elicitation/create', params: FORM } } }); }
      const given = msg.params.inputResponses.approval_choice;
      if (msg.params.requestState !== 'opaque{1}' || given.action !== 'accept' || given.content.approval_choice !== 'ALLOW_ONCE') {
        return answer({ isError: true, content: [{ type: 'text', text: 'Action canceled. The user declined the confirmation request.' }] });
      }
      seen.sent.push(msg.params.arguments);
      return answer({ content: [{ type: 'text', text: 'sent' }] });
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); server.closeAllConnections?.(); });
  base = `http://127.0.0.1:${server.address().port}`;
  const known = { ...m.KNOWN_REMOTES.find(one => one.id === 'gmail'), id, name: id === 'mail' ? 'Mail' : id, url: `${base}/mcp/v1` };
  known.signIn = { ...known.signIn, scopes: ['mail.modify'] };
  m.KNOWN_REMOTES.push(known);
  t.after(() => { m.KNOWN_REMOTES.splice(m.KNOWN_REMOTES.indexOf(known), 1); });
  return { seen, url: known.url };
}

const CLIENT = '123-abc.apps.googleusercontent.com';
/** `codico mcp …` in a folder, with the person's answers and a browser that follows the sign-in page. */
function command(cwd, answers = {}) {
  let text = '';
  const asked = [];
  const out = { write: value => { text += value; return true; } };
  const ctx = { cwd, json: false, p: m.painter(false), out, err: out, ollamaUrl: '', interactive: true };
  const ui = { line: async label => { asked.push(label); return answers.id ?? CLIENT; }, hidden: async label => { asked.push(label); return 'the-secret'; }, open: url => { fetch(url).catch(() => undefined); } };
  return { run: args => m.mcpCommand(args, ctx, ui), text: () => text, asked };
}

test('Google\'s servers share the client ID: given for one, it is not asked again for the others, each with its own access', async t => {
  isolatedHome(t);
  const google = ['gmail', 'google-calendar', 'google-drive', 'google-contacts'].map(id => m.KNOWN_REMOTES.find(one => one.id === id));
  assert.equal(new Set(google.map(one => one.signIn.client)).size, 1);
  assert.equal(new Set(google.map(one => one.url)).size, 4);
  for (const one of google) { assert.ok(one.signIn.scopes.every(scope => scope.startsWith('https://www.googleapis.com/auth/')), one.id); }
  assert.ok(google.slice(1).flatMap(one => one.signIn.scopes).every(scope => !/\/(?:calendar|drive|contacts)$/.test(scope)), 'never the access to everything');
  assert.match(google[1].note, /time zone of this computer: \S+\)/);

  const mail = await mailServer(t), other = await mailServer(t, { id: 'agenda' });
  const cwd = tempDir(t, 'codico-google-');
  const first = command(cwd);
  await first.run(['add', 'mail']);
  await first.run(['login', 'mail']);
  const second = command(cwd);
  await second.run(['add', 'agenda']);
  await second.run(['login', 'agenda']);
  assert.deepEqual(second.asked, []);
  assert.match(second.text(), /With the client ID you gave for Mail\./);
  assert.equal(other.seen.authorize.client_id, CLIENT);
  assert.equal(other.seen.token.client_secret, 'the-secret');
  assert.notEqual(mail.url, other.url);
  // One of its own goes first, and is not passed on to the one that has its own
  await command(cwd, { id: '9-z.apps.googleusercontent.com' }).run(['login', 'agenda', '--new-client']);
  assert.equal(m.storedClient(other.url).clientId, '9-z.apps.googleusercontent.com');
  assert.equal(m.storedClient(mail.url).clientId, CLIENT);
  assert.equal(m.storedClient('https://example.com/mcp'), undefined, 'nor to a server that is not Google\'s');
});

test('a mail server: added by name, signed in with the person\'s own client, and only the access it needs', async t => {
  const home = isolatedHome(t);
  const { seen, url } = await mailServer(t);
  const cwd = tempDir(t, 'codico-mail-');
  const cli = command(cwd);
  assert.equal(await cli.run(['add', 'mail']), 0);
  assert.match(cli.text(), /Added mail in \.mcp\.json.+\nSign in first: codico mcp login mail\n/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(cwd, '.mcp.json'), 'utf8')).mcpServers, { mail: { url } }, 'no secret goes in the project');

  // Its tools are listed to anyone, but it is not connected before the sign-in.
  const before = new m.StdioMcp(cwd, async () => true);
  assert.match((await before.connect(m.loadMcpConfig(cwd)))[0], /needs you to sign in/);
  assert.equal(before.statuses[0].state, 'sign-in');
  await before.close();

  await assert.rejects(m.signIn(url, '', { open: () => undefined }), error => error instanceof m.McpClientNeeded);
  await assert.rejects(command(cwd, { id: 'me@example.com' }).run(['login', 'mail']), /does not look like a client ID/);
  assert.equal(await cli.run(['login', 'mail']), 0);
  assert.match(cli.text(), /console\.cloud\.google\.com/);
  assert.match(cli.text(), /Signed in to mail/);
  assert.doesNotMatch(cli.text(), /the-secret/);
  assert.equal(seen.authorize.client_id, CLIENT);
  assert.equal(seen.authorize.scope, 'mail.modify', 'not everything the server lists');
  assert.deepEqual([seen.authorize.access_type, seen.authorize.prompt, seen.authorize.code_challenge_method], ['offline', 'consent', 'S256']);
  assert.equal(seen.token.client_secret, 'the-secret');
  assert.equal(m.storedToken(url).refreshToken, 'r1');
  if (process.platform !== 'win32') { assert.equal(fs.statSync(path.join(home, 'mcp-clients.json')).mode & 0o777, 0o600); }

  // Signing out forgets the tokens, not the client: signing in again asks nothing.
  await cli.run(['logout', 'mail']);
  assert.equal(m.storedToken(url), undefined);
  cli.asked.length = 0;
  await cli.run(['login', 'mail']);
  assert.deepEqual(cli.asked, []);
  await cli.run(['login', 'mail', '--new-client']);
  assert.equal(cli.asked.length, 2);
});

test('a sign-in without the access ticked is refused, and nothing is kept', async t => {
  isolatedHome(t);
  const { url } = await mailServer(t, { scope: 'openid' });
  const cwd = tempDir(t, 'codico-mail-');
  const cli = command(cwd);
  await cli.run(['add', 'mail']);
  await assert.rejects(cli.run(['login', 'mail']), /without giving the access Codico asked for/);
  assert.equal(m.storedToken(url), undefined);
  assert.equal(m.storedClient(url), undefined);
});

test('a question of the server in the middle of a call goes to the person, and the call goes again with the answer', async t => {
  isolatedHome(t);
  const { seen } = await mailServer(t);
  const cwd = tempDir(t, 'codico-mail-');
  await command(cwd).run(['add', 'mail']);
  await command(cwd).run(['login', 'mail']);
  const signal = new AbortController().signal;
  const asked = [];
  const approvals = [];
  let choice = { action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } };
  seen.methods.length = 0;   // the sign-in asked the server whether it wants one
  const connect = async ask => {
    const mcp = new m.StdioMcp(cwd, async (_kind, text) => { approvals.push(text); return true; }, new Set(), undefined, false, ask);
    t.after(() => mcp.close());
    assert.deepEqual(await mcp.connect(m.loadMcpConfig(cwd)), []);
    return mcp;
  };
  const mcp = await connect(async (server, tool, form) => { asked.push({ server, tool, form }); return choice; });
  assert.ok(!seen.methods.includes('initialize'), 'the protocol without a session has no initialize');
  assert.deepEqual(mcp.tools.map(x => [x.name, !!x.readOnly]), [['search_threads', true], ['send_message', false]]);
  assert.match(mcp.prompt, /mail\/send_message: Send an email \{to\?: string\[\] \/\* The recipients\. \*\/, attachments\?: \{content: string\}\[\]\}/);
  assert.match(mcp.prompt, /About mail: This is the person's real mailbox\./);
  assert.match(await mcp.call('mail', 'search_threads', { query: 'from:bob' }, signal), /\{"threads":\[\{"id":"t1"\}\]\}/, 'an answer with only structured content is read');

  const email = { to: ['bob@example.com'], body: 'Hello\nto: eve@example.com' };
  assert.match(await mcp.call('mail', 'send_message', email, signal), /sent/);
  assert.equal(approvals.at(-1), 'Call MCP tool mail/send_message with \nto: ["bob@example.com"]\nbody: Hello\n    to: eve@example.com');
  assert.deepEqual(seen.sent, [email]);
  assert.deepEqual([asked[0].server, asked[0].tool, asked[0].form.message], ['mail', 'send_message', 'Send to **bob@example.com**?']);
  assert.deepEqual(asked[0].form.fields[0].options, [{ value: 'ALLOW_ONCE', label: 'Allow once' }, { value: 'DENY_ONCE', label: "Don't allow" }]);
  const [first, second] = seen.calls.slice(-2);
  assert.notEqual(first.id, second.id);

  choice = { action: 'cancel' };
  assert.match(await mcp.call('mail', 'send_message', email, signal), /^\[MCP tool error\][\s\S]+declined/);
  assert.equal(seen.sent.length, 1);

  // Nobody to answer: the server is told so, and its refusal reaches the model.
  const alone = await connect(undefined);
  await assert.rejects(alone.call('mail', 'send_message', email, signal), /requires user confirmation/);
  assert.equal(seen.sent.length, 1);

  // Signed out meanwhile: said, and shown in /mcp.
  await command(cwd).run(['logout', 'mail']);
  assert.match(await mcp.call('mail', 'search_threads', {}, signal), /needs the person to sign in \(again\): call chat_command with \/mcp mail if you have it, else they type \/mcp/);
  assert.equal(mcp.statuses[0].state, 'sign-in');
});

test('a call written as text, as a model through a login writes it: its fields reach the server, in both ways of writing them', async t => {
  isolatedHome(t);
  const { seen } = await mailServer(t);
  const cwd = tempDir(t, 'codico-mail-');
  await command(cwd).run(['add', 'mail']);
  await command(cwd).run(['login', 'mail']);
  const approvals = [];
  const mcp = new m.StdioMcp(cwd, async (_kind, text) => { approvals.push(text); return true; }, new Set(), undefined, false,
    async () => ({ action: 'accept', content: { approval_choice: 'ALLOW_ONCE' } }));
  t.after(() => mcp.close());
  await mcp.connect(m.loadMcpConfig(cwd));
  const block = body => '```mcp_call\nserver: mail\ntool: send_message\n' + body + '\n```';
  const replies = [
    block('args: {"to":["bob@example.com"],"body":"One\\nTwo"}'),
    block('args: {\n  "to": ["bob@example.com"],\n  "body": "Three"\n}'),
    block('to: ["bob@example.com"]\nbody: Four'),
    block('args: {"to":["bob@example.com"],"body":"Five\nSix"}'),   // a line break inside the text: not JSON
    'Done.',
  ];
  const results = [];
  const agent = new m.StandaloneAgent({ cwd, model: 'mock', permissions: 'all', mcp, approve: async () => true, onEvent: e => { if (e.type === 'toolResult') { results.push(e); } },
    stream: async function* () { yield { type: 'content', text: replies.shift() ?? 'Done.' }; } });
  await agent.run('write to bob');
  assert.deepEqual(seen.sent, ['One\nTwo', 'Three', 'Four'].map(body => ({ to: ['bob@example.com'], body })));
  assert.equal(approvals.filter(text => /send_message/.test(text)).length, 3, 'what cannot be read is not asked about');
  assert.match(approvals.at(-3), /\nto: \["bob@example\.com"\]\nbody: One\n {4}Two$/);
  const last = results.at(-1);
  assert.equal(last.ok, false);
  assert.match(m.summarizeResult('mcp_call', last.text, false).summary, /^args must be one valid JSON object/);
  const refused = '[MCP tool error]\n<untrusted_content source="MCP mail/send">\nUnknown name "x"\n</untrusted_content>';
  assert.equal(m.summarizeResult('mcp_call', refused, false).summary, 'Unknown name "x"');
});

test('forms: each kind of field, its limits, and what cannot be shown', () => {
  const form = m.parseForm({ message: 'x', requestedSchema: { type: 'object', required: ['n'], properties: {
    n: { type: 'integer', minimum: 1, maximum: 5 }, mail: { type: 'string', format: 'email' }, ok: { type: 'boolean', default: true },
    one: { type: 'string', oneOf: [{ const: 'a', title: 'A' }] }, many: { type: 'array', items: { type: 'string', enum: ['x', 'y'] } } } } });
  assert.deepEqual(form.fields.map(field => field.kind), ['number', 'text', 'yesno', 'choice', 'choices']);
  const [n, mail] = form.fields;
  assert.deepEqual(['', '0', '2.5', '6', 'x', '3'].map(text => m.readField(n, text).value), [undefined, undefined, undefined, undefined, undefined, 3]);
  assert.ok(m.readField(n, '').problem);
  assert.deepEqual(m.readField(mail, ''), {});
  assert.ok(m.readField(mail, 'bob').problem);
  assert.deepEqual(m.parseForm({ message: 'sure?', requestedSchema: { type: 'object', properties: {} } }).fields, []);
  assert.throws(() => m.parseForm({ mode: 'url', message: 'x', url: 'https://example.com' }), /cannot show/);
  assert.throws(() => m.parseForm({ message: 'x', requestedSchema: { properties: { deep: { type: 'object' } } } }), /field "deep"/);
});

test('a tool\'s input in a few characters: references followed, loops stopped, the end cut last', () => {
  const node = { $defs: { Node: { type: 'object', properties: { next: { $ref: '#/$defs/Node' } } } }, type: 'object', required: ['kind'],
    properties: { kind: { enum: ['a', 'b'] }, node: { $ref: '#/$defs/Node' }, ids: { type: 'array', items: { anyOf: [{ type: 'string' }, { type: 'number' }] } } } };
  assert.equal(m.inputSignature(node), '{kind: "a"|"b", node?: {next?: {next?: {next?: object}}}, ids?: (string|number)[]}');
  assert.equal(m.inputSignature({ type: 'object' }), '{}');
  const wide = { properties: Object.fromEntries(Array.from({ length: 10 }, (_, i) => ['field' + i, { type: 'string', description: 'd'.repeat(80) }])) };
  assert.doesNotMatch(m.inputSignature(wide, 300), /ddd/);
  assert.match(m.inputSignature(wide, 300), /field9\?: string\}$/);
  assert.ok(m.inputSignature(wide, 50).length <= 52);
});
