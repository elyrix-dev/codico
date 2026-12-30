/**
 * A team's task board: the work and its state, shared by the lead and the agents, and kept with the lead's
 * conversation (~/.codico/boards/<conversation>.json), so that it is there again when the conversation goes on in
 * another session. Each task has a title, its details, a state, the agent it is for, the tasks it waits for and the
 * notes written on it. Written whole on each change, under another name first: it is never read half written.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { codicoHome } from './projectContext';

export type TaskStatus = 'todo' | 'doing' | 'done' | 'blocked' | 'failed';
export const TASK_STATUSES: readonly TaskStatus[] = ['todo', 'doing', 'done', 'blocked', 'failed'];
export const isTaskStatus = (value: unknown): value is TaskStatus => typeof value === 'string' && (TASK_STATUSES as readonly string[]).includes(value);

export interface TaskNote { by: string; at: string; text: string }

export interface BoardTask {
    /** t1, t2…: short, and never given twice on a board. */
    id: string;
    title: string;
    /** What is to be done, in full. */
    details?: string;
    status: TaskStatus;
    /** The agent it is for (its name), or "lead". */
    owner?: string;
    /** The tasks it waits for. */
    after: string[];
    notes: TaskNote[];
    /** Who put it on the board: the lead, or an agent that found it. */
    by: string;
    /**
     * The role of the agent that runs it by itself (scheduled): one starts on it as soon as what it waits for is done.
     * None: the lead starts one, or does it.
     */
    role?: string;
    /** The repository its agent works in, when it is another than the project's. */
    repo?: string;
    /** The task whose agent's work its agent starts from (in its copy); it waits for it. */
    from?: string;
    created: string;
    updated: string;
}

/** What a scheduled task is run with: the role of its agent, its repository, the task whose work it starts from. */
export interface RunFields { role?: string; repo?: string; from?: string }

/** `workspace`: the project of the conversation it is kept with (the dashboard says it). */
interface BoardFile { version: 1; tasks: BoardTask[]; next: number; updated: string; workspace?: string }

const MAX_TASKS = 200;
const MAX_TITLE = 200;
const MAX_DETAILS = 8000;
const MAX_NOTE = 4000;
const MAX_NOTES = 40;

/** Where the board of a conversation is kept. */
export const boardFile = (conversation: string, home = codicoHome()): string => path.join(home, 'boards', `${conversation}.json`);

/** A conversation's board goes with its copy (/duplicate, /cd). */
export function copyBoard(from: string, to: string, home = codicoHome()): void {
    try { fs.copyFileSync(boardFile(from, home), boardFile(to, home)); } catch { /* none yet */ }
}

export class TaskBoard {
    private tasks: BoardTask[] = [];
    private next = 1;

    /** The project of the conversation it is kept with, when said. */
    workspace?: string;

    /** `file`: where it is kept (none: for this program only). What is there already is read. */
    constructor(readonly file?: string, about: { workspace?: string } = {}) {
        this.workspace = about.workspace;
        if (!file) { return; }
        try {
            const saved = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<BoardFile>;
            this.tasks = Array.isArray(saved.tasks) ? saved.tasks.filter(validTask).slice(0, MAX_TASKS) : [];
            this.next = Math.max(Number(saved.next) || 1, ...this.tasks.map(task => Number(task.id.slice(1)) + 1));
            this.workspace ??= typeof saved.workspace === 'string' ? saved.workspace : undefined;
        } catch { /* a new board */ }
    }

    get all(): readonly BoardTask[] { return this.tasks; }
    get open(): BoardTask[] { return this.tasks.filter(task => task.status !== 'done'); }

    find(id: string | undefined): BoardTask | undefined {
        const wanted = id?.trim().toLowerCase().replace(/^#/, '');
        return wanted ? this.tasks.find(task => task.id === wanted || task.id === `t${wanted}`) : undefined;
    }

    /** A new task; `by` writes it. */
    add(by: string, fields: { title: string; details?: string; owner?: string; after?: string[]; status?: TaskStatus } & RunFields): BoardTask {
        const title = fields.title.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE);
        if (!title) { throw new Error('give the task a title.'); }
        if (this.tasks.length >= MAX_TASKS) { throw new Error(`the board has ${MAX_TASKS} tasks, which is the most.`); }
        // What it waits for is looked at before it takes an id: a task refused takes none. The task it starts from is one.
        const from = fields.from ? this.known([fields.from])[0] : undefined;
        const after = this.known([...(fields.after ?? []), ...(from ? [from] : [])]);
        const now = new Date().toISOString();
        const task: BoardTask = { id: `t${this.next++}`, title, status: fields.status ?? 'todo', after, notes: [], by, created: now, updated: now,
            ...(fields.details?.trim() ? { details: fields.details.trim().slice(0, MAX_DETAILS) } : {}), ...(fields.owner ? { owner: fields.owner } : {}),
            ...(fields.role ? { role: fields.role } : {}), ...(fields.repo ? { repo: fields.repo } : {}), ...(from ? { from } : {}) };
        this.tasks.push(task);
        this.save();
        return task;
    }

    /** Changes a task: its state, who it is for, what it waits for, its title; a note is added. */
    update(by: string, id: string | undefined, fields: { status?: TaskStatus; owner?: string; after?: string[]; title?: string; details?: string; note?: string } & RunFields): BoardTask {
        const task = this.find(id);
        if (!task) { throw new Error(`no task "${id ?? ''}" on the board.${this.tasks.length ? ` Its tasks: ${this.tasks.map(t => t.id).join(', ')}.` : ' It has none.'}`); }
        const from = fields.from ? this.known([fields.from])[0] : undefined;
        if (fields.after || from) {
            const after = this.known([...(fields.after ?? task.after), ...(from ? [from] : [])]).filter(other => other !== task.id);
            if (after.some(other => this.waitsFor(other, task.id))) { throw new Error(`${task.id} cannot wait for a task that waits for it.`); }
            task.after = after;
        }
        if (from) { task.from = from; }
        if (fields.role) { task.role = fields.role; }
        if (fields.repo) { task.repo = fields.repo; }
        if (fields.status) { task.status = fields.status; }
        if (fields.owner !== undefined) { if (fields.owner) { task.owner = fields.owner; } else { delete task.owner; } }
        if (fields.title?.trim()) { task.title = fields.title.replace(/\s+/g, ' ').trim().slice(0, MAX_TITLE); }
        if (fields.details?.trim()) { task.details = fields.details.trim().slice(0, MAX_DETAILS); }
        if (fields.note?.trim()) {
            task.notes.push({ by, at: new Date().toISOString(), text: fields.note.trim().slice(0, MAX_NOTE) });
            task.notes = task.notes.slice(-MAX_NOTES);
        }
        task.updated = new Date().toISOString();
        this.save();
        return task;
    }

    /** The tasks named, those on the board (others are said). */
    private known(ids: string[] | undefined): string[] {
        const found: string[] = [];
        for (const id of ids ?? []) {
            const task = this.find(id);
            if (!task) { throw new Error(`no task "${id}" to wait for.`); }
            if (!found.includes(task.id)) { found.push(task.id); }
        }
        return found;
    }

    /** Whether `id` waits for `other`, directly or through the tasks it waits for. */
    private waitsFor(id: string, other: string, seen = new Set<string>()): boolean {
        if (id === other) { return true; }
        if (seen.has(id)) { return false; }
        seen.add(id);
        return (this.find(id)?.after ?? []).some(next => this.waitsFor(next, other, seen));
    }

    /** The board as the model reads it: each task on a line, its notes under it (the last ones of each). */
    render(options: { notes?: number } = {}): string {
        if (!this.tasks.length) { return 'The task board is empty.'; }
        const open = this.open.length;
        const lines = [`Task board: ${this.tasks.length} task${this.tasks.length === 1 ? '' : 's'}, ${open} open.`];
        for (const task of this.tasks) {
            const failed = task.status === 'todo' ? task.after.map(id => this.find(id)).find(other => other?.status === 'failed' || other?.status === 'blocked') : undefined;
            const runs = (task.role ? ` · runs by itself: ${task.role}${task.repo ? ` in ${task.repo}` : ''}${task.from ? `, from ${task.from}` : ''}` : '')
                + (failed ? ` · waits for ${failed.id}, which ${failed.status === 'failed' ? 'failed' : 'is blocked'}` : '');
            lines.push(`- ${task.id} [${task.status}] ${task.title}${task.owner ? ` · ${task.owner}` : ''}${task.after.length ? ` · after ${task.after.join(', ')}` : ''}${runs}${task.by !== 'lead' ? ` · added by ${task.by}` : ''}`);
            if (task.details && task.status !== 'done') { lines.push(`  ${task.details.replace(/\s+/g, ' ').slice(0, 300)}`); }
            for (const note of task.notes.slice(-(options.notes ?? 2))) { lines.push(`  ${note.by}: ${note.text.replace(/\s+/g, ' ').slice(0, 400)}`); }
        }
        return lines.join('\n');
    }

    /** "3 tasks, 2 open", for a line that only says there is one. */
    summary(): string { return `${this.tasks.length} task${this.tasks.length === 1 ? '' : 's'}, ${this.open.length} open`; }

    private save(): void {
        if (!this.file) { return; }
        fs.mkdirSync(path.dirname(this.file), { recursive: true, mode: 0o700 });
        const saved: BoardFile = { version: 1, tasks: this.tasks, next: this.next, updated: new Date().toISOString(), ...(this.workspace ? { workspace: this.workspace } : {}) };
        const part = `${this.file}.${randomUUID().slice(0, 8)}.part`;
        fs.writeFileSync(part, JSON.stringify(saved, null, 1), { mode: 0o600 });
        fs.renameSync(part, this.file);
    }
}

function validTask(value: unknown): value is BoardTask {
    const task = value as BoardTask;
    return !!task && typeof task === 'object' && typeof task.id === 'string' && /^t\d+$/.test(task.id) && typeof task.title === 'string'
        && isTaskStatus(task.status) && Array.isArray(task.after) && Array.isArray(task.notes) && typeof task.by === 'string';
}
