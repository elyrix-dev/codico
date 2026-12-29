/**
 * Background jobs, background tasks and schedules.
 *   codico agent "<task>" --background [options]   start the task as a background job and return at once
 *   codico agent "<task>" --background --worktree  the same in a git worktree and branch of its own: a background task
 *   codico jobs [list]                              the jobs, running or finished
 *   codico jobs show <id>                           what a job did and answered
 *   codico jobs diff <id>                           a task's changes since it started, committed or not
 *   codico jobs merge <id>                          bring a task's work into the branch checked out here
 *   codico jobs pr <id> [--draft] [--yes]           push a task's branch and open a pull request for it
 *   codico jobs reply <id> <text>                   go on with a job's conversation: an answer, or more to do
 *   codico jobs answer <id> yes|no                  answer what a task asks before a command (started with /background)
 *   codico jobs stop <id>  ·  codico jobs discard <id>
 *   codico schedule add "<cron>" "<task>" [options] run a task on a schedule (minute hour day month weekday)
 *   codico schedule list | remove <id> | run
 * `codico schedule run` is the scheduler: keep it running (a terminal, or started at login); it starts each
 * scheduled task as a background job when it is due. A job runs without a person: it may change files or
 * run commands only with the permission options given (--auto, --allow-edits…), unless it was started to ask.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { commitTaskWork, createWorktree, git, mergeTask, removeWorktree, repositoryRoot, taskChanges, uncommittedCount, withinRepository } from '../../backgroundGit';
import { branchName, worktreeFolderName } from '../../backgroundTasks';
import { alive, claim, writeJson } from '../localState';
import { codicoHome } from '../projectContext';
import { CommandContext, timeAgo } from './context';
import { Confirm, prCommand } from './pr';

/** A background task's own checkout: a worktree and branch of the repository, started at `baseCommit`. */
export interface TaskWorktree { path: string; branch: string; baseCommit: string; repoRoot: string; baseBranch?: string }

export interface Job {
    id: string; task: string; cwd: string; pid: number; started: string; args: string[]; schedule?: string;
    /** A background task works in a worktree and branch of its own, so that the checkout here stays as it is. */
    worktree?: TaskWorktree;
    /** The options of its runs, to go on with its conversation (a reply). */
    flags?: string[];
    /** What it asks the person (through codico jobs answer, or /jobs) instead of declining: commands, or everything. */
    asks?: 'commands' | 'all';
    /** Its work was merged into the branch checked out in the repository. */
    merged?: boolean;
}
export interface Schedule { id: string; cron: string; task: string; cwd: string; args: string[]; created: string; lastRun?: string }

const jobsDir = (): string => path.join(codicoHome(), 'jobs');
const schedulesFile = (): string => path.join(codicoHome(), 'schedules.json');
const jobFile = (id: string, ending: string): string => path.join(jobsDir(), `${id}${ending}`);

const saveJob = (job: Job): void => writeJson(jobFile(job.id, '.json'), job);

/** A run of a job: `codico <args> --json --cwd <cwd>`, detached, its events added to the job's log. */
function spawnRun(id: string, cwd: string, args: string[], entry: string, input: string | undefined, env: Record<string, string>): number {
    fs.mkdirSync(jobsDir(), { recursive: true, mode: 0o700 });
    const log = fs.openSync(jobFile(id, '.log'), 'a', 0o600);
    let stdinFd: number | 'ignore' = 'ignore';
    if (input) {
        fs.writeFileSync(jobFile(id, '.input'), input, { mode: 0o600 });
        stdinFd = fs.openSync(jobFile(id, '.input'), 'r');
    }
    // A run asks only when its job was started to ask; nothing of this process's own job goes on to it.
    const base: NodeJS.ProcessEnv = { ...process.env };
    delete base.CODICO_JOB_ASKS;
    delete base.CODICO_JOB_POLICY_ROOT;
    const child = spawn(process.execPath, [entry, ...args, '--json', '--cwd', cwd], {
        cwd, detached: true, stdio: [stdinFd, log, log], windowsHide: true, env: { ...base, ...env, CODICO_JOB_ID: id },
    });
    child.once('error', error => {
        try { fs.appendFileSync(jobFile(id, '.log'), JSON.stringify({ type: 'error', message: error.message }) + '\n'); }
        catch { /* the job was discarded */ }
    });
    child.unref();
    fs.closeSync(log);
    if (typeof stdinFd === 'number') { fs.closeSync(stdinFd); }
    return child.pid ?? 0;
}

/**
 * Start a codico command line (`agent <task> [options]`) detached with --json, logging to
 * ~/.codico/jobs/<id>.log. Piped input, if any, is handed to the job as its standard input.
 */
export function startJob(task: string, cwd: string, args: string[], entry = process.argv[1], schedule?: string, input?: string,
    more: { id?: string; env?: Record<string, string>; job?: Partial<Job> } = {}): Job {
    const id = more.id ?? randomUUID().slice(0, 8);
    const pid = spawnRun(id, cwd, args, entry, input, more.env ?? {});
    const job: Job = { id, task, cwd, pid, started: new Date().toISOString(), args, ...(schedule ? { schedule } : {}), ...more.job };
    saveJob(job);
    return job;
}

/**
 * A background task: a job in a git worktree and branch of its own, started at the last commit, so that what it
 * changes stays apart until it is reviewed and merged (or discarded). `args` is its command line, `flags` the
 * options a reply runs it again with, `input` its standard input. Says how many changes here it does not see.
 */
export async function startTask(options: { task: string; cwd: string; args: string[]; flags: string[]; input?: string; asks?: 'commands' | 'all'; entry?: string }):
    Promise<{ job: Job; uncommitted: number } | { error: string }> {
    const repoRoot = await repositoryRoot(options.cwd);
    if (!repoRoot) { return { error: 'a background task works in a git worktree of its own, and this folder is not in a git repository' }; }
    const id = randomUUID().slice(0, 8);
    const branch = branchName(options.task, id);
    const where = path.join(codicoHome(), 'worktrees', path.basename(repoRoot), worktreeFolderName(options.task, id));
    const made = await createWorktree(repoRoot, where, branch, 'HEAD');
    if ('error' in made) { return { error: made.error }; }
    const uncommitted = await uncommittedCount(repoRoot);
    const cwd = path.join(where, withinRepository(repoRoot, options.cwd));
    const job = startJob(options.task, cwd, options.args, options.entry, undefined, options.input, {
        id, env: { CODICO_JOB_POLICY_ROOT: options.cwd, ...(options.asks ? { CODICO_JOB_ASKS: options.asks } : {}) },
        job: { worktree: { path: where, branch, baseCommit: made.baseCommit, repoRoot, ...(made.baseBranch ? { baseBranch: made.baseBranch } : {}) }, flags: options.flags, ...(options.asks ? { asks: options.asks } : {}) },
    });
    return { job, uncommitted };
}

// ── Asking the person, from a job ───────────────────────────────────────────

/** What a job waits for the person to answer. */
export interface JobAsk { seq: string; kind: 'write' | 'command'; description: string; command?: string; at: string }

export function pendingAsk(id: string): JobAsk | undefined {
    try {
        const ask = JSON.parse(fs.readFileSync(jobFile(id, '.ask.json'), 'utf8')) as JobAsk;
        const reply = jobFile(id, '.answer.json');
        if (fs.existsSync(reply) && JSON.parse(fs.readFileSync(reply, 'utf8')).seq === ask.seq) { return undefined; }
        return ask;
    } catch { return undefined; }
}

/** The person's answer to what a job asks. */
export function answerAsk(id: string, ask: JobAsk, approved: boolean): void {
    // The TUI, jobs command and daemon can all be looking at the same question.
    const release = claim(jobFile(id, '.answer.lock'));
    if (!release) { throw new Error('Another client is answering this question'); }
    try {
        if (pendingAsk(id)?.seq !== ask.seq) { throw new Error('Approval expired or already answered'); }
        writeJson(jobFile(id, '.answer.json'), { seq: ask.seq, approved });
    } finally { release(); }
}

let asking: Promise<unknown> = Promise.resolve();

/**
 * In a job's own process: asks the person, through the job's files, and waits for the answer (or for the run to be
 * stopped). One question at a time; the job shows as waiting meanwhile.
 */
export function askThroughJob(id: string, request: { kind: 'write' | 'command'; description: string; command?: string }, signal?: AbortSignal): Promise<boolean> {
    const next = asking.then(async () => {
        const seq = randomUUID().slice(0, 8);
        fs.rmSync(jobFile(id, '.answer.json'), { force: true });
        writeJson(jobFile(id, '.ask.json'), { seq, ...request, at: new Date().toISOString() } satisfies JobAsk);
        try {
            while (!signal?.aborted) {
                try {
                    const answer = JSON.parse(fs.readFileSync(jobFile(id, '.answer.json'), 'utf8')) as { seq?: string; approved?: boolean };
                    if (answer.seq === seq) { return answer.approved === true; }
                } catch { /* not answered yet */ }
                await new Promise(resolve => setTimeout(resolve, 300));
            }
            return false;
        } finally {
            fs.rmSync(jobFile(id, '.ask.json'), { force: true });
            fs.rmSync(jobFile(id, '.answer.json'), { force: true });
        }
    });
    asking = next.catch(() => undefined);
    return next;
}

// ── What a job did ──────────────────────────────────────────────────────────

export interface JobRun { asked: string; answer: string }
export interface JobState {
    job: Job;
    status: 'running' | 'waiting' | 'done' | 'failed' | 'ended';
    /** The answer of its last run. */
    answer: string;
    result?: Record<string, unknown>;
    /** What it waits for the person to answer. */
    ask?: JobAsk;
    /** Its conversation, to go on with. */
    session?: string;
    /** What it was asked, and answered, run after run (a reply starts a run). */
    runs: JobRun[];
}

export function jobState(job: Job): JobState {
    let text = '';
    try { text = fs.readFileSync(jobFile(job.id, '.log'), 'utf8'); } catch { /* no output yet */ }
    const events = text.split('\n').map(line => { try { return JSON.parse(line) as Record<string, unknown>; } catch { return undefined; } }).filter(Boolean) as Record<string, unknown>[];
    const runs: JobRun[] = [{ asked: job.task, answer: '' }];
    let current: Record<string, unknown>[] = [];
    let session: string | undefined;
    for (const event of events) {
        if (event.type === 'reply') { runs.push({ asked: String(event.text ?? ''), answer: '' }); current = []; continue; }
        current.push(event);
        if (event.type === 'text') { const run = runs[runs.length - 1]; run.answer = [run.answer, String(event.text ?? '')].filter(Boolean).join('\n\n'); }
        if (event.type === 'run_result' && typeof event.session === 'string') { session = event.session; }
    }
    const result = [...current].reverse().find(e => e.type === 'run_result');
    const error = current.find(e => e.type === 'error');
    const living = alive(job.pid);
    const ask = living && !result ? pendingAsk(job.id) : undefined;
    const status = result ? (result.ok ? 'done' : 'failed') : error ? 'failed' : living ? (ask ? 'waiting' : 'running') : 'ended';
    const last = runs[runs.length - 1];
    return { job, status, answer: last.answer || String(error?.message ?? ''), result, ask, session, runs };
}

export function listJobs(): Job[] {
    try {
        return fs.readdirSync(jobsDir()).filter(n => /^[\w-]+\.json$/.test(n) && !/\.(?:ask|answer)\.json$/.test(n))
            .map(n => { try { return JSON.parse(fs.readFileSync(path.join(jobsDir(), n), 'utf8')) as Job; } catch { return undefined; } })
            .filter((j): j is Job => !!j && typeof j.id === 'string').sort((a, b) => b.started.localeCompare(a.started));
    } catch { return []; }
}

export function findJob(id: string | undefined): Job {
    const found = listJobs().filter(j => j.id.startsWith(id ?? '\u0000'));
    if (found.length !== 1) { throw new Error(found.length ? `${id} names ${found.length} jobs: give more of its id` : `No job ${id ?? ''} (see codico jobs)`); }
    return found[0];
}

/** Ends a job's run, with what it started. */
export function stopJob(job: Job): boolean {
    if (!alive(job.pid)) { return false; }
    if (process.platform === 'win32') { spawnSync('taskkill', ['/PID', String(job.pid), '/T', '/F'], { windowsHide: true }); } else { try { process.kill(-job.pid); } catch { /* gone */ } }
    return true;
}

const busy = (state: JobState): boolean => state.status === 'running' || state.status === 'waiting';

function taskOf(job: Job): TaskWorktree {
    if (!job.worktree) { throw new Error(`${job.id} worked in your folder, not in a worktree of its own: its changes are already there (git diff)`); }
    if (!fs.existsSync(job.worktree.path)) { throw new Error(`the worktree of ${job.id} is gone (${job.worktree.path})`); }
    return job.worktree;
}

/** Everything a task changed since it started, committed or not. */
export async function jobChanges(job: Job): Promise<{ patch: string; stat: string; files: number }> {
    const task = taskOf(job);
    const changes = await taskChanges(task.path, task.baseCommit);
    if ('error' in changes) { throw new Error(changes.error); }
    return changes;
}

/** A task's work, committed on its branch, then merged into the branch checked out in the repository. */
export async function mergeJob(job: Job): Promise<{ into: string; files: number }> {
    if (busy(jobState(job))) { throw new Error(`${job.id} is still working: wait for it, or stop it first`); }
    const task = taskOf(job);
    const changes = await jobChanges(job);
    if (!changes.files) { throw new Error(`${job.id} changed nothing to merge`); }
    const committed = await commitTaskWork(task.path, `Codico: ${job.task.split('\n')[0].slice(0, 72)}`);
    if ('error' in committed) { throw new Error(committed.error); }
    const merged = await mergeTask(task.repoRoot, task.branch);
    if ('error' in merged) { throw new Error(`${merged.error}; nothing was changed`); }
    saveJob({ ...job, merged: true });
    const into = (await git(task.repoRoot, ['symbolic-ref', '--quiet', '--short', 'HEAD'])).stdout.trim() || 'the checkout';
    return { into, files: changes.files };
}

/** Stops a job if it runs, removes its worktree and branch (a task), and forgets it. */
export async function discardJob(job: Job): Promise<void> {
    stopJob(job);
    if (job.worktree) {
        const removed = await removeWorktree(job.worktree.repoRoot, job.worktree.path, job.worktree.branch, false);
        if (removed.error) { throw new Error(removed.error); }
    }
    for (const ending of ['.json', '.log', '.input', '.ask.json', '.answer.json']) { fs.rmSync(jobFile(job.id, ending), { force: true }); }
}

/** Goes on with a job's conversation: a run of its own, with the same options, on the text as the next request. */
export function replyToJob(job: Job, text: string, entry = process.argv[1]): Job {
    const state = jobState(job);
    if (busy(state)) { throw new Error(`${job.id} is still working: tell it once it is done, or stop it first`); }
    if (!job.flags) { throw new Error(`${job.id} was started before replies could be given: start it again with codico agent --background`); }
    if (!state.session) { throw new Error(`${job.id} has no saved conversation to go on with (was it run with --no-session?)`); }
    fs.appendFileSync(jobFile(job.id, '.log'), JSON.stringify({ type: 'reply', text, at: new Date().toISOString() }) + '\n', { mode: 0o600 });
    const pid = spawnRun(job.id, job.cwd, ['agent', ...job.flags, '--resume', state.session], entry, text, {
        ...(job.asks ? { CODICO_JOB_ASKS: job.asks } : {}),
        ...(job.worktree ? { CODICO_JOB_POLICY_ROOT: path.join(job.worktree.repoRoot, withinRepository(job.worktree.path, job.cwd)) } : {}),
    });
    const next = { ...job, pid, started: new Date().toISOString() };
    saveJob(next);
    return next;
}

/** A task's work, all committed on its branch, ready to be published: its worktree, where /pr create works. */
export async function taskReadyToPublish(job: Job): Promise<string> {
    if (busy(jobState(job))) { throw new Error(`${job.id} is still working: wait for it, or stop it first`); }
    const task = taskOf(job);
    const committed = await commitTaskWork(task.path, `Codico: ${job.task.split('\n')[0].slice(0, 72)}`);
    if ('error' in committed) { throw new Error(committed.error); }
    return task.path;
}

/** A task's branch, with what it left uncommitted committed, as a pull request: what /pr create does, for the task. */
export async function jobPullRequest(job: Job, args: string[], ctx: CommandContext, confirm?: Confirm): Promise<number> {
    return prCommand(['create', ...args], { ...ctx, cwd: await taskReadyToPublish(job) }, confirm);
}

const STATUS_WORDS: Record<JobState['status'], string> = { running: 'running', waiting: 'asks you', done: 'done', failed: 'failed', ended: 'ended' };

export async function jobsCommand(args: string[], ctx: CommandContext, confirm?: Confirm): Promise<number> {
    const { p, out } = ctx;
    const [action = 'list', id, ...rest] = args;
    if (action === 'list') {
        const states = listJobs().slice(0, 30).map(jobState);
        if (ctx.json) { out.write(JSON.stringify(states.map(s => ({ ...s.job, status: s.status, ...(s.ask ? { ask: s.ask } : {}) })), null, 2) + '\n'); return 0; }
        if (!states.length) { out.write(p.gray('No background jobs. Start one with: codico agent "<task>" --background --worktree --auto') + '\n'); return 0; }
        const color = { running: p.accent, waiting: p.yellow, done: p.green, failed: p.red, ended: p.yellow };
        for (const s of states) {
            const where = s.job.worktree ? p.gray(`  ${s.job.worktree.branch}${s.job.merged ? ' (merged)' : ''}`) : '';
            out.write(`${p.bold(s.job.id)}  ${color[s.status](STATUS_WORDS[s.status].padEnd(8))} ${p.gray(timeAgo(s.job.started).padEnd(11))} ${s.job.task.replace(/\s+/g, ' ').slice(0, 60)}${where}${s.job.schedule ? p.gray(`  (schedule ${s.job.schedule})`) : ''}\n`);
            if (s.ask) { out.write(p.yellow(`          asks: ${s.ask.description.split('\n')[0].slice(0, 100)}  (codico jobs answer ${s.job.id} yes|no)`) + '\n'); }
        }
        return 0;
    }
    const job = findJob(id);
    switch (action) {
        case 'show': {
            const state = jobState(job);
            if (ctx.json) { out.write(JSON.stringify({ ...state.job, status: state.status, answer: state.answer, runs: state.runs, result: state.result, ...(state.ask ? { ask: state.ask } : {}) }, null, 2) + '\n'); return 0; }
            out.write(`${p.bold(state.job.task.split('\n')[0])}\n${p.gray(`${STATUS_WORDS[state.status]} · started ${timeAgo(state.job.started)} · ${state.job.worktree ? `${state.job.worktree.branch} in ${state.job.worktree.path}` : state.job.cwd}`)}\n`);
            state.runs.forEach((run, i) => {
                if (i > 0) { out.write(`\n${p.accent('❯')} ${run.asked}\n`); }
                out.write(`\n${run.answer || p.gray(i === state.runs.length - 1 && busy(state) ? '(working on it)' : '(no answer)')}\n`);
            });
            if (state.ask) { out.write(`\n${p.yellow(`It asks: ${state.ask.description}`)}\n${p.gray(`  codico jobs answer ${job.id} yes|no`)}\n`); }
            return 0;
        }
        case 'stop':
            out.write(stopJob(job) ? `${p.green('✓')} Stopped ${job.id}\n` : p.gray(`Job ${job.id} is not running.`) + '\n');
            return 0;
        case 'diff': {
            const changes = await jobChanges(job);
            if (ctx.json) { out.write(JSON.stringify(changes, null, 2) + '\n'); return 0; }
            if (!changes.files) { out.write(p.gray(`${job.id} has changed nothing yet.`) + '\n'); return 0; }
            for (const line of changes.patch.replace(/\n$/, '').split('\n')) {
                out.write(`${/^\+(?!\+\+)/.test(line) ? p.green(line) : /^-(?!--)/.test(line) ? p.red(line) : /^@@/.test(line) ? p.cyan(line) : /^(?:diff|index|\+\+\+|---)/.test(line) ? p.bold(line) : line}\n`);
            }
            return 0;
        }
        case 'merge': {
            const merged = await mergeJob(job);
            out.write(`${p.green('✓')} Merged ${job.worktree!.branch} into ${merged.into}: ${merged.files} file${merged.files === 1 ? '' : 's'}. ${p.gray(`codico jobs discard ${job.id} removes its worktree and branch.`)}\n`);
            return 0;
        }
        case 'discard':
            await discardJob(job);
            out.write(`${p.green('✓')} Discarded ${job.id}${job.worktree ? `: its worktree and branch ${job.worktree.branch} are gone` : ''}\n`);
            return 0;
        case 'reply': {
            const text = rest.join(' ').trim();
            if (!text) { throw new Error('codico jobs reply <id> <text>: what to tell it'); }
            const next = replyToJob(job, text);
            out.write(`${p.green('✓')} ${next.id} goes on with your reply. ${p.gray(`codico jobs show ${next.id}`)}\n`);
            return 0;
        }
        case 'answer': {
            const ask = pendingAsk(job.id);
            if (!ask || !busy(jobState(job))) { throw new Error(`${job.id} is not waiting for an answer`); }
            const word = (rest[0] ?? '').toLowerCase();
            if (!/^(?:y|yes|allow|n|no|deny)$/.test(word)) { throw new Error(`codico jobs answer ${job.id} yes|no — it asks: ${ask.description}`); }
            const approved = /^(?:y|yes|allow)$/.test(word);
            answerAsk(job.id, ask, approved);
            out.write(`${approved ? p.green('✓ Allowed') : p.yellow('✗ Denied')}: ${ask.description.split('\n')[0]}\n`);
            return 0;
        }
        case 'pr': return jobPullRequest(job, rest, ctx, confirm);
    }
    throw new Error(`Unknown jobs action "${action}" (list, show, diff, merge, pr, reply, answer, stop, discard)`);
}

// ── Schedules ───────────────────────────────────────────────────────────────────────────────────────────

const FIELDS: [number, number][] = [[0, 59], [0, 23], [1, 31], [1, 12], [0, 7]];

/** The values a cron field allows (`*`, lists, ranges and steps), or an error. */
function fieldValues(field: string, [min, max]: [number, number]): Set<number> {
    const values = new Set<number>();
    for (const part of field.split(',')) {
        const match = /^(\*|(\d+)(?:-(\d+))?)(?:\/(\d+))?$/.exec(part);
        if (!match) { throw new Error(`"${part}" is not a cron field value`); }
        const from = match[1] === '*' ? min : Number(match[2]);
        const to = match[1] === '*' ? max : match[3] !== undefined ? Number(match[3]) : match[4] ? max : from;
        const step = match[4] ? Number(match[4]) : 1;
        if (from < min || to > max || from > to || step < 1) { throw new Error(`"${part}" is out of range ${min}-${max}`); }
        for (let v = from; v <= to; v += step) { values.add(v); }
    }
    return values;
}

/** Whether a five-field cron expression (minute hour day month weekday) matches a moment. */
export function cronMatches(expression: string, at: Date): boolean {
    const fields = expression.trim().split(/\s+/);
    if (fields.length !== 5) { throw new Error('A schedule has five fields: minute hour day-of-month month day-of-week'); }
    const [minutes, hours, days, months, weekdays] = fields.map((f, i) => fieldValues(f, FIELDS[i]));
    if (weekdays.has(7)) { weekdays.add(0); }
    const dayRestricted = fields[2] !== '*';
    const weekdayRestricted = fields[4] !== '*';
    const dayOk = days.has(at.getDate());
    const weekdayOk = weekdays.has(at.getDay());
    // Standard cron: when both day fields are restricted, either one matching is enough.
    const dateOk = dayRestricted && weekdayRestricted ? dayOk || weekdayOk : dayOk && weekdayOk;
    return minutes.has(at.getMinutes()) && hours.has(at.getHours()) && months.has(at.getMonth() + 1) && dateOk;
}

export function loadSchedules(): Schedule[] {
    try {
        const data = JSON.parse(fs.readFileSync(schedulesFile(), 'utf8'));
        if (!Array.isArray(data)) { throw new Error('Invalid schedules file'); }
        return data;
    } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') { return []; }
        throw error;
    }
}

/** Serialize changes with both scheduler entry points. Record the minute before launching:
 * after a crash, never blindly repeat a potentially mutating job. */
function changeSchedules(change: (current: Schedule[]) => Schedule[] | undefined): void {
    const release = claim(schedulesFile() + '.lock');
    if (!release) { throw new Error('Schedules are busy. Try again.'); }
    try {
        const changed = change(loadSchedules());
        if (changed) { writeJson(schedulesFile(), changed); }
    } finally { release(); }
}

export function runDueSchedules(now = new Date(), entry = process.argv[1]): Job[] {
    const minute = now.toISOString().slice(0, 16);
    const due: Schedule[] = [];
    changeSchedules(schedules => {
        for (const s of schedules) {
            try {
                if (s.lastRun?.slice(0, 16) === minute || !cronMatches(s.cron, now)) { continue; }
                if (!path.isAbsolute(s.cwd) || typeof s.task !== 'string' || !Array.isArray(s.args) ||
                    !s.args.every(a => typeof a === 'string')) { continue; }
            } catch { continue; }
            s.lastRun = now.toISOString();
            due.push(s);
        }
        return due.length ? schedules : undefined;
    });
    return due.map(s => startJob(s.task, s.cwd, ['agent', s.task, ...s.args], entry, s.id));
}

export async function scheduleCommand(args: string[], ctx: CommandContext, stop?: AbortSignal): Promise<number> {
    const { p, out } = ctx;
    const [action = 'list', ...rest] = args;
    if (action === 'list') {
        const schedules = loadSchedules();
        if (ctx.json) { out.write(JSON.stringify(schedules, null, 2) + '\n'); return 0; }
        if (!schedules.length) { out.write(p.gray('No schedules. Add one with: codico schedule add "0 9 * * 1-5" "Review yesterday\'s commits" --allow-commands --yes') + '\n'); return 0; }
        for (const s of schedules) {
            out.write(`${p.bold(s.id)}  ${p.cyan(s.cron.padEnd(16))} ${s.task.replace(/\s+/g, ' ').slice(0, 60)}  ${p.gray(`${s.cwd}${s.lastRun ? ' · last ' + timeAgo(s.lastRun) : ''}`)}\n`);
        }
        out.write(p.gray('\nTasks run with codico daemon start or codico schedule run') + '\n');
        return 0;
    }
    if (action === 'add') {
        const [cron, task, ...options] = rest;
        if (!cron || !task) { throw new Error('codico schedule add "<minute hour day month weekday>" "<task>" [options]'); }
        cronMatches(cron, new Date());   // validates
        const schedule: Schedule = { id: randomUUID().slice(0, 6), cron, task, cwd: ctx.cwd, args: options, created: new Date().toISOString() };
        changeSchedules(current => [...current, schedule]);
        out.write(`${p.green('✓')} Scheduled ${schedule.id}: "${task}" at ${cron} in ${ctx.cwd}\n`);
        out.write(p.gray('  It runs with codico daemon start or codico schedule run') + '\n');
        if (!options.some(o => /^--(auto|allow-edits|allow-commands|yes)$/.test(o))) {
            out.write(p.yellow('  Without --auto (or --allow-edits/--allow-commands with --yes) the task can read and answer, but not change anything.') + '\n');
        }
        return 0;
    }
    if (action === 'remove') {
        let removed = 0;
        changeSchedules(schedules => {
            const kept = schedules.filter(s => !s.id.startsWith(rest[0] ?? '\u0000'));
            removed = schedules.length - kept.length;
            if (!removed) { throw new Error(`No schedule ${rest[0] ?? ''}`); }
            return kept;
        });
        out.write(`${p.green('✓')} Removed ${removed} schedule(s)\n`);
        return 0;
    }
    if (action === 'run') {
        out.write(`${p.accent('●')} Scheduler running · ${loadSchedules().length} schedule(s) · ctrl+c to stop\n`);
        let lastMinute = '';
        while (!stop?.aborted) {
            const now = new Date();
            const minute = now.toISOString().slice(0, 16);
            if (minute !== lastMinute) {
                try {
                    for (const job of runDueSchedules(now)) {
                        out.write(`${p.gray(now.toLocaleTimeString())} started job ${p.bold(job.id)} for schedule ${job.schedule}: ${job.task.slice(0, 60)}\n`);
                    }
                    lastMinute = minute;
                } catch (error) { ctx.err.write((error as Error).message + '\n'); }
            }
            await new Promise<void>(resolve => {
                const done = () => { clearTimeout(timer); stop?.removeEventListener('abort', done); resolve(); };
                const timer = setTimeout(done, 15_000);
                stop?.addEventListener('abort', done, { once: true });
            });
        }
        return 0;
    }
    throw new Error(`Unknown schedule action "${action}" (list, add, remove, run)`);
}
