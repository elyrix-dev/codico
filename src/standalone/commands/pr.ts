/**
 * `codico pr`: the pull request of the branch checked out, on GitHub.
 *   codico pr                            its description, commits, changed files and latest review comments (--json)
 *   codico pr create [--draft] [--yes]   push the branch and open a pull request into the default branch (asks first)
 *   codico pr comments                   its open review comments as a request, for: codico pr comments | codico agent
 * The token: codico auth set github <token>, GH_TOKEN or GITHUB_TOKEN, or the GitHub CLI's when it is signed in.
 */
import { formatPrContext } from '../../pullRequests';
import { GitHubOptions, planPullRequest, publishPullRequest, pullRequestContext, reviewCommentsTask, currentBranch } from '../github';
import { CommandContext, takeOption } from './context';

/** Asks the person to choose, in the terminal: undefined when they cancel or nobody is there. */
export type Confirm = (title: string, choices: { value: string; label: string; hint?: string }[]) => Promise<string | undefined>;

const USAGE = 'codico pr [show|create|comments]: show takes --json; create takes --draft and --yes';

export async function prCommand(args: string[], ctx: CommandContext, confirm?: Confirm, options: GitHubOptions = {}): Promise<number> {
    const { p, out, err } = ctx;
    const [draftFlag, afterDraft] = takeOption(args, '--draft', false);
    const [yes, rest] = takeOption(afterDraft, '--yes', false);
    const [action = 'show', ...extra] = rest;
    if (extra.length) { throw new Error(USAGE); }
    if (action === 'show') {
        const found = await pullRequestContext(ctx.cwd, options);
        if (!found) {
            if (ctx.json) { out.write('null\n'); }
            err.write(p.gray(`No open pull request for ${await currentBranch(ctx.cwd)}. Open one with: codico pr create`) + '\n');
            return 1;
        }
        out.write(ctx.json ? JSON.stringify(found.summary, null, 2) + '\n' : formatPrContext(found.summary) + '\n');
        return 0;
    }
    if (action === 'create') {
        const plan = await planPullRequest(ctx.cwd, options);
        out.write(`${p.bold(`Pull request on ${plan.repo.owner}/${plan.repo.repo}`)}: ${plan.branch} → ${plan.base}\n`);
        out.write(`  ${plan.title}\n`);
        out.write(p.gray(`  ${plan.commits} commit${plan.commits === 1 ? '' : 's'}\n${plan.stat.split('\n').map(line => '  ' + line.trim()).join('\n')}`) + '\n');
        if (plan.uncommitted) { out.write(p.yellow(`  ${plan.uncommitted} uncommitted change${plan.uncommitted === 1 ? ' is' : 's are'} not part of it: only what is committed is published.`) + '\n'); }
        let draft = draftFlag;
        if (!yes) {
            // Publishing: the code leaves the machine and people are notified. Never without a yes.
            if (!ctx.interactive || !confirm) { throw new Error('codico pr create publishes the branch: add --yes to do it without asking (and --draft for a draft)'); }
            const choice = await confirm(`Push ${plan.branch} to origin and open the pull request?`, [
                { value: 'draft', label: 'Open it as a draft', hint: 'not yet a request for review' },
                { value: 'ready', label: 'Open the pull request', hint: 'reviewers are notified' },
                { value: 'no', label: 'Cancel', hint: 'nothing is pushed' },
            ]);
            if (choice !== 'draft' && choice !== 'ready') { out.write(p.gray('Nothing was published.') + '\n'); return 0; }
            draft = choice === 'draft';
        }
        const published = await publishPullRequest(ctx.cwd, plan, draft, options);
        out.write(published.existed
            ? `${p.green('✓')} A pull request for ${plan.branch} was already open: the push went to it. ${published.url}\n`
            : `${p.green('✓')} Opened ${draft ? 'a draft pull request' : 'the pull request'}: ${published.url}\n`);
        return 0;
    }
    if (action === 'comments') {
        const found = await reviewCommentsTask(ctx.cwd, options);
        // Only the request goes to standard output, so that it can be piped into codico.
        if (!found) { err.write(p.gray(`No open pull request for ${await currentBranch(ctx.cwd)}.`) + '\n'); return 1; }
        if (!found.count) { err.write(p.gray(`Pull request #${found.pr.number} has no open review comments.`) + '\n'); return 0; }
        err.write(p.gray(`Pull request #${found.pr.number}: ${found.count} open review comment${found.count === 1 ? '' : 's'}. To work through them: codico pr comments | codico agent --allow-edits --yes`) + '\n');
        out.write(found.task + '\n');
        return 0;
    }
    throw new Error(`Unknown pr action "${action}". ${USAGE}`);
}
