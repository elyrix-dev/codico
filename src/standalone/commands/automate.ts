/**
 * `codico automate`: the repository's automations without an editor, as the extension runs them in VS Code.
 *   codico automate [options]            read GitHub, start, resume and publish what is due, then exit (--watch: go on)
 *   codico automate workflow [options]   write .github/workflows/codico.yml, which runs it on GitHub's own events
 * Issues with the label and new CI failures on the default branch become jobs. Each job's agent is a `codico agent`
 * run in a git worktree and branch of its own; its finished work becomes a draft pull request, and CI failures and
 * requested changes there resume the same conversation. Jobs, worktrees and what was seen stay in --state-dir.
 * The rules, the wording and the GitHub reading are the extension's own (automations.ts, automationEngine.ts).
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { AutomationData, AutomationEngine, AutomationHost, emptyData } from '../../automationEngine';
import { Job, jobLine, readConfig } from '../../automations';
import { keySecretFor, workflowNames, workflowYaml } from '../../automationWorkflow';
import { createWorktree, git, repositoryRoot } from '../../backgroundGit';
import { BackgroundPermissions, BackgroundTask, branchName, worktreeFolderName } from '../../backgroundTasks';
import { BackgroundTaskStore } from '../../backgroundTaskStore';
import { GITHUB, GitHubApi } from '../../githubApi';
import { GitHubEvents } from '../../githubEvents';
import { parseGitHubRemote } from '../../pullRequests';
import { cliVersion } from '../doctor';
import { githubToken, NO_TOKEN } from '../github';
import { codicoHome } from '../projectContext';
import { CommandContext, takeOption } from './context';

/** How a job's agent ran: its last answer (the report a pull request quotes) and the conversation to resume. */
export interface JobRun { ok: boolean; text: string; session?: string; error?: string }
/** Runs a job's agent once: in `cwd`, on `prompt`, continuing `session` when there is one. */
export type JobRunner = (run: { cwd: string; prompt: string; session?: string; log: string }) => Promise<JobRun>;

/** The last run_result line written after `from` in a JSON-lines log. */
function runResult(log: string, from: number): JobRun | undefined {
    let text = '';
    try { text = fs.readFileSync(log, 'utf8').slice(from); } catch { return undefined; }
    for (const line of text.split('\n').reverse()) {
        if (!line.startsWith('{')) { continue; }
        try {
            const event = JSON.parse(line) as { type?: string; ok?: boolean; text?: string; session?: string; error?: string };
            if (event.type === 'run_result') { return { ok: event.ok === true, text: event.text ?? '', session: event.session, error: event.error }; }
        } catch { /* another line */ }
    }
    return undefined;
}

/**
 * Each job as a `codico agent` process of this same program: the request comes on its standard input (an issue or a
 * CI log can be long), and its events go to the job's log, whose last run_result says how it went.
 */
export function cliRunner(agentArgs: string[], entry = process.argv[1]): JobRunner {
    return ({ cwd, prompt, session, log }) => new Promise(resolve => {
        fs.mkdirSync(path.dirname(log), { recursive: true, mode: 0o700 });
        const input = `${log}.input`;
        fs.writeFileSync(input, prompt, { mode: 0o600 });
        const from = fs.existsSync(log) ? fs.statSync(log).size : 0;
        const stdinFd = fs.openSync(input, 'r');
        const out = fs.openSync(log, 'a', 0o600);
        const child = spawn(process.execPath, [entry, 'agent', ...agentArgs, '--json', '--no-color', '--cwd', cwd, ...(session ? ['--resume', session] : [])],
            { cwd, stdio: [stdinFd, out, out], windowsHide: true });
        const finish = (code: number | null, problem?: string): void => {
            try { fs.closeSync(stdinFd); fs.closeSync(out); fs.rmSync(input, { force: true }); } catch { /* closed already */ }
            const result = runResult(log, from);
            resolve(result ?? { ok: false, text: '', error: problem ?? `the agent ended with code ${code} (see ${log})` });
        };
        child.on('error', error => finish(null, error.message));
        child.on('close', code => finish(code));
    });
}

/** Where `codico automate` keeps a repository's state by default: one folder per repository, under ~/.codico. */
export function defaultStateDir(root: string): string {
    let real = root;
    try { real = fs.realpathSync(root); } catch { /* as given */ }
    return path.join(codicoHome(), 'automate', `${path.basename(real)}-${createHash('sha1').update(real).digest('hex').slice(0, 8)}`);
}

/** The GitHub of a repository: its "origin" as configured ("get-url" would apply URL rewriting and could hide GitHub). */
async function githubOf(root: string, api: GitHubApi, given?: string): Promise<GitHubEvents | { error: string }> {
    const remote = await git(root, ['config', '--get', 'remote.origin.url'], 10_000);
    const repo = remote.ok ? parseGitHubRemote(remote.stdout) : undefined;
    if (!repo) { return { error: 'this repository has no "origin" remote on github.com' }; }
    const token = given ?? (await githubToken())?.token;
    if (!token) { return { error: NO_TOKEN }; }
    return new GitHubEvents(api, token, repo);
}

/** The automation engine's host in the terminal: jobs are `codico agent` processes; what happens is written out. */
class CliAutomationHost implements AutomationHost {
    readonly store: BackgroundTaskStore;
    private readonly _running = new Map<string, Promise<void>>();

    constructor(private readonly _o: {
        cwd: string; stateDir: string; permissions: BackgroundPermissions; runner: JobRunner;
        api: GitHubApi; token?: string; say(text: string): void;
    }) {
        this.store = new BackgroundTaskStore(path.join(_o.stateDir, 'tasks'));
    }

    private get _stateFile(): string { return path.join(this._o.stateDir, 'automations.json'); }

    /** Until no job's agent is working. */
    async idle(): Promise<void> { while (this._running.size) { await Promise.all([...this._running.values()]); } }

    repoRoot(): Promise<string | undefined> { return repositoryRoot(this._o.cwd); }

    async github(): Promise<GitHubEvents | { error: string }> {
        const root = await this.repoRoot();
        return root ? githubOf(root, this._o.api, this._o.token) : { error: 'this folder is not a git repository' };
    }

    load(): AutomationData {
        let stored: Partial<AutomationData> | undefined;
        try { stored = JSON.parse(fs.readFileSync(this._stateFile, 'utf8')) as Partial<AutomationData>; } catch { return emptyData(); }
        return { enabled: stored.enabled === true, config: readConfig(stored.config), seen: Array.isArray(stored.seen) ? stored.seen : [], jobs: Array.isArray(stored.jobs) ? stored.jobs : [] };
    }

    async save(data: AutomationData): Promise<void> {
        fs.mkdirSync(this._o.stateDir, { recursive: true, mode: 0o700 });
        const temporary = `${this._stateFile}.${process.pid}.tmp`;
        fs.writeFileSync(temporary, JSON.stringify(data, null, 2), { mode: 0o600 });
        fs.renameSync(temporary, this._stateFile);
    }

    async createTask(options: { prompt: string; permissions: BackgroundPermissions; name?: string; from?: string; automation?: boolean }): Promise<BackgroundTask | { error: string }> {
        const repo = await this.repoRoot();
        if (!repo) { return { error: 'this folder is not in a git repository' }; }
        const id = randomBytes(8).toString('hex');
        const branch = branchName(options.prompt, id);
        const worktree = path.join(this._o.stateDir, 'worktrees', worktreeFolderName(options.prompt, id));
        const made = await createWorktree(repo, worktree, branch, options.from);
        if ('error' in made) { return { error: made.error }; }
        const now = Date.now();
        const task: BackgroundTask = {
            id, prompt: options.prompt, repoRoot: repo, worktree, branch, baseCommit: made.baseCommit, baseBranch: options.from ? undefined : made.baseBranch,
            permissions: options.permissions, status: 'starting', createdAt: now, updatedAt: now,
            ...(options.name ? { name: options.name } : {}), ...(options.automation ? { automation: true } : {}),
        };
        await this.store.save(task);
        return task;
    }

    launch(task: BackgroundTask): void { this._run(task, task.prompt, false); }

    async resume(task: BackgroundTask, text: string): Promise<void> { this._run(task, text, true); }

    /** The job's conversation, kept as the session of its `codico agent` runs. */
    private _session(task: BackgroundTask): string | undefined {
        try { return (JSON.parse(fs.readFileSync(this.store.historyFile(task.id), 'utf8')) as { session?: unknown }).session as string | undefined; } catch { return undefined; }
    }

    private _run(task: BackgroundTask, prompt: string, resume: boolean): void {
        const work = (async () => {
            const session = resume ? this._session(task) : undefined;
            if (resume && !session) { await this.store.update(task.id, { status: 'failed', note: 'its conversation is not kept here, so it cannot be resumed' }); return; }
            await this.store.update(task.id, { status: 'running', note: undefined });
            const result = await this._o.runner({ cwd: task.worktree, prompt, session, log: path.join(this._o.stateDir, 'tasks', `${task.id}.log`) })
                .catch((error: Error): JobRun => ({ ok: false, text: '', error: error.message }));
            if (result.session) { fs.writeFileSync(this.store.historyFile(task.id), JSON.stringify({ session: result.session }), { mode: 0o600 }); }
            await this.store.update(task.id, result.ok ? { status: 'finished', report: result.text, note: undefined } : { status: 'failed', report: result.text, note: result.error ?? 'its agent failed' });
        })().finally(() => this._running.delete(task.id));
        this._running.set(task.id, work);
    }

    permissions(): BackgroundPermissions { return this._o.permissions; }

    askToPublish(job: Job): void { this._o.say(`${jobLine(job)}. Run with --publish to publish it.`); }

    tell(text: string): void { this._o.say(text); }
}

/** The local server address every run uses unless told otherwise. */
const DEFAULT_OLLAMA_URL = 'http://localhost:11434';

const USAGE = 'codico automate [--publish] [--watch <seconds>] [--label <name>] [--no-issues] [--no-ci] [--no-pr-feedback] [--no-replies] ' +
    '[--state-dir <dir>] [--github-api <url>], and for the jobs: --model <id>, --allow-edits, --allow-commands or --auto, --max-steps <n>, ' +
    '--effort <level>, --timeout <seconds>, --allow-web, --allow-hooks';

export const AUTOMATE_HELP = `Usage: codico automate [options]
       codico automate workflow --model <id> [--label <name>] [--force]

Runs the repository's automations, then exits (or with --watch, goes on): GitHub issues with the label
and new CI failures on the default branch become jobs; each job's agent works in a git worktree and
branch of its own; finished work becomes a draft pull request; CI failures and requested changes on it
resume the same agent, with its conversation. Its state is kept in --state-dir between runs.
The GitHub token: GH_TOKEN or GITHUB_TOKEN, codico auth set github <token>, or the GitHub CLI's.

What it reacts to
  --label <name>        Issues with this label become jobs (default: codico)
  --no-issues           Do not take issues
  --no-ci               Do not react to CI failures on the default branch
  --no-pr-feedback      Do not follow the pull requests it opened
  --no-replies          Do not answer review comments in their threads
  --publish             Push and open draft pull requests, and push fixes to them, without asking
                        (without it, finished work waits and the run ends with code 2)
  --watch <seconds>     Keep running, reading GitHub every so many seconds (30 or more)
  --state-dir <dir>     Where jobs and their worktrees are kept (default: ~/.codico/automate/<repository>)
  --github-api <url>    GitHub's API, for GitHub Enterprise (default: https://api.github.com)

What the jobs may do (nobody is there to approve; the rest is declined)
  --allow-edits         Change files in their worktree
  --allow-commands      Also run commands (in the sandbox, where the system has one); --auto is the same
  --model <id>          The model of the jobs (default: the one saved with codico config)
  --max-steps <n>  --effort <low|medium|high>  --timeout <seconds>  --allow-web  --allow-hooks

codico automate workflow writes .github/workflows/codico.yml, which runs this on GitHub's own events
(an issue labelled, a CI run finished, a review submitted) with codico_cli from npm.

Exit codes: 0 nothing needs you · 1 the run failed · 2 a job needs a person (something to publish, a failure)
`;

/** What the tests give instead of the real thing. */
export interface AutomateInject { runner?: JobRunner; api?: GitHubApi; token?: string; sleep?: (ms: number) => Promise<void> }

export async function automateCommand(args: string[], ctx: CommandContext, inject: AutomateInject = {}): Promise<number> {
    if (args[0] === 'workflow') { return writeWorkflow(args.slice(1), ctx); }
    let rest = [...args];
    function take(name: string, hasValue: true): string | undefined;
    function take(name: string, hasValue: false): boolean;
    function take(name: string, hasValue: boolean): string | boolean | undefined {
        const [value, left] = hasValue ? takeOption(rest, name, true) : takeOption(rest, name, false);
        rest = left;
        return value;
    }
    const label = take('--label', true) ?? 'codico';
    const issues = !take('--no-issues', false);
    const ci = !take('--no-ci', false);
    const prFeedback = !take('--no-pr-feedback', false);
    const replies = !take('--no-replies', false);
    const publish = take('--publish', false);
    const watchText = take('--watch', true);
    const stateText = take('--state-dir', true);
    const apiText = take('--github-api', true);
    // For the jobs' agents
    const model = take('--model', true);
    const auto = take('--auto', false);
    const commands = take('--allow-commands', false);
    const edits = take('--allow-edits', false);
    const maxSteps = take('--max-steps', true);
    const effort = take('--effort', true);
    const timeout = take('--timeout', true);
    const allowWeb = take('--allow-web', false);
    const allowHooks = take('--allow-hooks', false);
    if (rest.length) { throw new Error(`${rest[0].startsWith('-') ? `Unknown option ${rest[0]}` : 'codico automate takes no task: it finds its work on GitHub'}. ${USAGE}`); }
    const watch = watchText === undefined ? undefined : Number(watchText);
    if (watch !== undefined && (!Number.isFinite(watch) || watch < 30)) { throw new Error('--watch takes a number of seconds, 30 or more'); }
    for (const [name, value] of [['--max-steps', maxSteps], ['--timeout', timeout]] as const) {
        if (value !== undefined && !/^\d+$/.test(value)) { throw new Error(`${name} takes a whole number`); }
    }
    if (effort !== undefined && !['low', 'medium', 'high'].includes(effort)) { throw new Error('--effort takes low, medium or high'); }
    let api: GitHubApi = inject.api ?? GITHUB;
    if (apiText) {
        const url = new URL(apiText);
        api = { protocol: url.protocol === 'http:' ? 'http:' : 'https:', host: url.hostname, port: url.port ? Number(url.port) : undefined };
    }

    const root = await repositoryRoot(ctx.cwd);
    if (!root) { throw new Error('codico automate works in a git repository whose "origin" is on github.com'); }
    const stateDir = path.resolve(stateText ?? defaultStateDir(root));
    const permissions: BackgroundPermissions = auto || commands ? 'all' : edits ? 'edits' : 'ask';
    // Nobody is there to approve: what the jobs may do is given here, and the rest is declined.
    const agentArgs = [
        ...(model ? ['--model', model] : []),
        ...(permissions === 'all' ? ['--allow-edits', '--allow-commands', '--yes'] : permissions === 'edits' ? ['--allow-edits', '--yes'] : []),
        ...(maxSteps ? ['--max-steps', maxSteps] : []), ...(effort ? ['--effort', effort] : []), ...(timeout ? ['--timeout', timeout] : []),
        ...(allowWeb ? ['--allow-web'] : []), ...(allowHooks ? ['--allow-hooks'] : []),
        // Only an address given here: otherwise each job reads the one saved with codico config, as any run does.
        ...(ctx.ollamaUrl && ctx.ollamaUrl !== DEFAULT_OLLAMA_URL ? ['--ollama-url', ctx.ollamaUrl] : []),
    ];
    // The engine's words are the editor's; here a job's report is in its log.
    const terminalWords = (text: string): string => text.replace(/^Codico automation: /, '').replace(/ \(in the Agents view\)/g, '').replace(/ in the Agents view/g, ` (its log is in ${path.join(stateDir, 'tasks')})`);
    const write = (event: Record<string, unknown>): void => {
        const shown = typeof event.text === 'string' ? { ...event, text: terminalWords(event.text) } : event;
        if (ctx.json) { ctx.out.write(JSON.stringify(shown) + '\n'); return; }
        if (shown.type === 'job') { ctx.out.write(`  ${String(shown.text)}\n`); }
    };
    const host = new CliAutomationHost({ cwd: root, stateDir, permissions, runner: inject.runner ?? cliRunner(agentArgs), api, token: inject.token, say: text => write({ type: 'job', text }) });
    // On for this repository while this runs, as its options say.
    const data = host.load();
    data.enabled = true;
    data.config = { ...data.config, issueLabel: issues ? label : '', ciFailures: ci, prFeedback, publish: publish ? 'auto' : 'ask', replyToReviews: replies };
    await host.save(data);
    if (!ctx.json) {
        ctx.err.write(ctx.p.gray(`Automations of ${path.basename(root)}: ${[issues ? `issues labelled "${label}"` : '', ci ? 'CI failures on the default branch' : '', prFeedback ? 'feedback on its pull requests' : ''].filter(Boolean).join(', ') || 'nothing to watch'}. State: ${stateDir}`) + '\n');
        if (permissions === 'ask') { ctx.err.write(ctx.p.yellow('Jobs may only read: add --allow-edits, or --allow-commands to let them run tests too.') + '\n'); }
    }
    const engine = new AutomationEngine(host);
    const sleep = inject.sleep ?? ((ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms)));
    const snapshot = (): string => JSON.stringify(host.load().jobs.map(job => [job.id, job.state, job.note, job.resumes]));
    for (;;) {
        const before = snapshot();
        // Work an earlier run left waiting for a person: --publish is that person's yes.
        if (publish) { for (const job of host.load().jobs.filter(j => j.state === 'publishing')) { await engine.publish(job.id); } }
        await engine.tick();
        if (engine.lastProblem) { write({ type: 'end', status: 'failed', message: engine.lastProblem }); if (!ctx.json) { ctx.err.write(`codico: ${engine.lastProblem}\n`); } return 1; }
        await host.idle();
        // Something moved: what it leads to (a finished job to publish, a pull request to follow) is done now.
        if (snapshot() !== before) { continue; }
        if (!watch) { break; }
        await sleep(watch * 1000);
    }
    const jobs = host.load().jobs;
    for (const job of jobs.filter(j => j.state !== 'done' || j.updatedAt > Date.now() - 3_600_000)) { write({ type: 'job', text: jobLine(job) }); }
    // Anything not done or followed (something to publish, a failure, too many resumes) needs a person.
    const waiting = jobs.some(job => job.state !== 'done' && job.state !== 'watching');
    write({ type: 'end', status: waiting ? 'needs-input' : 'done', ...(waiting ? { message: 'a job needs a person (see the lines above)' } : {}) });
    if (!ctx.json && !jobs.length) { ctx.out.write(ctx.p.gray('  Nothing to do: no issue with the label, and no new CI failure.') + '\n'); }
    return waiting ? 2 : 0;
}

/** `codico automate workflow`: the GitHub Actions workflow that runs `codico automate` with this CLI from npm. */
async function writeWorkflow(args: string[], ctx: CommandContext): Promise<number> {
    let rest = [...args];
    const [label = 'codico', afterLabel] = takeOption(rest, '--label', true); rest = afterLabel;
    const [model, afterModel] = takeOption(rest, '--model', true); rest = afterModel;
    const [force, afterForce] = takeOption(rest, '--force', false); rest = afterForce;
    if (rest.length) { throw new Error('codico automate workflow --model <id> [--label <name>] [--force]'); }
    if (!model) { throw new Error('codico automate workflow needs --model <id>: the model the jobs use on GitHub (for example direct:deepseek/deepseek-chat), whose key you add as a secret'); }
    if (model.startsWith('ollama/') || /^(?:claude-code|chatgpt)\//.test(model)) { throw new Error(`${model} cannot run on GitHub's machines: choose a model with an API key`); }
    const root = await repositoryRoot(ctx.cwd);
    if (!root) { throw new Error('codico automate workflow works in a git repository'); }
    const folder = path.join(root, '.github', 'workflows');
    const file = path.join(folder, 'codico.yml');
    if (fs.existsSync(file) && !force) { throw new Error(`${path.relative(ctx.cwd, file)} exists already: --force replaces it`); }
    // The other workflows: a failure of one of them on the default branch becomes a job.
    let others: Array<{ file: string; text: string }> = [];
    try { others = fs.readdirSync(folder).filter(name => /\.ya?ml$/.test(name)).map(name => ({ file: name, text: fs.readFileSync(path.join(folder, name), 'utf8') })); } catch { /* none yet */ }
    const ciWorkflows = workflowNames(others);
    fs.mkdirSync(folder, { recursive: true });
    // This version, so that the jobs on GitHub behave as here; a build without one takes the latest release.
    const version = /^\d+\.\d+\.\d+/.test(cliVersion()) ? cliVersion() : 'latest';
    fs.writeFileSync(file, workflowYaml({ label, ciWorkflows, model, codicoRepo: '', runner: { kind: 'cli', version } }));
    const key = keySecretFor(model);
    ctx.out.write(`${ctx.p.green('✓')} Wrote ${path.relative(ctx.cwd, file) || file}${ciWorkflows.length ? `, following ${ciWorkflows.map(name => `"${name}"`).join(', ')}` : ''}\n`);
    ctx.out.write(ctx.p.gray(`  Commit it, then add the secrets in the repository's settings (Settings > Secrets and variables > Actions):\n` +
        `${key ? `    ${key}: the key of ${model}\n` : ''}    CODICO_GITHUB_TOKEN: a fine-grained token (contents, pull requests and issues: write; actions: read),\n` +
        `      so that your CI runs on Codico's pull requests\n  Issues labelled "${label}" then become draft pull requests.`) + '\n');
    return 0;
}
