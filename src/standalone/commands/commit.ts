/**
 * Commits with a message the model writes for the change, as the extension's "Generate Commit Message" and its
 * auto-commit do. Only what is meant is committed: the staged changes, or the files given (never `git add -A`).
 *   codico commit [--yes] [--print] [--model <id>]   the staged changes, with a message written for them
 * In the chat: /commit [message], and autoCommit (codico config set autoCommit true), which commits the files each
 * request changed when it ends. Git's hooks run as for any commit.
 */
import { execFile } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { nativeFolder } from '../../backgroundGit';
import { CommandContext, takeOption } from './context';
import type { Confirm } from './pr';

export const COMMIT_SYSTEM = 'You write git commit messages. Given a change, write its message: a first line of at most 72 characters in the '
    + 'conventional form type(scope): summary (feat, fix, refactor, test, docs, chore and so on), then, only when the change needs explaining, '
    + 'a blank line and a few short lines saying why. Output the message only: no quotes, no code fences, no commentary.';

/** The change a message is written from is cut here: the model needs its gist, not every line. */
const MAX_DIFF_CHARS = 24_000;
/** A new file's text shown in a change, at most. */
const MAX_NEW_FILE_CHARS = 4_000;

export const commitPrompt = (diff: string): string =>
    `Write the commit message for this change.\n\n${diff.length > MAX_DIFF_CHARS ? `${diff.slice(0, MAX_DIFF_CHARS)}\n[… the rest of the change is left out]` : diff}`;

/** The model's answer as a commit message: fences, quotes and a "Commit message:" preamble removed; undefined when nothing is left. */
export function cleanCommitMessage(raw: string): string | undefined {
    let text = raw.trim().replace(/^```[^\n]*\n?/, '').replace(/\n?```\s*$/, '').trim();
    text = text.replace(/^(?:\*\*)?(?:suggested )?(?:commit )?message(?:\*\*)?\s*:\s*/i, '').trim();
    text = text.replace(/^["'`]+/, '').replace(/["'`]+$/, '').trim();
    const [first = '', ...more] = text.split(/\r?\n/);
    const subject = first.trim();
    if (!subject) { return undefined; }
    const body = more.join('\n').trim();
    return (subject.length > 100 ? `${subject.slice(0, 99)}…` : subject) + (body ? `\n\n${body}` : '');
}

/** A short message from the request itself, when the model gives none (as the extension does). */
export const fallbackMessage = (request: string): string => {
    const label = request.replace(/\s+/g, ' ').trim();
    return `chore: ${label.length > 60 ? `${label.slice(0, 59)}…` : label || 'changes by Codico'}`;
};

type Ran = { code: number; stdout: string; stderr: string };

function git(cwd: string, args: string[], input?: string): Promise<Ran> {
    return new Promise(resolve => {
        const child = execFile('git', args, { cwd, encoding: 'utf8', maxBuffer: 32 * 1024 * 1024, windowsHide: true },
            (error, stdout, stderr) => resolve({ code: error ? (typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : 1) : 0, stdout, stderr }));
        if (input !== undefined) { child.stdin?.end(input); }
    });
}

const tail = (ran: Ran): string => (ran.stderr || ran.stdout).trim().split('\n').slice(-6).join('\n');

/** Whether the folder is in a git repository. */
export async function inRepository(cwd: string): Promise<boolean> {
    return (await git(cwd, ['rev-parse', '--is-inside-work-tree'])).stdout.trim() === 'true';
}

/** The staged changes as a diff ('' when nothing is staged). */
export async function stagedDiff(cwd: string): Promise<string> {
    const ran = await git(cwd, ['diff', '--cached', '--no-color', '--no-ext-diff']);
    if (ran.code !== 0) { throw new Error(tail(ran) || 'git diff failed'); }
    return ran.stdout;
}

/**
 * Of these files (relative to `cwd`), those with changes that are not committed, git's ignored ones left out: only
 * they can go in a commit of the files given.
 */
export async function uncommittedOf(cwd: string, files: string[]): Promise<string[]> {
    if (!files.length) { return []; }
    const status = await git(cwd, ['status', '--porcelain=v1', '-z', '--untracked-files=all', '--', ...files]);
    if (status.code !== 0) { return []; }
    // Both as the file system names them: git says C:\Users\runneradmin where the folder may be C:\Users\RUNNER~1
    const root = nativeFolder((await git(cwd, ['rev-parse', '--show-toplevel'])).stdout.trim());
    const here = nativeFolder(cwd);
    const changed = new Set<string>();
    const entries = status.stdout.split('\0');
    for (let i = 0; i < entries.length; i++) {
        const entry = entries[i];
        if (entry.length < 4) { continue; }
        const code = entry.slice(0, 2);
        // Paths are the repository's: back to the folder's
        changed.add(path.relative(here, path.join(root, entry.slice(3))).split(path.sep).join('/'));
        if (code[0] === 'R' || code[0] === 'C') { i++; }
    }
    return files.filter(file => changed.has(file.split(path.sep).join('/')));
}

/** The uncommitted change of these files as a diff: what is tracked from git, a new file from its text. */
export async function filesDiff(cwd: string, files: string[]): Promise<string> {
    if (!files.length) { return ''; }
    const tracked = await git(cwd, ['ls-files', '-z', '--', ...files]);
    const known = new Set(tracked.stdout.split('\0').filter(Boolean).map(file => file.split(path.sep).join('/')));
    const parts: string[] = [];
    const old = files.filter(file => known.has(file));
    if (old.length) { parts.push((await git(cwd, ['diff', 'HEAD', '--no-color', '--no-ext-diff', '--', ...old])).stdout); }
    for (const file of files.filter(file => !known.has(file))) {
        let text: string;
        try { text = fs.readFileSync(path.join(cwd, file), 'utf8'); } catch { continue; }
        const lines = (text.length > MAX_NEW_FILE_CHARS ? `${text.slice(0, MAX_NEW_FILE_CHARS)}\n[…]` : text).split('\n').map(line => `+${line}`).join('\n');
        parts.push(`diff --git a/${file} b/${file}\nnew file\n--- /dev/null\n+++ b/${file}\n${lines}\n`);
    }
    return parts.join('\n');
}

async function headHash(cwd: string): Promise<string> {
    return (await git(cwd, ['rev-parse', '--short', 'HEAD'])).stdout.trim();
}

/** Commits what is staged, with this message. */
export async function commitStaged(cwd: string, message: string): Promise<{ hash: string } | { error: string }> {
    const ran = await git(cwd, ['commit', '-F', '-'], message + '\n');
    return ran.code === 0 ? { hash: await headHash(cwd) } : { error: tail(ran) || `git commit failed (${ran.code})` };
}

/** Commits these files only (other staged changes stay staged), with this message. */
export async function commitFiles(cwd: string, files: string[], message: string): Promise<{ hash: string } | { error: string }> {
    if (!files.length) { return { error: 'there is nothing to commit' }; }
    const added = await git(cwd, ['add', '--', ...files]);
    if (added.code !== 0) { return { error: tail(added) || 'git add failed' }; }
    const ran = await git(cwd, ['commit', '--only', '-F', '-', '--', ...files], message + '\n');
    return ran.code === 0 ? { hash: await headHash(cwd) } : { error: tail(ran) || `git commit failed (${ran.code})` };
}

/** "abc1234: feat(parser): read empty input" */
export const committedText = (hash: string, message: string): string => `${hash}: ${message.split('\n')[0]}`;

const USAGE = 'codico commit [--yes] [--print] [--model <id>]: a message for the staged changes, then the commit';

/**
 * `codico commit`: a message for what is staged, written by the model, then the commit (asked first; --yes does not
 * ask). --print prints the message only, for a hook or git commit -m "$(codico commit --print)".
 */
export async function commitCommand(args: string[], ctx: CommandContext, write: (prompt: string, system: string) => Promise<string>, confirm?: Confirm): Promise<number> {
    const { p, out, err } = ctx;
    const [yes, a1] = takeOption(args, '--yes', false);
    const [print, rest] = takeOption(a1, '--print', false);
    if (rest.length) { throw new Error(USAGE); }
    if (!await inRepository(ctx.cwd)) { throw new Error('this folder is not in a git repository'); }
    const diff = await stagedDiff(ctx.cwd);
    if (!diff.trim()) { throw new Error('nothing is staged: git add what goes in the commit, then codico commit writes its message'); }
    const message = cleanCommitMessage(await write(commitPrompt(diff), COMMIT_SYSTEM));
    if (!message) { throw new Error('the model gave no message'); }
    if (print) { out.write(message + '\n'); return 0; }
    const info = ctx.json ? err : out;
    info.write(`${p.gray('The commit message:')}\n${message.split('\n').map(line => `  ${line}`).join('\n')}\n`);
    if (!yes) {
        if (!ctx.interactive || !confirm) { throw new Error('add --yes to commit without asking, or --print for the message alone'); }
        const go = await confirm('Commit the staged changes with this message?', [
            { value: 'commit', label: 'Commit', hint: 'git\'s hooks run as for any commit' },
            { value: 'no', label: 'Cancel', hint: 'nothing is committed' },
        ]);
        if (go !== 'commit') { info.write(p.gray('Nothing was committed.') + '\n'); return 0; }
    }
    const done = await commitStaged(ctx.cwd, message);
    if ('error' in done) { err.write(`codico: the commit failed: ${done.error}\n`); return 1; }
    if (ctx.json) { out.write(JSON.stringify({ hash: done.hash, message }) + '\n'); return 0; }
    out.write(`${p.green('✓')} Committed ${committedText(done.hash, message)}\n`);
    return 0;
}
