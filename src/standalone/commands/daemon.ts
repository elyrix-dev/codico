import * as fs from 'node:fs';
import * as path from 'node:path';
import type { CommandContext } from './context';
import { activeAgents, interruptTurn } from '../daemonPresence';
import { currentDaemon, request, running, serve, startDaemon, stopDaemon, type Request, type Response } from '../daemonTransport';
import { sameFolder, isSystemFolder } from '../folders';
import { recentFolders, SessionStore } from '../sessions';
import { sanitize } from '../tui/ansi';
import { answerAsk, findJob, jobState, listJobs, loadSchedules, replyToJob, runDueSchedules, startJob, startTask, stopJob, type Job } from './jobs';

export const DAEMON_HELP = `codico daemon start | status | restart | stop | run
codico daemon agents | jobs | approvals | sessions | schedules [--cwd <folder>]
codico daemon submit "<task>" [agent options] [--worktree] [--resume <id>]
codico daemon answer <job> <sequence> yes|no
codico daemon reply <job> "<follow-up>"
codico daemon cancel <job>
codico daemon interrupt <turn>

One local service per Codico home. Start runs it detached, run keeps it in the foreground.
Start enables your schedules. Stop leaves detached jobs and their approvals intact.
Submit is read-only by default. Use --allow-edits or --allow-commands to request approvals.
Use --json for machine-readable results. Use codico jobs show <job> for output.
`;

export type Prepare = (args: string[], cwd: string) => { task: string; flags: string[]; resume?: string; worktree: boolean };

function overview(job: Job) {
    const { id, pid, task, cwd, started, schedule, worktree } = job;
    const state = jobState(job);
    return { id, pid, task, cwd, started, schedule, branch: worktree?.branch, status: state.status, session: state.session };
}

async function submit({ args, cwd, filter }: Request, prepare: Prepare) {
    if (!fs.statSync(cwd).isDirectory() || (!filter && isSystemFolder(cwd))) { throw new Error('Choose a project with --cwd'); }
    const { task, flags, worktree, resume } = prepare(args, cwd);
    const command = ['agent', ...flags];
    if (resume) {
        if (worktree) { throw new Error('Resume a session in its own workspace'); }
        const store = new SessionStore(cwd);
        const saved = resume === 'last' ? store.latest() : store.find(resume);
        if (!saved) { throw new Error('No matching session in this workspace'); }
        if (activeAgents().some(a => a.session === saved.id) || listJobs().some(j =>
            j.args.includes(saved.id) && ['running', 'waiting'].includes(jobState(j).status))) {
            throw new Error('Session is already in use');
        }
        command.push('--resume', saved.id);
    }
    // Send the task as input, never as command-line options. The worker applies its own workspace policy.
    if (worktree) {
        const started = await startTask({ task, cwd, args: command, flags, input: task, asks: 'all' });
        if ('error' in started) { throw new Error(started.error); }
        return { job: overview(started.job), uncommitted: started.uncommitted };
    }
    const job = startJob(task, cwd, command, process.argv[1], undefined, task,
        { env: { CODICO_JOB_ASKS: 'all' }, job: { flags, asks: 'all' } });
    return { job: overview(job) };
}

/** The stores remain authoritative across restarts. Never replay a job merely because its worker disappeared. */
function service(prepare: Prepare) {
    let lastTick = '';
    let scheduleError: string | undefined;
    const completed = new Map<string, ReturnType<typeof overview>>();
    function tick() {
        const now = new Date();
        if (lastTick.slice(0, 16) === now.toISOString().slice(0, 16)) { return; }
        try {
            runDueSchedules(now);
            lastTick = now.toISOString();
            scheduleError = undefined;
        } catch (error) { scheduleError = (error as Error).message; }
    }

    async function handle(input: Request): Promise<Response> {
        const { action, args, cwd, filter } = input;
        if (!Array.isArray(args) || args.some(a => typeof a !== 'string') || !path.isAbsolute(cwd)) { throw new Error('Invalid request'); }
        const matches = (folder: string) => !filter || sameFolder(folder, cwd);
        if (action === 'interrupt') {
            if (args.length !== 1 || !activeAgents().some(a => a.turn === args[0] && matches(a.cwd))) {
                throw new Error('No matching active turn. Check codico daemon agents');
            }
            interruptTurn(args[0]);
            return { interrupting: args[0] };
        }
        if (action === 'submit') { return submit(input, prepare); }
        if (action === 'answer' || action === 'cancel' || action === 'reply') {
            const job = findJob(args[0]);
            if (!matches(job.cwd)) { throw new Error('Job belongs to a different workspace'); }
            if (action === 'reply') {
                const text = args.slice(1).join(' ').trim();
                if (!text) { throw new Error('Provide a follow-up message'); }
                return { job: overview(replyToJob(job, text)) };
            }
            const { status, ask } = jobState(job);
            if (action === 'cancel') {
                if (args.length !== 1 || !['running','waiting'].includes(status) || !stopJob(job)) { throw new Error('Job is not running'); }
                return { id: job.id, cancelling: true };
            }
            if (args.length !== 3 || !['yes','no'].includes(args[2])) { throw new Error('Use codico daemon answer <job> <sequence> yes|no'); }
            if (!ask || ask.seq !== args[1]) { throw new Error('Approval expired or changed. Check codico daemon approvals'); }
            const approved = args[2] === 'yes';
            answerAsk(job.id, ask, approved);
            return { id: job.id, approved, seq: ask.seq };
        }
        if (args.length) { throw new Error(DAEMON_HELP); }
        if (action === 'sessions') {
            const folders = filter ? [cwd] : recentFolders(Infinity).map(row => row.folder);
            const sessions = folders.flatMap(folder => {
                try { return new SessionStore(folder).list().map(s => ({ ...s, cwd: folder })); }
                catch { return []; } // A folder may have been removed since discovery.
            });
            return { sessions: sessions.sort((a,b) => b.updatedAt.localeCompare(a.updatedAt)) };
        }
        if (action === 'schedules') {
            return { schedules: loadSchedules().filter(s => matches(s.cwd)).map(({args: _args,...s}) => s) };
        }
        const agents = activeAgents().filter(a => matches(a.cwd));
        if (action === 'agents') { return { agents }; }
        const all = listJobs();
        const keys = new Set(all.map(j => j.id));
        for (const id of completed.keys()) { if (!keys.has(id)) { completed.delete(id); } }
        const jobs = all.filter(j => matches(j.cwd)).map(job => {
            const prior = completed.get(job.id);
            if (prior?.started === job.started && prior.pid === job.pid) { return prior; }
            const row = overview(job);
            if (row.status === 'done' || row.status === 'failed') { completed.set(job.id, row); }
            return row;
        });
        if (action === 'jobs') { return { jobs }; }
        const waiting = jobs.filter(j => j.status === 'waiting');
        if (action === 'approvals') {
            return { approvals: waiting.flatMap(j => {
                const { ask } = jobState(findJob(j.id));
                return ask ? [{ id: j.id, cwd: j.cwd, ...ask }] : [];
            }) };
        }
        if (action === 'status') {
            return { running: true, pid: process.pid, started: running()?.started, agents: agents.length, jobs: jobs.length,
                activeJobs: jobs.filter(j => j.status === 'running').length, approvals: waiting.length,
                schedules: scheduleError ? undefined : loadSchedules().filter(s => matches(s.cwd)).length, lastTick, scheduleError };
        }
        throw new Error(DAEMON_HELP);
    }
    return { tick, handle };
}

function display(value: Response): string {
    if (value.running === false) { return 'Daemon stopped'; }
    if (value.running) {
        return [`Daemon running · PID ${value.pid} · since ${value.started}`,
            ...(value.jobs === undefined ? [] : [`${value.agents} agents · ${value.activeJobs} running jobs · ${value.approvals} pending approvals · ${value.schedules ?? '?'} schedules`]),
            ...(value.scheduleError ? ['Scheduler error · ' + value.scheduleError] : [])].join('\n');
    }
    if (value.job) {
        const job = value.job as ReturnType<typeof overview>;
        return `Started job ${job.id} in ${job.cwd}\nFollow with codico jobs show ${job.id}`;
    }
    if (value.interrupting) { return 'Interrupt requested for turn ' + value.interrupting; }
    if (value.cancelling) { return 'Stopping job ' + value.id; }
    if ('approved' in value) { return (value.approved ? 'Approved ' : 'Denied ') + value.id; }
    const [key, rows] = Object.entries(value)[0] as [string, Record<string, unknown>[]];
    if (!rows.length) { return 'No ' + key; }
    return rows.map(row => {
        if (key === 'approvals') { return `${row.id} · ${row.cwd}\n${row.description}\n  codico daemon answer ${row.id} ${row.seq} yes|no`; }
        return [row.id ?? row.turn ?? row.pid, row.source, row.name, row.state ?? row.status, row.model, row.cron, row.title ?? row.task, row.cwd]
            .filter(Boolean).join(' · ').replace(/\s+/g,' ');
    }).join('\n');
}

export async function daemonCommand(args: string[], ctx: CommandContext, filter: boolean, prepare: Prepare): Promise<number> {
    const [action = 'status', ...rest] = args;
    const print = (value: Response) => ctx.out.write((ctx.json ? JSON.stringify(value) : sanitize(display(value))) + '\n');
    if (['start','stop','restart','run','status'].includes(action) && rest.length) { throw new Error(DAEMON_HELP); }
    if (action === 'run') {
        const { handle, tick } = service(prepare);
        await serve(handle, tick, print);
        return 0;
    }
    if (action === 'stop' || action === 'restart') {
        await stopDaemon();
        if (action === 'stop') { print({ running: false }); return 0; }
    }
    if (action === 'start' || action === 'restart') { print(await startDaemon()); return 0; }
    const record = await currentDaemon();
    if (!record) {
        if (action === 'status') { print({ running: false }); return 0; }
        throw new Error('Daemon is stopped. Start it with codico daemon start');
    }
    print(await request(record, { action, args: rest, cwd: ctx.cwd, filter }));
    return 0;
}
