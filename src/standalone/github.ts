/**
 * GitHub for the standalone CLI: the token, the repository of a folder, and what the extension's pull request
 * commands do, without VS Code. The wording, and the reading of GitHub's answers, are shared with the extension
 * (pullRequests.ts); this file runs git and talks to GitHub.
 *
 * Everything here is started by the person (/pr, /github, codico pr): the agent has no GitHub tool. What comes
 * from GitHub (descriptions, comments, issues) is other people's words, and reaches the model as quoted outside text.
 */
import { execFile } from 'node:child_process';
import { git } from '../backgroundGit';
import { ApiAnswer, GITHUB, GitHubApi, githubRequest } from '../githubApi';
import {
    formatPrContext, parseGitHubRemote, PrSummary, pullRequestBody, pullRequestTitle, Repo,
    REVIEW_THREADS_QUERY, reviewTaskPrompt, reviewThreadsText, unresolvedThreads,
} from '../pullRequests';
import { wrapUntrusted } from '../untrustedContent';
import { loadCredentials, SERVICE_KEYS } from './commands/auth';

export { GITHUB };
export type { GitHubApi, Repo };

/** A problem the person can act on: said as it is, without a stack. */
export class GitHubError extends Error {}

export const NO_TOKEN = 'Codico needs a GitHub token for this. Save one with: codico auth set github <token> (one that can read and ' +
    'write pull requests), set GH_TOKEN or GITHUB_TOKEN, or sign in to the GitHub CLI (gh auth login).';

/** Where GitHub is, and the token to use: given by tests; otherwise github.com, and the token found by `githubToken`. */
export interface GitHubOptions { api?: GitHubApi; token?: string }

export interface GitHubToken { token: string; /** Where it was found. */ source: 'GH_TOKEN' | 'GITHUB_TOKEN' | 'saved' | 'gh' }

/** The token the GitHub CLI holds, when it is installed and signed in. */
export function ghCliToken(): Promise<string | undefined> {
    return new Promise(resolve => execFile('gh', ['auth', 'token'], { timeout: 5000, windowsHide: true },
        (error, stdout) => resolve(error ? undefined : String(stdout).trim() || undefined)));
}

/**
 * The token for GitHub: GH_TOKEN or GITHUB_TOKEN in the environment (as the GitHub CLI reads them), else the one
 * saved with `codico auth set github`, else the GitHub CLI's. Codico never passes it on to the commands it runs.
 */
export async function githubToken(env: NodeJS.ProcessEnv = process.env, gh: () => Promise<string | undefined> = ghCliToken): Promise<GitHubToken | undefined> {
    if (env.GH_TOKEN?.trim()) { return { token: env.GH_TOKEN.trim(), source: 'GH_TOKEN' }; }
    if (env.GITHUB_TOKEN?.trim()) { return { token: env.GITHUB_TOKEN.trim(), source: 'GITHUB_TOKEN' }; }
    const saved = loadCredentials()[SERVICE_KEYS.github];
    if (saved) { return { token: saved, source: 'saved' }; }
    const signedIn = await gh();
    return signedIn ? { token: signedIn, source: 'gh' } : undefined;
}

async function tokenFor(options: GitHubOptions): Promise<string> {
    const token = options.token ?? (await githubToken())?.token;
    if (!token) { throw new GitHubError(NO_TOKEN); }
    return token;
}

/** GitHub's reason for an answer that is not the one hoped for. */
function apiMessage(answer: ApiAnswer): string {
    const json = answer.json as { message?: unknown; errors?: Array<{ message?: unknown }> } | null;
    const detail = Array.isArray(json?.errors) ? json!.errors.map(error => error?.message).filter(Boolean).join('; ') : '';
    const message = typeof json?.message === 'string' ? json.message : `HTTP ${answer.status}`;
    return answer.status === 401 ? 'the token was refused (expired or revoked?)' : `${message}${detail ? ` (${detail})` : ''}`;
}

/** git's own reason for a failure: the line it marks as fatal or error, else its last line. */
function gitReason(stderr: string): string {
    const lines = stderr.split('\n').map(line => line.trim()).filter(Boolean);
    return (lines.find(line => /^(?:fatal|error):/i.test(line)) ?? lines[lines.length - 1] ?? 'git failed').replace(/^(?:fatal|error):\s*/i, '');
}

/** The GitHub repository of the folder: where its "origin" remote points. */
export async function repositoryOf(cwd: string): Promise<Repo> {
    const remote = await git(cwd, ['remote', 'get-url', 'origin'], 10_000);
    const repo = remote.ok ? parseGitHubRemote(remote.stdout) : undefined;
    // The address itself is not repeated: it can hold a password.
    if (!repo) { throw new GitHubError(remote.ok ? 'The "origin" remote of this repository is not on github.com.' : 'This folder is not a git repository with an "origin" remote on github.com.'); }
    return repo;
}

/** The branch checked out. */
export async function currentBranch(cwd: string): Promise<string> {
    const head = await git(cwd, ['symbolic-ref', '--quiet', '--short', 'HEAD'], 10_000);
    const branch = head.stdout.trim();
    if (!head.ok || !branch) { throw new GitHubError('No branch is checked out here: check out the branch of the pull request first.'); }
    return branch;
}

interface PullAnswer {
    number?: number; title?: string; html_url?: string; state?: string; draft?: boolean;
    user?: { login?: string } | null; body?: string | null; labels?: Array<{ name?: string }>;
}

/** The open pull request of a branch of the repository, if there is one. */
async function openPullRequest(api: GitHubApi, token: string, repo: Repo, branch: string): Promise<PullAnswer | undefined> {
    const answer = await githubRequest(api, 'GET', `/repos/${repo.owner}/${repo.repo}/pulls?head=${encodeURIComponent(`${repo.owner}:${branch}`)}&state=open&per_page=1`, token);
    if (answer.status !== 200) { throw new GitHubError(`GitHub did not answer about the pull requests of ${repo.owner}/${repo.repo}: ${apiMessage(answer)}`); }
    const pull = Array.isArray(answer.json) ? (answer.json as PullAnswer[])[0] : undefined;
    return pull?.number ? pull : undefined;
}

/** What publishing work needs of one repository on GitHub (a team's, across repositories). */
export interface RepositoryGitHub {
    /** owner/repo */
    slug: string;
    defaultBranch(): Promise<string | undefined>;
    /** The open pull request of a branch, if there is one. */
    openPull(branch: string): Promise<{ number: number; url: string } | undefined>;
    createPull(input: { title: string; body: string; head: string; base: string; draft: boolean }): Promise<{ number: number; url: string } | { error: string }>;
    updatePull(number: number, body: string): Promise<boolean>;
}

/** GitHub for a repository: its "origin" as configured, and the token. */
export async function repositoryGitHub(root: string, options: GitHubOptions = {}): Promise<RepositoryGitHub | { error: string }> {
    const remote = await git(root, ['config', '--get', 'remote.origin.url'], 10_000);
    const repo = remote.ok ? parseGitHubRemote(remote.stdout) : undefined;
    if (!repo) { return { error: 'its "origin" remote is not on github.com' }; }
    const api = options.api ?? GITHUB;
    let token: string;
    try { token = await tokenFor(options); } catch (error) { return { error: (error as Error).message }; }
    const base = `/repos/${repo.owner}/${repo.repo}`;
    const request = (method: 'GET' | 'POST' | 'PATCH', path: string, body?: unknown): Promise<ApiAnswer> =>
        githubRequest(api, method, path, token, body).catch((error: Error) => ({ status: 0, json: { message: error.message } }));
    return {
        slug: `${repo.owner}/${repo.repo}`,
        defaultBranch: async () => {
            const answer = await request('GET', base);
            const named = (answer.json as { default_branch?: unknown } | null)?.default_branch;
            return answer.status === 200 && typeof named === 'string' ? named : undefined;
        },
        openPull: async branch => {
            const pull = await openPullRequest(api, token, repo, branch).catch(() => undefined);
            return pull?.number && pull.html_url ? { number: pull.number, url: pull.html_url } : undefined;
        },
        createPull: async input => {
            const answer = await request('POST', `${base}/pulls`, input);
            const made = answer.json as { number?: number; html_url?: string } | null;
            return answer.status === 201 && made?.number && made.html_url ? { number: made.number, url: made.html_url } : { error: apiMessage(answer) };
        },
        updatePull: async (number, body) => (await request('PATCH', `${base}/pulls/${number}`, { body })).status === 200,
    };
}

/** The pull request of the branch checked out: what it is, with `text` to give the model (quoted outside text). */
export interface PullRequestContext { branch: string; summary: PrSummary; text: string }

/**
 * The open pull request of the branch checked out: its description, commits, changed files and latest review
 * comments. Undefined when the branch has none.
 */
export async function pullRequestContext(cwd: string, options: GitHubOptions = {}): Promise<PullRequestContext | undefined> {
    const repo = await repositoryOf(cwd);
    const branch = await currentBranch(cwd);
    const api = options.api ?? GITHUB;
    const token = await tokenFor(options);
    const pull = await openPullRequest(api, token, repo, branch);
    if (!pull?.number) { return undefined; }
    const base = `/repos/${repo.owner}/${repo.repo}/pulls/${pull.number}`;
    // The details are a bonus: one GitHub does not give leaves its part out.
    const list = async <T>(path: string): Promise<T[]> => {
        const answer = await githubRequest(api, 'GET', path, token).catch(() => undefined);
        return answer?.status === 200 && Array.isArray(answer.json) ? answer.json as T[] : [];
    };
    const [files, comments, commits] = await Promise.all([
        list<{ filename?: string }>(`${base}/files?per_page=100`),
        list<{ user?: { login?: string } | null; path?: string; line?: number | null; original_line?: number | null; body?: string }>(`${base}/comments?sort=updated&direction=desc&per_page=5`),
        list<{ commit?: { message?: string } }>(`${base}/commits?per_page=100`),
    ]);
    const summary: PrSummary = {
        number: pull.number,
        title: pull.title ?? '',
        url: pull.html_url ?? '',
        state: pull.draft ? 'draft' : pull.state ?? 'open',
        author: pull.user?.login ?? 'someone',
        body: (pull.body ?? '').trim().slice(0, 1000),
        labels: (pull.labels ?? []).map(label => label?.name ?? '').filter(Boolean),
        files: files.map(file => file.filename ?? '').filter(Boolean),
        reviewComments: comments.map(comment => ({ author: comment.user?.login ?? 'someone', file: comment.path ?? '', line: comment.line ?? comment.original_line ?? 0, body: (comment.body ?? '').slice(0, 300) })),
        // The last ten: the latest work on the branch.
        commits: commits.map(commit => (commit.commit?.message ?? '').split('\n')[0]).filter(Boolean).slice(-10),
    };
    return { branch, summary, text: wrapUntrusted(`pull request #${summary.number} on GitHub`, formatPrContext(summary)) };
}

/** What `/pr create` would publish, shown before anything leaves the machine. */
export interface PullRequestPlan {
    repo: Repo;
    branch: string;
    /** The branch the pull request goes into: the repository's default branch. */
    base: string;
    title: string;
    body: string;
    /** `git diff --stat` of the branch against its base. */
    stat: string;
    /** Commits on the branch that the base does not have. */
    commits: number;
    /** Changes not committed, which are not part of the pull request. */
    uncommitted: number;
}

/** The first of these refs that exists, as git log takes it (origin/main, main). */
async function firstRef(cwd: string, refs: string[]): Promise<string | undefined> {
    for (const ref of refs) {
        if ((await git(cwd, ['rev-parse', '--verify', '--quiet', ref], 10_000)).ok) { return ref.replace(/^refs\/(?:remotes|heads)\//, ''); }
    }
    return undefined;
}

/** The pull request for the branch checked out, into the repository's default branch, as it would be opened. */
export async function planPullRequest(cwd: string, options: GitHubOptions = {}): Promise<PullRequestPlan> {
    const repo = await repositoryOf(cwd);
    const branch = await currentBranch(cwd);
    const api = options.api ?? GITHUB;
    const token = await tokenFor(options);
    // The base: the branch origin/HEAD names, else the one GitHub says the repository uses by default.
    const head = await git(cwd, ['rev-parse', '--abbrev-ref', 'origin/HEAD'], 10_000);
    let base = head.ok ? head.stdout.trim().replace(/^origin\//, '') : '';
    if (!base || base === 'HEAD') {
        const about = await githubRequest(api, 'GET', `/repos/${repo.owner}/${repo.repo}`, token);
        const named = (about.json as { default_branch?: unknown } | null)?.default_branch;
        if (about.status !== 200 || typeof named !== 'string' || !named) { throw new GitHubError(`GitHub did not say which branch ${repo.owner}/${repo.repo} uses by default: ${apiMessage(about)}`); }
        base = named;
    }
    if (base === branch) { throw new GitHubError(`"${branch}" is the branch a pull request would go into. Put the change on a branch of its own first (git switch -c <name>).`); }
    // What the branch adds: compared with origin's copy of the base, else with the local one.
    const baseRef = await firstRef(cwd, [`refs/remotes/origin/${base}`, `refs/heads/${base}`]);
    const subjects = (await git(cwd, ['log', '--format=%s', '--reverse', baseRef ? `${baseRef}..HEAD` : 'HEAD~1..HEAD'], 10_000)).stdout.trim();
    const commits = subjects ? subjects.split('\n').length : 0;
    if (!commits) { throw new GitHubError(`${branch} has no commit that ${base} does not have: commit the change first.`); }
    const stat = (await git(cwd, ['diff', '--stat', baseRef ? `${baseRef}...HEAD` : 'HEAD~1'], 10_000)).stdout.replace(/\s+$/, '');
    const uncommitted = (await git(cwd, ['status', '--porcelain'], 10_000)).stdout.split('\n').filter(line => line.trim()).length;
    return { repo, branch, base, title: pullRequestTitle(subjects), body: pullRequestBody(subjects, stat), stat, commits, uncommitted };
}

export interface PublishedPullRequest { url: string; number?: number; /** One was open already: the push went to it. */ existed: boolean }

/** Pushes the branch to origin, then opens its pull request (a draft when asked): the plan, once the person said yes. */
export async function publishPullRequest(cwd: string, plan: PullRequestPlan, draft: boolean, options: GitHubOptions = {}): Promise<PublishedPullRequest> {
    const api = options.api ?? GITHUB;
    const token = await tokenFor(options);
    const pushed = await git(cwd, ['-c', 'credential.interactive=false', 'push', '--set-upstream', 'origin', plan.branch], 120_000);
    if (!pushed.ok) { throw new GitHubError(`The branch could not be pushed, so no pull request was opened: ${gitReason(pushed.stderr)}`); }
    const created = await githubRequest(api, 'POST', `/repos/${plan.repo.owner}/${plan.repo.repo}/pulls`, token,
        { title: plan.title, head: plan.branch, base: plan.base, body: plan.body, draft });
    const made = created.json as { html_url?: string; number?: number } | null;
    if (created.status === 201 && made?.html_url) { return { url: made.html_url, number: made.number, existed: false }; }
    if (created.status === 422 && /already exists/i.test(apiMessage(created))) {
        const open = await openPullRequest(api, token, plan.repo, plan.branch).catch(() => undefined);
        if (open?.html_url) { return { url: open.html_url, number: open.number, existed: true }; }
    }
    throw new GitHubError(`The branch was pushed, but GitHub did not open the pull request: ${apiMessage(created)}`);
}

/** The open review comments of the branch's pull request, as a request for the agent. */
export interface ReviewCommentsTask {
    pr: { number: number; title: string; url: string };
    /** Open review threads. */
    count: number;
    /** What to do, then the comments as quoted outside text; empty when none is open. */
    task: string;
}

/**
 * The unresolved review threads of the open pull request of the branch checked out, turned into a request: decide
 * for each whether it asks for a change, make it, and say what was done. Undefined when the branch has no open pull
 * request. Nothing is posted back to GitHub.
 */
export async function reviewCommentsTask(cwd: string, options: GitHubOptions = {}): Promise<ReviewCommentsTask | undefined> {
    const repo = await repositoryOf(cwd);
    const branch = await currentBranch(cwd);
    const api = options.api ?? GITHUB;
    const token = await tokenFor(options);
    const pull = await openPullRequest(api, token, repo, branch);
    if (!pull?.number) { return undefined; }
    const answer = await githubRequest(api, 'POST', '/graphql', token, { query: REVIEW_THREADS_QUERY, variables: { owner: repo.owner, repo: repo.repo, number: pull.number } });
    if (answer.status !== 200 || (answer.json as { errors?: unknown } | null)?.errors) { throw new GitHubError(`The review comments of pull request #${pull.number} could not be read: ${apiMessage(answer)}`); }
    const threads = unresolvedThreads(answer.json);
    const pr = { number: pull.number, title: pull.title ?? '', url: pull.html_url ?? '' };
    const task = threads.length ? `${reviewTaskPrompt(pr, threads.length)}\n\n${wrapUntrusted(`review comments on pull request #${pr.number}`, reviewThreadsText(threads))}` : '';
    return { pr, count: threads.length, task };
}

interface IssueItem {
    number?: number; title?: string; html_url?: string; state?: string; body?: string | null;
    user?: { login?: string } | null; labels?: Array<{ name?: string }>; pull_request?: unknown;
}
interface RepositoryItem { full_name?: string; description?: string | null; html_url?: string; stargazers_count?: number; language?: string | null }

const issueLine = (item: IssueItem): string =>
    `  #${item.number} [${item.pull_request ? 'pull request' : 'issue'}, ${item.state ?? 'open'}] ${item.title ?? ''}\n` +
    `  by ${item.user?.login ?? 'someone'}${item.labels?.length ? ` · ${item.labels.map(label => label?.name).filter(Boolean).join(', ')}` : ''} · ${item.html_url ?? ''}` +
    (item.body?.trim() ? `\n  > ${item.body.replace(/\s+/g, ' ').trim().slice(0, 200)}` : '');

const repositoryLine = (item: RepositoryItem): string =>
    `  ${item.full_name ?? ''}${item.language ? ` (${item.language})` : ''} · ${item.stargazers_count ?? 0} stars · ${item.html_url ?? ''}` +
    (item.description?.trim() ? `\n  ${item.description.trim().slice(0, 150)}` : '');

/** What a GitHub search found: `text` to give the model (quoted outside text), how many of each, and a line for each to show. */
export interface GitHubSearch { text: string; issues: number; repositories: number; shown: string[]; /** The repository searched, if the folder has one. */ scope?: string }

/**
 * Issues and pull requests that match the words: in the folder's repository when it has one on GitHub, else on all
 * of GitHub, with the repositories that match when the words look like a repository's name. Without words: what
 * is open in the folder's repository.
 */
export async function searchGitHub(words: string, cwd: string, options: GitHubOptions = {}): Promise<GitHubSearch> {
    const api = options.api ?? GITHUB;
    const token = await tokenFor(options);
    const repo = await repositoryOf(cwd).catch(() => undefined);
    const query = words.trim();
    if (!query && !repo) { throw new GitHubError('Say what to search for. (This folder has no repository on github.com whose open issues could be listed.)'); }
    const scope = repo ? `${repo.owner}/${repo.repo}` : undefined;
    const answer = await githubRequest(api, 'GET', `/search/issues?q=${encodeURIComponent(query ? (scope ? `repo:${scope} ${query}` : query) : `repo:${scope} is:open`)}&per_page=8&sort=updated`, token);
    if (answer.status !== 200) { throw new GitHubError(`GitHub did not answer the search: ${apiMessage(answer)}`); }
    const found = answer.json as { total_count?: number; items?: IssueItem[] } | null;
    const items = Array.isArray(found?.items) ? found!.items : [];
    const where = scope ? ` in ${scope}` : '';
    const parts = [items.length
        ? `[${query ? `Issues and pull requests matching "${query}"` : 'Open issues and pull requests'}${where}: ${found?.total_count ?? items.length} found, the ${items.length} updated last]\n${items.map(issueLine).join('\n\n')}`
        : `[No issue or pull request${query ? ` matches "${query}"` : ' is open'}${where}]`];
    let repositories: RepositoryItem[] = [];
    if (query && (!scope || /^[\w.-]+\/[\w.-]+$/.test(query))) {
        const listed = await githubRequest(api, 'GET', `/search/repositories?q=${encodeURIComponent(query)}&per_page=5`, token).catch(() => undefined);
        repositories = listed?.status === 200 && Array.isArray((listed.json as { items?: unknown } | null)?.items) ? (listed.json as { items: RepositoryItem[] }).items : [];
        if (repositories.length) { parts.push(`[Repositories matching "${query}"]\n${repositories.map(repositoryLine).join('\n\n')}`); }
    }
    const shown = [
        ...items.map(item => `#${item.number} ${item.pull_request ? 'pull request' : 'issue'}${item.state === 'closed' ? ' (closed)' : ''} · ${(item.title ?? '').replace(/\s+/g, ' ').trim()}`),
        ...repositories.map(item => `${item.full_name ?? ''} · ${item.stargazers_count ?? 0} stars`),
    ];
    return { text: wrapUntrusted(`GitHub search${query ? ` for "${query}"` : ''}`, parts.join('\n\n')), issues: items.length, repositories: repositories.length, shown, scope };
}
