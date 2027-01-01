/**
 * Commands that run on while the agent works (run_terminal with background: true): a long build, a test suite, a
 * watcher. They have no time limit. The agent is told when one ends, and looks at, waits for or stops them with the
 * background_command tool. All of them end with Codico.
 */
import { forgetProcess, rememberProcess } from '../appRunner';
import { clipTerminalOutput, runTerminalProcess, type TerminalProcessOptions, type TerminalProcessResult } from '../terminalProcess';
import type { BackgroundTool } from '../toolParser';

const NONE = 'No command runs in the background. run_terminal with background: true starts one.';
/** More at once is rather a model that starts the same thing again and again. */
const MAX_RUNNING = 8;
/** A command that fails at once (a typo, a missing program) gives its result like any other, this long after it started. */
const FIRST_LOOK_MS = 1000;
const DEFAULT_WAIT_SECONDS = 120;
const MAX_WAIT_SECONDS = 600;
/** Kept of the output not read yet, and of the latest output for the person. */
const KEPT = 64 * 1024;
const SHOWN = 8000;

export const secondsText = (ms: number): string => {
    const seconds = Math.round(ms / 1000);
    return seconds < 60 ? `${seconds} s` : `${Math.floor(seconds / 60)} min${seconds % 60 ? ` ${seconds % 60} s` : ''}`;
};

interface Entry {
    id: string;
    /** As it runs, and as the model asked for it (the person may have changed it). */
    command: string;
    asked: string;
    started: number;
    ended?: number;
    controller: AbortController;
    done: Promise<void>;
    /** What it printed since the model last looked, and lately. */
    fresh: string;
    recent: string;
    /** As run_terminal gives it: "Exit code: N", then the output. */
    result?: string;
    exitCode?: number;
    /** Code changed since it started: its result says nothing about the files as they are now. */
    stale: boolean;
    stoppedBy?: 'agent' | 'user';
    /** The model knows that it ended, or need not (it started in an earlier conversation). */
    told: boolean;
    reminded: boolean;
}

/** One that ended, as the model is told about it. `checks`: its result counts as a check of the files as they are. */
export interface EndedCommand { id: string; asked: string; command: string; title: string; result: string; ok: boolean; stale: boolean; checks: boolean }
/** One as the person sees it. */
export interface BackgroundInfo { id: string; command: string; running: boolean; ms: number; exitCode?: number; stopped: boolean; output: string }

export class BackgroundCommands {
    private readonly entries = new Map<string, Entry>();
    private readonly waiting = new Set<() => void>();
    private last = 0;
    /** One ended by itself or was stopped. */
    onEnd?: (command: BackgroundInfo) => void;

    /** `goesOn`: they run on after the agent's reply (in a chat); otherwise they are stopped with it. */
    constructor(readonly goesOn = false) {}

    private get live(): Entry[] { return [...this.entries.values()].filter(entry => entry.ended === undefined); }
    get running(): number { return this.live.length; }
    list(): BackgroundInfo[] { return [...this.entries.values()].map(entry => this.info(entry)); }

    private info(entry: Entry): BackgroundInfo {
        return { id: entry.id, command: entry.command, running: entry.ended === undefined, ms: (entry.ended ?? Date.now()) - entry.started, exitCode: entry.exitCode, stopped: !!entry.stoppedBy, output: entry.recent };
    }

    /** Why `command` cannot be started now; asked before the person is. */
    refusal(command: string): string | undefined {
        const same = this.live.find(entry => entry.asked === command || entry.command === command);
        if (same) { return `Not started: the same command runs already, as ${same.id} (${secondsText(Date.now() - same.started)}). Wait for it or stop it with background_command.`; }
        return this.running >= MAX_RUNNING ? `Not started: ${MAX_RUNNING} commands run in the background already. Stop one, or wait for one to end.` : undefined;
    }

    /**
     * Starts it, and looks at it a moment later: one that has ended by then gives its result, as run_terminal does.
     * `say`: the result as the model reads it.
     */
    async start(options: { asked: string; say: (result: TerminalProcessResult) => string } & Pick<TerminalProcessOptions, 'command' | 'cwd' | 'env' | 'sandbox' | 'maxCapturedBytes'>, signal: AbortSignal): Promise<string> {
        const { asked, say, ...how } = options;
        const controller = new AbortController();
        const entry: Entry = { id: `c${++this.last}`, command: options.command, asked, started: Date.now(), controller, done: Promise.resolve(), fresh: '', recent: '', stale: false, told: false, reminded: false };
        this.entries.set(entry.id, entry);
        let pid: number | undefined;
        entry.done = runTerminalProcess({
            ...how, signal: controller.signal,
            onStart: started => { pid = started; rememberProcess(started); },
            onChunk: text => {
                entry.fresh = (entry.fresh + text).slice(-KEPT);
                entry.recent = (entry.recent + text).slice(-KEPT);
                this.wake();
            },
        }).then(result => {
            // What it left running in its group still ends with Codico
            if (pid && !result.backgroundProcessGroup) { forgetProcess(pid); }
            entry.ended = Date.now();
            entry.exitCode = result.exitCode;
            entry.result = say(result);
            if (result.error) { entry.recent += (entry.recent ? '\n' : '') + result.error; }
            this.wake();
            this.onEnd?.(this.info(entry));
        });
        await this.until(() => entry.ended !== undefined, FIRST_LOOK_MS, signal);
        if (entry.ended !== undefined && !entry.stoppedBy) { entry.told = true; this.tidy(); return entry.result!; }
        // Kept as not read: a wait written in the same reply may be for a text printed by now
        const output = clipTerminalOutput(entry.fresh.trimEnd(), SHOWN);
        return `Started in the background as ${entry.id}. It has no time limit. Go on with other work: you are told when it ends. background_command waits for it, shows its new output or stops it.`
            + (output ? `\nOutput so far:\n${output}` : '');
    }

    /** The background_command tool. Those that ended meanwhile are given by `ended`, which the agent asks for next. */
    async run(tool: BackgroundTool, signal: AbortSignal): Promise<string> {
        const named = tool.id === undefined ? undefined : this.entries.get(tool.id);
        if (tool.id !== undefined && !named) { return `ERROR: there is no background command ${tool.id}. ${this.overview()}`; }
        if (tool.action === 'list') { return this.overview(); }
        if (tool.action === 'stop') {
            const chosen = named ? [named] : this.live;
            const stopping = chosen.filter(entry => entry.ended === undefined);
            if (!stopping.length) { return named ? `${named.id} has ended already.` : NONE; }
            await Promise.all(stopping.map(entry => this.end(entry, 'agent')));
            return stopping.map(entry => `Stopped ${entry.id} after ${secondsText(entry.ended! - entry.started)}: ${entry.command}${this.newOutput(entry)}`).join('\n\n');
        }
        // One that ended before, and was told: its end again, rather than a wait for nothing
        if (named?.ended !== undefined && named.told) { return `${named.id} ended after ${secondsText(named.ended - named.started)}: ${named.command}\n${named.result}`; }
        const watched = named ? [named] : this.live;
        const over = (): boolean => [...this.entries.values()].some(entry => entry.ended !== undefined && !entry.told);
        if (!watched.length) { return over() ? '' : NONE; }
        const seconds = tool.action === 'output' ? 0 : Math.min(tool.seconds ?? DEFAULT_WAIT_SECONDS, MAX_WAIT_SECONDS);
        const shown = (): Entry | undefined => tool.until ? watched.find(entry => entry.fresh.includes(tool.until!)) : undefined;
        const ready = (): boolean => (named ? named.ended !== undefined : over()) || !!shown();
        const why = ready() || !seconds ? 'ready' : await this.until(ready, seconds * 1000, signal, true);
        const found = shown();
        const left = watched.filter(entry => entry.ended === undefined);
        if (!left.length) { return ''; }
        const head = found ? `${found.id} printed "${tool.until}".` : why === 'nudged' ? 'The user wrote to you: the wait ended early.'
            : why === 'time' ? `Nothing ended within ${seconds} s${tool.until ? `, and "${tool.until}" was not printed` : ''}.` : '';
        return [head, ...left.map(entry => `${entry.id} still runs (${secondsText(Date.now() - entry.started)}): ${entry.command}${this.newOutput(entry)}`)].filter(Boolean).join('\n');
    }

    /** Those that ended and that the model was not told about. It is now. */
    ended(): EndedCommand[] {
        const found = [...this.entries.values()].filter(entry => entry.ended !== undefined && !entry.told);
        for (const entry of found) { entry.told = true; }
        this.tidy();
        return found.map(entry => ({
            id: entry.id, asked: entry.asked, command: entry.command, stale: entry.stale, ok: entry.exitCode === 0 && !entry.stoppedBy, checks: !entry.stale && !entry.stoppedBy,
            title: `${entry.id} ${entry.stoppedBy === 'user' ? 'was stopped by the user' : 'ended'} after ${secondsText(entry.ended! - entry.started)}: ${entry.command}`,
            result: entry.result! + (entry.stale && !entry.stoppedBy ? '\n[Code changed since it started: run it again to check the files as they are now.]' : ''),
        }));
    }

    /** What the model is told, once for each, when it is about to end its reply while commands run. */
    unfinished(): string | undefined {
        const found = this.live.filter(entry => !entry.reminded && !entry.told);
        if (!found.length) { return undefined; }
        for (const entry of found) { entry.reminded = true; }
        const one = found.length === 1;
        return `[Background commands] Still running: ${found.map(entry => `${entry.id} (${entry.command.replace(/\s+/g, ' ').slice(0, 120)}, ${secondsText(Date.now() - entry.started)})`).join('; ')}. `
            + `If your answer depends on ${one ? 'it' : 'one of them'}, wait for it (background_command, action wait) and do not guess how it ends. Stop what is not needed any more. `
            + (this.goesOn ? `${one ? 'It may' : 'They may'} also run on: then end your reply and say so. You read how ${one ? 'it' : 'each'} ended with the user's next message, not before.`
                : `${one ? 'It is' : 'They are'} stopped when you end your reply.`);
    }

    /** Code was changed: what runs now checks the files as they were. */
    edited(): void { for (const entry of this.live) { entry.stale = true; } }

    /** Another conversation begins: what runs goes on, for the person, and the new one is not told how it ends. */
    forget(): void { for (const entry of this.entries.values()) { entry.told = true; } }

    /** The person wrote something: a wait ends early. */
    nudge(): void { this.nudged = true; this.wake(); this.nudged = false; }
    private nudged = false;

    /** Stops one, or all of them, and waits until they have ended; gives how many. */
    async stop(id?: string): Promise<number> {
        const chosen = this.live.filter(entry => id === undefined || entry.id === id);
        await Promise.all(chosen.map(entry => this.end(entry, 'user')));
        return chosen.length;
    }

    private async end(entry: Entry, by: 'agent' | 'user'): Promise<void> {
        entry.stoppedBy ??= by;
        if (by === 'agent') { entry.told = true; }
        entry.controller.abort();
        await entry.done;
    }

    private overview(): string {
        const all = [...this.entries.values()];
        return all.length ? all.map(entry => `${entry.id} ${entry.ended === undefined ? `runs (${secondsText(Date.now() - entry.started)})` : `${entry.stoppedBy ? 'was stopped' : `ended, exit code ${entry.exitCode}`}`}: ${entry.command}`).join('\n') : NONE;
    }

    private take(entry: Entry): string { const text = clipTerminalOutput(entry.fresh.trimEnd(), SHOWN); entry.fresh = ''; return text; }
    private newOutput(entry: Entry): string { const text = this.take(entry); return text.trim() ? `\nNew output:\n${text}` : '\n(no new output)'; }

    /** The last few that ended are kept, for a look at them; not every one of a long chat. */
    private tidy(): void {
        const done = [...this.entries.values()].filter(entry => entry.ended !== undefined && entry.told);
        for (const entry of done.slice(0, -10)) { this.entries.delete(entry.id); }
    }

    private wake(): void { for (const look of [...this.waiting]) { look(); } }

    /** Waits until `ready`, at most `ms`. `nudge`: a message of the person ends it too. */
    private until(ready: () => boolean, ms: number, signal: AbortSignal, nudge = false): Promise<'ready' | 'time' | 'nudged' | 'stopped'> {
        return new Promise(resolve => {
            const end = (why: 'ready' | 'time' | 'nudged' | 'stopped'): void => {
                clearTimeout(timer);
                this.waiting.delete(look);
                signal.removeEventListener('abort', onAbort);
                resolve(why);
            };
            const look = (): void => { if (ready()) { end('ready'); } else if (nudge && this.nudged) { end('nudged'); } };
            const onAbort = (): void => end('stopped');
            const timer = setTimeout(() => end('time'), ms);
            this.waiting.add(look);
            signal.addEventListener('abort', onAbort, { once: true });
            if (signal.aborted) { onAbort(); } else { look(); }
        });
    }
}
