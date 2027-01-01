import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { git, nativeFolder, withinRepository } from '../../backgroundGit';
import { jobState, listJobs, type Job } from '../commands/jobs';
import { activeAgents } from '../daemonPresence';
import { request, running } from '../daemonTransport';
import { recentBoards } from '../dashboard';
import { writeJson } from '../localState';
import { codicoHome } from '../projectContext';
import { SessionStore } from '../sessions';

type Input = Record<string, unknown>;
interface Draft { id: string; cwd: string; task: string; access: string; worktree: boolean; team: boolean; resume?: string }
export class BoardError extends Error {}

function check(valid: unknown, reason = 'Invalid action'): asserts valid {
    if (!valid) { throw new BoardError(reason); }
}

// A worktree worker runs in a copy of the original project, possibly below the repository root.
function source(job: Job): string {
    const tree = job.worktree;
    return tree ? path.join(tree.repoRoot, withinRepository(tree.path, job.cwd)) : job.cwd;
}

function draft(input: Input, cwd: string): Draft {
    const { task, access = 'read', resume, team = false, worktree = false } = input;
    check(typeof task === 'string' && task.trim() && task.length <= 8000 && !task.includes('\0'), 'Enter a task of up to 8,000 characters');
    check(access === 'read' || access === 'edit' || access === 'command');
    check(typeof team === 'boolean' && typeof worktree === 'boolean');
    check(!team || access !== 'read', 'Team mode needs edit or command access');
    if (resume !== undefined) {
        check(typeof resume === 'string' && !worktree && new SessionStore(cwd).list().some(s => s.id === resume),
            'Choose a saved session from this project, without a new worktree');
    }
    return { id: randomUUID(), cwd, task: task.trim(), access, team, worktree, resume };
}

// A job reply reuses its original flags. Never inherit unattended approvals or custom capabilities.
function canReply(job: Job) {
    return !!job.worktree && !job.merged && job.asks === 'all' && !!job.flags &&
        job.flags.every(flag => ['--allow-edits', '--allow-commands', '--team'].includes(flag));
}

async function send(cwd: string, action: string, ...args: string[]) {
    const owner = running();
    check(owner, 'Start the daemon with codico daemon start');
    try { return await request(owner, { cwd, action, args, filter: true }); }
    catch (error) { throw new BoardError((error as Error).message); }
}

async function start(item: Draft) {
    // All selectable flags are constants. Even a task beginning with "--auto" is a single prompt.
    const options = item.access === 'command' ? ['--allow-commands'] : item.access === 'edit' ? ['--allow-edits'] : [];
    if (item.worktree) { options.push('--worktree'); }
    if (item.team) { options.push('--team'); }
    if (item.resume) { options.push('--resume', item.resume); }
    const result = await send(item.cwd, 'submit', ...options, ' ' + item.task);
    return { id: (result.job as Job).id, uncommitted: result.uncommitted };
}

// Read the index and working tree without staging files or executing external diff drivers.
async function changes(job: Job) {
    const base = job.worktree?.baseCommit ?? 'HEAD';
    const diff = await git(job.cwd, ['diff', '--no-ext-diff', '--no-textconv', '--no-color', base, '--', '.']);
    check(diff.ok, 'Cannot read this diff. Check that the checkout exists and has a commit.');
    const extra = await git(job.cwd, ['ls-files', '--others', '--exclude-standard', '--', '.']);
    check(extra.ok, 'Cannot list untracked files');
    return { patch: diff.stdout.slice(0, 250000), untracked: extra.stdout.slice(0, 10000),
        truncated: diff.stdout.length > 250000 || extra.stdout.length > 10000 };
}

/** One foreground server owns the draft file. Job, approval and team state always comes from Codico. */
export function createBoard(projects: string[]) {
    const file = path.join(codicoHome(), 'web', 'drafts.json');
    let drafts: Draft[] = fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
    const starting = new Set<string>();
    const projectOf = (folder: string) => projects.indexOf(nativeFolder(folder));
    const visible = (folder: string) => projectOf(folder) >= 0;
    const save = (next: Draft[]) => { writeJson(file, next); drafts = next; };
    const recent = new Map<string, { started: string; pid: number; status: string; session?: string }>();

    function snapshot() {
        const jobs = listJobs().filter(j => visible(source(j)));
        const ids = new Set(jobs.map(j => j.id));
        for (const id of recent.keys()) { if (!ids.has(id)) { recent.delete(id); } }
        let finished = 0;
        const rows = jobs.flatMap(job => {
            const cached = recent.get(job.id);
            const state = cached?.started === job.started && cached.pid === job.pid ? cached : jobState(job);
            const { status, session } = state;
            if (status !== 'running' && status !== 'waiting') {
                recent.set(job.id, { started: job.started, pid: job.pid, status, session });
                if (++finished > 50) { return []; }
            }
            return [{ id: job.id, project: projectOf(source(job)), task: job.task, started: job.started,
                branch: job.worktree?.branch, status, session, ask: 'ask' in state ? state.ask : undefined }];
        });
        const agents = activeAgents().flatMap(({ name, source: kind, model, state, turn, cwd, job }) => {
            const owner = job && jobs.find(j => j.id === job);
            const project = projectOf(owner ? source(owner) : cwd);
            return project < 0 ? [] : [{ project, name, kind, model, state, turn, job }];
        });
        const boards = recentBoards(Date.now(), visible).map(b => ({ id: b.id, project: projectOf(b.workspace!),
            tasks: b.tasks.map(({ id, title, status, owner, after, details }) => ({ id, title, status, owner, after, details })) }));
        return { projects, online: !!running(), jobs: rows, agents, boards, drafts: drafts.filter(d => visible(d.cwd))
            .map(({ cwd, ...item }) => ({ ...item, project: projectOf(cwd), starting: starting.has(item.id) })) };
    }

    return async (input: Input) => {
        const { action, project, id } = input;
        if (action === 'snapshot') { return snapshot(); }
        check(typeof project === 'number' && Number.isInteger(project) && projects[project], 'Unknown project');
        const cwd = projects[project];
        check(fs.realpathSync.native(cwd) === cwd, 'Project path changed. Restart the dashboard.');
        if (action === 'sessions') { return { sessions: new SessionStore(cwd).list() }; }
        if (action === 'create' || action === 'submit') {
            const item = draft(input, cwd);
            if (action === 'submit') { return start(item); }
            check(drafts.filter(d => d.cwd === cwd).length < 100, 'This project already has 100 drafts');
            save([item, ...drafts]);
            return { id: item.id };
        }
        check(typeof id === 'string' && id.length > 0);
        if (action === 'run' || action === 'remove' || action === 'edit') {
            const item = drafts.find(d => d.id === id && d.cwd === cwd);
            check(item && !starting.has(id), 'Draft changed or already running');
            if (action === 'edit') {
                const replacement = draft(input, cwd);
                save(drafts.map(d => d === item ? replacement : d));
                return { id: replacement.id };
            }
            starting.add(id);
            try {
                const result = action === 'run' ? await start(draft({ ...item }, cwd)) : {};
                save(drafts.filter(d => d !== item));
                return result;
            } finally { starting.delete(id); }
        }
        const jobs = listJobs().filter(j => projectOf(source(j)) === project);
        if (action === 'interrupt') {
            const agent = activeAgents().find(a => a.turn === id && (projectOf(a.cwd) === project ||
                jobs.some(j => j.id === a.job && j.cwd === a.cwd)));
            check(agent, 'Turn is no longer active');
            return send(agent.cwd, 'interrupt', id);
        }
        const job = jobs.find(j => j.id === id);
        check(job, 'Unknown job in this project');
        if (action === 'changes') { return changes(job); }
        if (action === 'detail') {
            const { answer, ask, status, session } = jobState(job);
            return { answer: answer.slice(-64000), ask, status, session, reply: canReply(job) };
        }
        if (action === 'reply') {
            check(canReply(job) && input.started === job.started, 'Cannot continue this worktree job');
            const { task } = draft({task: input.task}, cwd);
            await send(job.cwd, 'reply', id, task);
            return { id };
        }
        if (action === 'cancel') {
            check(input.started === job.started, 'Job changed. Refresh first.');
            return send(job.cwd, 'cancel', id);
        }
        if (action === 'answer') {
            check(typeof input.seq === 'string' && typeof input.approve === 'boolean');
            return send(job.cwd, 'answer', id, input.seq, input.approve ? 'yes' : 'no');
        }
        throw new BoardError('Unknown action');
    };
}
