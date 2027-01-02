/**
 * Recall: the model looks in earlier conversations. What is searched and given is what was asked and what Codico answered,
 * with the steps in a line each: never the output of a tool (a file, an email, a page), which may be long, private or hostile.
 *
 * It looks in the conversations of this folder. Those of other folders are another project's, and may be another client's:
 * the person is asked first, once a session. The assistant's (assistant.ts) are about the person, and stay with it.
 */
import { RecallVectors } from './recallVectors';
import { looksLikeSecret } from '../projectMemory';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { RecallTool } from '../toolParser';
import { wrapUntrusted } from '../untrustedContent';
import { messageText } from '../historyCompaction';
import { SessionStore, sessionsRoot, summarize, typedRequests, type SavedSession } from './sessions';

/** A request and what came of it. `answered`: all that Codico said; `last`: how it ended, which counts the most. */
interface Exchange { asked: string; answered: string; last: string; steps: string[]; at: number }
interface Talk { id: string; folder: string; title: string; at: number; exchanges: Exchange[] }

/** At most this many conversations are read, the newest first, and this much of them. */
const MOST_FILES = 400;
const MOST_BYTES = 150 * 1024 * 1024;
const FOUND = 6;
/** What one answer may give. */
const MOST_CHARS = 9000;

/** The words of a text, without accents and case; the commonest endings of a word are left out, so that "tests" finds "test". */
export function wordsOf(text: string): string[] {
    return (text.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().match(/[\p{L}\p{N}_]{2,}/gu) ?? [])
        .map(word => word.length > 4 ? word.replace(/(?:ing|ed|es|s|e)$/, '') : word.length > 3 ? word.replace(/s$/, '') : word);
}
const COMMON = new Set(wordsOf('the a an and or of to in on for with is are was were it this that we you my our at by from as be do did how what when where which who le la les un une des du de et ou en dans sur pour avec est que qui quoi comment nous vous je tu il elle au aux ce cette'));

const clip = (text: string, most: number): string => text.length > most ? text.slice(0, most - 1) + '…' : text;
const day = (at: number): string => { const date = new Date(at); return [date.getFullYear(), date.getMonth() + 1, date.getDate()].map(part => String(part).padStart(2, '0')).join('-'); };

/** A conversation as its exchanges: from what its view showed, which outlives a summary, else from the model's history. */
export function exchangesOf(session: SavedSession): Exchange[] {
    const found: Exchange[] = [];
    const last = (): Exchange | undefined => found[found.length - 1];
    const said = (text: string): void => { const now = last(), plain = spoken(text); if (now && plain) { now.answered += (now.answered ? '\n\n' : '') + plain; now.last = plain; } };
    if (session.timeline?.some(entry => entry.kind === 'you')) {
        for (const entry of session.timeline) {
            if (entry.kind === 'you') { found.push({ asked: entry.text.split(/\n\n\[(?:Piped input|Attached by the user)/)[0], answered: '', last: '', steps: [], at: entry.at }); }
            else if (entry.kind === 'codico') { said(entry.text); }
            else if (entry.kind === 'step') { last()?.steps.push(`${entry.title}${entry.failed ? ' (failed)' : ''}`); }
        }
        return found;
    }
    const at = Date.parse(session.updatedAt) || 0;
    for (const message of session.history) {
        const asked = message.role === 'user' ? typedRequests([message], 4000)[0] : undefined;
        if (asked) { found.push({ asked, answered: '', last: '', steps: [], at }); }
        else if (message.role === 'assistant') { said(messageText(message)); }
    }
    return found;
}

/** The elements a model writes calls in, and the results it made up for them (unseen.ts): older conversations have both. */
const MADE = ['invoke', 'function_results', 'function_calls', 'result'];

/** What the model said in a message, without the calls it wrote in it, nor results it made up. */
function spoken(text: string): string {
    let left = text.replace(/^(`{3,})[a-z_]+\n[\s\S]*?\n\1[ \t]*$/gm, '');
    for (const name of MADE) {
        // From the first opening to the last closing: they hold one another, and nothing said between two of them is worth it
        const open = left.search(new RegExp(`^[ \\t]*<${name}[ >]`, 'm')), closing = `</${name}>`, close = left.lastIndexOf(closing);
        if (open >= 0 && close > open) { left = left.slice(0, open) + left.slice(close + closing.length); }
    }
    return left.split('\n').filter(line => !/^\s*\[\{"type":\s*"text"/.test(line)).join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

export interface RecallOptions {
    cwd: string;
    /** The conversation that is open: what it holds, the model has. */
    current?: () => string | undefined;
    /** Asks the person whether the conversations of other folders may be looked in. */
    ask: (description: string) => Promise<boolean>;
    /** The assistant's folder: its conversations are never given to a project. */
    personal?: string;
    baseDir?: string;
    automatic?: () => boolean;
    model?: () => string | undefined;
    url?: () => string;
    onAutomatic?: () => void;
}

export class Recall {
    private elsewhere = false;
    /** Conversations read, until their file changes. */
    private readonly read = new Map<string, { stamp: string; talk: Talk | undefined }>();

    constructor(private readonly options: RecallOptions) {}

    private readonly vectors = new RecallVectors();

    private async search(talks: Talk[], query: string, signal?: AbortSignal) {
        const lexical = rank(talks, query);
        const model = this.options.model?.();
        if (!model) { return once(lexical); }
        const key = (hit: { talk: Talk; index: number }) => hit.talk.id + '#' + hit.index;
        // Reserve room for recent conversations with no matching words.
        const pool = new Map(lexical.slice(0, 12).map(hit => [key(hit), hit]));
        for (const talk of talks) {
            for (let index = talk.exchanges.length - 1; index >= 0 && pool.size < 48; index--) {
                const hit = { talk, index, score: 0 };
                if (!pool.has(key(hit))) { pool.set(key(hit), hit); }
            }
            if (pool.size >= 48) { break; }
        }
        const scores = await this.vectors.scores(model, this.options.url?.() ?? 'http://127.0.0.1:11434', query,
            [...pool].map(([key, { talk, index }]) => ({ key, ...talk.exchanges[index] })), signal);
        if (!scores.size) { return once(lexical); }
        const all = new Map(lexical.map(hit => [key(hit), hit]));
        for (const [id, hit] of pool) {
            if ((scores.get(id) ?? 0) >= 0.65 && !all.has(id)) { all.set(id, hit); }
        }
        const best = lexical[0]?.score || 1;
        const blended = [...all].map(([id, hit]) => {
            const similarity = scores.get(id) ?? 0;
            return { ...hit, similarity, score: 0.45 * hit.score / best + 0.55 * Math.max(0, similarity) };
        });
        return once(blended.sort((a, b) => b.score - a.score));
    }

    /** At most two relevant snippets for this turn, never another folder, even after an explicit global search. */
    async proactive(prompt: string, signal?: AbortSignal): Promise<string> {
        if (!this.options.automatic?.()) { return ''; }
        const query = prompt.split(/\n\n\[(?:Piped input|Attached by the user)/)[0].trim().slice(0, 600);
        const wanted = [...new Set(wordsOf(query).filter(w => !COMMON.has(w)))];
        if (wanted.length < 2 || looksLikeSecret(query)) { return ''; }
        const hits = await this.search(this.talks(false, signal, true), query, signal);
        const shown: string[] = [];
        for (const hit of hits) {
            const item = hit.talk.exchanges[hit.index];
            if (!item.last || looksLikeSecret(item.asked) || looksLikeSecret(item.last)) { continue; }
            const words = new Set(wordsOf(item.asked + ' ' + item.last.slice(0, 1500)));
            const matches = wanted.filter(w => words.has(w)).length;
            const semantic = 'similarity' in hit && Number(hit.similarity) >= 0.78;
            if (!semantic && matches < Math.max(2, Math.ceil(wanted.length / 2))) { continue; }
            shown.push(hit.talk.id.slice(0, 8) + '#' + (hit.index + 1) + ' · ' + day(item.at || hit.talk.at) +
                '\nAsked: ' + clip(item.asked, 160) + '\nAnswer: ' + clip(item.last, 340));
            if (shown.length === 2) { break; }
        }
        if (!shown.length) { return ''; }
        this.options.onAutomatic?.();
        return this.given(shown.join('\n\n'), '', '');
    }

    async run(tool: RecallTool, signal?: AbortSignal): Promise<string> {
        if (tool.action === 'read') { return this.show(tool); }
        if (!tool.words?.trim()) { return '[recall] ERROR: give words to look for'; }
        if (tool.everywhere && !this.elsewhere) {
            if (!await this.options.ask(`Look in your conversations of other folders too, for: ${clip(tool.words.replace(/\s+/g, ' '), 200)}\nWhat is found goes to the model of this chat.`)) { return 'Denied: the user does not want the conversations of other folders looked in. Use those of this one.'; }
            this.elsewhere = true;
        }
        const since = tool.since ? Date.parse(tool.since) : undefined;
        if (since !== undefined && Number.isNaN(since)) { return '[recall] ERROR: since is a date, such as 2027-01-05'; }
        const talks = this.talks(!!tool.everywhere, signal).filter(talk => since === undefined || talk.at >= since);
        const found = await this.search(talks, tool.words, signal);
        if (!found.length) { return `[recall] No earlier conversation ${tool.everywhere ? 'in any folder' : 'in this folder'} is about that${tool.everywhere ? '' : '. With everywhere: true, those of other folders are looked in (the user is asked)'}. Try other words for it.`; }
        const shown = found.slice(0, FOUND).map(({ talk, index }) => {
            const one = talk.exchanges[index];
            return `${talk.id.slice(0, 8)}#${index + 1} · ${day(one.at || talk.at)} · ${clip(talk.title, 70)}${tool.everywhere ? ` · ${talk.folder}` : ''}\n  Asked: ${clip(one.asked.replace(/\s+/g, ' '), 300)}\n  Codico: ${clip(passage(one, tool.words!), 500)}`;
        });
        return this.given(shown.join('\n\n'), found.length > FOUND ? `${found.length - FOUND} more: use more precise words.` : '', 'Read one in full with action "read" and its id.');
    }

    private show(tool: RecallTool): string {
        const match = /^([0-9a-f]{8}[0-9a-f-]*)(?:#(\d+))?$/i.exec(tool.id?.trim() ?? '');
        if (!match) { return '[recall] ERROR: give the id of a conversation, as a search shows it (1a2b3c4d#2)'; }
        const talk = this.talks(this.elsewhere).find(one => one.id.toLowerCase().startsWith(match[1].toLowerCase()));
        if (!talk) { return `[recall] ERROR: there is no conversation ${match[1]} here. Search first.`; }
        const wanted = match[2] ? Number(match[2]) - 1 : undefined;
        if (wanted !== undefined && !talk.exchanges[wanted]) { return `[recall] ERROR: this conversation has ${talk.exchanges.length} exchanges`; }
        const part = wanted === undefined ? talk.exchanges.map((one, index) => ({ one, index })) : [{ one: talk.exchanges[wanted], index: wanted }];
        const room = Math.floor(MOST_CHARS / part.length);
        const text = part.map(({ one, index }) => `#${index + 1} · ${day(one.at || talk.at)}\nAsked: ${clip(one.asked, Math.max(200, Math.floor(room / 3)))}${one.steps.length ? `\nSteps: ${clip(one.steps.join(' · '), Math.max(150, Math.floor(room / 5)))}` : ''}\nCodico: ${clip(one.answered || '(no answer)', Math.max(300, Math.floor(room / 2)))}`).join('\n\n');
        return this.given(`${talk.title} (${talk.folder})\n\n${clip(text, MOST_CHARS)}`, '', wanted === undefined && talk.exchanges.length > 1 ? `Read one exchange in full with its number: ${talk.id.slice(0, 8)}#1` : '');
    }

    private given(text: string, more: string, hint: string): string {
        return `${wrapUntrusted('earlier conversations', text)}\n${[more, 'This is how things were then: check what still holds before you rely on it.', hint].filter(Boolean).join(' ')}`;
    }

    /** The conversations there are, the newest first. */
    private talks(everywhere: boolean, signal?: AbortSignal, automatic = false): Talk[] {
        const base = this.options.baseDir ?? sessionsRoot();
        let own: string;
        try {
            if (!fs.lstatSync(base).isDirectory()) { return []; }
            own = new SessionStore(this.options.cwd, base).root;
        } catch { return []; }
        let folders = [own];
        if (everywhere) { try { folders = [...new Set([own, ...fs.readdirSync(base).map(name => path.join(base, name))])]; } catch { /* only this one */ } }
        const files = folders.flatMap(folder => {
            try {
                if (!fs.lstatSync(folder).isDirectory()) { return []; }
                return fs.readdirSync(folder).filter(name => /^[0-9a-f-]{36}\.json$/i.test(name)).flatMap(name => {
                    const file = path.join(folder, name), stat = fs.lstatSync(file, { throwIfNoEntry: false });
                    return stat?.isFile() ? [{ file, size: stat.size, at: stat.mtimeMs, stamp: `${stat.mtimeMs}:${stat.size}` }] : [];
                });
            } catch { return []; }
        }).sort((a, b) => b.at - a.at).slice(0, automatic ? 40 : MOST_FILES);
        const current = this.options.current?.();
        const personal = this.options.personal && canonical(this.options.personal);
        const here = canonical(this.options.cwd);
        const found: Talk[] = [];
        let bytes = 0;
        for (const file of files) {
            signal?.throwIfAborted();
            bytes += file.size;
            if (bytes > (automatic ? 8 * 1024 * 1024 : MOST_BYTES)) { break; }
            let known = this.read.get(file.file);
            if (known?.stamp !== file.stamp) { known = { stamp: file.stamp, talk: this.talk(file.file) }; this.read.set(file.file, known); }
            const talk = known.talk;
            if (!talk || talk.id === current || (!everywhere && canonical(talk.folder) !== here)) { continue; }
            if (personal && personal !== here && canonical(talk.folder) === personal) { continue; }
            found.push(talk);
        }
        return found;
    }

    private talk(file: string): Talk | undefined {
        try {
            const head = JSON.parse(fs.readFileSync(file, 'utf8')) as SavedSession;
            if (head.version !== 1 || head.id !== path.basename(file, '.json') || typeof head.workspace !== 'string' || !Array.isArray(head.history)) { return undefined; }
            const exchanges = exchangesOf(head).filter(one => one.asked.trim());
            return exchanges.length ? { id: head.id, folder: head.workspace, title: summarize(head).title, at: Date.parse(head.updatedAt) || 0, exchanges } : undefined;
        } catch { return undefined; }
    }
}

const canonical = (folder: string): string => { let real = path.resolve(folder); try { real = fs.realpathSync(folder); } catch { /* as given */ } return process.platform === 'win32' ? real.toLowerCase() : real; };

/** The exchanges that are about these words, best first: rare words weigh more, and so do what was asked and the title. */
export function rank(talks: readonly Talk[], query: string, now = Date.now()): Array<{ talk: Talk; index: number; score: number }> {
    const all = [...new Set(wordsOf(query))];
    const wanted = all.filter(word => !COMMON.has(word)).length ? all.filter(word => !COMMON.has(word)) : all;
    const entries = talks.flatMap(talk => talk.exchanges.map((one, index) => ({ talk, index, weights: weigh([[talk.title, 1], [one.asked, 2], [one.answered, 1], [one.steps.join(' '), 0.5]]), at: one.at || talk.at })));
    const holds = (weights: Map<string, number>, word: string): number => weights.get(word) ?? (word.length >= 4 ? [...weights].reduce((best, [other, weight]) => other.startsWith(word) ? Math.max(best, weight * 0.6) : best, 0) : 0);
    const scores = entries.map(() => 0), matched = entries.map(() => 0);
    for (const word of wanted) {
        const held = entries.map(entry => holds(entry.weights, word));
        const count = held.filter(Boolean).length;
        if (!count) { continue; }
        const rare = Math.log(1 + (entries.length - count + 0.5) / (count + 0.5));
        held.forEach((weight, i) => { if (weight) { scores[i] += rare * weight / (weight + 1.2); matched[i]++; } });
    }
    return entries.map((entry, i) => ({ talk: entry.talk, index: entry.index, score: scores[i] * (matched[i] / wanted.length) * (1 + 0.15 * Math.exp(-(now - entry.at) / (90 * 86_400_000))) }))
        // One word in many, and a common one, is no match
        .filter((one, i) => one.score > 0 && matched[i] >= Math.min(2, Math.ceil(wanted.length / 3)))
        .sort((a, b) => b.score - a.score);
}

function weigh(parts: Array<[string, number]>): Map<string, number> {
    const weights = new Map<string, number>();
    for (const [text, weight] of parts) { for (const word of wordsOf(text.slice(0, 20_000))) { weights.set(word, (weights.get(word) ?? 0) + weight); } }
    return weights;
}

/** The same thing asked several times is one result: the latest, which knows the most. */
function once<T extends { talk: Talk; index: number }>(found: readonly T[]): T[] {
    const latest = new Map<string, T>();
    const at = (one: T): number => one.talk.exchanges[one.index].at || one.talk.at;
    for (const one of found) {
        const key = wordsOf(one.talk.exchanges[one.index].asked).slice(0, 40).join(' '), known = latest.get(key);
        if (!known || at(one) > at(known)) { latest.set(key, one); }
    }
    const kept = new Set(latest.values());
    return found.filter(one => kept.has(one));
}

/** The part of an answer that is about the words, of how it ended before what was said on the way; else the start of its end. */
function passage(one: Exchange, query: string): string {
    const wanted = new Set(wordsOf(query).filter(word => !COMMON.has(word)));
    const inEnd = wordsOf(one.last).some(word => wanted.has(word)) || !wordsOf(one.answered).some(word => wanted.has(word));
    const parts = (inEnd ? one.last : one.answered).split(/\n{2,}/).map(part => part.replace(/\s+/g, ' ').trim()).filter(Boolean);
    const score = (part: string): number => new Set(wordsOf(part).filter(word => wanted.has(word))).size;
    return [...parts].sort((a, b) => score(b) - score(a))[0] ?? '(no answer)';
}
