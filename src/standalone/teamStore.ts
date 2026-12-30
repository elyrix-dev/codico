/**
 * A team kept with its conversation (~/.codico/teams/<conversation>/), so that it goes on after Codico ends or stops:
 * quit while its agents work, closed with the terminal, killed, or the computer restarted. team.json says which agents
 * the team has and what they sent the lead; each agent's own file what it was given and where it stands, where its
 * copy of the project is, what it said and did, and the model's history it goes on from. Each file is written whole
 * under another name first, so it is never read half written; an agent's only when something of it changed. A team
 * nobody went on with for two weeks is let go: its copies' work is kept as patches (agents.ts), and its files go.
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { FileStat } from '../checkpointGit';
import type { ChatMessage } from '../openRouterClient';
import { keptHistory, TimelineEntry, validHistory, validTimeline } from './sessions';

/** How long a team is kept for someone to go on with it. */
export const KEEP_DAYS = 14;
const KEEP_MS = KEEP_DAYS * 86_400_000;
/** An agent's file at most: a longer history loses its images, then its oldest steps. */
const MAX_AGENT_BYTES = 8 * 1024 * 1024;
const MAX_TEAM_BYTES = 1024 * 1024;
const ID = /^[\w-]{1,80}$/;
const NAME = /^[a-z0-9-]{1,40}$/;

export interface SavedAgent {
    id: string;
    name: string;
    role: string;
    task: string;
    model: string;
    /** As it was; one at work (starting, working, waiting) goes on when the team comes back. */
    state: string;
    report?: string;
    note?: string;
    boardTask?: string;
    repo?: string;
    root?: string;
    merged: boolean;
    seconds: number;
    steps: number;
    failed: number;
    tokens: { in: number; out: number };
    costUsd: number;
    changes: FileStat[];
    /** Its copy of the project, and the project and checkpoint store it was made from. */
    copy?: { folder: string; cwd: string; store: string };
    /** The model's history, to go on from. */
    history: ChatMessage[];
    /** What it said and did, as the agents view shows it. */
    talk: TimelineEntry[];
}

/** A message an agent sent the lead, that the lead has not read yet. */
export interface SavedMessage { from: string; role: string; text: string }

/** An agent as team.json lists it: enough to say what the team is without reading every history. */
export interface AgentEntry { id: string; name: string; role: string; state: string }

export interface SavedTeam {
    conversation: string;
    /** The folder of the conversation. */
    workspace: string;
    /** The Codico (its process) that has the team now; none: it was kept for the next one. */
    owner?: number;
    /** The lead was at work on a request when the team was last written: it goes on with it. */
    leadBusy: boolean;
    /** When it was last written. */
    updated: string;
    /** How many messages its agents have sent. */
    mail: number;
    forLead: SavedMessage[];
    agents: SavedAgent[];
}

interface TeamFile extends Omit<SavedTeam, 'agents'> { version: 1; agents: AgentEntry[] }

export class TeamStore {
    /** Where its files are. */
    readonly folder: string;
    /** What each agent's file was last written with: one that has not changed is not written again. */
    private readonly written = new Map<string, string>();

    constructor(readonly conversation: string, readonly home: string) {
        if (!ID.test(conversation)) { throw new Error(`"${conversation}" names no conversation`); }
        this.folder = path.join(home, 'teams', conversation);
    }

    /** The team as it was last written; undefined when none is kept. */
    load(): SavedTeam | undefined {
        const file = readTeamFile(this.folder);
        if (!file) { return undefined; }
        const agents = file.agents.flatMap(entry => {
            const agent = validAgent(readJson(path.join(this.folder, `${entry.id}.json`), MAX_AGENT_BYTES));
            return agent?.id === entry.id ? [agent] : [];
        });
        const { version: _version, agents: _entries, ...team } = file;
        return { ...team, conversation: this.conversation, agents };
    }

    /** The Codico that has this team now, when it is another one and still runs: the team is at work there. */
    heldBy(): number | undefined {
        const owner = readTeamFile(this.folder)?.owner;
        return owner !== undefined && owner !== process.pid && alive(owner) ? owner : undefined;
    }

    /** Writes an agent's file, unless it was written with the same `signature` already. */
    saveAgent(id: string, signature: string, saved: () => SavedAgent): void {
        if (this.written.get(id) === signature) { return; }
        this.write(`${id}.json`, fitted(saved()));
        this.written.set(id, signature);
    }

    /** Writes the team: which agents it has, and the rest of it. */
    saveTeam(team: Omit<SavedTeam, 'agents' | 'updated' | 'conversation'>, agents: AgentEntry[]): void {
        const file: TeamFile = { version: 1, conversation: this.conversation, ...team, updated: new Date().toISOString(), agents };
        this.write('team.json', JSON.stringify(file));
        // The files of agents the team no longer has (a team kept here before)
        const kept = new Set(agents.map(agent => `${agent.id}.json`));
        try {
            for (const name of fs.readdirSync(this.folder)) {
                if (name.endsWith('.json') && name !== 'team.json' && !kept.has(name)) { fs.rmSync(path.join(this.folder, name), { force: true }); this.written.delete(name.slice(0, -5)); }
            }
        } catch { /* the next time */ }
    }

    /** The team is over: its files go. */
    remove(): void {
        this.written.clear();
        fs.rmSync(this.folder, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }

    private write(name: string, text: string): void {
        fs.mkdirSync(this.folder, { recursive: true, mode: 0o700 });
        const part = path.join(this.folder, `.${randomUUID().slice(0, 8)}.part`);
        try {
            fs.writeFileSync(part, text, { mode: 0o600 });
            fs.renameSync(part, path.join(this.folder, name));
        } finally { fs.rmSync(part, { force: true }); }
    }
}

/** Whether the team kept in `folder` is still kept: it was written in the last two weeks. */
export function teamKept(folder: string, now = Date.now()): boolean {
    try { return now - fs.statSync(path.join(folder, 'team.json')).mtimeMs < KEEP_MS; } catch { return false; }
}

/** Teams nobody went on with for two weeks, and no Codico has: their files go (their copies were made patches first). */
export function sweepTeams(home: string, now = Date.now()): void {
    const root = path.join(home, 'teams');
    let names: string[] = [];
    try { names = fs.readdirSync(root); } catch { return; }
    for (const name of names) {
        const folder = path.join(root, name);
        // When it was last written (a folder without its team.json yet: when it was made)
        let written: number;
        try { written = fs.statSync(path.join(folder, 'team.json')).mtimeMs; }
        catch { try { written = fs.statSync(folder).mtimeMs; } catch { continue; } }
        if (!ID.test(name) || now - written < KEEP_MS) { continue; }
        const owner = readTeamFile(folder)?.owner;
        if (owner !== undefined && owner !== process.pid && alive(owner)) { continue; }
        try { fs.rmSync(folder, { recursive: true, force: true }); } catch { /* in use: the next time */ }
    }
}

/** The teams kept, newest first, as team.json says them: for the dashboard. */
export function keptTeams(home: string, now = Date.now()): (Omit<SavedTeam, 'agents' | 'forLead'> & { agents: AgentEntry[]; messages: number; working?: number })[] {
    const root = path.join(home, 'teams');
    let names: string[] = [];
    try { names = fs.readdirSync(root); } catch { return []; }
    return names.flatMap(name => {
        const folder = path.join(root, name);
        const file = ID.test(name) && teamKept(folder, now) ? readTeamFile(folder) : undefined;
        if (!file?.agents.length) { return []; }
        const { version: _version, forLead, ...team } = file;
        const working = team.owner !== undefined && alive(team.owner) ? team.owner : undefined;
        return [{ ...team, conversation: name, messages: forLead.length, ...(working !== undefined ? { working } : {}) }];
    }).sort((a, b) => b.updated.localeCompare(a.updated));
}

// ── Reading what was written ────────────────────────────────────────────────────────────────────────

function readJson(file: string, most: number): unknown {
    try {
        const stat = fs.lstatSync(file);
        if (!stat.isFile() || stat.size > most) { return undefined; }
        return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch { return undefined; }
}

const isText = (value: unknown): value is string => typeof value === 'string';
const count = (value: unknown): number => typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : 0;

function readTeamFile(folder: string): TeamFile | undefined {
    const file = readJson(path.join(folder, 'team.json'), MAX_TEAM_BYTES) as Partial<TeamFile> | undefined;
    if (!file || typeof file !== 'object' || file.version !== 1 || !Array.isArray(file.agents)) { return undefined; }
    const agents = file.agents.filter((entry): entry is AgentEntry => !!entry && typeof entry === 'object' && isText(entry.id) && ID.test(entry.id)
        && isText(entry.name) && NAME.test(entry.name) && isText(entry.role) && isText(entry.state));
    const forLead = Array.isArray(file.forLead) ? file.forLead.filter((sent): sent is SavedMessage => !!sent && typeof sent === 'object'
        && isText(sent.from) && isText(sent.role) && isText(sent.text)).slice(-100) : [];
    return {
        version: 1, conversation: isText(file.conversation) ? file.conversation : '', workspace: isText(file.workspace) ? file.workspace : '',
        ...(Number.isInteger(file.owner) && file.owner! > 0 ? { owner: file.owner } : {}),
        leadBusy: file.leadBusy === true, updated: isText(file.updated) ? file.updated : '', mail: Math.floor(count(file.mail)), forLead, agents,
    };
}

function validAgent(value: unknown): SavedAgent | undefined {
    if (!value || typeof value !== 'object') { return undefined; }
    const saved = value as Record<string, unknown>;
    if (!isText(saved.id) || !ID.test(saved.id) || !isText(saved.name) || !NAME.test(saved.name) || !isText(saved.role) || !isText(saved.task)
        || !isText(saved.model) || !isText(saved.state)) { return undefined; }
    const history = validHistory(saved.history);
    if (!history) { return undefined; }
    const copy = saved.copy as Record<string, unknown> | undefined;
    const tokens = (saved.tokens ?? {}) as Record<string, unknown>;
    const changes = Array.isArray(saved.changes) ? saved.changes.filter((stat): stat is FileStat => !!stat && typeof stat === 'object' && isText((stat as FileStat).path))
        .map(stat => ({ path: stat.path, added: count(stat.added), removed: count(stat.removed) })) : [];
    return {
        id: saved.id, name: saved.name, role: saved.role, task: saved.task, model: saved.model, state: saved.state,
        ...(isText(saved.report) ? { report: saved.report } : {}), ...(isText(saved.note) ? { note: saved.note } : {}),
        ...(isText(saved.boardTask) ? { boardTask: saved.boardTask } : {}), ...(isText(saved.repo) ? { repo: saved.repo } : {}),
        ...(isText(saved.root) && path.isAbsolute(saved.root) ? { root: saved.root } : {}),
        merged: saved.merged === true, seconds: count(saved.seconds), steps: Math.floor(count(saved.steps)), failed: Math.floor(count(saved.failed)),
        tokens: { in: count(tokens.in), out: count(tokens.out) }, costUsd: count(saved.costUsd), changes,
        ...(copy && typeof copy === 'object' && isText(copy.folder) && path.isAbsolute(copy.folder) && isText(copy.cwd) && isText(copy.store)
            ? { copy: { folder: copy.folder, cwd: copy.cwd, store: copy.store } } : {}),
        history, talk: validTimeline(saved.talk) ?? [],
    };
}

/** An agent as written: within the size of a file, without its images and then its oldest steps when it must. */
function fitted(agent: SavedAgent): string {
    let text = JSON.stringify(agent);
    if (Buffer.byteLength(text) <= MAX_AGENT_BYTES) { return text; }
    let history = agent.history.map(message => Array.isArray(message.content) && message.role !== 'tool'
        ? { ...message, content: message.content.map(part => part.type === 'text' ? part.text : '[an image was here]').join('\n') } as ChatMessage : message);
    text = JSON.stringify({ ...agent, history });
    while (Buffer.byteLength(text) > MAX_AGENT_BYTES && history.length > 2) {
        history = keptHistory(history, Math.floor(history.length / 2));
        text = JSON.stringify({ ...agent, history });
    }
    return Buffer.byteLength(text) > MAX_AGENT_BYTES ? JSON.stringify({ ...agent, history: [], talk: agent.talk.slice(-50) }) : text;
}

function alive(pid: number): boolean {
    try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
}
