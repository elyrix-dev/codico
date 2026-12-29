/**
 * Project hooks for the CLI. The four editor-compatible edit and command hooks and the additional
 * standalone lifecycle events share the same .codico/hooks.json format and approval store.
 *
 * A cloned repository could put any command in that file, so a hook runs only once the user allowed it:
 * asked once per hook and folder in a terminal (remembered in ~/.codico/approved-hooks.json), or all of
 * them with --allow-hooks. Scripts without the flag can only use previously granted hooks.
 */
import * as crypto from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
    Hook, hookCommandLine, hookFingerprint, hookInput, hookLabel, hooksFor, hookSubject, parseHooks, refusalText, reportText, toolOutcome,
} from '../hooks';
import { buildTerminalEnvironment, runTerminalProcess } from '../terminalProcess';
import { canRefuse, type HookInput } from './lifecycle';
import type { ToolCall } from '../toolParser';

export const HOOKS_FILE = path.join('.codico', 'hooks.json');

/** Asks whether a hook may run; resolves to true to allow it (and remember that). */
export type HookApproval = (hook: Hook) => Promise<boolean>;

/** Whether a CLI tool call succeeded, from the CLI workspace's own result wording. */
export function cliOutcome(tool: ToolCall, result: string): { succeeded: boolean; exitCode?: number } {
    if (tool.type === 'write_file') { return { succeeded: /^Wrote /.test(result) }; }
    if (tool.type === 'edit_file') { return { succeeded: /^Edited /.test(result) }; }
    if (tool.type === 'run_terminal') {
        const exit = /^Exit code: (-?\d+)/.exec(result);
        return exit ? { succeeded: true, exitCode: Number(exit[1]) } : { succeeded: false };
    }
    return toolOutcome(tool, result);
}

function approvalsFile(): string {
    return path.join(path.dirname(process.env.CODICO_CONFIG || path.join(os.homedir(), '.codico', 'config.json')), 'approved-hooks.json');
}

function workspaceKey(cwd: string): string {
    let real = cwd;
    try { real = fs.realpathSync(cwd); } catch { /* as given */ }
    return process.platform === 'win32' ? real.toLowerCase() : real;
}

function loadApprovals(): Record<string, string[]> {
    try { return JSON.parse(fs.readFileSync(approvalsFile(), 'utf8')) as Record<string, string[]>; } catch { return {}; }
}

export class CliHooks {
    readonly hooks: Hook[];
    readonly problems: string[];
    private readonly declined = new Set<string>();

    constructor(private readonly cwd: string, private readonly ask: HookApproval | undefined, private readonly allowAll = false) {
        let text = '';
        try { text = fs.readFileSync(path.join(cwd, HOOKS_FILE), 'utf8'); } catch { /* no hooks file */ }
        const parsed = text ? parseHooks(text) : { hooks: [], problems: [] };
        this.hooks = parsed.hooks;
        this.problems = parsed.problems;
    }

    /** Runs the "before" hooks; returns the result that refuses the call, or '' to let it go ahead. */
    async before(tool: ToolCall, signal: AbortSignal): Promise<string> {
        const subject = hookSubject(tool);
        if (!subject) { return ''; }
        for (const hook of hooksFor(this.hooks, subject.before, subject.kind, subject.subject)) {
            if (signal.aborted || !await this.allowed(hook)) { continue; }
            const outcome = await this.run(hook, tool, subject.subject, signal, {});
            if (signal.aborted) { return ''; }
            if (outcome.exitCode !== 0 || outcome.timedOut) { return refusalText(tool, hook, outcome); }
        }
        return '';
    }

    /** Runs the "after" hooks of a call that succeeded; returns what they add to its result. */
    async after(tool: ToolCall, result: string, signal: AbortSignal): Promise<string> {
        const subject = hookSubject(tool);
        const done = cliOutcome(tool, result);
        if (!subject || !done.succeeded) { return ''; }
        let added = '';
        for (const hook of hooksFor(this.hooks, subject.after, subject.kind, subject.subject)) {
            if (signal.aborted || !await this.allowed(hook)) { continue; }
            added += reportText(hook, await this.run(hook, tool, subject.subject, signal,
                { exitCode: done.exitCode, output: tool.type === 'run_terminal' ? result.slice(-8000) : undefined }));
        }
        return added;
    }

    /** Serialize permission cards even when up to four independent read tools run together. */
    private pending = Promise.resolve();
    private async allowed(hook: Hook, ask = true): Promise<boolean> {
        if (this.allowAll) { return true; }
        const result = this.pending.then(() => this.authorize(hook, ask));
        this.pending = result.then(() => {}, () => {});
        return result;
    }

    async lifecycle(input: HookInput, signal: AbortSignal): Promise<string> {
        const { event, subject, sessionId, turnId, tool } = input;
        const reports: string[] = [];
        // Never open a permission card during shutdown or after cancellation.
        if (event === 'sessionStart' && this.ask) {
            for (const hook of this.hooks) {
                if (hook.event === 'sessionEnd' || hook.event === 'stop') { await this.allowed(hook); }
            }
        }
        for (const hook of hooksFor(this.hooks, event, 'command', subject)) {
            if (signal.aborted || !await this.allowed(hook, event !== 'sessionEnd' && event !== 'stop')) { continue; }
            if (signal.aborted) { break; }
            const result = await this.execute(hook, hook.command, signal, {
                json: { ...input, tool: tool?.type, input: tool },
                env: {
                    CODICO_HOOK_EVENT: event, CODICO_HOOK_TOOL: tool?.type ?? '',
                    CODICO_HOOK_SESSION_ID: sessionId, CODICO_HOOK_TURN_ID: turnId ?? '',
                    CODICO_HOOK_STATUS: input.status ?? '', CODICO_HOOK_MODEL: input.model,
                },
            });
            if (canRefuse(event)) {
                if (result.timedOut || result.exitCode !== 0) { return reportText(hook, result); }
            } else {
                const report = reportText(hook, result);
                if (report) { reports.push(report); }
            }
        }
        return reports.join('\n');
    }

    private async authorize(hook: Hook, ask: boolean): Promise<boolean> {
        const fingerprint = hookFingerprint(hook);
        const key = workspaceKey(this.cwd);
        const approvals = loadApprovals();
        if (approvals[key]?.includes(fingerprint)) { return true; }
        if (this.declined.has(fingerprint) || !this.ask || !ask) { return false; }
        if (!await this.ask(hook)) { this.declined.add(fingerprint); return false; }
        approvals[key] = [...(approvals[key] ?? []), fingerprint];
        try {
            fs.mkdirSync(path.dirname(approvalsFile()), { recursive: true, mode: 0o700 });
            fs.writeFileSync(approvalsFile(), JSON.stringify(approvals, null, 2) + '\n', { mode: 0o600 });
        } catch { /* allowed for this session only */ }
        return true;
    }

    private async run(hook: Hook, tool: ToolCall, subject: string, signal: AbortSignal, extra: { exitCode?: number; output?: string }):
        Promise<{ exitCode: number; timedOut: boolean; output: string }> {
        return this.execute(hook, hookCommandLine(hook, subject), signal, hookInput(hook, tool, extra));
    }

    private async execute(hook: Hook, command: string, signal: AbortSignal, input: ReturnType<typeof hookInput>):
        Promise<{ exitCode: number; timedOut: boolean; output: string }> {
        // The full tool call (file content included) is too large for the environment: it goes in a file.
        const inputFile = path.join(os.tmpdir(), `codico-hook-${crypto.randomBytes(8).toString('hex')}.json`);
        try {
            fs.writeFileSync(inputFile, JSON.stringify(input.json), { mode: 0o600, flag: 'wx' });
            const result = await runTerminalProcess({
                command, cwd: this.cwd, timeoutMs: hook.timeoutSeconds * 1000, signal,
                env: { ...buildTerminalEnvironment(), ...input.env, CODICO_HOOK_INPUT: inputFile },
            });
            return { exitCode: result.error ? 127 : result.exitCode, timedOut: result.timedOut, output: result.error ? `${hookLabel(hook)}: ${result.error}` : result.output };
        } catch (error) {
            return { exitCode: 127, timedOut: false, output: `The hook could not be started: ${error instanceof Error ? error.message : String(error)}` };
        } finally {
            fs.rm(inputFile, { force: true }, () => { /* a leftover temp file is harmless */ });
        }
    }
}
