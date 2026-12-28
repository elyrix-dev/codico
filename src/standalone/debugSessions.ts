/**
 * The debugging runs the CLI drives itself, without an editor: Node.js through its own inspector (the Chrome DevTools
 * Protocol), Python through debugpy (the Debug Adapter Protocol). What each reports is read into the extension's
 * StopReport, so the agent reads the same text in the terminal as in VS Code.
 *
 * Node: every Node process of a run (the program, or each one a command such as `npm test` starts) preloads a small
 * file that opens its inspector on a free port, writes the address in the run's folder and waits there; the run
 * attaches to each, sets the breakpoints and the exception setting, and lets it go on. Nothing is downloaded, and it
 * does not depend on what the processes print.
 */
import * as cp from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { Frame, StopReport, Variable } from '../debugTools';
import { buildTerminalEnvironment, killProcessGroup, killWindowsTree } from '../terminalProcess';
import { WebSocketClient } from './websocket';

export interface Breakpoint { line: number; condition?: string; logMessage?: string }
/** Breakpoints by absolute file path: set before a run, or while it runs. */
export type Breakpoints = Map<string, Breakpoint[]>;
export type ExceptionMode = 'all' | 'uncaught' | 'none';

/** What a run starts. */
export interface Launch {
    kind: 'node' | 'python';
    /** What it is called when the person is asked, and in reports: `node src/app.js`, `npm test`. */
    what: string;
    /** Node: the command line run through the shell. */
    command?: string;
    /** Python: the program (or module) and its arguments. */
    python?: { program?: string; module?: string; args: string[]; justMyCode: boolean };
    cwd: string;
    env: Record<string, string>;
}

/** The sandbox, for a run nobody approved, where there is one. */
export interface Confine { wrap?: (shell: string, command: string) => { file: string; args: string[] } }

/** A program under the debugger: where it stopped, how it ended, and what moves it. */
export interface DebugRun {
    readonly ended: boolean;
    readonly exitCode: number | undefined;
    readonly output: string[];
    readonly stopped: boolean;
    start(confine?: Confine): Promise<void>;
    /** Resolves when it stops or ends, or after the time given, whatever comes first. */
    changed(timeoutMs: number): Promise<void>;
    report(): Promise<StopReport>;
    resume(how: 'continue' | 'over' | 'into' | 'out'): Promise<void>;
    pause(): Promise<void>;
    /** `sideEffectFree`: answer `sideEffect` instead of running what would change state, where the runtime can tell. */
    evaluate(expression: string, sideEffectFree: boolean): Promise<{ value: string; type?: string } | { sideEffect: true }>;
    breakpointsChanged(file: string): Promise<void>;
    end(): Promise<void>;
}

const OUTPUT_LINES = 60;

/** The program's output, a line at a time, the last lines kept. */
class Output {
    readonly lines: string[] = [];
    private _partial = '';
    constructor(private readonly _skip?: RegExp) {}
    add(text: string): void {
        const parts = (this._partial + text.replace(/\r\n/g, '\n')).split('\n');
        this._partial = parts.pop() ?? '';
        for (const line of parts) { this._line(line); }
    }
    flush(): void { if (this._partial) { this._line(this._partial); this._partial = ''; } }
    note(text: string): void { this._line(`[codico] ${text}`); }
    private _line(line: string): void {
        if (this._skip?.test(line)) { return; }
        this.lines.push(line);
        if (this.lines.length > OUTPUT_LINES) { this.lines.splice(0, this.lines.length - OUTPUT_LINES); }
    }
}

/** A shell command, in the sandbox when there is one (not on Windows), its own process group to stop it whole. */
function spawnShell(command: string, cwd: string, env: NodeJS.ProcessEnv, confine?: Confine, stdio: cp.StdioOptions = ['ignore', 'pipe', 'pipe']): cp.ChildProcess {
    const shell = process.platform === 'win32' ? (process.env.ComSpec || 'cmd.exe') : (process.env.SHELL || '/bin/sh');
    const wrapped = confine?.wrap && process.platform !== 'win32' ? confine.wrap(/\/(?:ba|z|da)?sh$/.test(shell) ? shell : '/bin/sh', command) : undefined;
    return cp.spawn(wrapped ? wrapped.file : command, wrapped ? wrapped.args : [], {
        cwd, env, shell: wrapped ? false : shell, detached: process.platform !== 'win32', windowsHide: true, stdio,
    });
}

function killTree(child: cp.ChildProcess | undefined): void {
    if (!child?.pid || child.exitCode !== null || child.signalCode !== null) { return; }
    if (process.platform === 'win32') { killWindowsTree(child.pid, true); } else { killProcessGroup(child.pid, 'SIGKILL'); }
}

/** An argument for the shell, quoted when it needs to be. */
export function shellQuote(arg: string): string {
    if (/^[\w@%+=:,./\\-]+$/.test(arg)) { return arg; }
    // Windows: backslashes stay as they are, except before a quote and at the end, where they are doubled
    return process.platform === 'win32' ? `"${arg.replace(/(\\*)"/g, '$1$1\\"').replace(/(\\+)$/, '$1$1')}"` : `'${arg.replace(/'/g, `'\\''`)}'`;
}

// ── Node.js ─────────────────────────────────────────────────────────────────

/**
 * Preloaded into each Node process of a run: its inspector opens on a free port of this machine only, its address is
 * written in the run's folder, and it waits until the debugger attached and said to go on, so that breakpoints and the
 * exception setting are in force before its first line.
 */
export const NODE_BOOT = `(function () {
  var dir = process.env.CODICO_DEBUG_DIR;
  if (!dir) { return; }
  var inspector;
  try { inspector = require('inspector'); } catch (error) { return; }
  if (inspector.url()) { return; }
  try { inspector.open(0, '127.0.0.1', false); } catch (error) { return; }
  var url = inspector.url();
  if (!url) { return; }
  // Written under another name, then renamed: the debugger, which looks every 50 ms, never reads half of it
  var file = require('path').join(dir, process.pid + '.url');
  try { require('fs').writeFileSync(file + '.part', url); require('fs').renameSync(file + '.part', file); } catch (error) { inspector.close(); return; }
  inspector.waitForDebugger();
})();
`;

/** What Node says about its inspector on the standard error: not the program's output. */
const INSPECTOR_NOISE = /^(?:Debugger listening on ws:\/\/|For help, see: https:\/\/nodejs\.org|Debugger attached\.|Waiting for the debugger to disconnect\.\.\.|Debugger ending on ws:\/\/)/;

/** Scripts whose exceptions and steps are not the program's: Node's own, and the packages it uses. */
const NOT_THE_PROGRAM = ['^node:', '^internal/', '/node_modules/'];

const escapeRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const anyCase = (text: string): string => process.platform === 'win32' ? text.replace(/[a-z]/gi, c => `[${c.toLowerCase()}${c.toUpperCase()}]`) : text;

/**
 * The scripts of a file, as Node names them: a file:// address, or the path itself; on Windows in any case. The
 * address as pathToFileURL writes it, and as the inspector does, which leaves some characters as they are: the ~ of
 * a Windows short name (C:\Users\RUNNER~1) is %7E in one and ~ in the other.
 */
export function scriptRegex(file: string): string {
    const plain = file.split(/[\\/]/).map(escapeRegex).join('[\\\\/]');
    const href = pathToFileURL(file).href;
    let decoded = href;
    try { decoded = decodeURI(href); } catch { /* as written */ }
    const urls = [...new Set([href, decoded])].map(url => anyCase(escapeRegex(url)));
    return `^(?:${[...urls, anyCase(plain)].join('|')})$`;
}

function scriptPath(url: string): string | undefined {
    if (url.startsWith('file://')) { try { return fileURLToPath(url); } catch { return undefined; } }
    return path.isAbsolute(url) ? url : undefined;
}

/** A frame of the program itself: a file, not Node's own code or a package's. */
const programCode = (url: string): boolean => !!scriptPath(url) && !/[\\/]node_modules[\\/]/.test(url);

/** A logpoint is a condition that writes the message and does not stop: `{expression}` in it is evaluated. */
export function cdpCondition(breakpoint: Breakpoint): string | undefined {
    if (!breakpoint.logMessage) { return breakpoint.condition; }
    const template = breakpoint.logMessage.replace(/\\/g, '\\\\').replace(/`/g, '\\`').replace(/\$\{/g, '\\${').replace(/(?<!\$)\{([^{}]+)\}/g, (_match, expression: string) => '${' + expression + '}');
    const log = `(console.log(\`${template}\`), false)`;
    return breakpoint.condition ? `(${breakpoint.condition}) && ${log}` : log;
}

interface RemoteObject {
    type: string; subtype?: string; className?: string; value?: unknown; unserializableValue?: string; description?: string; objectId?: string;
    preview?: { subtype?: string; description?: string; overflow?: boolean; properties?: Array<{ name: string; type: string; subtype?: string; value?: string }> };
}
interface CallFrame {
    callFrameId: string; functionName: string; url: string; location: { scriptId: string; lineNumber: number; columnNumber?: number };
    scopeChain: Array<{ type: string; name?: string; object: RemoteObject }>; this?: RemoteObject;
}
interface Paused { reason: string; callFrames: CallFrame[]; data?: RemoteObject; hitBreakpoints?: string[] }

const firstLine = (text: string): string => text.split(/\r?\n/)[0] ?? '';

/** A value as a short line: strings quoted, objects by their preview. */
export function showValue(value: RemoteObject): string {
    switch (value.type) {
        case 'undefined': return 'undefined';
        case 'string': return JSON.stringify(value.value);
        case 'number': case 'boolean': return value.unserializableValue ?? String(value.value);
        case 'bigint': return value.unserializableValue ?? value.description ?? 'bigint';
        case 'symbol': return value.description ?? 'Symbol()';
        case 'function': return `ƒ ${firstLine(value.description ?? '').replace(/\s*\{[\s\S]*$/, '').slice(0, 80) || 'function'}`;
        default: {
            if (value.subtype === 'null') { return 'null'; }
            const preview = value.preview;
            if (!preview?.properties) { return firstLine(value.description ?? value.className ?? 'Object'); }
            const shown = (p: { type: string; value?: string }): string => p.type === 'string' ? JSON.stringify(p.value ?? '') : p.value ?? p.type;
            const more = preview.overflow ? ', …' : '';
            if (preview.subtype === 'array') { return `${preview.description ?? 'Array'} [${preview.properties.map(shown).join(', ')}${more}]`; }
            const name = preview.description && preview.description !== 'Object' ? `${preview.description} ` : '';
            return `${name}{${preview.properties.map(p => `${p.name}: ${shown(p)}`).join(', ')}${more}}`;
        }
    }
}

const typeOf = (value: RemoteObject): string => value.type === 'object' ? (value.subtype === 'null' ? 'null' : value.subtype === 'array' ? 'Array' : value.className ?? 'object') : value.type;
const variable = (name: string, value: RemoteObject): Variable => ({ name, value: showValue(value), type: typeOf(value) });
const SCOPE_NAMES: Record<string, string> = { local: 'Local', closure: 'Closure', block: 'Block', catch: 'Catch', module: 'Module', script: 'Script', with: 'With', eval: 'Eval' };

/** One Node process: its inspector connection, its scripts, where it stopped. */
class NodeProcess {
    readonly scripts = new Map<string, string>();
    paused?: Paused;
    /** Why it stopped, as said in the report. */
    reason = '';
    /** What was asked last: names the stop it leads to. */
    asked?: 'step' | 'pause';
    readonly breakpointIds = new Map<string, string[]>();
    private _seq = 0;
    private readonly _pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();
    private _mainContext?: number;

    constructor(readonly pid: number, private readonly _socket: WebSocketClient, private readonly _event: (process: NodeProcess, method: string, params: Record<string, unknown>) => void) {
        _socket.on('message', (text: string) => this._message(text));
        _socket.on('close', () => {
            for (const waiting of this._pending.values()) { waiting.reject(new Error('the process ended')); }
            this._pending.clear();
            this._event(this, 'closed', {});
        });
    }

    get closed(): boolean { return this._socket.closed; }

    send<T = Record<string, unknown>>(method: string, params: Record<string, unknown> = {}): Promise<T> {
        if (this._socket.closed) { return Promise.reject(new Error('the process ended')); }
        const id = ++this._seq;
        return new Promise<T>((resolve, reject) => {
            this._pending.set(id, { resolve: value => resolve(value as T), reject });
            this._socket.send(JSON.stringify({ id, method, params }));
        });
    }

    close(): void { this._socket.close(); }

    private _message(text: string): void {
        let message: { id?: number; result?: unknown; error?: { message?: string }; method?: string; params?: Record<string, unknown> };
        try { message = JSON.parse(text); } catch { return; }
        if (typeof message.id === 'number') {
            const waiting = this._pending.get(message.id);
            this._pending.delete(message.id);
            if (message.error) { waiting?.reject(new Error(message.error.message ?? 'the inspector refused')); } else { waiting?.resolve(message.result ?? {}); }
            return;
        }
        const params = message.params ?? {};
        switch (message.method) {
            case 'Debugger.scriptParsed': this.scripts.set(String(params.scriptId), String(params.url ?? '')); return;
            case 'Runtime.executionContextCreated':
                this._mainContext ??= (params.context as { id: number }).id;
                return;
            case 'Runtime.executionContextDestroyed':
                // The process is ending, and waits for its debugger to go: it goes.
                if (params.executionContextId === this._mainContext) { this._socket.close(); }
                return;
        }
        if (message.method) { this._event(this, message.method, params); }
    }

    /** The frames as reported: from the program's own code when it stopped on an exception thrown in Node's or a package's. */
    frames(): CallFrame[] {
        const frames = this.paused?.callFrames ?? [];
        if (this.reason !== 'exception') { return frames; }
        const first = frames.findIndex(frame => programCode(this.url(frame)));
        return first > 0 ? frames.slice(first) : frames;
    }

    url(frame: CallFrame): string { return this.scripts.get(frame.location.scriptId) ?? frame.url; }
}

export class NodeRun implements DebugRun {
    private readonly _dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codico-debug-'));
    private readonly _processes = new Map<number, NodeProcess>();
    private readonly _seen = new Set<number>();
    private readonly _output = new Output(INSPECTOR_NOISE);
    private _child?: cp.ChildProcess;
    private _poll?: NodeJS.Timeout;
    private _stop?: NodeProcess;
    private _ended = false;
    private _exitCode?: number;
    private _waiters: Array<() => void> = [];
    private readonly _killOnExit = (): void => killTree(this._child);

    constructor(private readonly _launch: Launch, private readonly _breakpoints: Breakpoints, private readonly _exceptions: ExceptionMode, private readonly _workspace: string) {}

    get ended(): boolean { return this._ended; }
    get exitCode(): number | undefined { return this._exitCode; }
    get output(): string[] { return this._output.lines; }
    get stopped(): boolean { return !!this._stop?.paused; }

    async start(confine?: Confine): Promise<void> {
        const boot = path.join(this._dir, 'boot.js');
        fs.writeFileSync(boot, NODE_BOOT);
        const given = this._launch.env.NODE_OPTIONS;
        const env = { ...buildTerminalEnvironment(), ...this._launch.env, NODE_OPTIONS: `${given ? `${given} ` : ''}--require ${JSON.stringify(boot)}`, CODICO_DEBUG_DIR: this._dir };
        const child = spawnShell(this._launch.command ?? '', this._launch.cwd, env, confine);
        this._child = child;
        process.once('exit', this._killOnExit);
        child.stdout?.on('data', (chunk: Buffer) => this._output.add(chunk.toString()));
        child.stderr?.on('data', (chunk: Buffer) => this._output.add(chunk.toString()));
        child.on('error', error => { this._output.note(error.message); this._finish(); });
        child.on('exit', code => {
            this._exitCode = code ?? undefined;
            // The output that is still on its way comes with "close"; a process left running in the background keeps that from coming.
            setTimeout(() => this._finish(), 300);
        });
        child.on('close', () => this._finish());
        this._poll = setInterval(() => this._look(), 50);
    }

    /** The processes that opened their inspector since the last look. */
    private _look(): void {
        let names: string[];
        try { names = fs.readdirSync(this._dir); } catch { return; }
        for (const name of names) {
            const match = /^(\d+)\.url$/.exec(name);
            if (!match || this._seen.has(Number(match[1]))) { continue; }
            let address: string;
            try { address = fs.readFileSync(path.join(this._dir, name), 'utf8').trim(); } catch { continue; }
            // Not all there yet: the next look reads it
            if (!/^wss?:\/\/\S+$/.test(address)) { continue; }
            this._seen.add(Number(match[1]));
            void this._attach(Number(match[1]), address);
        }
    }

    private async _attach(pid: number, address: string): Promise<void> {
        let socket: WebSocketClient;
        try { socket = await WebSocketClient.connect(address); } catch (error) {
            this._output.note(`could not attach to process ${pid}: ${(error as Error).message}`);
            // It waits for a debugger that will not come.
            try { process.kill(pid); } catch { /* gone */ }
            return;
        }
        const node = new NodeProcess(pid, socket, (p, method, params) => this._event(p, method, params));
        this._processes.set(pid, node);
        try {
            await node.send('Runtime.enable');
            await node.send('Debugger.enable');
            await node.send('Debugger.setBlackboxPatterns', { patterns: NOT_THE_PROGRAM }).catch(() => undefined);
            await node.send('Debugger.setPauseOnExceptions', { state: this._exceptions });
            for (const file of this._breakpoints.keys()) { await this._apply(node, file); }
            await node.send('Runtime.runIfWaitingForDebugger');
        } catch (error) {
            if (!node.closed) { this._output.note(`process ${pid} could not be prepared: ${(error as Error).message}`); }
        }
    }

    private async _apply(node: NodeProcess, file: string): Promise<void> {
        for (const id of node.breakpointIds.get(file) ?? []) { await node.send('Debugger.removeBreakpoint', { breakpointId: id }).catch(() => undefined); }
        const ids: string[] = [];
        for (const breakpoint of this._breakpoints.get(file) ?? []) {
            const set = await node.send<{ breakpointId: string }>('Debugger.setBreakpointByUrl', { lineNumber: breakpoint.line - 1, urlRegex: scriptRegex(file), condition: cdpCondition(breakpoint) }).catch(() => undefined);
            if (set?.breakpointId) { ids.push(set.breakpointId); }
        }
        node.breakpointIds.set(file, ids);
    }

    private _event(node: NodeProcess, method: string, params: Record<string, unknown>): void {
        if (method === 'Debugger.paused') {
            const paused = params as unknown as Paused;
            const exception = paused.reason === 'exception' || paused.reason === 'promiseRejection';
            // An exception thrown and caught where nothing is the program's own (npm's code, Node's): it goes on.
            if (exception && !paused.callFrames.some(frame => programCode(node.url(frame)))) { void node.send('Debugger.resume').catch(() => undefined); return; }
            node.paused = paused;
            node.reason = exception ? 'exception' : paused.hitBreakpoints?.length ? 'breakpoint' : node.asked === 'step' ? 'step' : node.asked === 'pause' ? 'pause' : 'debugger statement';
            node.asked = undefined;
            if (!this._stop?.paused) { this._stop = node; }
            this._wake();
        } else if (method === 'Debugger.resumed') {
            node.paused = undefined;
            if (this._stop === node) { this._stop = this._another(); }
        } else if (method === 'closed') {
            this._processes.delete(node.pid);
            if (this._stop === node) { this._stop = this._another(); }
            this._wake();
        }
    }

    /** Another process that is stopped, if one is. */
    private _another(): NodeProcess | undefined { return [...this._processes.values()].find(node => node.paused); }

    private _wake(): void { const waiters = this._waiters; this._waiters = []; for (const wake of waiters) { wake(); } }

    private _finish(): void {
        if (this._ended) { return; }
        this._ended = true;
        this._output.flush();
        if (this._poll) { clearInterval(this._poll); }
        process.removeListener('exit', this._killOnExit);
        for (const node of this._processes.values()) { node.close(); }
        this._stop = undefined;
        fs.rmSync(this._dir, { recursive: true, force: true });
        this._wake();
    }

    changed(timeoutMs: number): Promise<void> {
        return new Promise(resolve => { this._waiters.push(resolve); setTimeout(resolve, timeoutMs); });
    }

    private _display(url: string): string {
        const file = scriptPath(url);
        if (!file) { return url || '?'; }
        const relative = path.relative(this._workspace, file);
        return relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative.split(path.sep).join('/') : file;
    }

    async report(): Promise<StopReport> {
        const node = this._stop;
        if (!node?.paused) { throw new Error('it is not stopped'); }
        const frames = node.frames();
        const report: StopReport = {
            reason: node.reason,
            frames: frames.slice(0, 15).map((frame): Frame => ({ name: frame.functionName || '(anonymous)', file: this._display(node.url(frame)), line: frame.location.lineNumber + 1, column: (frame.location.columnNumber ?? 0) + 1 })),
            scopes: [],
            output: [...this._output.lines],
        };
        if (node.reason === 'exception' && node.paused.data) {
            const thrown = node.paused.data;
            report.description = thrown.className ?? thrown.type;
            report.exception = (thrown.description ?? showValue(thrown)).split(/\n\s+at /)[0].trim();
        }
        const top = frames[0];
        const file = top ? scriptPath(node.url(top)) : undefined;
        if (top && file && fs.existsSync(file)) {
            const line = top.location.lineNumber + 1;
            const lines = fs.readFileSync(file, 'utf8').split('\n');
            report.source = lines.slice(Math.max(0, line - 5), line + 4).map((text, i): [number, string] => [Math.max(1, line - 4) + i, text.replace(/\r$/, '')]);
        }
        for (const scope of (top?.scopeChain ?? []).filter(s => s.type !== 'global').slice(0, 3)) {
            const properties = await node.send<{ result: Array<{ name: string; value?: RemoteObject }> }>('Runtime.getProperties', { objectId: scope.object.objectId, ownProperties: true, generatePreview: true }).catch(() => ({ result: [] }));
            const variables = properties.result.filter(p => p.value && !p.name.startsWith('__')).map(p => variable(p.name, p.value!));
            if (scope.type === 'local' && top!.this?.type === 'object' && top!.this.subtype !== 'null' && !['global', 'Window', 'process'].includes(top!.this.className ?? '')) {
                variables.unshift(variable('this', top!.this));
            }
            report.scopes.push({ name: `${SCOPE_NAMES[scope.type] ?? scope.type}${scope.type === 'closure' && scope.name ? ` (${scope.name})` : ''}`, variables });
        }
        return report;
    }

    async resume(how: 'continue' | 'over' | 'into' | 'out'): Promise<void> {
        const node = this._stop;
        if (!node?.paused) { throw new Error('it is not stopped'); }
        this._stop = undefined;
        node.paused = undefined;
        node.asked = how === 'continue' ? undefined : 'step';
        await node.send({ continue: 'Debugger.resume', over: 'Debugger.stepOver', into: 'Debugger.stepInto', out: 'Debugger.stepOut' }[how]);
        // Another process may be stopped meanwhile: it is the one to report.
        this._stop ??= this._another();
    }

    async pause(): Promise<void> {
        const node = [...this._processes.values()].pop();
        if (!node) { throw new Error('no process of the run is being debugged yet'); }
        node.asked = 'pause';
        await node.send('Debugger.pause');
    }

    async evaluate(expression: string, sideEffectFree: boolean): Promise<{ value: string; type?: string } | { sideEffect: true }> {
        const node = this._stop;
        const top = node?.frames()[0];
        if (!node || !top) { throw new Error('it is not stopped'); }
        const answer = await node.send<{ result: RemoteObject; exceptionDetails?: { text?: string; exception?: RemoteObject } }>('Debugger.evaluateOnCallFrame', {
            callFrameId: top.callFrameId, expression, generatePreview: true, throwOnSideEffect: sideEffectFree, timeout: 5000,
        });
        if (answer.exceptionDetails) {
            const said = answer.exceptionDetails.exception?.description ?? answer.exceptionDetails.text ?? 'an exception';
            // V8 refuses what could change state rather than run it.
            if (sideEffectFree && /side-effect/i.test(said)) { return { sideEffect: true }; }
            return { value: `threw ${said.split(/\n\s+at /)[0].trim()}` };
        }
        return { value: showValue(answer.result), type: typeOf(answer.result) };
    }

    async breakpointsChanged(file: string): Promise<void> {
        for (const node of this._processes.values()) { await this._apply(node, file); }
    }

    async end(): Promise<void> {
        killTree(this._child);
        for (let i = 0; i < 30 && !this._ended; i++) { await new Promise(resolve => setTimeout(resolve, 100)); }
        this._finish();
    }
}

// ── Python ──────────────────────────────────────────────────────────────────

/** A Python with debugpy installed, found once: CODICO_PYTHON when set, else the usual names. */
let python: Promise<{ file: string; args: string[] } | undefined> | undefined;
export function findPython(): Promise<{ file: string; args: string[] } | undefined> {
    python ??= (async () => {
        const named = process.env.CODICO_PYTHON?.trim();
        const candidates: Array<[string, string[]]> = named ? [[named, []]] : process.platform === 'win32' ? [['python', []], ['py', ['-3']], ['python3', []]] : [['python3', []], ['python', []]];
        for (const [file, args] of candidates) {
            const ok = await new Promise<boolean>(resolve => cp.execFile(file, [...args, '-c', 'import debugpy'], { timeout: 15_000, windowsHide: true }, error => resolve(!error)));
            if (ok) { return { file, args }; }
        }
        return undefined;
    })();
    return python;
}

/** The Debug Adapter Protocol over a process's standard input and output. */
class Dap {
    private _seq = 0;
    private _buffer = Buffer.alloc(0);
    private readonly _pending = new Map<number, { resolve(value: unknown): void; reject(error: Error): void }>();

    constructor(private readonly _child: cp.ChildProcess, private readonly _event: (event: string, body: Record<string, unknown>) => void) {
        _child.stdout?.on('data', (chunk: Buffer) => this._receive(chunk));
        _child.on('exit', () => { for (const waiting of this._pending.values()) { waiting.reject(new Error('the debugger ended')); } this._pending.clear(); });
    }

    request<T = Record<string, unknown>>(command: string, args: Record<string, unknown> = {}): Promise<T> {
        const seq = ++this._seq;
        const body = JSON.stringify({ seq, type: 'request', command, arguments: args });
        return new Promise<T>((resolve, reject) => {
            if (!this._child.stdin?.writable) { reject(new Error('the debugger ended')); return; }
            this._pending.set(seq, { resolve: value => resolve(value as T), reject });
            this._child.stdin.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
        });
    }

    private _receive(chunk: Buffer): void {
        this._buffer = Buffer.concat([this._buffer, chunk]);
        for (;;) {
            const end = this._buffer.indexOf('\r\n\r\n');
            if (end < 0) { return; }
            const length = Number(/Content-Length:\s*(\d+)/i.exec(this._buffer.subarray(0, end).toString('ascii'))?.[1]);
            if (!Number.isFinite(length)) { this._buffer = this._buffer.subarray(end + 4); continue; }
            if (this._buffer.length < end + 4 + length) { return; }
            const text = this._buffer.subarray(end + 4, end + 4 + length).toString('utf8');
            this._buffer = this._buffer.subarray(end + 4 + length);
            let message: { type?: string; request_seq?: number; success?: boolean; message?: string; body?: Record<string, unknown>; event?: string; command?: string; seq?: number };
            try { message = JSON.parse(text); } catch { continue; }
            if (message.type === 'response' && typeof message.request_seq === 'number') {
                const waiting = this._pending.get(message.request_seq);
                this._pending.delete(message.request_seq);
                if (message.success === false) { waiting?.reject(new Error(message.message ?? `${message.command} failed`)); } else { waiting?.resolve(message.body ?? {}); }
            } else if (message.type === 'event' && message.event) {
                this._event(message.event, message.body ?? {});
            } else if (message.type === 'request') {
                // What the adapter asks of an editor (a terminal, a child session): not here.
                const reply = JSON.stringify({ seq: ++this._seq, type: 'response', request_seq: message.seq, command: message.command, success: false, message: 'not supported' });
                this._child.stdin?.write(`Content-Length: ${Buffer.byteLength(reply)}\r\n\r\n${reply}`);
            }
        }
    }
}

export class PythonRun implements DebugRun {
    private _adapter?: cp.ChildProcess;
    private _dap?: Dap;
    private readonly _output = new Output();
    private _stop?: { threadId: number; reason: string; description?: string };
    private _ended = false;
    private _exitCode?: number;
    private _waiters: Array<() => void> = [];
    private _initialized!: Promise<void>;
    private readonly _killOnExit = (): void => killTree(this._adapter);

    constructor(private readonly _launch: Launch, private readonly _breakpoints: Breakpoints, private readonly _exceptions: ExceptionMode, private readonly _workspace: string) {}

    get ended(): boolean { return this._ended; }
    get exitCode(): number | undefined { return this._exitCode; }
    get output(): string[] { return this._output.lines; }
    get stopped(): boolean { return !!this._stop; }

    async start(confine?: Confine): Promise<void> {
        const found = await findPython();
        if (!found) { throw new Error('debugpy is not installed for Python here: install it with "python -m pip install debugpy" (or set CODICO_PYTHON to a Python that has it)'); }
        const adapter = spawnShell([found.file, ...found.args, '-m', 'debugpy.adapter'].map(shellQuote).join(' '), this._launch.cwd, { ...buildTerminalEnvironment(), ...this._launch.env }, confine, ['pipe', 'pipe', 'pipe']);
        this._adapter = adapter;
        process.once('exit', this._killOnExit);
        adapter.stderr?.on('data', (chunk: Buffer) => this._output.add(chunk.toString()));
        adapter.on('exit', () => this._finish());
        adapter.on('error', error => { this._output.note(error.message); this._finish(); });
        let initialized!: () => void;
        this._initialized = new Promise<void>(resolve => { initialized = resolve; });
        const dap = new Dap(adapter, (event, body) => {
            if (event === 'initialized') { initialized(); }
            this._event(event, body);
        });
        this._dap = dap;
        await dap.request('initialize', { clientID: 'codico', clientName: 'Codico', adapterID: 'debugpy', pathFormat: 'path', linesStartAt1: true, columnsStartAt1: true, supportsVariableType: true });
        const p = this._launch.python!;
        const launched = dap.request('launch', {
            name: 'Codico', type: 'debugpy', request: 'launch', ...(p.module ? { module: p.module } : { program: p.program }), args: p.args, cwd: this._launch.cwd,
            env: this._launch.env, console: 'internalConsole', justMyCode: p.justMyCode, subProcess: false, redirectOutput: true,
        });
        await Promise.race([this._initialized, launched.then(() => this._initialized)]);
        for (const file of this._breakpoints.keys()) { await this.breakpointsChanged(file); }
        await dap.request('setExceptionBreakpoints', { filters: this._exceptions === 'all' ? ['raised', 'uncaught'] : this._exceptions === 'uncaught' ? ['uncaught'] : [] });
        await dap.request('configurationDone');
        await launched;
    }

    private _event(event: string, body: Record<string, unknown>): void {
        switch (event) {
            case 'stopped':
                this._stop = { threadId: Number(body.threadId ?? 1), reason: String(body.reason ?? 'stopped'), description: (body.description ?? body.text) as string | undefined };
                this._wake();
                break;
            case 'continued': this._stop = undefined; break;
            case 'output':
                if (body.category !== 'telemetry') { this._output.add(String(body.output ?? '')); }
                break;
            case 'exited': if (typeof body.exitCode === 'number') { this._exitCode = body.exitCode; } break;
            case 'terminated': this._finish(); break;
        }
    }

    private _wake(): void { const waiters = this._waiters; this._waiters = []; for (const wake of waiters) { wake(); } }

    private _finish(): void {
        if (this._ended) { return; }
        this._ended = true;
        this._stop = undefined;
        this._output.flush();
        process.removeListener('exit', this._killOnExit);
        setTimeout(() => killTree(this._adapter), 1000).unref();
        this._wake();
    }

    changed(timeoutMs: number): Promise<void> {
        return new Promise(resolve => { this._waiters.push(resolve); setTimeout(resolve, timeoutMs); });
    }

    private _relative(file: string): string {
        const relative = path.relative(this._workspace, file);
        return relative && !relative.startsWith('..') && !path.isAbsolute(relative) ? relative.split(path.sep).join('/') : file;
    }

    private async _topFrame(): Promise<{ id: number; name: string; line: number; column?: number; source?: { path?: string; name?: string } } | undefined> {
        const trace = await this._dap!.request<{ stackFrames?: Array<{ id: number; name: string; line: number; column?: number; source?: { path?: string; name?: string } }> }>('stackTrace', { threadId: this._stop!.threadId, startFrame: 0, levels: 1 });
        return trace.stackFrames?.[0];
    }

    async report(): Promise<StopReport> {
        const stop = this._stop;
        if (!stop || !this._dap) { throw new Error('it is not stopped'); }
        const dap = this._dap;
        const report: StopReport = { reason: stop.reason, description: stop.description, frames: [], scopes: [], output: [...this._output.lines] };
        const trace = await dap.request<{ stackFrames?: Array<{ id: number; name: string; line: number; column?: number; source?: { path?: string; name?: string } }> }>('stackTrace', { threadId: stop.threadId, startFrame: 0, levels: 15 });
        const frames = trace.stackFrames ?? [];
        report.frames = frames.map((frame): Frame => ({ name: frame.name, line: frame.line, column: frame.column, file: frame.source?.path ? this._relative(frame.source.path) : frame.source?.name }));
        const top = frames[0];
        if (top?.source?.path && fs.existsSync(top.source.path)) {
            const lines = fs.readFileSync(top.source.path, 'utf8').split('\n');
            report.source = lines.slice(Math.max(0, top.line - 5), top.line + 4).map((text, i): [number, string] => [Math.max(1, top.line - 4) + i, text.replace(/\r$/, '')]);
        }
        if (top) {
            const scopes = (await dap.request<{ scopes?: Array<{ name: string; variablesReference: number; expensive?: boolean }> }>('scopes', { frameId: top.id })).scopes ?? [];
            for (const scope of scopes.filter(s => !s.expensive && !/^global/i.test(s.name)).slice(0, 3)) {
                const variables = (await dap.request<{ variables?: Array<{ name: string; value: string; type?: string }> }>('variables', { variablesReference: scope.variablesReference })).variables ?? [];
                report.scopes.push({ name: scope.name, variables: variables.filter(v => !/^(?:special|function|class|protected) variables$/.test(v.name) && !/^__\w+__$/.test(v.name)).map(v => ({ name: v.name, value: v.value, type: v.type })) });
            }
        }
        if (stop.reason === 'exception') {
            const info = await dap.request<{ exceptionId?: string; description?: string; details?: { message?: string; typeName?: string } }>('exceptionInfo', { threadId: stop.threadId }).catch(() => undefined);
            if (info) { report.exception = [info.details?.typeName ?? info.exceptionId, info.description ?? info.details?.message].filter(Boolean).join(': '); }
        }
        return report;
    }

    async resume(how: 'continue' | 'over' | 'into' | 'out'): Promise<void> {
        const stop = this._stop;
        if (!stop || !this._dap) { throw new Error('it is not stopped'); }
        this._stop = undefined;
        await this._dap.request({ continue: 'continue', over: 'next', into: 'stepIn', out: 'stepOut' }[how], { threadId: stop.threadId });
    }

    async pause(): Promise<void> {
        if (!this._dap) { throw new Error('the debugger has not started'); }
        const threads = (await this._dap.request<{ threads?: Array<{ id: number }> }>('threads')).threads ?? [];
        await this._dap.request('pause', { threadId: threads[0]?.id ?? 1 });
    }

    async evaluate(expression: string): Promise<{ value: string; type?: string }> {
        const top = this._stop ? await this._topFrame() : undefined;
        if (!top || !this._dap) { throw new Error('it is not stopped'); }
        const result = await this._dap.request<{ result: string; type?: string }>('evaluate', { expression, frameId: top.id, context: 'repl' })
            .catch((error: Error) => ({ result: `threw ${error.message}`, type: undefined }));
        return { value: result.result, type: result.type };
    }

    async breakpointsChanged(file: string): Promise<void> {
        if (!this._dap || this._ended) { return; }
        const breakpoints = (this._breakpoints.get(file) ?? []).map(b => ({ line: b.line, ...(b.condition ? { condition: b.condition } : {}), ...(b.logMessage ? { logMessage: b.logMessage } : {}) }));
        await this._dap.request('setBreakpoints', { source: { path: file }, breakpoints }).catch(() => undefined);
    }

    async end(): Promise<void> {
        if (this._dap && !this._ended) {
            await Promise.race([this._dap.request('disconnect', { terminateDebuggee: true }).catch(() => undefined), new Promise(resolve => setTimeout(resolve, 3000))]);
        }
        killTree(this._adapter);
        this._finish();
    }
}
