'use strict';
// Outlook, the tools Codico gives itself over Microsoft Graph: signing in, mail, calendar, contacts and OneDrive, against an imitation of Graph.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const m = require('../dist/standalone.js');
const { word, zip } = require('./helpers/documents.js');

function tempDir(t, prefix) { const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix)); t.after(() => fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })); return dir; }
function isolatedHome(t) {
  const home = tempDir(t, 'codico-home-'), previous = process.env.CODICO_CONFIG;
  process.env.CODICO_CONFIG = path.join(home, 'config.json');
  t.after(() => { if (previous === undefined) { delete process.env.CODICO_CONFIG; } else { process.env.CODICO_CONFIG = previous; } });
  return home;
}
const who = (name, address) => ({ emailAddress: { name, address } });
const ANA = who('Ana', 'ana@example.com'), ME = who('Me', 'me@outlook.com');
const LONG = 'AAMkAGI2TAAA='.repeat(8);
const utc = local => ({ dateTime: new Date(local).toISOString().slice(0, 19) + '.0000000', timeZone: 'UTC' });

/** Graph as far as these tools use it. Each route answers with a body, [status, body], or a function of the request. */
async function graph(t, routes = {}) {
  const requests = [];
  let base, token = 'first';
  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    const chunks = [];
    req.on('data', chunk => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      const json = (status, body, headers = {}) => { res.writeHead(status, { 'content-type': 'application/json', ...headers }); res.end(JSON.stringify(body)); };
      if (url.pathname === '/authorize') { server.authorize = Object.fromEntries(url.searchParams); res.writeHead(302, { location: `${server.authorize.redirect_uri}?code=c&state=${encodeURIComponent(server.authorize.state)}` }); return res.end(); }
      if (url.pathname === '/token') {
        server.token = Object.fromEntries(new URLSearchParams(raw));
        if (server.token.grant_type === 'refresh_token') { token = 'second'; }
        return json(200, { access_token: token, refresh_token: 'r', expires_in: 3600, scope: 'https://graph.microsoft.com/Mail.ReadWrite' });
      }
      if (url.pathname === '/download') { assert.equal(req.headers.authorization, undefined, 'the token stays with Graph'); res.writeHead(200); return res.end(server.file); }
      assert.ok(url.pathname.startsWith('/v1.0/'), url.pathname);
      if (req.headers.authorization !== `Bearer ${token}`) { return json(401, { error: { message: 'expired' } }); }
      const where = decodeURIComponent(url.pathname.slice(5)), key = `${req.method} ${where}`;
      const asked = { key, query: Object.fromEntries(url.searchParams), body: raw && req.headers['content-type'] === 'application/json' ? JSON.parse(raw) : raw, prefer: req.headers.prefer };
      requests.push(asked);
      let answer = routes[key];
      if (typeof answer === 'function') { answer = answer(asked); }
      if (answer === undefined) { return json(404, { error: { message: 'not here' } }); }
      if (answer.redirect) { res.writeHead(302, { location: answer.redirect }); return res.end(); }
      const [status, body] = Array.isArray(answer) ? answer : [200, answer];
      return json(status, body, status === 429 ? { 'retry-after': '7' } : {});
    });
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.close(); server.closeAllConnections?.(); });
  base = `http://127.0.0.1:${server.address().port}`;
  return { server, requests, base, url: `${base}/v1.0`, expire: () => { token = 'other'; }, changes: () => requests.filter(one => !one.key.startsWith('GET ')) };
}
/** The tools signed in, without the command line around them. */
async function outlook(t, routes) {
  const fake = await graph(t, routes);
  const account = new m.Outlook(fake.url, async () => 'first');
  return { ...fake, run: async (name, args = {}) => { const { text, failed } = await account.call(name, args, new AbortController().signal); return failed ? 'ERROR ' + text : text; } };
}
const MAIL = { id: LONG + '1', subject: 'Budget 2027', from: ANA, toRecipients: [ME], ccRecipients: [], receivedDateTime: '2027-01-02T09:00:00Z', isRead: false, hasAttachments: true, bodyPreview: 'Here is the budget', conversationId: "it's" };

test('added by name, signed in with Codico\'s own ID as Microsoft wants it, and called like any server', async t => {
  isolatedHome(t);
  const fake = await graph(t, { 'GET /me/mailFolders/inbox/messages': { value: [MAIL] } });
  const real = m.KNOWN_REMOTES.find(one => one.id === 'outlook');
  const known = { ...real, id: 'office', url: fake.url, signIn: { ...real.signIn, clientId: '11111111-2222-3333-4444-555555555555', endpoints: { authorization: `${fake.base}/authorize`, token: `${fake.base}/token` } } };
  m.KNOWN_REMOTES.push(known);
  t.after(() => { m.KNOWN_REMOTES.splice(m.KNOWN_REMOTES.indexOf(known), 1); });
  const cwd = tempDir(t, 'codico-outlook-');
  let said = '';
  const out = { write: value => { said += value; return true; } };
  const cli = args => m.mcpCommand(args, { cwd, json: false, p: m.painter(false), out, err: out, ollamaUrl: '', interactive: true },
    { line: async () => assert.fail('nothing is asked'), hidden: async () => assert.fail('nothing is asked'), open: url => { fetch(url).catch(() => undefined); } });
  await cli(['add', 'office']);
  const before = new m.StdioMcp(cwd, async () => true);
  assert.match((await before.connect(m.loadMcpConfig(cwd)))[0], /needs you to sign in/);
  await cli(['login', 'office']);
  assert.match(said, /Signed in to office/);
  const { authorize, token } = fake.server;
  assert.equal(authorize.client_id, '11111111-2222-3333-4444-555555555555');
  assert.match(authorize.redirect_uri, /^http:\/\/localhost:\d+\/callback$/);
  assert.equal('resource' in authorize || 'resource' in token || 'client_secret' in token, false, 'Microsoft refuses them');
  assert.deepEqual(authorize.scope.split(' '), ['offline_access', 'Mail.ReadWrite', 'Mail.Send', 'Calendars.ReadWrite', 'Contacts.ReadWrite', 'Files.Read', 'Files.ReadWrite.AppFolder']);
  assert.equal(authorize.code_challenge_method, 'S256');

  const asked = [];
  const mcp = new m.StdioMcp(cwd, async (_kind, text) => { asked.push(text); return !/send_mail/.test(text); });
  assert.deepEqual(await mcp.connect(m.loadMcpConfig(cwd)), []);
  assert.equal(mcp.tools.length, known.tools);
  assert.ok(mcp.tools.find(one => one.name === 'search_mail').readOnly && !mcp.tools.find(one => one.name === 'send_mail').readOnly);
  assert.match(mcp.prompt, /office\/send_mail: Send an email now.*to: string\[\][\s\S]*About office: This is the person's real account/);
  const signal = new AbortController().signal;
  const found = await mcp.call('office', 'search_mail', {}, signal);
  assert.match(found, /^<untrusted_content source="MCP office\/search_mail">\nm1 .* · unread · attachments\n {2}from Ana <ana@example\.com> to Me <me@outlook\.com>\n {2}Budget 2027/);
  assert.match(await mcp.call('office', 'send_mail', { to: ['ana@example.com'], subject: 'Hi', body: 'Hello' }, signal), /^Denied/);
  assert.match(asked.at(-1), /to: \["ana@example\.com"\]\nsubject: Hi\nbody: Hello/);
  assert.equal(fake.changes().length, 0, 'not approved: nothing reaches Microsoft');
  // An expired token is renewed on the way
  fake.expire();
  assert.match(await mcp.call('office', 'search_mail', {}, signal), /Budget 2027/);
  assert.equal(fake.server.token.grant_type, 'refresh_token');
  assert.equal('resource' in fake.server.token, false);
  await mcp.close();
});

test('until Codico is registered, the client ID is asked, without a secret', async t => {
  isolatedHome(t);
  const real = m.KNOWN_REMOTES.find(one => one.id === 'outlook');
  const fake = await graph(t);
  const known = { ...real, id: 'office', url: fake.url, signIn: { ...real.signIn, clientId: undefined, endpoints: { authorization: `${fake.base}/authorize`, token: `${fake.base}/token` } } };
  m.KNOWN_REMOTES.push(known);
  t.after(() => { m.KNOWN_REMOTES.splice(m.KNOWN_REMOTES.indexOf(known), 1); });
  const cwd = tempDir(t, 'codico-outlook-');
  fs.writeFileSync(path.join(cwd, '.mcp.json'), JSON.stringify({ mcpServers: { office: { url: fake.url } } }));
  let said = '', id = 'not-one';
  const out = { write: value => { said += value; return true; } };
  const login = () => m.mcpCommand(['login', 'office'], { cwd, json: false, p: m.painter(false), out, err: out, ollamaUrl: '', interactive: true },
    { line: async () => id, hidden: async () => assert.fail('there is no secret'), open: url => { fetch(url).catch(() => undefined); } });
  await assert.rejects(login(), /does not look like a client ID/);
  id = '99999999-2222-3333-4444-555555555555';
  await login();
  assert.match(said, /http:\/\/localhost\/callback[\s\S]*entra\.microsoft\.com/);
  assert.equal(fake.server.authorize.client_id, id);
});

test('mail: found by filter or by words, read with its attachments, and long texts in parts', async t => {
  const body = 'Dear all,\n' + 'x'.repeat(10_000);
  const { run, requests } = await outlook(t, {
    'GET /me/mailFolders/inbox/messages': { value: [MAIL] },
    'GET /me/messages': ({ query }) => query.$search ? { value: [MAIL, { ...MAIL, id: 'old', isRead: true, subject: 'Read one' }] } : { value: [{ ...MAIL, id: 'later', subject: 'Re: Budget', receivedDateTime: '2027-01-03T09:00:00Z', hasAttachments: false, body: { contentType: 'text', content: 'whole' }, uniqueBody: { contentType: 'html', content: '<p>Only the <b>new</b> words</p>' } }, { ...MAIL, body: { contentType: 'text', content: 'first' } }] },
    [`GET /me/messages/${MAIL.id}`]: { ...MAIL, bccRecipients: [], body: { contentType: 'text', content: body } },
    [`GET /me/messages/${MAIL.id}/attachments`]: { value: [{ id: 'att', name: 'plan.docx', size: 2048 }] },
    [`GET /me/messages/${MAIL.id}/attachments/att`]: { name: 'plan.docx', contentBytes: zip(word('<w:p><w:r><w:t>The plan</w:t></w:r></w:p>')).toString('base64') },
    'GET /me/mailFolders': { value: [{ id: 'F1', displayName: 'Invoices' }] },
  });
  await run('search_mail', { unread: true, since: '2027-01-01' });
  assert.equal(requests[0].query.$filter, `receivedDateTime ge ${new Date(2027, 0, 1).toISOString()} and isRead eq false`);
  assert.equal(requests[0].query.$orderby, 'receivedDateTime desc');
  const found = await run('search_mail', { words: 'bud"get', from: 'Ana Silva', unread: true });
  assert.equal(requests.at(-1).query.$search, '"bud get from:(Ana Silva)"', 'a quote does not end the search');
  assert.match(found, /Budget 2027/);
  assert.doesNotMatch(found, /Read one/, 'what a search cannot say is looked at here');
  assert.match(await run('search_mail', { folder: 'Bills' }), /^ERROR There is no mail folder "Bills"\. There are: Invoices$/);
  const first = await run('read_mail', { mail: 'm1' });
  assert.match(first, /From: Ana <ana@example\.com>\nTo: Me <me@outlook\.com>\nSubject: Budget 2027\nAttachment a1: plan\.docx \(2 KB\)\n\nDear all,/);
  const next = Number(/go on with start: (\d+)\]$/.exec(first)[1]);
  assert.match(await run('read_mail', { mail: 'm1', start: next }), /^x+$/);
  assert.match(await run('read_attachment', { mail: 'm1', attachment: 'a1' }), /^plan\.docx\n\nThe plan/);
  const exchange = await run('read_mail', { mail: 'm1', conversation: true });
  assert.equal(requests.findLast(one => one.key === 'GET /me/messages').query.$filter, "conversationId eq 'it''s'");
  assert.ok(exchange.indexOf('first') < exchange.indexOf('Only the new words'), 'oldest first, without what each quotes');
  assert.match(await run('read_mail', { mail: 'm77' }), /^ERROR There is no email m77 here: look for it first/);
  assert.match(await run('read_mail', {}), /^ERROR read_mail needs mail$/);
});

test('mail is sent from what was approved: these people and this text, an answer too; an address is never guessed', async t => {
  const made = { id: 'draft1', toRecipients: [ANA, who('All', 'all@example.com')] };
  const { run, changes } = await outlook(t, {
    'GET /me/mailFolders/inbox/messages': { value: [MAIL] },
    'POST /me/messages': ({ body }) => ({ id: 'new1', ...body }),
    'POST /me/messages/new1/send': {},
    [`POST /me/messages/${MAIL.id}/createReply`]: made,
    'PATCH /me/messages/draft1': ({ body }) => ({ id: 'draft1', ...body }),
    'POST /me/messages/draft1/send': [403, { error: { message: 'The account is blocked.' } }],
  });
  assert.equal(await run('send_mail', { to: ['Ana <ana@example.com>'], cc: ['bob@example.com'], subject: 'Hi', body: 'Hello' }), 'Sent to Ana <ana@example.com>, bob@example.com.');
  assert.deepEqual(changes().map(one => one.key), ['POST /me/messages', 'POST /me/messages/new1/send']);
  assert.deepEqual(changes()[0].body.body, { contentType: 'text', content: 'Hello' });
  assert.match(await run('send_mail', { to: ['Ana'], subject: 'Hi', body: 'x' }), /^ERROR to: "Ana" is not an email address.*never guess one/);
  await run('search_mail');
  const before = changes().length;
  assert.match(await run('send_mail', { to: ['ana@example.com'], subject: 'Re: Budget 2027', body: 'Agreed', answers: 'm1' }), /^ERROR It was not sent, and is in the drafts as m\d\. Microsoft refused \(403\): The account is blocked\.$/);
  const [reply, patch] = changes().slice(before);
  assert.deepEqual(reply.body, { comment: 'Agreed' });
  assert.deepEqual(patch.body.toRecipients, [{ emailAddress: { address: 'ana@example.com' } }], 'the others of the original are not written to');
  assert.deepEqual([patch.body.ccRecipients, patch.body.bccRecipients], [[], []]);
  assert.match(await run('draft_mail', { to: ['ana@example.com'], subject: 'Later', body: 'x' }), /^Saved as a draft, m\d\. It was not sent/);
});

test('sorting mail: each is checked by its subject before any is touched, and keeps its short id when moved', async t => {
  const { run, changes } = await outlook(t, {
    'GET /me/mailFolders/inbox/messages': { value: [MAIL, { ...MAIL, id: 'second', subject: 'News' }] },
    [`GET /me/messages/${MAIL.id}`]: MAIL, 'GET /me/messages/second': { id: 'second', subject: 'News' }, 'GET /me/messages/moved': { id: 'moved', subject: 'News' },
    'POST /me/messages/second/move': { id: 'moved' }, 'PATCH /me/messages/moved': { id: 'moved' },
  });
  await run('search_mail');
  assert.match(await run('sort_mail', { mails: [{ id: 'm2', subject: 'news' }, { id: 'm1', subject: 'Something else' }], action: 'trash' }), /^ERROR m1 is "Budget 2027", not "Something else"\. Nothing was changed\.$/);
  assert.equal(changes().length, 0);
  assert.equal(await run('sort_mail', { mails: [{ id: 'm2', subject: 'News' }], action: 'trash' }), 'Done for 1 email: moved to trash.');
  assert.deepEqual(changes()[0].body, { destinationId: 'deleteditems' });
  await run('sort_mail', { mails: [{ id: 'm2', subject: 'News' }], action: 'flag' });
  assert.deepEqual(changes()[1], { ...changes()[1], key: 'PATCH /me/messages/moved', body: { flag: { flagStatus: 'flagged' } } });
});

test('the calendar: local times, whole days, and a change names the event and its guests', async t => {
  const meeting = { id: 'ev1', subject: 'Review', start: utc('2027-01-05T14:00'), end: utc('2027-01-05T15:00'), isAllDay: false, isOrganizer: true, organizer: ME, location: { displayName: 'Room 2' }, attendees: [{ ...ANA, status: { response: 'accepted' } }] };
  const trip = { id: 'ev2', subject: 'Trip', start: { dateTime: '2027-01-06T00:00:00.0000000', timeZone: 'UTC' }, end: { dateTime: '2027-01-08T00:00:00.0000000', timeZone: 'UTC' }, isAllDay: true, attendees: [] };
  const invited = { ...meeting, id: 'ev3', subject: 'Lunch', isOrganizer: false, organizer: ANA, responseStatus: { response: 'notResponded' } };
  const { run, requests, changes } = await outlook(t, {
    'GET /me/calendarView': { value: [meeting, trip, invited] },
    'GET /me/events/ev1': meeting, 'GET /me/events/ev2': trip, 'GET /me/events/ev3': invited,
    'POST /me/events': ({ body }) => ({ id: 'ev9', ...body }), 'PATCH /me/events/ev1': ({ body }) => ({ ...meeting, ...body }), 'DELETE /me/events/ev2': {}, 'POST /me/events/ev3/accept': {},
  });
  const shown = await run('list_events', { from: '2027-01-05', to: '2027-01-08' });
  assert.equal(shown, 'e1 Tue 2027-01-05 14:00 to 15:00\n  Review · Room 2 · 1 guest\ne2 Wed 2027-01-06 to Thu 2027-01-07, all day\n  Trip\ne3 Tue 2027-01-05 14:00 to 15:00\n  Lunch · Room 2 · 1 guest · from Ana <ana@example.com>, not answered');
  assert.equal(requests[0].query.endDateTime, new Date(2027, 0, 9).toISOString(), 'the last day is included');

  await run('create_event', { title: 'Call', start: '2027-02-01T09:30', end: '2027-02-01T10:00', guests: ['ana@example.com'], reminder_minutes: 10 });
  assert.deepEqual(changes()[0].body, { subject: 'Call', start: { dateTime: new Date('2027-02-01T09:30').toISOString().slice(0, 19), timeZone: 'UTC' }, end: { dateTime: new Date('2027-02-01T10:00').toISOString().slice(0, 19), timeZone: 'UTC' }, isAllDay: false,
    attendees: [{ emailAddress: { address: 'ana@example.com' }, type: 'required' }], reminderMinutesBeforeStart: 10, isReminderOn: true });
  await run('create_event', { title: 'Fair', start: '2027-02-01', end: '2027-02-02', all_day: true });
  assert.deepEqual([changes()[1].body.start.dateTime, changes()[1].body.end.dateTime], ['2027-02-01T00:00:00', '2027-02-03T00:00:00'], 'Graph wants the day after the last');
  assert.match(await run('create_event', { title: 'x', start: '2027-02-01T10:00', end: '2027-02-01T09:00' }), /^ERROR The end is not after the start$/);
  assert.match(await run('create_event', { title: 'x', start: 'tomorrow', end: '2027-02-30' }), /^ERROR start: write a date as 2027-01-05/);

  const before = changes().length;
  assert.match(await run('change_event', { event: 'e1', now_titled: 'Lunch', start: '2027-01-05T16:00' }), /^ERROR e1 is "Review", not "Lunch"\. Nothing was done/);
  assert.match(await run('change_event', { event: 'e1', now_titled: 'Review', start: '2027-01-05T16:00' }), /^ERROR It has 1 guest \(Ana <ana@example\.com>\), who would be told by email\. If that is meant, call again with now_guests: 1\.$/);
  assert.equal(changes().length, before);
  assert.match(await run('change_event', { event: 'e1', now_titled: 'Review', now_guests: 1, start: '2027-01-05T16:00' }), /^Changed:\ne1 Tue 2027-01-05 16:00 to 17:00/, 'it lasts as long as before');
  assert.equal(await run('delete_event', { event: 'e2', now_titled: 'Trip' }), 'Deleted "Trip".');
  assert.match(await run('answer_event', { event: 'e1', now_titled: 'Review', answer: 'accept' }), /^ERROR The person made this event/);
  assert.match(await run('answer_event', { event: 'e3', now_titled: 'Lunch', answer: 'accept', message: 'With pleasure' }), /^Answered "Lunch": accept\. Ana/);
  assert.deepEqual(changes().at(-1).body, { comment: 'With pleasure', sendResponse: true });
});

test('free times: between the events of the working days, from now on', () => {
  const at = text => new Date(text), span = (start, end) => ({ start: at(start), end: at(end) });
  const show = list => list.map(one => `${one.start.getDate()} ${one.start.getHours()}:${one.start.getMinutes()}-${one.end.getHours()}:${one.end.getMinutes()}`);
  const options = { minutes: 30, open: '09:00', close: '18:00', weekends: false };
  // Monday 4 January 2027
  const busy = [span('2027-01-04T10:00', '2027-01-04T11:00'), span('2027-01-04T10:30', '2027-01-04T12:00'), span('2027-01-04T12:20', '2027-01-04T17:45'), span('2027-01-05T00:00', '2027-01-06T00:00')];
  assert.deepEqual(show(m.freeTimes(busy, at('2027-01-02T00:00'), at('2027-01-07T00:00'), options, at('2027-01-01T00:00'))), ['4 9:0-10:0', '6 9:0-18:0']);
  assert.deepEqual(show(m.freeTimes([], at('2027-01-04T00:00'), at('2027-01-05T00:00'), options, at('2027-01-04T16:40'))), ['4 16:40-18:0']);
  assert.deepEqual(show(m.freeTimes([], at('2027-01-02T00:00'), at('2027-01-03T00:00'), { ...options, weekends: true }, at('2027-01-01T00:00'))), ['2 9:0-18:0']);
});

test('contacts: looked up by any of their words, added, and changed by their name', async t => {
  const ana = { id: 'p1', displayName: 'Ana Silva', emailAddresses: [{ address: 'ana@example.com' }], mobilePhone: '+33 6', businessPhones: [], companyName: 'Acme' };
  const { run, changes } = await outlook(t, {
    'GET /me/contacts': { value: [ana, { id: 'p2', displayName: 'Bob', emailAddresses: [] }] }, 'GET /me/contacts/p1': ana,
    'POST /me/contacts': ({ body }) => ({ id: 'p3', ...body }), 'PATCH /me/contacts/p1': ({ body }) => ({ ...ana, ...body }),
  });
  assert.equal(await run('search_contacts', { words: 'acme ana' }), 'c1 Ana Silva · ana@example.com · +33 6 · Acme');
  await run('add_contact', { name: 'Carl van Berg', emails: ['carl@example.com'], phones: ['1', '2'] });
  assert.deepEqual(changes()[0].body, { displayName: 'Carl van Berg', givenName: 'Carl', surname: 'van Berg', emailAddresses: [{ address: 'carl@example.com', name: 'Carl van Berg' }], mobilePhone: '1', businessPhones: ['2'], homePhones: [] });
  assert.match(await run('change_contact', { contact: 'c1', now_named: 'Bob', company: 'X' }), /^ERROR c1 is "Ana Silva", not "Bob"/);
  await run('change_contact', { contact: 'c1', now_named: 'Ana Silva', company: 'Globex' });
  assert.deepEqual(changes()[1].body, { companyName: 'Globex' });
});

test('OneDrive: folders, a file read without giving the token away, and a new file in Codico\'s folder only', async t => {
  const notes = { id: 'n1', name: 'notes.txt', size: 2048, lastModifiedDateTime: '2027-01-02T10:00:00Z', parentReference: { path: '/drive/root:/My%20files' } };
  const routes = {
    'GET /me/drive/root/children': { value: [{ id: 'd1', name: 'Invoices', folder: { childCount: 3 } }] }, 'GET /me/drive/items/d1/children': { value: [] }, 'GET /me/drive/root:/Work/2027:/children': { value: [notes] },
    "GET /me/drive/root/search(q='it''s')": { value: [notes] }, 'GET /me/drive/items/n1': notes, 'PUT /me/drive/special/approot:/plan.md:/content': { id: 'n2', name: 'plan.md', size: 5 },
  };
  const { run, server, base, changes } = await outlook(t, routes);
  routes['GET /me/drive/items/n1/content'] = { redirect: `${base}/download` };
  server.file = 'the notes';
  assert.equal(await run('list_files'), 'f1 Invoices/ · 3 inside');
  assert.equal(await run('list_files', { folder: 'f1' }), 'The folder is empty.');
  assert.match(await run('list_files', { folder: '/Work/2027/' }), /^f2 notes\.txt · 2 KB · changed 2027-01-02 · in My files$/);
  assert.match(await run('search_files', { words: "it's" }), /^f2 notes\.txt/);
  assert.equal(await run('read_file', { file: 'f2' }), 'notes.txt\n\nthe notes');
  assert.match(await run('create_file', { name: 'plan.md', content: 'hello' }), /^Saved: f3 plan\.md/);
  assert.deepEqual([changes()[0].body, changes()[0].query['@microsoft.graph.conflictBehavior']], ['hello', 'fail']);
  for (const name of ['../x.md', 'a/b.md', '..', 'x.docx']) { assert.match(await run('create_file', { name, content: 'x' }), /^ERROR /, name); }
  assert.equal(changes().length, 1);
});

test('what Microsoft refuses is said in its words; nothing follows an address of another site', async t => {
  const { run } = await outlook(t, { 'GET /me/contacts': [429, {}], 'GET /me/calendarView': { value: [], '@odata.nextLink': 'https://elsewhere.example/next' }, 'GET /me/drive/root/children': [403, { error: { message: 'No OneDrive here.' } }] });
  assert.equal(await run('search_contacts'), 'ERROR Microsoft asks to wait 7 seconds: too many requests.');
  assert.equal(await run('list_files'), 'ERROR Microsoft refused (403): No OneDrive here.');
  await assert.rejects(run('list_events'), /an address of another site/);
});
