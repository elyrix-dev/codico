/**
 * Outlook for a Microsoft account: mail, calendar, contacts and OneDrive, over Microsoft Graph. Microsoft's own MCP server
 * is for companies only, so Codico gives these tools itself. They are called, approved and shown as those of any MCP server
 * (mcp.ts); only the requests go straight to Graph.
 *
 * An approval shows the arguments of a call, so these say what will happen: an email is sent from its full content, never from
 * the id of a draft, and a change names the thing it is made to, which must be the one the id stands for.
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { betterFormat, Documents, isDocument } from './documents';
import { htmlToReadableText } from '../urlFetcher';

/** The access asked for: mail, calendar and contacts to read and write; files to read, and to write in a folder of Codico's own. */
export const OUTLOOK_SCOPES = ['offline_access', 'Mail.ReadWrite', 'Mail.Send', 'Calendars.ReadWrite', 'Contacts.ReadWrite', 'Files.Read', 'Files.ReadWrite.AppFolder'];

type Json = Record<string, unknown>;
export interface OutlookTool { name: string; description: string; readOnly?: boolean; inputSchema: { type: 'object'; properties: Json; required?: string[] } }
/** Graph answered 401: the access token is no longer good. */
export class OutlookSignedOut extends Error { constructor() { super('Microsoft asks to sign in again'); } }
/** What the model did wrong, or cannot have: said as the tool's error. */
class Problem extends Error {}

const text = (description: string): Json => ({ type: 'string', description });
const list = (description: string): Json => ({ type: 'array', items: { type: 'string' }, description });
const flag = (description: string): Json => ({ type: 'boolean', description });
const number = (description: string): Json => ({ type: 'number', description });
const tool = (name: string, description: string, properties: Json, required: string[] = [], readOnly = false): OutlookTool =>
    ({ name, description, ...(readOnly ? { readOnly } : {}), inputSchema: { type: 'object', properties, ...(required.length ? { required } : {}) } });

const WHEN = 'Local time, such as 2027-01-05T14:00';
const START = number('Where to go on in a long text, as its end says');
const EMAIL = { to: list('Addresses, as the person gave them'), cc: list('Addresses'), bcc: list('Addresses'), subject: text('The subject'), body: text('Plain text') };
const EVENT = {
    title: text('What it is'), start: text(WHEN), end: text(WHEN), all_day: flag('Whole days: start and end are dates, the end included'),
    place: text('Where'), notes: text('Plain text'), guests: list('Addresses: each gets an invitation'), online: flag('Add a Teams meeting, where the account has it'), reminder_minutes: number('Before the start'),
};
const PERSON = { name: text('Full name'), emails: list('Addresses'), phones: list('Numbers'), company: text('Company'), notes: text('Notes') };

export const OUTLOOK_TOOLS: OutlookTool[] = [
    tool('search_mail', 'Find emails, newest first: by words, sender, folder or date. Without any, the inbox.', {
        words: text('In the subject, the text or the names'), from: text('The sender: a name or an address'),
        folder: text('inbox, sent, drafts, archive, junk, trash, or a folder\'s name; all when absent and words or from are given'),
        since: text('A date'), before: text('A date, not included'), unread: flag('Only unread ones'), attachments: flag('Only those with attachments'), count: number('At most (default 15, 50 at most)'),
    }, [], true),
    tool('read_mail', 'Read an email: its text, who got it and its attachments. With conversation, the whole exchange.', { mail: text('Its id, such as m1'), conversation: flag('All the emails of the exchange, oldest first'), start: START }, ['mail'], true),
    tool('read_attachment', 'The text of an attachment: a PDF, Word, Excel or PowerPoint file, or plain text.', { mail: text('The email\'s id'), attachment: text('The attachment\'s id, such as a1'), start: START }, ['mail', 'attachment'], true),
    tool('draft_mail', 'Write a draft, new or as an answer. Nothing is sent: the person finds it in their drafts.', { ...EMAIL, answers: text('The id of the email it answers') }, ['to', 'subject', 'body']),
    tool('send_mail', 'Send an email now, from this content alone. Everyone who gets it must be in to, cc or bcc, for an answer too.', { ...EMAIL, answers: text('The id of the email it answers'), forwards: text('The id of the email it forwards, attachments included') }, ['to', 'subject', 'body']),
    tool('sort_mail', 'Mark, move or trash emails. Each needs its id and its subject.', {
        mails: { type: 'array', items: { type: 'object', properties: { id: { type: 'string' }, subject: { type: 'string' } }, required: ['id', 'subject'] } },
        action: { type: 'string', enum: ['read', 'unread', 'flag', 'unflag', 'archive', 'junk', 'trash', 'move'] }, folder: text('With move: the folder\'s name'),
    }, ['mails', 'action']),
    tool('list_events', 'The events of the calendar between two dates (default: the next 7 days).', { from: text('A date or a time'), to: text('A date (included) or a time'), words: text('Only those with these words') }, [], true),
    tool('read_event', 'An event in full: guests and their answers, place, notes.', { event: text('Its id, such as e1') }, ['event'], true),
    tool('free_times', 'When the person has no event, on working days between two dates. It does not know the calendars of others.', {
        from: text('A date'), to: text('A date, included'), minutes: number('At least this long (default 30)'), day_start: text('Default 09:00'), day_end: text('Default 18:00'), weekends: flag('Also Saturday and Sunday'),
    }, ['from', 'to'], true),
    tool('create_event', 'Add an event to the calendar. Guests get an invitation by email at once.', EVENT, ['title', 'start', 'end']),
    tool('change_event', 'Change an event, only what is given. Its guests are told by email.', { event: text('Its id'), now_titled: text('Its title as it is now'), now_guests: number('How many guests it has, when it has any'), ...EVENT }, ['event', 'now_titled']),
    tool('delete_event', 'Delete an event. When the person made it, its guests get a cancellation.', { event: text('Its id'), now_titled: text('Its title'), now_guests: number('How many guests it has, when it has any') }, ['event', 'now_titled']),
    tool('answer_event', 'Answer an invitation; who sent it gets the answer.', { event: text('Its id'), now_titled: text('Its title'), answer: { type: 'string', enum: ['accept', 'tentative', 'decline'] }, message: text('Words for who sent it') }, ['event', 'now_titled', 'answer']),
    tool('search_contacts', 'Look up contacts by name, address, company or number. Without words, all of them.', { words: text('What to look for') }, [], true),
    tool('add_contact', 'Add a contact.', PERSON, ['name']),
    tool('change_contact', 'Change a contact, only what is given. Lists replace the ones it has.', { contact: text('Its id, such as c1'), now_named: text('Its name as it is now'), ...PERSON }, ['contact', 'now_named']),
    tool('list_files', 'What is in a folder of OneDrive (default: the top one).', { folder: text('A path, such as Documents/Invoices, or an id') }, [], true),
    tool('search_files', 'Find files in OneDrive by name or content.', { words: text('What to look for') }, ['words'], true),
    tool('read_file', 'The text of a file of OneDrive: PDF, Word, Excel, PowerPoint or plain text.', { file: text('Its id, such as f1'), start: START }, ['file'], true),
    tool('create_file', 'Save a new text file in OneDrive, in the folder Apps/Codico. Never over another one.', { name: text('With its extension, such as notes.md'), content: text('Its text') }, ['name', 'content']),
];

const FOLDERS: Record<string, string> = { inbox: 'inbox', sent: 'sentitems', drafts: 'drafts', archive: 'archive', junk: 'junkemail', spam: 'junkemail', trash: 'deleteditems', deleted: 'deleteditems' };
/** Longer texts are given in parts. */
const PART = 9000;
const MAX_FILE = 25 * 1024 * 1024;
const MAIL_FIELDS = 'id,subject,from,toRecipients,ccRecipients,receivedDateTime,isRead,hasAttachments,bodyPreview,conversationId,isDraft';
const EVENT_FIELDS = 'id,subject,start,end,isAllDay,isCancelled,isOrganizer,organizer,location,attendees,responseStatus,bodyPreview,onlineMeeting,type,showAs';

const record = (value: unknown): Json => value && typeof value === 'object' && !Array.isArray(value) ? value as Json : {};
const rows = (value: unknown): Json[] => Array.isArray(value) ? value.map(record) : [];
const words = (value: unknown): string => typeof value === 'string' ? value.trim() : '';
const address = (value: unknown): string => { const one = record(record(value).emailAddress); const name = words(one.name), at = words(one.address); return name && name !== at ? `${name} <${at}>` : at; };
const people = (value: unknown): string => rows(value).map(address).join(', ');
const same = (a: string, b: string): boolean => a.replace(/\s+/g, ' ').trim().toLowerCase() === b.replace(/\s+/g, ' ').trim().toLowerCase();
const plainPath = (encoded: string): string => { try { return decodeURIComponent(encoded); } catch { return encoded; } };
const two = (part: number): string => String(part).padStart(2, '0');
const day = (at: Date): string => `${at.getFullYear()}-${two(at.getMonth() + 1)}-${two(at.getDate())}`;
const clock = (at: Date): string => `${two(at.getHours())}:${two(at.getMinutes())}`;
const weekday = (at: Date): string => at.toLocaleDateString('en-GB', { weekday: 'short' });
const local = (at: Date): string => `${weekday(at)} ${day(at)} ${clock(at)}`;

/** A date or a time as the model writes it, in the time zone of this computer unless it names one. `end`: a date is taken to its end. */
export function moment(value: unknown, what: string, end = false): Date {
    const given = words(value);
    const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(given);
    const at = date ? new Date(Number(date[1]), Number(date[2]) - 1, Number(date[3]) + (end ? 1 : 0)) : /^\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}/.test(given) ? new Date(given.replace(' ', 'T')) : new Date(NaN);
    if (Number.isNaN(at.getTime()) || (date && !end && day(at) !== given)) { throw new Problem(`${what}: write a date as 2027-01-05, or a time as 2027-01-05T14:00`); }
    return at;
}

/** Graph's times are asked for, and given, in UTC. */
const utc = (at: Date): Json => ({ dateTime: at.toISOString().slice(0, 19), timeZone: 'UTC' });
const fromUtc = (value: unknown): Date => new Date(words(record(value).dateTime).slice(0, 19) + 'Z');
/** The day an all-day event starts or ends on: it has no time zone. */
const wholeDay = (value: unknown): Date => { const [year, month, date] = words(record(value).dateTime).slice(0, 10).split('-').map(Number); return new Date(year, month - 1, date); };

interface Span { start: Date; end: Date }
const spanOf = (event: Json): Span => event.isAllDay ? { start: wholeDay(event.start), end: wholeDay(event.end) } : { start: fromUtc(event.start), end: fromUtc(event.end) };

/** The stretches of at least `minutes` in the days' hours that no span touches. */
export function freeTimes(busy: readonly Span[], from: Date, to: Date, options: { minutes: number; open: string; close: string; weekends: boolean }, now = new Date()): Span[] {
    const at = (date: Date, hour: string): Date => { const [h, m] = hour.split(':').map(Number); return new Date(date.getFullYear(), date.getMonth(), date.getDate(), h, m); };
    const sorted = [...busy].sort((a, b) => a.start.getTime() - b.start.getTime());
    const free: Span[] = [];
    for (let date = new Date(from.getFullYear(), from.getMonth(), from.getDate()); date < to; date = new Date(date.getFullYear(), date.getMonth(), date.getDate() + 1)) {
        if (!options.weekends && [0, 6].includes(date.getDay())) { continue; }
        const close = at(date, options.close);
        let start = new Date(Math.max(at(date, options.open).getTime(), now.getTime()));
        const keep = (end: Date): void => { if (end.getTime() - start.getTime() >= options.minutes * 60_000) { free.push({ start, end }); } };
        for (const span of sorted) {
            if (span.end <= start || span.start >= close) { continue; }
            keep(span.start);
            if (span.end > start) { start = span.end; }
        }
        keep(close);
    }
    return free;
}

/** One Microsoft account, signed in to. `token` gives the access for a request. */
export class Outlook {
    /** Graph's ids are long, and a model copies them badly: each thing shown gets a short one (m1, e1, c1, f1, a1). */
    private readonly ids = new Map<string, string>();
    private readonly shortOf = new Map<string, string>();
    private readonly counts = new Map<string, number>();
    private readonly documents = new Documents();

    /** `restricted`: the person's rules limit which sites may be reached; files come from others of Microsoft's. */
    constructor(private readonly base: string, private readonly token: () => Promise<string | undefined>, private readonly restricted = false) {}

    private short(kind: string, id: unknown): string {
        const full = words(id), key = kind + full;
        const known = this.shortOf.get(key);
        if (known) { return known; }
        const count = (this.counts.get(kind) ?? 0) + 1;
        this.counts.set(kind, count);
        this.ids.set(kind + count, full);
        this.shortOf.set(key, kind + count);
        return kind + count;
    }

    private full(kind: string, short: unknown, what: string): string {
        const id = this.ids.get(words(short));
        if (!id || !words(short).startsWith(kind)) { throw new Problem(`There is no ${what} ${words(short) || '(no id given)'} here: look for it first, and use the id it is shown with.`); }
        return encodeURIComponent(id);
    }

    private async graph(method: string, where: string, options: { query?: Record<string, string>; body?: unknown; prefer?: string; signal?: AbortSignal } = {}): Promise<Json> {
        const token = await this.token();
        if (!token) { throw new OutlookSignedOut(); }
        const url = new URL(where.startsWith('http') ? where : this.base + where);
        // The address of a next page comes from Graph: the token goes nowhere else
        if (url.origin !== new URL(this.base).origin) { throw new Error('Microsoft answered with an address of another site'); }
        for (const [name, value] of Object.entries(options.query ?? {})) { url.searchParams.set(name, value); }
        const timeout = AbortSignal.timeout(60_000);
        const response = await fetch(url, {
            method, redirect: 'error', signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout,
            headers: { authorization: `Bearer ${token}`, accept: 'application/json', ...(options.body === undefined ? {} : { 'content-type': typeof options.body === 'string' ? 'text/plain' : 'application/json' }), ...(options.prefer ? { prefer: options.prefer } : {}) },
            ...(options.body === undefined ? {} : { body: typeof options.body === 'string' ? options.body : JSON.stringify(options.body) }),
        });
        if (response.status === 401) { await response.body?.cancel().catch(() => undefined); throw new OutlookSignedOut(); }
        const answer = record(await response.json().catch(() => undefined));
        if (!response.ok) {
            const said = words(record(answer.error).message).slice(0, 400);
            if (response.status === 429) { throw new Problem(`Microsoft asks to wait ${response.headers.get('retry-after') ?? 'a few'} seconds: too many requests.`); }
            throw new Problem(response.status === 404 ? 'Microsoft does not find it: it may have been moved or deleted. Look for it again.' : `Microsoft refused (${response.status})${said ? ': ' + said : ''}`);
        }
        return answer;
    }

    /** Every row of a list, over its pages, as far as `most`. */
    private async all(where: string, query: Record<string, string>, most: number, signal: AbortSignal | undefined, prefer?: string): Promise<{ found: Json[]; more: boolean }> {
        let page = await this.graph('GET', where, { query, signal, prefer });
        const found = rows(page.value);
        while (found.length < most && words(page['@odata.nextLink'])) { page = await this.graph('GET', words(page['@odata.nextLink']), { signal, prefer }); found.push(...rows(page.value)); }
        return { found: found.slice(0, most), more: found.length > most || !!words(page['@odata.nextLink']) };
    }

    /** The bytes of a file: Graph answers with an address that is good for a few minutes, and that must not get the token. */
    private async download(where: string, signal?: AbortSignal): Promise<Buffer> {
        if (this.restricted) { throw new Problem('The rules of this folder limit which sites Codico may reach, and Microsoft gives files from others.'); }
        const token = await this.token();
        if (!token) { throw new OutlookSignedOut(); }
        const limit = AbortSignal.timeout(90_000);
        const both = signal ? AbortSignal.any([signal, limit]) : limit;
        let response = await fetch(this.base + where, { headers: { authorization: `Bearer ${token}` }, redirect: 'manual', signal: both });
        const next = response.headers.get('location');
        if (next && response.status >= 300 && response.status < 400) {
            await response.body?.cancel().catch(() => undefined);
            const url = new URL(next);
            if (url.protocol !== 'https:' && url.origin !== new URL(this.base).origin) { throw new Error('Microsoft gave an address that is not secure'); }
            response = await fetch(url, { signal: both });
        }
        if (response.status === 401) { throw new OutlookSignedOut(); }
        if (!response.ok) { throw new Problem(`The file could not be read (${response.status})`); }
        return Buffer.from(await response.arrayBuffer());
    }

    /** The text of a file, from its bytes: documents are read on this computer. */
    private async textOf(name: string, data: Buffer, signal?: AbortSignal): Promise<string> {
        const extension = path.extname(name).toLowerCase();
        if (isDocument(name)) {
            const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'codico-outlook-'));
            try {
                const file = path.join(folder, 'file' + extension);
                fs.writeFileSync(file, data, { mode: 0o600 });
                const document = await this.documents.text(file, signal);
                return document.lines.join('\n');
            } catch (error) { signal?.throwIfAborted(); throw new Problem(`${name} cannot be read: ${(error as Error).message}`); }
            finally { fs.rmSync(folder, { recursive: true, force: true }); }
        }
        if (data.includes(0)) { throw new Problem(`${name} is not a text${betterFormat(name) ? ` Codico reads: it would have to be saved as ${betterFormat(name)} or pdf` : ''}.`); }
        const plain = data.toString('utf8');
        return /^\.html?$/.test(extension) ? htmlToReadableText(plain) : plain;
    }

    private part(whole: string, start: unknown): string {
        const from = typeof start === 'number' && start > 0 ? Math.floor(start) : 0;
        const shown = whole.slice(from, from + PART);
        const rest = whole.length - from - shown.length;
        return shown + (rest > 0 ? `\n[${rest} more characters: go on with start: ${from + shown.length}]` : '');
    }

    /** The text of an email or an event, from whichever way it is written. */
    private bodyOf(value: unknown): string {
        const body = record(value), content = typeof body.content === 'string' ? body.content : '';
        return (body.contentType === 'html' ? htmlToReadableText(content) : content).replace(/\r\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
    }

    private async folder(name: string, signal?: AbortSignal): Promise<string> {
        const known = FOLDERS[name.toLowerCase()];
        if (known) { return known; }
        const { found } = await this.all('/me/mailFolders', { $select: 'id,displayName', $top: '100' }, 300, signal);
        const wanted = found.find(one => same(words(one.displayName), name));
        if (!wanted) { throw new Problem(`There is no mail folder "${name}". There are: ${found.map(one => words(one.displayName)).join(', ').slice(0, 800)}`); }
        return encodeURIComponent(words(wanted.id));
    }

    /** Runs a tool; gives what the model reads. */
    async call(name: string, args: Json, signal?: AbortSignal): Promise<{ text: string; failed?: boolean }> {
        const run = this.runs[name];
        if (!run) { return { text: `There is no tool ${name}`, failed: true }; }
        const missing = OUTLOOK_TOOLS.find(one => one.name === name)!.inputSchema.required?.filter(one => args[one] === undefined || args[one] === '');
        if (missing?.length) { return { text: `${name} needs ${missing.join(', ')}`, failed: true }; }
        try { return { text: await run(args, signal) }; }
        catch (error) { if (error instanceof Problem) { return { text: error.message, failed: true }; } throw error; }
    }

    private line(mail: Json): string {
        const at = new Date(words(mail.receivedDateTime));
        return `${this.short('m', mail.id)} ${Number.isNaN(at.getTime()) ? '' : local(at)}${mail.isRead === false ? ' · unread' : ''}${mail.isDraft ? ' · draft' : ''}${mail.hasAttachments ? ' · attachments' : ''}\n`
            + `  from ${address(mail.from) || '(nobody)'} to ${people(mail.toRecipients) || '(nobody)'}\n  ${words(mail.subject) || '(no subject)'}\n  ${words(mail.bodyPreview).replace(/\s+/g, ' ').slice(0, 160)}`;
    }

    private recipients(value: unknown, what: string): Json[] {
        const given = Array.isArray(value) ? value : typeof value === 'string' && value.trim() ? value.split(/[;,]/) : [];
        return given.map(one => {
            const match = /^(?:(.*?)\s*<)?([^\s<>@]+@[^\s<>@]+\.[^\s<>@]+)>?$/.exec(words(one));
            if (!match) { throw new Problem(`${what}: "${words(one)}" is not an email address. Look it up, or ask the person; never guess one.`); }
            return { emailAddress: { address: match[2], ...(match[1]?.trim() ? { name: match[1].trim() } : {}) } };
        });
    }

    /** A draft with exactly these people and this text; of an answer, with the exchange below, as Outlook writes it. */
    private async draft(args: Json, signal?: AbortSignal): Promise<Json> {
        const to = this.recipients(args.to, 'to');
        if (!to.length) { throw new Problem('to: give at least one address'); }
        const message = { subject: words(args.subject), toRecipients: to, ccRecipients: this.recipients(args.cc, 'cc'), bccRecipients: this.recipients(args.bcc, 'bcc') };
        const body = typeof args.body === 'string' ? args.body : '';
        if (args.answers && args.forwards) { throw new Problem('An email answers one or forwards one, not both'); }
        if (!args.answers && !args.forwards) { return this.graph('POST', '/me/messages', { body: { ...message, body: { contentType: 'text', content: body } }, signal }); }
        const of = this.full('m', args.answers ?? args.forwards, 'email');
        const made = await this.graph('POST', `/me/messages/${of}/${args.answers ? 'createReply' : 'createForward'}`, { body: { comment: body }, signal });
        // The people of the original are replaced: who gets it is who the person approved
        return { ...made, ...await this.graph('PATCH', `/me/messages/${encodeURIComponent(words(made.id))}`, { body: message, signal }) };
    }

    /** The event, when it is the one named, with the guests it is said to have. */
    private async event(args: Json, signal?: AbortSignal, telling = true): Promise<Json> {
        const event = await this.graph('GET', `/me/events/${this.full('e', args.event, 'event')}`, { query: { $select: EVENT_FIELDS }, signal });
        if (!same(words(event.subject), words(args.now_titled))) { throw new Problem(`${words(args.event)} is "${words(event.subject)}", not "${words(args.now_titled)}". Nothing was done: check which one is meant.`); }
        const guests = rows(event.attendees).length;
        if (telling && guests && args.now_guests !== guests) { throw new Problem(`It has ${guests} guest${guests === 1 ? '' : 's'} (${people(event.attendees).slice(0, 300)}), who would be told by email. If that is meant, call again with now_guests: ${guests}.`); }
        return event;
    }

    private eventLine(event: Json): string {
        const { start, end } = spanOf(event);
        const last = new Date(end.getTime() - 1);
        const when = event.isAllDay ? `${weekday(start)} ${day(start)}${day(last) === day(start) ? '' : ` to ${weekday(last)} ${day(last)}`}, all day` : `${local(start)} to ${day(start) === day(end) ? clock(end) : local(end)}`;
        const guests = rows(event.attendees).length, answer = words(record(event.responseStatus).response);
        return `${this.short('e', event.id)} ${when}\n  ${words(event.subject) || '(no title)'}${event.isCancelled ? ' · cancelled' : ''}${words(record(event.location).displayName) ? ` · ${words(record(event.location).displayName)}` : ''}`
            + `${guests ? ` · ${guests} guest${guests === 1 ? '' : 's'}` : ''}${event.isOrganizer === false ? ` · from ${address(event.organizer)}, ${answer === 'notResponded' || answer === 'none' ? 'not answered' : answer === 'tentativelyAccepted' ? 'maybe' : answer}` : ''}`;
    }

    /** The fields of an event that are given, as Graph takes them. */
    private eventBody(args: Json, now?: Json): Json {
        const body: Json = {};
        if (args.title !== undefined) { body.subject = words(args.title); }
        const whole = args.all_day === undefined ? now?.isAllDay === true : args.all_day === true;
        if (args.start !== undefined || args.end !== undefined || args.all_day !== undefined) {
            const was = now && spanOf(now);
            if (!was && (args.start === undefined || args.end === undefined)) { throw new Problem('Give start and end'); }
            const start = args.start === undefined ? was!.start : moment(args.start, 'start');
            // Moved without a new end: it lasts as long as before
            const end = args.end !== undefined ? moment(args.end, 'end', whole) : new Date(start.getTime() + was!.end.getTime() - was!.start.getTime());
            if (whole) {
                const plain = (at: Date): Json => ({ dateTime: `${day(at)}T00:00:00`, timeZone: 'UTC' });
                const after = new Date(end.getFullYear(), end.getMonth(), end.getDate() + (args.end !== undefined && end.getHours() + end.getMinutes() > 0 ? 1 : 0));
                if (after <= start) { throw new Problem('The end is before the start'); }
                Object.assign(body, { start: plain(start), end: plain(after) });
            } else {
                if (end <= start) { throw new Problem('The end is not after the start'); }
                Object.assign(body, { start: utc(start), end: utc(end) });
            }
            body.isAllDay = whole;
        }
        if (args.place !== undefined) { body.location = { displayName: words(args.place) }; }
        if (args.notes !== undefined) { body.body = { contentType: 'text', content: words(args.notes) }; }
        if (args.guests !== undefined) { body.attendees = this.recipients(args.guests, 'guests').map(one => ({ ...one, type: 'required' })); }
        if (args.online !== undefined) { body.isOnlineMeeting = args.online === true; }
        if (typeof args.reminder_minutes === 'number') { body.reminderMinutesBeforeStart = args.reminder_minutes; body.isReminderOn = args.reminder_minutes >= 0; }
        return body;
    }

    private async between(from: Date, to: Date, signal?: AbortSignal): Promise<{ found: Json[]; more: boolean }> {
        if (to <= from) { throw new Problem('to is before from'); }
        return this.all('/me/calendarView', { startDateTime: from.toISOString(), endDateTime: to.toISOString(), $select: EVENT_FIELDS, $orderby: 'start/dateTime', $top: '100' }, 300, signal);
    }

    private person(contact: Json): string {
        const phones = [...(Array.isArray(contact.businessPhones) ? contact.businessPhones : []), ...(Array.isArray(contact.homePhones) ? contact.homePhones : []), contact.mobilePhone].filter(one => typeof one === 'string' && one);
        const emails = rows(contact.emailAddresses).map(one => words(one.address)).filter(Boolean);
        return `${this.short('c', contact.id)} ${[words(contact.displayName) || '(no name)', emails.join(', '), phones.join(', '), words(contact.companyName)].filter(Boolean).join(' · ')}`;
    }

    private personBody(args: Json): Json {
        const strings = (value: unknown, what: string): string[] => { if (!Array.isArray(value)) { throw new Problem(`${what} is a list`); } return value.map(words).filter(Boolean); };
        const [first, ...rest] = words(args.name).split(/\s+/);
        const phones = args.phones === undefined ? undefined : strings(args.phones, 'phones');
        return {
            ...(words(args.name) ? { displayName: words(args.name), givenName: first, surname: rest.join(' ') } : {}),
            ...(args.emails === undefined ? {} : { emailAddresses: this.recipients(strings(args.emails, 'emails'), 'emails').map(one => ({ address: record(one.emailAddress).address, name: words(args.name) || undefined })) }),
            ...(phones ? { mobilePhone: phones[0] ?? '', businessPhones: phones.slice(1, 3), homePhones: phones.slice(3, 5) } : {}),
            ...(args.company === undefined ? {} : { companyName: words(args.company) }), ...(args.notes === undefined ? {} : { personalNotes: words(args.notes) }),
        };
    }

    private item(one: Json): string {
        const folder = one.folder ? record(one.folder) : undefined;
        const at = new Date(words(one.lastModifiedDateTime)), where = plainPath(words(record(one.parentReference).path).replace(/^.*?root:?/, '')).replace(/^\//, '');
        return `${this.short('f', one.id)} ${words(one.name)}${folder ? `/ · ${String(folder.childCount ?? 0)} inside` : ` · ${Math.max(1, Math.round(Number(one.size ?? 0) / 1024))} KB`}${Number.isNaN(at.getTime()) ? '' : ` · changed ${day(at)}`}${where ? ` · in ${where}` : ''}`;
    }

    private readonly runs: Record<string, (args: Json, signal?: AbortSignal) => Promise<string>> = {
        search_mail: async (args, signal) => {
            const count = Math.min(50, Math.max(1, Math.floor(Number(args.count) || 15)));
            const plain = (value: unknown): string => words(value).replace(/["\\]+/g, ' ').trim();
            const since = args.since === undefined ? undefined : moment(args.since, 'since'), before = args.before === undefined ? undefined : moment(args.before, 'before');
            const searching = !!(plain(args.words) || plain(args.from));
            const folder = words(args.folder) ? await this.folder(words(args.folder), signal) : searching ? '' : 'inbox';
            const where = folder ? `/me/mailFolders/${folder}/messages` : '/me/messages';
            const fits = (mail: Json): boolean => { const at = new Date(words(mail.receivedDateTime)); return (!since || at >= since) && (!before || at < before) && (!args.unread || mail.isRead === false) && (!args.attachments || mail.hasAttachments === true); };
            let found: Json[], more: boolean;
            if (searching) {
                // A search cannot be filtered as well: what it cannot say is looked at here, in the first 200
                const query = [plain(args.words), plain(args.from) ? `from:${/\s/.test(plain(args.from)) ? `(${plain(args.from)})` : plain(args.from)}` : '', since ? `received>=${day(since)}` : '', before ? `received<=${day(before)}` : ''].filter(Boolean).join(' ');
                const all = await this.all(where, { $search: `"${query}"`, $select: MAIL_FIELDS, $top: '50' }, 200, signal);
                const fitting = all.found.filter(fits);
                found = fitting.slice(0, count); more = fitting.length > count || all.more;
            } else {
                const filter = [`receivedDateTime ge ${(since ?? new Date(0)).toISOString()}`, before ? `receivedDateTime lt ${before.toISOString()}` : '', args.unread ? 'isRead eq false' : '', args.attachments ? 'hasAttachments eq true' : ''].filter(Boolean).join(' and ');
                ({ found, more } = await this.all(where, { $filter: filter, $orderby: 'receivedDateTime desc', $select: MAIL_FIELDS, $top: String(count) }, count, signal));
            }
            return found.length ? found.map(mail => this.line(mail)).join('\n') + (more ? '\n(There are more: narrow the search, or ask for more with count.)' : '') : 'No email found.';
        },
        read_mail: async (args, signal) => {
            const prefer = 'outlook.body-content-type="text"', query = { $select: MAIL_FIELDS + ',bccRecipients,body,uniqueBody' };
            const mail = await this.graph('GET', `/me/messages/${this.full('m', args.mail, 'email')}`, { query, prefer, signal });
            const mails = args.conversation && words(mail.conversationId)
                ? (await this.all('/me/messages', { ...query, $filter: `conversationId eq '${words(mail.conversationId).replace(/'/g, "''")}'`, $top: '25' }, 50, signal, prefer)).found.sort((a, b) => words(a.receivedDateTime).localeCompare(words(b.receivedDateTime))) : [mail];
            const shown: string[] = [];
            for (const one of mails) {
                const attached = one.hasAttachments ? rows((await this.graph('GET', `/me/messages/${encodeURIComponent(words(one.id))}/attachments`, { query: { $select: 'id,name,size,contentType' }, signal })).value) : [];
                const whole = this.bodyOf(mails.length > 1 && words(record(one.uniqueBody).content) ? one.uniqueBody : one.body);
                shown.push([`${this.short('m', one.id)} ${local(new Date(words(one.receivedDateTime)))}${one.isDraft ? ' · draft' : ''}`, `From: ${address(one.from)}`, `To: ${people(one.toRecipients)}`, people(one.ccRecipients) ? `Cc: ${people(one.ccRecipients)}` : '', people(one.bccRecipients) ? `Bcc: ${people(one.bccRecipients)}` : '',
                    `Subject: ${words(one.subject)}`, ...attached.map(file => `Attachment ${this.short('a', file.id)}: ${words(file.name)} (${Math.max(1, Math.round(Number(file.size ?? 0) / 1024))} KB)`)].filter(Boolean).join('\n') + `\n\n${whole || '(no text)'}`);
            }
            return this.part(shown.join('\n\n────\n\n'), args.start);
        },
        read_attachment: async (args, signal) => {
            const file = await this.graph('GET', `/me/messages/${this.full('m', args.mail, 'email')}/attachments/${this.full('a', args.attachment, 'attachment')}`, { signal });
            const name = words(file.name);
            if (typeof file.contentBytes !== 'string') { throw new Problem(`${name} is ${/reference/i.test(words(file['@odata.type'])) ? 'a link to a file, not the file' : 'an email or an event of its own'}: Codico cannot read it here.`); }
            if (file.contentBytes.length > MAX_FILE * 4 / 3) { throw new Problem(`${name} is too large to read here`); }
            return this.part(`${name}\n\n${await this.textOf(name, Buffer.from(file.contentBytes, 'base64'), signal)}`, args.start);
        },
        draft_mail: async (args, signal) => `Saved as a draft, ${this.short('m', (await this.draft(args, signal)).id)}. It was not sent: the person finds it in Outlook's drafts.`,
        send_mail: async (args, signal) => {
            const made = await this.draft(args, signal);
            const id = encodeURIComponent(words(made.id));
            try { await this.graph('POST', `/me/messages/${id}/send`, { signal }); }
            catch (error) {
                if (error instanceof Problem) { throw new Problem(`It was not sent, and is in the drafts as ${this.short('m', made.id)}. ${error.message}`); }
                throw error;
            }
            return `Sent to ${[...rows(made.toRecipients), ...rows(made.ccRecipients), ...rows(made.bccRecipients)].map(address).join(', ')}.`;
        },
        sort_mail: async (args, signal) => {
            const action = words(args.action), mails = rows(args.mails);
            if (!mails.length || mails.length > 50) { throw new Problem('mails: give 1 to 50, each with its id and subject'); }
            const marks: Record<string, Json> = { read: { isRead: true }, unread: { isRead: false }, flag: { flag: { flagStatus: 'flagged' } }, unflag: { flag: { flagStatus: 'notFlagged' } } };
            const target = action === 'move' ? words(args.folder) : { archive: 'archive', junk: 'junk', trash: 'trash' }[action];
            if (!marks[action] && !target) { throw new Problem(action === 'move' ? 'move needs folder' : 'action: read, unread, flag, unflag, archive, junk, trash or move'); }
            // Every one is checked before the first is touched
            const checked: Array<{ short: string; id: string }> = [];
            for (const one of mails) {
                const id = this.full('m', one.id, 'email'), is = words((await this.graph('GET', `/me/messages/${id}`, { query: { $select: 'id,subject' }, signal })).subject);
                if (!same(is, words(one.subject))) { throw new Problem(`${words(one.id)} is "${is}", not "${words(one.subject)}". Nothing was changed.`); }
                checked.push({ short: words(one.id), id });
            }
            const folder = target ? decodeURIComponent(await this.folder(target, signal)) : '';
            let done = 0;
            for (const one of checked) {
                try {
                    const now = target ? await this.graph('POST', `/me/messages/${one.id}/move`, { body: { destinationId: folder }, signal }) : await this.graph('PATCH', `/me/messages/${one.id}`, { body: marks[action], signal });
                    // Moved, it has another id
                    if (words(now.id)) { this.ids.set(one.short, words(now.id)); this.shortOf.set('m' + words(now.id), one.short); }
                    done++;
                } catch (error) { if (error instanceof Problem && done) { throw new Problem(`Done for ${done} of ${checked.length}, then: ${error.message}`); } throw error; }
            }
            return `Done for ${done} email${done === 1 ? '' : 's'}: ${target ? `moved to ${target}` : action}.`;
        },
        list_events: async (args, signal) => {
            const from = args.from === undefined ? new Date() : moment(args.from, 'from');
            const to = args.to === undefined ? new Date(from.getTime() + 7 * 86_400_000) : moment(args.to, 'to', true);
            const { found, more } = await this.between(from, to, signal);
            const wanted = words(args.words).toLowerCase();
            const fitting = wanted ? found.filter(event => `${words(event.subject)} ${words(event.bodyPreview)} ${words(record(event.location).displayName)} ${people(event.attendees)}`.toLowerCase().includes(wanted)) : found;
            return (fitting.length ? fitting.map(event => this.eventLine(event)).join('\n') : `No event${wanted ? ' with these words' : ''} from ${local(from)} to ${local(to)}.`) + (more ? '\n(There are more: ask for fewer days.)' : '');
        },
        read_event: async (args, signal) => {
            const event = await this.graph('GET', `/me/events/${this.full('e', args.event, 'event')}`, { query: { $select: EVENT_FIELDS + ',body' }, prefer: 'outlook.body-content-type="text"', signal });
            const answers: Record<string, string> = { accepted: 'yes', declined: 'no', tentativelyAccepted: 'maybe', organizer: 'organizer' };
            return this.part([this.eventLine(event), `Organizer: ${address(event.organizer)}`, ...rows(event.attendees).map(one => `Guest: ${address(one)} (${answers[words(record(one.status).response)] ?? 'no answer yet'})`),
                words(record(event.onlineMeeting).joinUrl) ? `Online: ${words(record(event.onlineMeeting).joinUrl)}` : '', event.type !== 'singleInstance' && words(event.type) ? 'It is part of a series: a change is made to this one only.' : '', '', this.bodyOf(event.body)].filter(Boolean).join('\n'), undefined);
        },
        free_times: async (args, signal) => {
            const from = moment(args.from, 'from'), to = moment(args.to, 'to', true);
            const hour = (value: unknown, otherwise: string, what: string): string => { const given = words(value) || otherwise; if (!/^([01]?\d|2[0-3]):[0-5]\d$/.test(given)) { throw new Problem(`${what}: write a time as 09:00`); } return given; };
            if (to.getTime() - from.getTime() > 62 * 86_400_000) { throw new Problem('Ask for two months at most'); }
            const { found } = await this.between(from, to, signal);
            const minutes = Math.max(5, Number(args.minutes) || 30);
            const busy = found.filter(event => !event.isCancelled && event.showAs !== 'free' && words(record(event.responseStatus).response) !== 'declined').map(spanOf);
            const free = freeTimes(busy, from, to, { minutes, open: hour(args.day_start, '09:00', 'day_start'), close: hour(args.day_end, '18:00', 'day_end'), weekends: args.weekends === true });
            return free.length ? free.map(one => `${local(one.start)} to ${clock(one.end)}`).join('\n') + '\n(In the person\'s own calendar. Others may be busy then.)' : `No free time of ${minutes} minutes then.`;
        },
        create_event: async (args, signal) => {
            const body = this.eventBody(args);
            const made = await this.graph('POST', '/me/events', { body, signal });
            return `Added:\n${this.eventLine(made)}${rows(body.attendees).length ? '\nThe guests were invited by email.' : ''}`;
        },
        change_event: async (args, signal) => {
            const body = this.eventBody(args, await this.event(args, signal));
            if (!Object.keys(body).length) { throw new Problem('Say what to change'); }
            return `Changed:\n${this.eventLine(await this.graph('PATCH', `/me/events/${this.full('e', args.event, 'event')}`, { body, signal }))}`;
        },
        delete_event: async (args, signal) => {
            const event = await this.event(args, signal);
            await this.graph('DELETE', `/me/events/${this.full('e', args.event, 'event')}`, { signal });
            return `Deleted "${words(event.subject)}".`;
        },
        answer_event: async (args, signal) => {
            const how = { accept: 'accept', tentative: 'tentativelyAccept', decline: 'decline' }[words(args.answer)];
            if (!how) { throw new Problem('answer: accept, tentative or decline'); }
            const event = await this.event(args, signal, false);
            if (event.isOrganizer) { throw new Problem('The person made this event: there is no invitation to answer.'); }
            await this.graph('POST', `/me/events/${this.full('e', args.event, 'event')}/${how}`, { body: { comment: words(args.message), sendResponse: true }, signal });
            return `Answered "${words(event.subject)}": ${words(args.answer)}. ${address(event.organizer)} was told.`;
        },
        search_contacts: async (args, signal) => {
            const { found } = await this.all('/me/contacts', { $select: 'id,displayName,emailAddresses,businessPhones,homePhones,mobilePhone,companyName', $top: '100', $orderby: 'displayName' }, 2000, signal);
            const wanted = words(args.words).toLowerCase().split(/\s+/).filter(Boolean);
            const fitting = found.filter(one => { const all = JSON.stringify([one.displayName, one.emailAddresses, one.businessPhones, one.homePhones, one.mobilePhone, one.companyName]).toLowerCase(); return wanted.every(word => all.includes(word)); });
            return fitting.length ? fitting.slice(0, 60).map(one => this.person(one)).join('\n') + (fitting.length > 60 ? `\n(${fitting.length - 60} more: look for one by name.)` : '') : 'No contact found.';
        },
        add_contact: async (args, signal) => `Added:\n${this.person(await this.graph('POST', '/me/contacts', { body: this.personBody(args), signal }))}`,
        change_contact: async (args, signal) => {
            const where = `/me/contacts/${this.full('c', args.contact, 'contact')}`, now = words((await this.graph('GET', where, { query: { $select: 'id,displayName' }, signal })).displayName);
            if (!same(now, words(args.now_named))) { throw new Problem(`${words(args.contact)} is "${now}", not "${words(args.now_named)}". Nothing was changed.`); }
            const body = this.personBody(args);
            if (!Object.keys(body).length) { throw new Problem('Say what to change'); }
            return `Changed:\n${this.person(await this.graph('PATCH', where, { body, signal }))}`;
        },
        list_files: async (args, signal) => {
            const folder = words(args.folder).replace(/^\/+|\/+$/g, '');
            const where = !folder ? '/me/drive/root/children' : this.ids.has(folder) && folder.startsWith('f') ? `/me/drive/items/${this.full('f', folder, 'folder')}/children` : `/me/drive/root:/${folder.split('/').map(encodeURIComponent).join('/')}:/children`;
            const { found, more } = await this.all(where, { $top: '200', $select: 'id,name,size,folder,file,lastModifiedDateTime' }, 200, signal);
            return found.length ? found.map(one => this.item(one)).join('\n') + (more ? '\n(There are more: look for one by name.)' : '') : 'The folder is empty.';
        },
        search_files: async (args, signal) => {
            const { found, more } = await this.all(`/me/drive/root/search(q='${encodeURIComponent(words(args.words).replace(/'/g, "''"))}')`, { $top: '30', $select: 'id,name,size,folder,file,lastModifiedDateTime,parentReference' }, 30, signal);
            return found.length ? found.map(one => this.item(one)).join('\n') + (more ? '\n(There are more: use more precise words.)' : '') : 'No file found.';
        },
        read_file: async (args, signal) => {
            const where = `/me/drive/items/${this.full('f', args.file, 'file')}`, item = await this.graph('GET', where, { query: { $select: 'id,name,size,folder' }, signal });
            const name = words(item.name);
            if (item.folder) { throw new Problem(`${name} is a folder: use list_files`); }
            if (Number(item.size) > MAX_FILE) { throw new Problem(`${name} is ${Math.round(Number(item.size) / 1024 / 1024)} MB, and ${MAX_FILE / 1024 / 1024} MB can be read at most`); }
            return this.part(`${name}\n\n${await this.textOf(name, await this.download(where + '/content', signal), signal)}`, args.start);
        },
        create_file: async (args, signal) => {
            const name = words(args.name);
            if (!name || /[\\/:*?"<>|#%]/.test(name) || /^\.+$/.test(name)) { throw new Problem('name: a file name, without a folder'); }
            if (isDocument(name) || betterFormat(name)) { throw new Problem(`${name} would not open: only text can be saved here, such as a .md, .txt, .csv or .html file`); }
            const content = typeof args.content === 'string' ? args.content : '';
            const made = await this.graph('PUT', `/me/drive/special/approot:/${encodeURIComponent(name)}:/content`, { query: { '@microsoft.graph.conflictBehavior': 'fail' }, body: content || ' ', signal });
            return `Saved: ${this.item(made)}`;
        },
    };
}
