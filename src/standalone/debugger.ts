/**
 * The `debug` tool in the terminal: the agent starts the program or the tests under the debugger, sets breakpoints,
 * steps, reads the runtime state where it stops and evaluates expressions, as the extension's DebugController does
 * through VS Code. Its actions, its wording and its reports are the extension's (debugTools.ts); the sessions are the
 * CLI's own (debugSessions.ts): Node.js through its inspector, Python through debugpy.
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { DEFAULT_DEBUG_WAIT_SECONDS, DebugTool, endText, MAX_DEBUG_WAIT_SECONDS, readOnlyExpression, stopText } from '../debugTools';
import { Breakpoints, Confine, DebugRun, ExceptionMode, Launch, NodeRun, PythonRun, shellQuote } from './debugSessions';

/** What one call needs from the turn: asking to run code, the sandbox, the workspace's paths, and the Stop key. */
export interface DebugCall {
    signal: AbortSignal;
    /** Asked like a command: starting a program and evaluating an expression run code. `attended`: a person said yes. */
    askToRun(what: string, command: string): Promise<{ approved: boolean; attended: boolean }>;
    /** The sandbox for what nobody approved, where there is one; or why it cannot run. */
    confine?(attended: boolean): Promise<Confine & { refusal?: string }>;
    /** A path of the workspace, checked as the file tools check theirs. */
    resolve(file: string): string;
}

/** launch.json is JSON with comments and trailing commas. */
export function parseJsonc(text: string): unknown {
    let out = '';
    for (let i = 0; i < text.length; i++) {
        const c = text[i];
        if (c === '"') {
            const start = i;
            for (i++; i < text.length && text[i] !== '"'; i++) { if (text[i] === '\\') { i++; } }
            out += text.slice(start, i + 1);
        } else if (c === '/' && text[i + 1] === '/') {
            while (i < text.length && text[i] !== '\n') { i++; }
            out += '\n';
        } else if (c === '/' && text[i + 1] === '*') {
            i += 2;
            while (i < text.length && !(text[i] === '*' && text[i + 1] === '/')) { i++; }
            i++;
        } else { out += c; }
    }
    return JSON.parse(out.replace(/,(\s*[}\]])/g, '$1'));
}

type Config = Record<string, unknown>;

/** The launch.json configurations of the folder. */
function launchConfigurations(cwd: string): Config[] {
    const file = path.join(cwd, '.vscode', 'launch.json');
    if (!fs.existsSync(file)) { return []; }
    const parsed = parseJsonc(fs.readFileSync(file, 'utf8')) as { configurations?: unknown };
    return Array.isArray(parsed?.configurations) ? parsed.configurations.filter((c): c is Config => !!c && typeof c === 'object') : [];
}

/** The editor's variables that mean something here; any other is one only the editor can fill in. */
function substitute(value: string, cwd: string): string {
    return value.replace(/\$\{([^}]+)\}/g, (match, name: string) => {
        if (name === 'workspaceFolder' || name === 'workspaceRoot' || name === 'cwd') { return cwd; }
        if (name === 'workspaceFolderBasename') { return path.basename(cwd); }
        if (name.startsWith('env:')) { return process.env[name.slice(4)] ?? ''; }
        if (name === 'pathSeparator' || name === '/') { return path.sep; }
        throw new Error(`it uses ${match}, which only the editor can fill in`);
    });
}

const strings = (value: unknown): string[] => Array.isArray(value) ? value.filter((v): v is string => typeof v === 'string') : typeof value === 'string' ? value.split(/\s+/).filter(Boolean) : [];

/** A launch.json configuration as a run of the terminal's debugger. */
export function launchFromConfiguration(config: Config, cwd: string): Launch | string {
    const sub = (value: unknown): string | undefined => typeof value === 'string' ? substitute(value, cwd) : undefined;
    const type = String(config.type ?? '');
    const name = String(config.name ?? type);
    if (config.request === 'attach') { return `"${name}" attaches to a running program, which the terminal's debugger does not do: start the program instead (program or command)`; }
    const where = sub(config.cwd) ?? cwd;
    const env: Record<string, string> = {};
    for (const [key, value] of Object.entries((config.env ?? {}) as Record<string, unknown>)) { if (typeof value === 'string') { env[key] = substitute(value, cwd); } }
    const args = strings(config.args).map(arg => substitute(arg, cwd));
    if (type === 'node-terminal') {
        const command = sub(config.command);
        return command ? { kind: 'node', what: command, command, cwd: where, env } : `"${name}" has no command`;
    }
    if (type === 'node' || type === 'pwa-node') {
        const runtime = sub(config.runtimeExecutable) ?? 'node';
        const runtimeArgs = strings(config.runtimeArgs).map(arg => substitute(arg, cwd));
        const program = sub(config.program);
        if (!program && runtime === 'node') { return `"${name}" has no program`; }
        const command = [runtime, ...runtimeArgs, ...(program ? [program] : []), ...args].map(shellQuote).join(' ');
        const shown = [runtime, ...runtimeArgs, ...(program ? [path.relative(cwd, program) || program] : []), ...args].join(' ');
        return { kind: 'node', what: shown, command, cwd: where, env };
    }
    if (type === 'python' || type === 'debugpy') {
        const program = sub(config.program);
        const module = sub(config.module);
        if (!program && !module) { return `"${name}" has no program or module`; }
        return { kind: 'python', what: module ? `python -m ${module} ${args.join(' ')}`.trim() : `python ${path.relative(cwd, program!) || program} ${args.join(' ')}`.trim(),
            python: { program, module, args, justMyCode: config.justMyCode !== false }, cwd: where, env };
    }
    return `"${name}" is a ${type || 'typeless'} configuration: the terminal's debugger runs node, node-terminal and python ones`;
}

/** The debugging sessions of the agent: one run at a time, and the breakpoints, which outlive runs. */
export class CliDebugger {
    private readonly _breakpoints: Breakpoints = new Map();
    private _run?: DebugRun;
    /** What a rerun starts again. */
    private _last?: { launch: Launch; exceptions: ExceptionMode };

    constructor(private readonly _cwd: string) {}

    /** Whether a run is going on (to say so in /status, and to stop it when Codico ends). */
    get running(): boolean { return !!this._run && !this._run.ended; }

    async run(tool: DebugTool, call: DebugCall): Promise<string> {
        const tag = `[debug ${tool.action}]`;
        try {
            const run = this._run;
            switch (tool.action) {
                case 'breakpoint': return `${tag} ${await this._breakpoint(tool, call)}`;
                case 'start': case 'rerun': return `${tag} ${await this._start(tool, call)}`;
                case 'inspect':
                    return `${tag} ${run?.stopped ? stopText(await run.report()) : run && !run.ended ? 'The program is running, not stopped. Use "pause".' : endText(run?.exitCode, run?.output ?? [])}`;
                case 'stop':
                    if (!run || run.ended) { return `${tag} No debugging session of Codico is running.`; }
                    await run.end();
                    return `${tag} Stopped.`;
                case 'continue': case 'step': case 'pause': {
                    if (!run || run.ended) { return `${tag} ERROR: no debugging session is running. Start one first.`; }
                    if (tool.action === 'pause') {
                        if (run.stopped) { return `${tag} It is stopped already.\n${stopText(await run.report())}`; }
                        await run.pause();
                    } else {
                        if (!run.stopped) { return `${tag} ERROR: the program is running, not stopped. Use "pause", or wait for a breakpoint.`; }
                        await run.resume(tool.action === 'continue' ? 'continue' : tool.step ?? 'over');
                    }
                    return `${tag} ${await this._settle(tool.timeoutSeconds, call.signal)}`;
                }
                case 'evaluate': {
                    if (!run?.stopped) { return `${tag} ERROR: evaluate works where the program is stopped; it is not stopped now.`; }
                    const expression = tool.expression!;
                    // A plain read runs as it is; where Node can tell, it also refuses whatever would change state, which is then asked for.
                    const plain = readOnlyExpression(expression);
                    let result = plain ? await run.evaluate(expression, true) : undefined;
                    if (!result || 'sideEffect' in result) {
                        const answer = await call.askToRun(`Evaluate in the program being debugged: ${expression}`, expression);
                        if (!answer.approved) { return `${tag} Not evaluated: the user declined (${plain ? 'it could change the program\'s state' : 'it is not a plain read'}).`; }
                        result = await run.evaluate(expression, false);
                    }
                    return 'sideEffect' in result ? `${tag} ERROR: not evaluated.` : `${tag} ${expression} = ${result.value}${result.type ? ` (${result.type})` : ''}`;
                }
            }
        } catch (error) {
            return `${tag} ERROR: ${error instanceof Error ? error.message : String(error)}`;
        }
    }

    /** Ends Codico's run, when Codico ends. */
    async stop(): Promise<void> { if (this._run && !this._run.ended) { await this._run.end(); } }

    /** Waits until the program stops or ends, the time runs out, or the user stops the task. */
    private async _settle(seconds: number | undefined, signal: AbortSignal): Promise<string> {
        const run = this._run;
        const limit = Math.min(seconds ?? DEFAULT_DEBUG_WAIT_SECONDS, MAX_DEBUG_WAIT_SECONDS) * 1000;
        const started = Date.now();
        while (run && !run.stopped && !run.ended && !signal.aborted && Date.now() - started < limit) { await run.changed(500); }
        if (run?.stopped) { return stopText(await run.report()); }
        if (!run || run.ended) { return endText(run?.exitCode, run?.output ?? []); }
        if (signal.aborted) { return 'Stopped waiting (the user stopped the task); the program goes on running.'; }
        return `Still running after ${Math.round(limit / 1000)} s without stopping. Use "pause" to see where it is, or "stop".${run.output.length ? `\nRecent output:\n${run.output.slice(-10).map(line => `  ${line}`).join('\n')}` : ''}`;
    }

    /** What a start runs: a configuration of launch.json, a command whose Node processes are all debugged, or a program. */
    private _launch(tool: DebugTool, call: DebugCall): Launch | string {
        if (tool.config) {
            let configs: Config[];
            try { configs = launchConfigurations(this._cwd); } catch (error) { return `.vscode/launch.json could not be read: ${(error as Error).message}`; }
            const found = configs.find(c => c.name === tool.config);
            if (!found) { return `no launch configuration "${tool.config}"${configs.length ? `; launch.json has: ${configs.map(c => String(c.name)).join(', ')}` : ' (there is no .vscode/launch.json, or it has none)'}`; }
            try { return launchFromConfiguration(found, this._cwd); } catch (error) { return `"${tool.config}" cannot run here: ${(error as Error).message}`; }
        }
        if (tool.command) { return { kind: 'node', what: tool.command, command: tool.command, cwd: this._cwd, env: {} }; }
        const program = call.resolve(tool.program!);
        const shown = [path.relative(this._cwd, program).split(path.sep).join('/'), ...(tool.args ?? [])].join(' ');
        if (/\.py$/i.test(program)) { return { kind: 'python', what: `python ${shown}`, python: { program, args: tool.args ?? [], justMyCode: true }, cwd: this._cwd, env: {} }; }
        if (/\.(?:[cm]?js|[cm]?ts)$/i.test(program)) { return { kind: 'node', what: `node ${shown}`, command: ['node', program, ...(tool.args ?? [])].map(shellQuote).join(' '), cwd: this._cwd, env: {} }; }
        return `no debugger is chosen for ${path.basename(program)}: give a launch.json configuration (config), or a command`;
    }

    private async _start(tool: DebugTool, call: DebugCall): Promise<string> {
        let launch: Launch;
        let exceptions: ExceptionMode;
        if (tool.action === 'rerun') {
            if (!this._last) { return 'ERROR: nothing to run again: start a session first.'; }
            ({ launch, exceptions } = this._last);
        } else {
            const made = this._launch(tool, call);
            if (typeof made === 'string') { return `ERROR: ${made}.`; }
            launch = made;
            exceptions = tool.exceptions ?? 'all';
        }
        const answer = await call.askToRun(`Run under the debugger: ${launch.what}`, launch.command ?? launch.what);
        if (!answer.approved) { return 'Not started: the user declined.'; }
        const confined = await call.confine?.(answer.attended);
        if (confined?.refusal) { return confined.refusal; }
        if (this._run && !this._run.ended) { await this._run.end(); }
        const run = launch.kind === 'python' ? new PythonRun(launch, this._breakpoints, exceptions, this._cwd) : new NodeRun(launch, this._breakpoints, exceptions, this._cwd);
        this._run = run;
        this._last = { launch, exceptions };
        await run.start(confined);
        return `Started ${launch.what} under the debugger (exceptions: ${exceptions}).\n${await this._settle(tool.timeoutSeconds, call.signal)}`;
    }

    private async _breakpoint(tool: DebugTool, call: DebugCall): Promise<string> {
        const file = call.resolve(tool.file!);
        const line = tool.line!;
        const here = this._breakpoints.get(file) ?? [];
        const others = here.filter(b => b.line !== line);
        if (tool.remove) {
            if (others.length === here.length) { return `No breakpoint at ${tool.file}:${line}.`; }
            this._breakpoints.set(file, others);
        } else {
            this._breakpoints.set(file, [...others, { line, ...(tool.condition ? { condition: tool.condition } : {}), ...(tool.logMessage ? { logMessage: tool.logMessage } : {}) }]);
        }
        if (this._run && !this._run.ended) { await this._run.breakpointsChanged(file); }
        if (tool.remove) { return `Removed the breakpoint at ${tool.file}:${line}.`; }
        const text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split('\n')[line - 1] : undefined;
        return `${tool.logMessage ? 'Logpoint' : 'Breakpoint'} at ${tool.file}:${line}${tool.condition ? ` when ${tool.condition}` : ''}${text !== undefined ? `: ${text.trim().slice(0, 160)}` : ''}.`;
    }
}
