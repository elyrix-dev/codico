/**
 * The dashboard: on one screen, live, across projects, the agents at work in the chats, teams and editors of this
 * computer (while the daemon runs: they show themselves to it), the background jobs and the questions they wait on,
 * the teams kept with their conversations to go on later, and the task boards of the conversations. It reads Codico's
 * own files and acts on them: a turn interrupted, a job stopped, a question answered.
 *   codico dashboard [--json | --once]          In the chat: /dashboard
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { activeAgents, interruptTurn, type Presence } from './daemonPresence';
import { running } from './daemonTransport';
import { answerAsk, jobState, listJobs, pendingAsk, stopJob, type JobAsk } from './commands/jobs';
import { TaskBoard, type BoardTask } from './taskBoard';
import { codicoHome } from './projectContext';
import { keptTeams } from './teamStore';
import { page, type KeyInput, type PagerContent, type PagerRow, type PagerScreen } from './tui/pager';
import { type Paint, sanitize, truncate } from './tui/ansi';
import type { Key } from './tui/keys';

export interface DashboardJob { id: string; task: string; cwd: string; status: string; started: string; branch?: string; ask?: JobAsk; answer?: string }
export interface DashboardBoard { id: string; workspace?: string; updated: string; tasks: BoardTask[] }
/** A team kept with its conversation; `working`: the Codico (its process) that has it at work now. */
export interface DashboardTeam { conversation: string; workspace: string; updated: string; agents: { name: string; role: string; state: string }[]; messages: number; working?: number }
export interface DashboardSnapshot {
    at: string;
    /** Whether the daemon runs: the agents of the chats show themselves only to it. */
    daemon: boolean;
    agents: (Presence & { pid: number })[];
    jobs: DashboardJob[];
    boards: DashboardBoard[];
    teams: DashboardTeam[];
}

/** Jobs of the last days, and boards of the last month, at most so many. */
const JOB_DAYS = 7;
const MAX_JOBS = 15;
const BOARD_DAYS = 30;
const MAX_BOARDS = 8;

/** What there is now: read from Codico's files (the daemon's records, the jobs, the boards). */
export function dashboardSnapshot(now = Date.now()): DashboardSnapshot {
    let daemon = false;
    try { daemon = !!running(); } catch { /* a record that cannot be read: no daemon */ }
    const agents = daemon ? activeAgents() : [];
    const jobs = listJobs().filter(job => now - Date.parse(job.started) < JOB_DAYS * 86_400_000).slice(0, MAX_JOBS).map(job => {
        const state = jobState(job);
        return { id: job.id, task: job.task, cwd: job.cwd, status: state.status, started: job.started, ...(job.worktree ? { branch: job.worktree.branch } : {}),
            ...(state.ask ? { ask: state.ask } : {}), ...(state.answer ? { answer: state.answer.slice(-2000) } : {}) };
    });
    const teams = keptTeams(codicoHome(), now).map(team => ({ conversation: team.conversation, workspace: team.workspace, updated: team.updated,
        agents: team.agents.map(({ name, role, state }) => ({ name, role, state })), messages: team.messages, ...(team.working !== undefined ? { working: team.working } : {}) }));
    return { at: new Date(now).toISOString(), daemon, agents, jobs, boards: recentBoards(now), teams };
}

export function recentBoards(now: number, include?: (workspace: string) => boolean): DashboardBoard[] {
    const folder = path.join(codicoHome(), 'boards');
    let names: string[] = [];
    try { names = fs.readdirSync(folder).filter(name => /^[\w-]+\.json$/.test(name)); } catch { return []; }
    const sorted = names.map(name => {
        try { return { name, at: fs.statSync(path.join(folder, name)).mtimeMs }; } catch { return undefined; }
    }).filter((item): item is { name: string; at: number } => !!item && now - item.at < BOARD_DAYS * 86_400_000)
        .sort((a, b) => b.at - a.at);
    const boards: DashboardBoard[] = [];
    for (const { name, at } of sorted) {
        const board = new TaskBoard(path.join(folder, name));
        if (board.all.length && (!include || (board.workspace && include(board.workspace)))) {
            boards.push({ id: name.slice(0, -5), ...(board.workspace ? { workspace: board.workspace } : {}),
                updated: new Date(at).toISOString(), tasks: [...board.all] });
        }
        if (boards.length === MAX_BOARDS) { break; }
    }
    return boards;
}

const tildify = (folder: string): string => {
    const home = os.homedir();
    return folder.toLowerCase().startsWith(home.toLowerCase()) ? `~${folder.slice(home.length)}` : folder;
};
const ago = (iso: string, now: number): string => {
    const age = Math.max(0, now - Date.parse(iso));
    return age < 60_000 ? 'just now' : age < 3_600_000 ? `${Math.round(age / 60_000)} min ago` : age < 86_400_000 ? `${Math.round(age / 3_600_000)} h ago` : `${Math.round(age / 86_400_000)} d ago`;
};
const one = (text: string): string => sanitize(text).replace(/\s+/g, ' ').trim();

/** The states of a board's tasks in a few words: "○ 2 todo · ◐ 1 doing · ✓ 3 done". */
function counts(tasks: readonly BoardTask[], paint: Paint): string {
    const marks: [string, string, (text: string) => string][] = [['todo', '○', paint.gray], ['doing', '◐', paint.accent], ['done', '✓', paint.green], ['blocked', '■', paint.yellow], ['failed', '✗', paint.red]];
    return marks.map(([status, mark, colour]) => {
        const count = tasks.filter(task => task.status === status).length;
        return count ? `${colour(mark)} ${count} ${status}` : '';
    }).filter(Boolean).join(paint.gray(' · '));
}

const JOB_MARK: Record<string, string> = { running: '◐', waiting: '?', done: '✓', failed: '✗', ended: '■' };

/** One kind of row the dashboard shows, by its key: an agent, a question, a job, a board. */
type Item = { kind: 'agent'; agent: Presence & { pid: number } } | { kind: 'question'; job: DashboardJob; ask: JobAsk } | { kind: 'job'; job: DashboardJob }
    | { kind: 'team'; team: DashboardTeam } | { kind: 'board'; board: DashboardBoard };

function items(snapshot: DashboardSnapshot): [string, Item][] {
    return [
        ...snapshot.agents.map((agent, i): [string, Item] => [`agent:${agent.pid}:${agent.name ?? agent.source}:${i}`, { kind: 'agent', agent }]),
        ...snapshot.jobs.filter(job => job.ask).map((job): [string, Item] => [`question:${job.id}:${job.ask!.seq}`, { kind: 'question', job, ask: job.ask! }]),
        ...snapshot.jobs.map((job): [string, Item] => [`job:${job.id}`, { kind: 'job', job }]),
        ...(snapshot.teams ?? []).map((team): [string, Item] => [`team:${team.conversation}`, { kind: 'team', team }]),
        ...snapshot.boards.map((board): [string, Item] => [`board:${board.id}`, { kind: 'board', board }]),
    ];
}

/** The dashboard as text, for a script or a terminal that is not one (codico dashboard --once). */
export function dashboardText(snapshot: DashboardSnapshot, paint: Paint, width = 100): string[] {
    return lines(snapshot, paint, width, new Set(), undefined).map(row => row.text);
}

/** The rows: a title line, then each section with its rows; an item has its key (and is shown open when it is in `open`). */
function lines(snapshot: DashboardSnapshot, paint: Paint, width: number, open: Set<string>, numbers: Map<string, number> | undefined, selected?: number): (PagerRow & { key?: string })[] {
    const now = Date.parse(snapshot.at);
    const rows: (PagerRow & { key?: string })[] = [];
    const fit = (text: string): string => truncate(text, width);
    const section = (title: string): void => { rows.push({ text: '' }, { text: paint.bold(title), section: true }); };
    const item = (key: string, text: string, more: string[] = []): void => {
        const item = numbers?.get(key);
        const mark = item !== undefined && item === selected ? paint.accent('❯ ') : '  ';
        rows.push({ text: fit(mark + text), key, ...(item !== undefined ? { item } : {}) });
        if (open.has(key)) { for (const line of more) { rows.push({ text: fit(`      ${paint.gray(line)}`) }); } }
    };
    const all = items(snapshot);
    const busy = snapshot.agents.filter(agent => !/^(?:idle|done)$/.test(agent.state)).length;
    const runningJobs = snapshot.jobs.filter(job => job.status === 'running').length;
    const questions = snapshot.jobs.filter(job => job.ask).length;
    const kept = snapshot.teams?.filter(team => team.working === undefined).length ?? 0;
    rows.push({ text: fit(paint.gray(`${busy} agent${busy === 1 ? '' : 's'} at work · ${runningJobs} job${runningJobs === 1 ? '' : 's'} running · ${questions} question${questions === 1 ? '' : 's'} · ${snapshot.boards.length} board${snapshot.boards.length === 1 ? '' : 's'}`
        + `${kept ? ` · ${kept} team${kept === 1 ? '' : 's'} kept` : ''} · ${new Date(now).toLocaleTimeString()}`)) });

    section('Agents');
    if (!snapshot.daemon) { rows.push({ text: fit(paint.gray('  Shown while the daemon runs (codico daemon start): the agents of open chats, teams and editors.')) }); }
    else if (!snapshot.agents.length) { rows.push({ text: fit(paint.gray('  None at work.')) }); }
    for (const [key, entry] of all) {
        if (entry.kind !== 'agent') { continue; }
        const { agent } = entry;
        const state = agent.state === 'working' ? paint.accent(agent.state) : agent.state === 'waiting' ? paint.yellow(agent.state) : paint.gray(agent.state);
        item(key, `${agent.state === 'idle' ? paint.gray('○') : paint.accent('●')} ${paint.bold(agent.name ?? agent.source)} ${paint.gray(`· ${agent.source} ·`)} ${state} ${paint.gray(`· ${agent.model} · ${tildify(agent.cwd)}`)}`,
            [`pid ${agent.pid}${agent.session ? ` · conversation ${agent.session.slice(0, 8)}` : ''}${agent.job ? ` · job ${agent.job}` : ''}${agent.turn ? ' · i interrupts its turn' : ''}`]);
    }

    section('Questions');
    if (!questions) { rows.push({ text: fit(paint.gray('  None waits for you.')) }); }
    for (const [key, entry] of all) {
        if (entry.kind !== 'question') { continue; }
        item(key, `${paint.yellow('?')} ${paint.bold(entry.job.id)} ${paint.gray(`· ${tildify(entry.job.cwd)} ·`)} ${one(entry.ask.description)} ${paint.gray('· y yes · n no')}`,
            entry.ask.description.split('\n').map(line => sanitize(line)));
    }

    section('Jobs');
    if (!snapshot.jobs.length) { rows.push({ text: fit(paint.gray(`  None in the last ${JOB_DAYS} days.`)) }); }
    for (const [key, entry] of all) {
        if (entry.kind !== 'job') { continue; }
        const { job } = entry;
        const colour = job.status === 'failed' ? paint.red : job.status === 'done' ? paint.green : job.status === 'waiting' ? paint.yellow : job.status === 'running' ? paint.accent : paint.gray;
        item(key, `${colour(JOB_MARK[job.status] ?? '·')} ${paint.bold(job.id)} ${colour(job.status)} ${paint.gray(`· ${tildify(job.cwd)} ·`)} ${one(job.task)} ${paint.gray(`· ${ago(job.started, now)}${job.branch ? ` · ${job.branch}` : ''}`)}`,
            (job.answer ? sanitize(job.answer).split('\n').slice(-8) : ['No answer yet.']).concat(job.status === 'running' || job.status === 'waiting' ? ['c stops it'] : []));
    }

    section('Teams');
    if (!snapshot.teams?.length) { rows.push({ text: fit(paint.gray('  None kept: a team with work under way stays with its conversation when the chat ends, and comes back with it.')) }); }
    for (const [key, entry] of all) {
        if (entry.kind !== 'team') { continue; }
        const { team } = entry;
        const kept = team.working === undefined;
        const busy = team.agents.filter(agent => /^(?:starting|working|waiting)$/.test(agent.state)).length;
        item(key, `${kept ? paint.yellow('↓') : paint.accent('●')} ${paint.bold(tildify(team.workspace) || `conversation ${team.conversation.slice(0, 8)}`)} ${paint.gray('·')} ${kept ? paint.yellow('kept') : paint.accent('at work')} `
            + paint.gray(`· ${team.agents.length} agent${team.agents.length === 1 ? '' : 's'}${busy ? `, ${busy} at work${kept ? ' when it stopped' : ''}` : ''}`
                + `${team.messages ? ` · ${team.messages} message${team.messages === 1 ? '' : 's'} for the lead` : ''} · ${ago(team.updated, now)}`),
            [...team.agents.map(agent => `${agent.name} (${agent.role}) · ${agent.state}`),
                kept ? `codico --resume ${team.conversation.slice(0, 8)} in ${tildify(team.workspace)} brings it back` : `in the chat of Codico ${team.working}`]);
    }

    section('Task boards');
    if (!snapshot.boards.length) { rows.push({ text: fit(paint.gray('  None: in /team, the lead puts the work on the board of its conversation.')) }); }
    for (const [key, entry] of all) {
        if (entry.kind !== 'board') { continue; }
        const { board } = entry;
        const open = board.tasks.filter(task => task.status !== 'done').length;
        item(key, `${paint.bold(board.workspace ? tildify(board.workspace) : `conversation ${board.id.slice(0, 8)}`)} ${paint.gray(`· ${board.tasks.length} task${board.tasks.length === 1 ? '' : 's'}, ${open} open ·`)} ${counts(board.tasks, paint)} ${paint.gray(`· ${ago(board.updated, now)}`)}`,
            board.tasks.map(task => `${task.id} [${task.status}] ${one(task.title)}${task.owner ? ` · ${task.owner}` : ''}${task.after.length ? ` · after ${task.after.join(', ')}` : ''}${task.notes.length ? ` · ${one(task.notes[task.notes.length - 1].text).slice(0, 80)}` : ''}`));
    }
    return rows;
}

/** The dashboard, live, in the pager: tab selects, enter opens; i, c, y and n act on what is selected. */
export class DashboardView implements PagerContent {
    private snapshot: DashboardSnapshot;
    private changes = 0;
    private readonly open = new Set<string>();
    /** Each row's item number for its key, kept as rows come and go, so that the one selected stays selected. */
    private readonly numbers = new Map<string, number>();
    private readonly timer: NodeJS.Timeout;

    constructor(private readonly paint: Paint, private readonly read: () => DashboardSnapshot = () => dashboardSnapshot(), every = 1500) {
        this.snapshot = read();
        this.timer = setInterval(() => this.refresh(), every);
        this.timer.unref?.();
    }

    /** Read again; a change is drawn. */
    refresh(): void {
        try {
            const snapshot = this.read();
            const value = JSON.stringify({ ...snapshot, at: '' });
            if (value !== JSON.stringify({ ...this.snapshot, at: '' })) { this.changes++; }
            this.snapshot = snapshot;
        } catch { /* the next look */ }
    }

    dispose(): void { clearInterval(this.timer); }

    title(): string { return `${this.paint.accent('●')} ${this.paint.bold('Codico dashboard')}`; }
    hints(): string[] { return ['tab selects', 'enter opens', 'i interrupts', 'c stops a job', 'y/n answers']; }
    version(): number { return this.changes; }

    rows(width: number, selected: number | undefined): PagerRow[] {
        for (const [key] of items(this.snapshot)) { if (!this.numbers.has(key)) { this.numbers.set(key, this.numbers.size); } }
        return lines(this.snapshot, this.paint, width, this.open, this.numbers, selected);
    }

    private selected(selected: number | undefined): [string, Item] | undefined {
        if (selected === undefined) { return undefined; }
        return items(this.snapshot).find(([key]) => this.numbers.get(key) === selected);
    }

    key(text: string | undefined, key: Key, selected: number | undefined): 'changed' | 'handled' | undefined | { notice: string } {
        const found = this.selected(selected);
        if (text === 'r') { this.refresh(); this.changes++; return 'changed'; }
        if (!found) { return text && 'icyn'.includes(text) && !key.ctrl ? { notice: 'Select one first, with tab.' } : undefined; }
        const [id, item] = found;
        if (key.name === 'return' || key.name === 'enter') {
            if (this.open.has(id)) { this.open.delete(id); } else { this.open.add(id); }
            return 'changed';
        }
        if (text === 'i' && item.kind === 'agent') {
            if (!item.agent.turn) { return { notice: `${item.agent.name ?? item.agent.source} has no turn to interrupt.` }; }
            interruptTurn(item.agent.turn);
            return { notice: `Asked ${item.agent.name ?? item.agent.source} to stop its turn.` };
        }
        if (text === 'c' && (item.kind === 'job' || item.kind === 'question')) {
            const job = listJobs().find(candidate => candidate.id === item.job.id);
            if (!job || !stopJob(job)) { return { notice: `Job ${item.job.id} is not running.` }; }
            this.refresh();
            return { notice: `Stopping job ${item.job.id}.` };
        }
        if ((text === 'y' || text === 'n') && item.kind === 'question') {
            // The question as it is now: one that changed or was answered meanwhile is not answered blindly
            const now = pendingAsk(item.job.id);
            if (!now || now.seq !== item.ask.seq) { this.refresh(); this.changes++; return { notice: 'That question changed or was answered meanwhile: look again.' }; }
            answerAsk(item.job.id, now, text === 'y');
            this.refresh();
            return { notice: `${text === 'y' ? 'Approved' : 'Declined'}: ${one(now.description).slice(0, 60)}` };
        }
        return undefined;
    }
}

/** `codico dashboard`: live in a terminal; --json and --once (or no terminal) print what there is now. */
export async function dashboardCommand(args: string[], ctx: { json: boolean; interactive: boolean; p: Paint; out: NodeJS.WritableStream & { columns?: number }; input?: KeyInput; screen?: PagerScreen }): Promise<number> {
    const once = args.includes('--once');
    const unknown = args.filter(arg => arg !== '--once');
    if (unknown.length) { throw new Error('codico dashboard [--once] [--json]'); }
    if (ctx.json) { ctx.out.write(JSON.stringify(dashboardSnapshot()) + '\n'); return 0; }
    if (once || !ctx.interactive || !ctx.input || !ctx.screen) {
        ctx.out.write(dashboardText(dashboardSnapshot(), ctx.p, Math.max(40, (ctx.out.columns ?? 100) - 1)).join('\n') + '\n');
        return 0;
    }
    const view = new DashboardView(ctx.p);
    try { await page(ctx.input, ctx.screen, ctx.p, view); }
    finally { view.dispose(); }
    return 0;
}
