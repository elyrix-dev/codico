/**
 * Desktop control for the CLI (--allow-desktop): the agent reads the windows of other applications and
 * acts on their controls through the system's accessibility interface (desktopBridges.ts), by what they
 * are and what they are called, not by pixels: it works with models that read only text, and under
 * Wayland. It can also start the program it tests. Every action is asked first: what a window shows
 * goes to the model. Where desktop actions are allowed, those that look as if they send, pay, delete or
 * confirm something are still asked (desktopSafety.ts), and a key stops it from any window (watchStopKey).
 */
import { ChildProcess, execFile, spawn, spawnSync } from 'node:child_process';
import * as fs from 'node:fs';
import type { DesktopTool } from '../toolParser';
import { killWindowsTree } from '../terminalProcess';
import { clipboardText, copyText } from './clipboard';
import { findProgram } from './lsp';
import { LINUX_BRIDGE, MAC_BRIDGE, WINDOWS_BRIDGE, WINDOWS_STOP_WATCHER } from './desktopBridges';
import type { CliApproval } from './nodeWorkspace';
import type { Picture } from './pictures';
import { filledFields, riskyControl, riskyKeys } from './desktopSafety';

export interface DesktopWindow { id: string; app: string; title: string; pid: number; role?: string }
export interface DesktopElement { path: string; role: string; name: string; value?: string; states: string[]; actions: string[] }
type Answer<T> = T | { error: string; detail: string };

/** Runs the bridge of this system with one request; gives its JSON answer. Tests give their own. `close` ends a helper kept running. */
export type BridgeRunner = ((request: object, signal?: AbortSignal) => Promise<unknown>) & { close?: () => void };

/**
 * On Windows, one PowerShell for the session, which answers one request a line: starting PowerShell and loading UI
 * Automation take most of a second, which each step of a task paid two or three times. Requests go one at a time; one
 * stopped (Esc) or unanswered after 60 seconds ends the helper, and the next request starts another. It never keeps
 * Codico from ending.
 */
function windowsHelper(): BridgeRunner {
    let child: ChildProcess | undefined;
    let buffer = '';
    /** The request being answered, and the helper it went to: one that was closed settles nothing of the next one's. */
    let waiting: { helper: ChildProcess; resolve: (value: unknown) => void; reject: (error: Error) => void } | undefined;
    let queue: Promise<unknown> = Promise.resolve();
    const stop = (): void => { const running = child; child = undefined; buffer = ''; if (running && running.exitCode === null) { running.kill(); } };
    const start = (): ChildProcess => {
        // Its program is the first line it is given: a command line holds 32,767 characters, fewer than it takes encoded
        const first = '& ([scriptblock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::In.ReadLine()))))';
        const started = spawn('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-Command', first], { windowsHide: true, stdio: ['pipe', 'pipe', 'ignore'] });
        started.stdout!.setEncoding('utf8');
        started.stdout!.on('data', (chunk: string) => {
            buffer += chunk;
            for (let end = buffer.indexOf('\n'); end >= 0; end = buffer.indexOf('\n')) {
                const line = buffer.slice(0, end).replace(/^\uFEFF/, '').trim();
                buffer = buffer.slice(end + 1);
                const answer = waiting;
                if (!line || !answer || answer.helper !== started) { continue; }
                waiting = undefined;
                try { answer.resolve(JSON.parse(line)); } catch { answer.reject(new Error('the accessibility helper gave an answer that is not JSON')); }
            }
        });
        const ended = (error: Error): void => {
            if (child === started) { child = undefined; }
            if (waiting?.helper === started) { const answer = waiting; waiting = undefined; answer.reject(error); }
        };
        started.on('exit', () => ended(new Error('the accessibility helper stopped')));
        started.on('error', error => ended(error));
        // A helper that ended while a request was written to it: that request fails, Codico goes on
        started.stdin!.on('error', error => ended(error));
        started.stdin!.write(Buffer.from(WINDOWS_BRIDGE, 'utf8').toString('base64') + '\n');
        // Idle, it keeps nothing running: a one-shot run ends when its work does
        started.unref();
        (started.stdin as unknown as { unref?: () => void }).unref?.();
        (started.stdout as unknown as { unref?: () => void }).unref?.();
        return started;
    };
    const runner: BridgeRunner = (request, signal) => {
        const next = queue.then(() => new Promise<unknown>((resolve, reject) => {
            if (signal?.aborted) { reject(new Error('stopped')); return; }
            const helper = child ?? (child = start());
            // While it waits, the timer keeps Codico running
            const timer = setTimeout(() => { stop(); waiting = undefined; reject(new Error('the accessibility helper did not answer within 60 seconds')); }, 60_000);
            const onAbort = (): void => { clearTimeout(timer); waiting = undefined; stop(); reject(new Error('stopped')); };
            signal?.addEventListener('abort', onAbort, { once: true });
            const done = (): void => { clearTimeout(timer); signal?.removeEventListener('abort', onAbort); };
            waiting = { helper, resolve: value => { done(); resolve(value); }, reject: error => { done(); reject(error); } };
            helper.stdin!.write(Buffer.from(JSON.stringify(request), 'utf8').toString('base64') + '\n');
        }));
        queue = next.catch(() => undefined);
        return next;
    };
    runner.close = stop;
    return runner;
}

/** The keys that stop Codico from any window, on Windows: Ctrl, Alt and Escape together (their virtual key codes). */
const STOP_KEYS = [0x11, 0x12, 0x1B];
export const STOP_KEYS_NAME = 'Ctrl+Alt+Esc';

/**
 * Calls `onStop` when the stop keys are held down together, whatever window is in front: Codico works in other windows,
 * and Esc stops it only in its own. The keys are looked at, not taken, so every session that uses the desktop stops.
 * `ready`: whether they are watched. Windows only; undefined elsewhere. The watcher ends with Codico, however it ends.
 */
export function watchStopKey(onStop: () => void, keys: readonly number[] = STOP_KEYS): { ready: Promise<boolean>; close(): void } | undefined {
    if (process.platform !== 'win32') { return undefined; }
    const script = `& { ${WINDOWS_STOP_WATCHER} } ${process.pid} '${keys.join(',')}'`;
    const child = spawn('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(script, 'utf16le').toString('base64')],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'ignore'] });
    const ready = new Promise<boolean>(resolve => {
        let said = '';
        child.stdout!.setEncoding('utf8');
        child.stdout!.on('data', (chunk: string) => {
            said += chunk;
            for (let end = said.indexOf('\n'); end >= 0; end = said.indexOf('\n')) {
                const line = said.slice(0, end).trim();
                said = said.slice(end + 1);
                if (line === 'ready') { resolve(true); } else if (line === 'stop') { onStop(); }
            }
        });
        child.on('exit', () => resolve(false));
        child.on('error', () => resolve(false));
    });
    child.unref();
    (child.stdout as unknown as { unref?: () => void }).unref?.();
    return { ready, close: () => { if (child.exitCode === null) { child.kill(); } } };
}

export function bridgeRunner(platform: NodeJS.Platform = process.platform): BridgeRunner {
    if (platform === 'win32' && process.platform === 'win32') { return windowsHelper(); }
    const run = (file: string, args: string[], signal?: AbortSignal): Promise<unknown> => new Promise((resolve, reject) => {
        execFile(file, args, { timeout: 60_000, maxBuffer: 8 * 1024 * 1024, windowsHide: true, signal }, (error, stdout) => {
            const text = String(stdout).replace(/^\uFEFF/, '').trim();
            if (text) { try { resolve(JSON.parse(text)); return; } catch { /* not JSON: the error says more */ } }
            reject(new Error(error ? `${error.message.split('\n')[0]}` : 'the accessibility helper gave no answer'));
        });
    });
    return (request, signal) => {
        const encoded = Buffer.from(JSON.stringify(request), 'utf8').toString('base64');
        if (platform === 'darwin') { return run('osascript', ['-l', 'JavaScript', '-e', MAC_BRIDGE, encoded], signal); }
        // PowerShell takes the script encoded: its quotes would not survive a command line.
        if (platform === 'win32') { return run('powershell', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', Buffer.from(`& { ${WINDOWS_BRIDGE} } '${encoded}'`, 'utf16le').toString('base64')], signal); }
        return run('python3', ['-c', LINUX_BRIDGE, encoded], signal);
    };
}

/** What a failure means, for the model and the person. */
function explain(answer: { error: string; detail: string }, platform: NodeJS.Platform): string {
    if (answer.error === 'permission') { return 'macOS does not let this terminal control other applications. In System Settings → Privacy & Security → Accessibility, allow the terminal app, then try again.'; }
    if (answer.error === 'unavailable') { return platform === 'linux' ? `Desktop control needs the accessibility library: ${answer.detail}. On Debian and Ubuntu: sudo apt install python3-gi gir1.2-atspi-2.0` : answer.detail; }
    return answer.detail;
}

const isError = (value: unknown): value is { error: string; detail: string } => !!value && typeof value === 'object' && 'error' in value;

/** A name without the marks that are not seen: direction marks (Gmail's "Envoyer \u202A(Ctrl-Enter)\u202C"), zero-width spaces. */
export const plain = (text: string): string => text.replace(/[\u200B-\u200F\u202A-\u202E\u2060-\u2069\uFEFF]/g, '');
const plainWindow = (window: DesktopWindow): DesktopWindow => ({ ...window, title: plain(window.title ?? ''), app: plain(window.app ?? '') });
const plainElement = (element: DesktopElement): DesktopElement =>
    ({ ...element, name: plain(element.name ?? ''), ...(element.value !== undefined ? { value: plain(String(element.value)) } : {}) });

/** The window a name stands for: an id from `windows`, else a title or an application's name, whole or in part. */
export function matchWindow(windows: DesktopWindow[], wanted: string): DesktopWindow | string {
    const exact = windows.find(window => window.id === wanted);
    if (exact) { return exact; }
    const lower = wanted.toLowerCase().trim();
    const named = (test: (window: DesktopWindow) => boolean): DesktopWindow[] => windows.filter(test);
    for (const found of [named(w => w.title.toLowerCase() === lower), named(w => w.title.toLowerCase().includes(lower)), named(w => w.app.toLowerCase() === lower), named(w => w.app.toLowerCase().includes(lower))]) {
        if (found.length === 1) { return found[0]; }
        if (found.length > 1) { return `"${wanted}" matches ${found.length} windows: ${found.slice(0, 8).map(w => `${w.id} "${w.title}" (${w.app})`).join(', ')}. Give its id.`; }
    }
    return `No open window is called "${wanted}". Open ones: ${windows.slice(0, 15).map(w => `"${w.title || '(no title)'}" (${w.app})`).join(', ') || 'none'}.`;
}

/** One key press: a key, with the keys held down while it is pressed. */
export interface KeyPress { key: string; modifiers: ('ctrl' | 'shift' | 'alt' | 'meta')[] }

const KEY_NAMES: Record<string, string> = {
    enter: 'enter', return: 'enter', tab: 'tab', escape: 'escape', esc: 'escape', space: 'space', backspace: 'backspace', delete: 'delete', del: 'delete',
    up: 'up', down: 'down', left: 'left', right: 'right', arrowup: 'up', arrowdown: 'down', arrowleft: 'left', arrowright: 'right',
    home: 'home', end: 'end', pageup: 'pageup', pagedown: 'pagedown', pgup: 'pageup', pgdn: 'pagedown',
};
const MODIFIER_NAMES: Record<string, KeyPress['modifiers'][number]> = {
    ctrl: 'ctrl', control: 'ctrl', shift: 'shift', alt: 'alt', option: 'alt', opt: 'alt', cmd: 'meta', command: 'meta', meta: 'meta', win: 'meta', super: 'meta',
};

/**
 * Keys as the model writes them: a key or a combination (enter, ctrl+enter, shift+tab, cmd+a), several with spaces between
 * them (tab tab enter). Undefined when one of them is no key.
 */
export function parseKeys(text: string): KeyPress[] | undefined {
    const presses: KeyPress[] = [];
    for (const combination of text.trim().split(/\s+/).filter(Boolean)) {
        // The modifiers, then the key, which may itself be + (ctrl++)
        const match = /^((?:[a-z]+\+)*)(.+)$/i.exec(combination);
        if (!match) { return undefined; }
        const modifiers: KeyPress['modifiers'] = [];
        for (const name of match[1].split('+').filter(Boolean)) {
            const modifier = MODIFIER_NAMES[name.toLowerCase()];
            if (!modifier) { return undefined; }
            if (!modifiers.includes(modifier)) { modifiers.push(modifier); }
        }
        const lower = match[2].toLowerCase();
        const key = KEY_NAMES[lower] ?? (/^f(?:[1-9]|1[0-2])$/.test(lower) ? lower : [...match[2]].length === 1 ? lower : undefined);
        if (!key) { return undefined; }
        presses.push({ key, modifiers });
    }
    return presses.length && presses.length <= 20 ? presses : undefined;
}

/** Keys as a person reads them: ctrl+enter, tab tab. */
export const keysLine = (presses: readonly KeyPress[]): string => presses.map(press => [...press.modifiers, press.key].join('+')).join(' ');

/** Windows of a browser: they show their page once asked, and the model is told when it is not there yet. */
const BROWSERS = /chrome|chromium|msedge|edge|brave|vivaldi|opera|firefox|safari|arc\b/i;

/** Said of a browser behind other windows: bringing it forward takes the keyboard, so it is a step of its own. */
const COVERED = 'The page itself is not here: other windows cover this one, and a browser does not build a page nobody sees. Bring it to the front with arrange, then read it again.';

/** How long the list of windows is used again before it is asked for anew (one step lists them, the next reads one). */
const LISTED_MS = 3000;

/** A command line's program and the rest: "C:\Program Files\App\app.exe" --flag, or chrome https://… */
function splitCommand(command: string): { program: string; rest: string } | undefined {
    const trimmed = command.trim();
    const match = /^"([^"]+)"([\s\S]*)$/.exec(trimmed) ?? /^(\S+)([\s\S]*)$/.exec(trimmed);
    return match ? { program: match[1], rest: match[2] } : undefined;
}

/** Where Windows' own "start" finds a program named without its folder (App Paths): Chrome is there, not on the PATH. */
function appPath(name: string): string | undefined {
    const exe = /\.exe$/i.test(name) ? name : `${name}.exe`;
    for (const hive of ['HKCU', 'HKLM']) {
        const answer = spawnSync('reg', ['query', `${hive}\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\${exe}`, '/ve'], { encoding: 'utf8', windowsHide: true, timeout: 5000 });
        const value = answer.status === 0 ? /REG_(?:EXPAND_)?SZ\s+(.+)$/m.exec(answer.stdout ?? '')?.[1]?.trim().replace(/^"(.*)"$/, '$1') : undefined;
        if (value) { return value.replace(/%([^%]+)%/g, (all: string, key: string) => process.env[key] ?? all); }
    }
    return undefined;
}

export interface ResolvedProgram {
    /** The command line to run, its program written where it was found. */
    line: string;
    /** Where a program named without its folder was found: on the PATH, not in the project; on Windows, also in App Paths. */
    program?: string;
    /** What follows the program. */
    rest: string;
}

/** The command line with its program found, as a shell would not (App Paths) and as it must (not in the project). */
export function resolveProgram(command: string, project: string, platform: NodeJS.Platform = process.platform,
    find: { onPath(name: string): string | undefined; appPath(name: string): string | undefined } = { onPath: name => findProgram(name, project, process.env, platform), appPath }): ResolvedProgram {
    const parts = splitCommand(command);
    if (!parts) { return { line: command, rest: '' }; }
    if (!/^[\w.-]+$/.test(parts.program)) { return { line: command, rest: parts.rest }; }
    const program = find.onPath(parts.program) ?? (platform === 'win32' ? find.appPath(parts.program) : undefined);
    return program ? { line: `"${program}"${parts.rest}`, program, rest: parts.rest } : { line: command, rest: parts.rest };
}

/** Browsers, by their program's name: a program itself, not a script that may run anything (chrome.cmd). */
const BROWSER_PROGRAMS = /^(?:chrome|msedge|firefox|brave|opera|vivaldi|chromium|chromium-browser|google-chrome(?:-stable)?|microsoft-edge(?:-stable)?)(?:\.exe)?$/i;

/** A browser given only web addresses (http, https, mailto): the addresses, to start it with and no shell; undefined for anything else. */
export function addressesFor(program: string, rest: string): { program: string; addresses: string[] } | undefined {
    if (!BROWSER_PROGRAMS.test(program.split(/[\\/]/).pop() ?? '')) { return undefined; }
    const words = [...rest.matchAll(/"([^"]*)"|(\S+)/g)].map(match => match[1] ?? match[2]);
    return words.length && words.every(word => /^(?:https?:\/\/|mailto:)[^\s"]+$/i.test(word)) ? { program, addresses: words } : undefined;
}

/** Actions that do something to an element, not to its text (GTK gives labels clipboard and menu actions). */
const doing = (element: DesktopElement): string[] => element.actions.filter(action => !/^(?:clipboard|selection|link|menu)\./.test(action));

/** A path, as read shows it ([0/1]) or without its brackets. */
const PATH = /^\[?(\d+(?:\/\d+)*)\]?$/;
/** Whether an element is named by its path in the window, rather than by its name. */
export const isPath = (element: string): boolean => PATH.test(plain(element).trim());

/** The element a name stands for: a path from `read`, else a name; when several have it, the one that can be used. */
export function matchElement(elements: DesktopElement[], typed: string): DesktopElement | string {
    // A path as read shows it, [0/1], is the path 0/1
    const wanted = plain(typed).trim().replace(/^\[([\d/]+)\]$/, '$1');
    const lower = wanted.toLowerCase();
    // A bare number can be a name: the 7 of a calculator. In brackets, it is a path
    const key = /^\d+$/.test(plain(typed).trim()) ? elements.find(element => element.name.toLowerCase() === lower && doing(element).length) : undefined;
    const byPath = key ? undefined : elements.find(element => element.path === wanted);
    if (byPath) { return byPath; }
    const named = elements.filter(element => element.name.toLowerCase() === lower || (element.value ?? '').toLowerCase() === lower);
    const usable = named.filter(element => doing(element).length);
    const shown = usable.filter(element => !element.states.includes('hidden'));
    const choice = shown.length ? shown : usable.length ? usable : named;
    if (choice.length === 1) { return choice[0]; }
    if (choice.length > 1) { return `${choice.length} elements are called "${wanted}": ${choice.slice(0, 8).map(element => `[${element.path}] ${element.role}`).join(', ')}. Give its path.`; }
    const partial = elements.filter(element => element.name.toLowerCase().includes(lower) && doing(element).length);
    if (partial.length === 1) { return partial[0]; }
    return `Nothing in the window is called "${wanted}"${partial.length ? `; these have it in their name: ${partial.slice(0, 8).map(element => `[${element.path}] ${element.role} "${element.name}"`).join(', ')}` : ''}. Read the window to see its elements.`;
}

/** An element as one line: [0/1] button "Greet" (focused) · actions: click. */
export function elementLine(element: DesktopElement): string {
    const depth = element.path.split('/').length - 1;
    const value = element.value !== undefined ? ` = "${element.value.replace(/\s+/g, ' ').slice(0, 120)}"` : '';
    const states = element.states.length ? ` (${element.states.join(', ')})` : '';
    const actions = doing(element).length ? ` · ${[...new Set(doing(element))].join(', ')}` : '';
    return `${'  '.repeat(Math.min(depth, 12))}[${element.path}] ${element.role}${element.name ? ` "${element.name.replace(/\s+/g, ' ').slice(0, 120)}"` : ''}${value}${states}${actions}`;
}

/** What says the same thing in two reads of a window, wherever it is now: its role, name, value and states but the focus, and for a row, whether it is scrolled to. */
const sameness = (element: DesktopElement): string => JSON.stringify([element.role, element.name, element.value ?? '',
    element.states.filter(state => state !== 'focused' && !(state === 'hidden' && /item|row|cell/.test(element.role))).sort()]);

/** What a window shows that it did not before, and what it no longer shows. Moved elements are no change. */
export function windowChanges(before: readonly DesktopElement[], after: readonly DesktopElement[]): { shown: DesktopElement[]; gone: DesktopElement[] } {
    const without = (from: readonly DesktopElement[], others: readonly DesktopElement[]): DesktopElement[] => {
        const left = new Map<string, number>();
        for (const element of others) { const key = sameness(element); left.set(key, (left.get(key) ?? 0) + 1); }
        return from.filter(element => { const key = sameness(element); const count = left.get(key) ?? 0; if (count) { left.set(key, count - 1); } return !count && !isHolder(element); });
    };
    return { shown: without(after, before), gone: without(before, after) };
}

/** The elements that show a text, in their name or value, whatever its case and spaces. */
export function showing(elements: readonly DesktopElement[], text: string): DesktopElement[] {
    const fold = (value: string): string => plain(value).replace(/\s+/g, ' ').trim().toLowerCase();
    const wanted = fold(text);
    return elements.filter(element => fold(element.name).includes(wanted) || fold(element.value ?? '').includes(wanted));
}

/** What is beside an element: those with the same parent, such as the cells of its row, in the order of the window. */
function beside(elements: readonly DesktopElement[], found: readonly DesktopElement[]): DesktopElement[] {
    const parent = (path: string): string => path.slice(0, Math.max(0, path.lastIndexOf('/')));
    const kept = new Set<DesktopElement>(found);
    for (const one of found.slice(0, 20)) {
        const beside = elements.filter(element => parent(element.path) === parent(one.path));
        if (beside.length <= 30) { for (const element of beside) { kept.add(element); } }
        // A cell whose text is in an element of its own: the texts of the cells beside it
        const cell = parent(one.path);
        const cells = cell ? elements.filter(element => element.path.startsWith(`${parent(cell)}/`)) : [];
        if (cells.length <= 30) { for (const element of cells) { kept.add(element); } }
    }
    return elements.filter(element => kept.has(element));
}

/** Waits, or less when the request is stopped. */
const pause = (ms: number, signal: AbortSignal): Promise<void> => new Promise(resolve => {
    if (signal.aborted) { resolve(); return; }
    const done = (): void => { clearTimeout(timer); signal.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal.addEventListener('abort', done, { once: true });
});

/** Roles that only hold others: left out of what the model reads when they have no name, value or action. */
const HOLDERS = new Set(['panel', 'filler', 'grouping', 'section', 'pane', 'group', 'custom', 'unknown', 'layered pane', 'scroll pane', 'viewport', 'redundant object']);
const isHolder = (element: DesktopElement): boolean => HOLDERS.has(element.role) && !element.name && element.value === undefined && !doing(element).length;

/** The person's clipboard. Tests give their own. `write`: whether the text is on it. */
export interface DesktopClipboard { read(): Promise<string | undefined>; write(text: string): Promise<boolean> }
const SYSTEM_CLIPBOARD: DesktopClipboard = { read: () => clipboardText(), write: async text => !(await copyText(text)).sequence };
/** A point of a picture, x,y in its pixels (or in hundredths of it: 50%,20%), as parts of its width and height. */
export function pointIn(text: string, width: number, height: number): { x: number; y: number } | undefined {
    const match = /^[([]?\s*(\d+(?:\.\d+)?)(%?)\s*[,;\s]\s*(\d+(?:\.\d+)?)(%?)\s*[)\]]?$/.exec(text.trim());
    if (!match) { return undefined; }
    const [x, y] = [Number(match[1]) / (match[2] ? 100 : width), Number(match[3]) / (match[4] ? 100 : height)];
    return x >= 0 && x <= 1 && y >= 0 && y <= 1 ? { x, y } : undefined;
}

const SCROLLS = new Set(['up', 'down', 'left', 'right', 'top', 'bottom']);
const ARRANGES = /^(?:front|minimize|maximize|restore|close|left|right|\d{2,5}x\d{2,5})$/;

export class CliDesktop {
    private readonly started = new Set<ChildProcess>();
    /** Windows whose content may go to the model: read, or waited on, once the person allowed it. Steps in them say what changed. */
    private readonly seen = new Set<string>();
    /** What the model was shown in each window, by path: a path is taken only for the element it was shown there. */
    private readonly told = new Map<string, Map<string, string>>();
    /** The size of the last picture of each window, and of the window then: points are of that picture. */
    private readonly pictured = new Map<string, { width: number; height: number; of: number[] }>();
    /** Pictures taken and not yet given to the model. */
    private taken: Picture[] = [];
    /** The pictures the last steps took, for the host to show the model. */
    pictures(): Picture[] { return this.taken.splice(0); }
    /** Called before each step: the host watches for the stop key from then on. */
    using?: () => void;

    constructor(private readonly approve: CliApproval, private readonly platform: NodeJS.Platform = process.platform,
        private readonly bridge: BridgeRunner = bridgeRunner(platform), private readonly env: NodeJS.ProcessEnv = process.env,
        private readonly clipboard: DesktopClipboard = SYSTEM_CLIPBOARD) { }

    private async ask<T>(request: object, signal: AbortSignal): Promise<Answer<T>> {
        try { return await this.bridge(request, signal) as Answer<T>; }
        catch (error) { return { error: 'failed', detail: (error as Error).message }; }
    }

    /** The windows listed a moment ago: each step named its window by listing them all again. */
    private listed: { at: number; windows: DesktopWindow[] } | undefined;

    /** The open windows; `fresh`: listed now, not the list of a moment ago. */
    private async windows(signal: AbortSignal, fresh = false): Promise<DesktopWindow[] | string> {
        if (!fresh && this.listed && Date.now() - this.listed.at < LISTED_MS) { return this.listed.windows; }
        const listed = await this.ask<DesktopWindow[]>({ op: 'windows' }, signal);
        if (isError(listed)) { this.listed = undefined; return explain(listed, this.platform); }
        const windows = Array.isArray(listed) ? listed.map(plainWindow) : [];
        this.listed = { at: Date.now(), windows };
        return windows;
    }

    private async window(wanted: string | undefined, signal: AbortSignal): Promise<DesktopWindow | string> {
        if (!wanted) { return 'Name the window: its title, its application, or its id from desktop windows.'; }
        const recent = !!this.listed && Date.now() - this.listed.at < LISTED_MS;
        const windows = await this.windows(signal);
        const found = typeof windows === 'string' ? windows : matchWindow(windows, wanted);
        // Not among the windows of a moment ago: it may have opened since
        if (typeof found === 'string' && recent) {
            const now = await this.windows(signal, true);
            return typeof now === 'string' ? now : matchWindow(now, wanted);
        }
        return found;
    }

    /**
     * What a window shows. A window said to be gone may only have another id now (on macOS and Linux, its place in a
     * list, which changes as windows come and go): it is looked for again by its program and title, and `window`
     * takes its new id, for what is done next.
     */
    private async read(window: DesktopWindow, limit: number, signal: AbortSignal): Promise<{ elements: DesktopElement[]; more: number; covered?: boolean } | string> {
        let read = await this.ask<{ elements: DesktopElement[]; more: number; covered?: boolean }>({ op: 'read', window: window.id, limit }, signal);
        if (isError(read) && read.error === 'gone') {
            const now = await this.windows(signal, true);
            const same = typeof now === 'string' ? [] : now.filter(other => other.pid === window.pid && other.title === window.title);
            if (same.length === 1 && same[0].id !== window.id) {
                window.id = same[0].id;
                read = await this.ask<{ elements: DesktopElement[]; more: number }>({ op: 'read', window: window.id, limit }, signal);
            }
        }
        return isError(read) ? explain(read, this.platform) : { elements: (read.elements ?? []).map(plainElement), more: read.more ?? 0, ...(read.covered ? { covered: true } : {}) };
    }

    /** The model is shown these elements; `all`: the whole window, in place of what it was shown before. */
    private tell(window: DesktopWindow, elements: readonly DesktopElement[], all = false): void {
        const told = all ? new Map<string, string>() : this.told.get(window.id) ?? new Map<string, string>();
        for (const element of elements) { told.set(element.path, `${element.role} "${element.name}"`); }
        this.told.set(window.id, told);
    }

    /**
     * Why a path cannot be taken, or undefined when it can: it must be where the model was shown this element. One it made
     * up, or that now leads to another element (a dialog opened, a row went), could click anything.
     */
    private stray(window: DesktopWindow, element: DesktopElement, typed: string): string | undefined {
        if (plain(typed).trim().replace(PATH, '$1') !== element.path) { return undefined; }
        const shown = this.told.get(window.id)?.get(element.path);
        if (shown === undefined) { return `[desktop] Not done: [${element.path}] is not a path you were shown in this window. Read it, then take the path, or the name, from what it shows.`; }
        const now = `${element.role} "${element.name}"`;
        return shown === now ? undefined : `[desktop] Not done: at [${element.path}] there was the ${shown}, and now there is the ${now}. Read the window again.`;
    }

    /** The other windows of the same program, for what is not in this one (a dialog, details in a window of their own). */
    private async siblings(window: DesktopWindow, signal: AbortSignal): Promise<string> {
        const windows = await this.windows(signal);
        const others = typeof windows === 'string' ? [] : windows.filter(other => other.pid === window.pid && other.id !== window.id);
        return others.length ? `\nOther windows of this program: ${others.slice(0, 6).map(w => `${w.id} "${w.title || '(no title)'}"`).join(', ')}` : '';
    }

    async run(tool: DesktopTool, signal: AbortSignal): Promise<string> {
        this.using?.();
        if (tool.action === 'open') { return this.open(tool.launch ?? '', signal); }
        if (tool.action === 'windows') {
            if (!await this.approve('command', 'Desktop: list the open windows (their titles go to the model)')) { return 'Denied: the user did not approve listing the windows'; }
            const windows = await this.windows(signal, true);
            if (typeof windows === 'string') { return `[desktop] ${windows}`; }
            return windows.length ? `${windows.length} open window${windows.length === 1 ? '' : 's'}:\n${windows.map(w => `- ${w.id} "${w.title || '(no title)'}" · ${w.app || 'unknown app'}`).join('\n')}`
                : 'No window is open that the accessibility interface can see.';
        }
        if (tool.action === 'wait') { return this.wait(tool, signal); }
        if (tool.action === 'clipboard') { return this.useClipboard(tool.text); }
        const window = await this.window(tool.window, signal);
        if (typeof window === 'string') { return `[desktop] ${window}`; }
        const shown = `"${window.title || window.app}"`;
        if (tool.action === 'read') {
            if (!await this.approve('command', `Desktop: read the window ${shown} of ${window.app} (what it shows goes to the model)`)) { return 'Denied: the user did not approve reading the window'; }
            const read = await this.read(window, tool.text ? 5000 : 400, signal);
            if (typeof read === 'string') { return `[desktop] ${read}`; }
            if (tool.text) {
                this.seen.add(window.id);
                const found = showing(read.elements, tool.text);
                const near = beside(read.elements, found).filter(e => !isHolder(e));
                this.tell(window, near.slice(0, 120));
                return found.length ? [`"${tool.text}" in the window ${shown}, ${found.length} time${found.length === 1 ? '' : 's'}, with what is beside it:`, ...near.slice(0, 120).map(elementLine), ...(near.length > 120 ? [`… ${near.length - 120} more`] : [])].join('\n')
                    : `[desktop] "${tool.text}" does not show in the window ${shown}. Read it without text to see what it shows.${await this.siblings(window, signal)}`;
            }
            const lines = read.elements.filter(e => !isHolder(e)).map(elementLine);
            this.seen.add(window.id);
            this.tell(window, read.elements, true);
            // A browser builds what its page holds only once something asks: the first read can have its own bar and tabs only
            const noPage = BROWSERS.test(window.app) && !read.more && !read.elements.some(e => /document|web area/.test(e.role));
            return [`Window ${shown} (${window.app}, ${window.id}): ${lines.length} element${lines.length === 1 ? '' : 's'}. Act on one by its [path] or its name.`, ...lines,
                ...(read.more ? [`… ${read.more} more not read: read it with text, a word of what you look for, to find it`] : []),
                ...(read.covered ? [COVERED]
                    : noPage ? ['The page itself is not in what this browser shows yet: it builds it once asked. Read the window again in a moment.'] : [])].join('\n') + await this.siblings(window, signal);
        }
        if (tool.action === 'key') { return this.press(window, tool, signal); }
        if (tool.action === 'screenshot') { return this.screenshot(window, signal); }
        if (tool.at) { return this.point(window, tool, signal); }
        if (tool.action === 'arrange') { return this.arrange(window, tool.to ?? '', signal); }
        if (tool.action === 'scroll') { return this.scroll(window, tool, signal); }
        if (!tool.element) { return '[desktop] Name the element: its [path] from desktop read, or its name.'; }
        const read = await this.read(window, 2000, signal);
        if (typeof read === 'string') { return `[desktop] ${read}`; }
        const element = matchElement(read.elements, tool.element);
        if (typeof element === 'string') { return `[desktop] ${element}`; }
        const stray = this.stray(window, element, tool.element);
        if (stray) { return stray; }
        const what = `${element.role}${element.name ? ` "${element.name}"` : ''}`;
        const description = tool.action === 'type' ? `Desktop: type "${(tool.text ?? '').slice(0, 200)}" into the ${what} in ${shown}` : `Desktop: ${tool.action.replace('_', '-')} the ${what} in ${shown}`;
        const open = this.listed?.windows ?? [];
        const clicks = ['click', 'double_click', 'toggle', 'right_click'].includes(tool.action);
        // A right-click only opens a menu: what is chosen in it is a click of its own
        const risk = clicks && tool.action !== 'right_click' ? riskyControl(element) : undefined;
        if (!await this.allowed(description, risk, read.elements)) { return `Denied: the user did not approve the desktop action`; }
        if (signal.aborted) { return 'Stopped'; }
        const done = await this.ask<{ ok: boolean; element?: DesktopElement }>({ op: 'act', window: window.id, path: element.path, action: tool.action, text: tool.text ?? '' }, signal);
        // A click can open or close a window (Send closes Gmail's compose window): the next step lists them again
        this.listed = undefined;
        if (isError(done)) { return `[desktop] Could not ${tool.action.replace('_', '-')} the ${what}: ${explain(done, this.platform)}`; }
        const after = done.element ? `\nNow: ${elementLine({ ...plainElement(done.element), path: element.path }).trim()}` : '';
        if (done.element) { this.tell(window, [{ ...plainElement(done.element), path: element.path }]); }
        const verb = { click: 'Clicked', right_click: 'Right-clicked', double_click: 'Double-clicked', type: 'Typed into', focus: 'Focused', toggle: 'Toggled' }[tool.action as 'click' | 'right_click' | 'double_click' | 'type' | 'focus' | 'toggle'];
        return `${verb} the ${what} in ${shown}.${after}\n${await this.changesAfter(window, read.elements, clicks, signal, done.element && element.path)}${await this.opened(window, open, signal)}`;
    }

    /** Takes a picture of a window, that window only. Undefined, or why it could not. */
    private async takePicture(window: DesktopWindow, signal: AbortSignal): Promise<string | { width: number; height: number }> {
        const done = await this.ask<{ ok: boolean; data: string; type: string; width: number; height: number; of: number[] }>({ op: 'picture', window: window.id, most: 1280 }, signal);
        if (isError(done)) { this.pictured.delete(window.id); return explain(done, this.platform); }
        this.pictured.set(window.id, { width: done.width, height: done.height, of: done.of });
        // One picture a reply is enough: the last
        this.taken = [{ url: `data:${done.type};base64,${done.data}`, what: `the window "${window.title || window.app}" (${done.width}x${done.height})` }];
        return done;
    }

    private async screenshot(window: DesktopWindow, signal: AbortSignal): Promise<string> {
        const shown = `"${window.title || window.app}"`;
        if (this.platform !== 'win32') { return '[desktop] Pictures of a window are taken on Windows only, for now. Use read.'; }
        if (!await this.approve('command', `Desktop: take a picture of the window ${shown} (it goes to the model)`)) { return 'Denied: the user did not approve the picture'; }
        if (signal.aborted) { return 'Stopped'; }
        const done = await this.takePicture(window, signal);
        return typeof done === 'string' ? `[desktop] No picture could be taken: ${done}`
            : `The picture of the window ${shown} follows, ${done.width}x${done.height}. Act on a point of it with at: x,y in its pixels, and say what is there in element.`;
    }

    /** A step at a point of the last picture: what it does is told by what the model says is there, and what the system says. */
    private async point(window: DesktopWindow, tool: DesktopTool, signal: AbortSignal): Promise<string> {
        const last = this.pictured.get(window.id);
        if (!last) { return '[desktop] Not done: a point is of a picture of this window. Take one first, with screenshot.'; }
        const at = pointIn(tool.at ?? '', last.width, last.height);
        const end = tool.action === 'drag' ? pointIn(tool.to ?? '', last.width, last.height) : undefined;
        if (!at || (tool.action === 'drag' && !end)) { return `[desktop] "${(at ? tool.to ?? '' : tool.at ?? '').slice(0, 40)}" is no point of the picture: give x,y in its pixels, within ${last.width}x${last.height}.`; }
        if (tool.action === 'scroll' && !['up', 'down'].includes(tool.to ?? '')) { return '[desktop] At a point, scroll goes up or down.'; }
        if (tool.action === 'type' && /[\r\n]/.test(tool.text ?? '')) { return '[desktop] At a point, type takes one line: press enter with key for the next, as it may send.'; }
        const shown = `"${window.title || window.app}"`;
        const under = await this.ask<{ role?: string; name?: string }>({ op: 'under', window: window.id, ...at }, signal);
        // What only holds the rest (the page, the drawing) has the name of the whole
        const named = isError(under) || !under.name || /^(?:document|pane|window|custom|group|image)$/.test(under.role ?? '') ? '' : plain(under.name);
        const clicks = ['click', 'double_click'].includes(tool.action);
        const risk = !clicks ? undefined : !tool.element && !named ? 'Nothing says what is there.'
            : [tool.element ?? '', named].filter(Boolean).map(name => riskyControl({ path: '', role: 'button', name, states: [], actions: [] })).find(Boolean);
        const what = `${tool.action.replace('_', '-')}${tool.action === 'scroll' ? ` ${tool.to}` : tool.action === 'type' ? ` "${(tool.text ?? '').slice(0, 200)}"` : ''} at ${tool.at}${tool.action === 'drag' ? ` to ${tool.to}` : ''}${tool.element ? ` (${tool.element.slice(0, 80)})` : ''}${named && named !== tool.element ? `, on ${under && 'role' in under ? `the ${under.role} ` : ''}"${named.slice(0, 80)}"` : ''}`;
        if (!await this.allowed(`Desktop: ${what} in ${shown}`, risk, [])) { return 'Denied: the user did not approve the desktop action'; }
        if (signal.aborted) { return 'Stopped'; }
        const done = await this.ask<{ ok: boolean }>({ op: 'point', window: window.id, kind: tool.action, ...at, ...(end ? { toX: end.x, toY: end.y } : {}), to: tool.to ?? '', text: tool.text ?? '', of: last.of }, signal);
        this.listed = undefined;
        if (isError(done)) { return `[desktop] Could not ${what}: ${explain(done, this.platform)}`; }
        await pause(400, signal);
        const now = await this.takePicture(window, signal);
        return `Done: ${what} in ${shown}. ${typeof now === 'string' ? `No picture after it: ${now}` : `The picture after it follows, ${now.width}x${now.height}.`}${await this.opened(window, [window], signal)}`;
    }

    /** Moves, resizes or closes a window. Closing is asked every time: what is not saved in it can be lost. */
    private async arrange(window: DesktopWindow, to: string, signal: AbortSignal): Promise<string> {
        if (!ARRANGES.test(to)) { return `[desktop] "${to.slice(0, 40)}" is no way to arrange a window: front, minimize, maximize, restore, close, left, right (a half of the screen), or a size such as 800x600.`; }
        const shown = `"${window.title || window.app}"`;
        const what = { front: 'bring to the front', left: 'move to the left half of the screen', right: 'move to the right half of the screen' }[to] ?? (/x/.test(to) && /^\d/.test(to) ? `resize to ${to}` : to);
        if (!await this.allowed(`Desktop: ${what}: the window ${shown}`, to === 'close' ? 'What is not saved in it may be lost.' : undefined, [])) { return 'Denied: the user did not approve the desktop action'; }
        if (signal.aborted) { return 'Stopped'; }
        const before = this.seen.has(window.id) && to !== 'close' && to !== 'minimize' ? await this.read(window, 2000, signal) : undefined;
        const done = await this.ask<{ ok: boolean }>({ op: 'arrange', window: window.id, to }, signal);
        this.listed = undefined;
        if (isError(done)) { return `[desktop] Could not ${what}: ${explain(done, this.platform)}`; }
        if (to === 'close') {
            const now = await this.windows(signal, true);
            const open = typeof now !== 'string' && now.some(other => other.id === window.id);
            return open ? `${shown} is still open: it may ask something first. Read it.` : `Closed the window ${shown}.`;
        }
        return `Done: ${what}, the window ${shown}.${before && typeof before !== 'string' ? `\n${await this.changesAfter(window, before.elements, false, signal)}` : ''}`;
    }

    /** Scrolls a window, or what an element is in; without `to`, until the element shows. */
    private async scroll(window: DesktopWindow, tool: DesktopTool, signal: AbortSignal): Promise<string> {
        const to = tool.to ?? '';
        if (to && !SCROLLS.has(to)) { return `[desktop] "${to.slice(0, 40)}" is no way to scroll: up, down, left, right, top or bottom.`; }
        const read = await this.read(window, 2000, signal);
        if (typeof read === 'string') { return `[desktop] ${read}`; }
        const element = tool.element ? matchElement(read.elements, tool.element) : undefined;
        if (typeof element === 'string') { return `[desktop] ${element}`; }
        const stray = element && this.stray(window, element, tool.element!);
        if (stray) { return stray; }
        const shown = `"${window.title || window.app}"`;
        const what = element ? `${to ? `${to}, at the` : 'to the'} ${element.role}${element.name ? ` "${element.name}"` : ''}` : to;
        if (!await this.approve('command', `Desktop: scroll ${what} in ${shown}`)) { return 'Denied: the user did not approve the desktop action'; }
        if (signal.aborted) { return 'Stopped'; }
        const done = await this.ask<{ ok: boolean; at?: number }>({ op: 'act', window: window.id, path: element?.path ?? '', action: 'scroll', text: to }, signal);
        if (isError(done)) { return `[desktop] Could not scroll: ${explain(done, this.platform)}`; }
        const at = done.at === undefined || done.at < 0 ? '' : done.at >= 100 ? ', to the end' : done.at <= 0 ? ', to the start' : `, at ${done.at} %`;
        // What only comes into view was told already, by its path: what matters is what was loaded
        const inView = (elements: readonly DesktopElement[]): DesktopElement[] => elements.map(one => ({ ...one, states: one.states.filter(state => state !== 'hidden') }));
        return `Scrolled ${what} in ${shown}${at}.\n${await this.changesAfter(window, inView(read.elements), true, signal, undefined, inView)}`;
    }

    /** Reads the clipboard, or puts a text on it. Reading is asked every time: anything the person copied can be on it. */
    private async useClipboard(text: string | undefined): Promise<string> {
        if (text !== undefined) {
            if (!await this.approve('command', `Desktop: put on the clipboard, in place of what is on it: "${text.slice(0, 200)}"`)) { return 'Denied: the user did not approve using the clipboard'; }
            return await this.clipboard.write(text) ? 'It is on the clipboard: paste it with key ctrl+v (cmd+v on macOS) in the field that has the focus.' : '[desktop] The clipboard could not be written on this computer.';
        }
        if (!await this.approve('command', 'Desktop: read the clipboard (what is on it goes to the model)\nAnything you copied can be on it, a password too.', true)) { return 'Denied: the user did not approve reading the clipboard'; }
        const held = await this.clipboard.read();
        return held === undefined ? '[desktop] The clipboard cannot be read on this computer.' : held.trim() ? `On the clipboard:\n${held.slice(0, 20_000)}${held.length > 20_000 ? '\n… cut here' : ''}` : 'There is no text on the clipboard.';
    }

    /** Whether a step may go: one with a `risk` is asked every time, saying why and what is filled in around it. */
    private allowed(description: string, risk: string | undefined, elements: readonly DesktopElement[]): Promise<boolean> {
        if (!risk) { return this.approve('command', description); }
        return this.approve('command', [description, risk, ...filledFields(elements)].join('\n'), true);
    }

    /**
     * Presses keys in a window (a shortcut, Enter to send, Escape to close), on an element of it when one is named. Keys go
     * to the window in front: the helper brings this one to the front first, and presses nothing when it cannot.
     */
    private async press(window: DesktopWindow, tool: DesktopTool, signal: AbortSignal): Promise<string> {
        const keys = parseKeys(tool.keys ?? '');
        if (!keys) {
            return `[desktop] "${(tool.keys ?? '').slice(0, 60)}" is not keys to press: give a key or a combination, such as enter, tab, escape, ctrl+enter or shift+tab, several with spaces between them (tab tab enter).`;
        }
        let element: DesktopElement | undefined;
        // What has the focus tells what some keys do: the window is read for them, and when an element is named
        const read = tool.element || riskyKeys(keys, undefined) || this.seen.has(window.id) ? await this.read(window, 2000, signal) : undefined;
        if (typeof read === 'string') { return `[desktop] ${read}`; }
        if (tool.element && read) {
            const found = matchElement(read.elements, tool.element);
            if (typeof found === 'string') { return `[desktop] ${found}`; }
            const stray = this.stray(window, found, tool.element);
            if (stray) { return stray; }
            element = found;
        }
        const shown = `"${window.title || window.app}"`;
        const where = element ? ` on the ${element.role}${element.name ? ` "${element.name}"` : ''}` : '';
        const pressed = keysLine(keys);
        const open = this.listed?.windows ?? [];
        // Of those with the focus (a window, its page, a field in it), the last is the innermost
        const risk = riskyKeys(keys, element ?? read?.elements.filter(one => one.states.includes('focused')).pop());
        if (!await this.allowed(`Desktop: press ${pressed} in ${shown}${where}`, risk, read?.elements ?? [])) { return 'Denied: the user did not approve the desktop action'; }
        if (signal.aborted) { return 'Stopped'; }
        const done = await this.ask<{ ok: boolean; element?: DesktopElement }>({ op: 'keys', window: window.id, path: element?.path ?? '', keys }, signal);
        this.listed = undefined;
        if (isError(done)) { return `[desktop] Could not press ${pressed}: ${explain(done, this.platform)}`; }
        const after = element && done.element ? `\nNow: ${elementLine({ ...plainElement(done.element), path: element.path }).trim()}` : '';
        return `Pressed ${pressed} in ${shown}${where}.${after}\n${read ? await this.changesAfter(window, read.elements, true, signal, done.element && element?.path) : 'Read the window to see what it did.'}${await this.opened(window, open, signal)}`;
    }

    /**
     * What a step changed in the window, so that it is checked without another step: what shows now and did not before, and
     * what is gone. Only in a window the model may see (seen). `settle`: until it changed and stays so, 1.5 seconds
     * when nothing does; where a read takes long (not Windows), one read. `told`: the element whose state is said already.
     */
    private async changesAfter(window: DesktopWindow, before: readonly DesktopElement[], settle: boolean, signal: AbortSignal, told?: string, as = (elements: readonly DesktopElement[]): readonly DesktopElement[] => elements): Promise<string> {
        if (!this.seen.has(window.id)) { return 'Read the window again to see what changed.'; }
        const started = Date.now();
        let last: string | undefined;
        for (;;) {
            const read = await this.ask<{ elements: DesktopElement[] }>({ op: 'read', window: window.id, limit: 2000 }, signal);
            if (signal.aborted) { return 'Stopped'; }
            if (isError(read)) { return read.error === 'gone' ? 'The window closed.' : 'Read the window again to see what changed.'; }
            const others = (elements: readonly DesktopElement[]): DesktopElement[] => elements.filter(element => element.path !== told);
            const { shown, gone } = windowChanges(others(before), others(as((read.elements ?? []).map(plainElement))));
            const now = JSON.stringify([shown.map(sameness), gone.length]);
            const changed = shown.length + gone.length > 0;
            if (!settle || this.platform !== 'win32' || (changed && now === last) || Date.now() - started > (changed ? 3000 : 1500)) {
                if (!changed) { return 'Nothing else changed in the window so far. If it takes time, wait for the text that should show.' + await this.siblings(window, signal); }
                this.tell(window, shown.slice(0, 25));
                const lines = shown.slice(0, 25).map(element => elementLine(element).trim());
                const left = gone.filter(element => element.name || element.value).slice(0, 10).map(element => `${element.role} "${(element.name || element.value || '').replace(/\s+/g, ' ').slice(0, 80)}"`);
                return [...(lines.length ? [`Now in the window:`, ...lines, ...(shown.length > 25 ? [`… ${shown.length - 25} more: read the window`] : [])] : []),
                    ...(left.length ? [`No longer there: ${left.join(', ')}${gone.length > left.length ? ` and ${gone.length - left.length} more` : ''}`] : [])].join('\n') || 'The window changed: read it again.';
            }
            last = now;
            await pause(250, signal);
        }
    }

    /** The windows of the same program that opened since `before` (a dialog, a message to write). Where listing them is quick: on Windows. */
    private async opened(window: DesktopWindow, before: readonly DesktopWindow[], signal: AbortSignal): Promise<string> {
        if (this.platform !== 'win32' || !before.length || signal.aborted) { return ''; }
        const now = await this.windows(signal, true);
        const added = typeof now === 'string' ? [] : now.filter(other => other.pid === window.pid && !before.some(old => old.id === other.id));
        return added.length ? `\nOpened: ${added.slice(0, 5).map(w => `${w.id} "${w.title || '(no title)'}"`).join(', ')}` : '';
    }

    /** Waits until a text shows in a window, or the window itself opens (`gone`: until it is not there any more). */
    private async wait(tool: DesktopTool, signal: AbortSignal): Promise<string> {
        const { text, gone } = tool;
        if (text && isPath(text) && text.includes('[')) { return `[desktop] ${text} is a path: wait takes a text that should show in the window, such as a word of a message.`; }
        const wanted = tool.window ?? '';
        const most = Math.min(60, Math.max(0, tool.seconds ?? 10));
        const what = text ? `"${text.slice(0, 120)}" ${gone ? 'to go from' : 'in'} the window "${wanted}"` : `the window "${wanted}" to ${gone ? 'close' : 'open'}`;
        if (!await this.approve('command', `Desktop: wait for ${what}${text ? ' (what it shows goes to the model)' : ''}`)) { return 'Denied: the user did not approve waiting for the window'; }
        const started = Date.now();
        const after = (): string => `${((Date.now() - started) / 1000).toFixed(1)} s`;
        for (;;) {
            if (signal.aborted) { return 'Stopped'; }
            const windows = await this.windows(signal, true);
            if (typeof windows === 'string') { return `[desktop] ${windows}`; }
            const window = matchWindow(windows, wanted);
            const missing = typeof window === 'string' && /^No open window/.test(window);
            if (typeof window === 'string' && !missing) { if (!text && !gone) { return `Open after ${after()}: ${window}`; } if (!gone || text) { return `[desktop] ${window}`; } }
            if (missing && gone) { return text ? `The window "${wanted}" closed, after ${after()}.` : `Closed after ${after()}.`; }
            let found: DesktopElement[] = [];
            if (typeof window !== 'string') {
                if (!text && !gone) { return `Open after ${after()}: ${window.id} "${window.title}" (${window.app}). Read it with desktop read.`; }
                if (text) {
                    const read = await this.read(window, 2000, signal);
                    if (typeof read !== 'string') {
                        if (read.covered) { return `[desktop] ${COVERED}`; }
                        this.seen.add(window.id);
                        found = showing(read.elements, text);
                        if (gone ? !found.length : found.length) {
                            this.tell(window, found.slice(0, 8));
                            return gone ? `"${text}" is not shown any more, after ${after()}.` : [`Shown after ${after()}:`, ...found.slice(0, 8).map(element => elementLine(element).trim()), ...(found.length > 8 ? [`… ${found.length - 8} more`] : [])].join('\n');
                        }
                    }
                }
            }
            if (Date.now() - started >= most * 1000) {
                if (missing) { return `[desktop] After ${most} s: ${window as string}`; }
                return gone ? `[desktop] Still there after ${most} s${found.length ? `: ${elementLine(found[0]).trim()}` : '.'}` : `[desktop] "${text}" does not show in the window after ${most} s. Read the window to see what it shows.${typeof window === 'string' ? '' : await this.siblings(window, signal)}`;
            }
            await pause(this.platform === 'win32' ? 300 : 1000, signal);
        }
    }

    /**
     * Starts the program to test, without waiting for it; it ends with Codico. Accessibility is on for it. It runs as the
     * person, outside the sandbox, so it is asked every time. That goes for a browser opening a web address too: text read
     * in a window could ask for one that carries what was read away. A browser given only web addresses is started
     * directly, without a shell, which would read the & of an address as the start of another command.
     */
    private async open(command: string, signal: AbortSignal): Promise<string> {
        if (!command.trim()) { return '[desktop] Give the command that starts the program.'; }
        const resolved = resolveProgram(command, process.cwd(), this.platform);
        const browsing = resolved.program ? addressesFor(resolved.program, resolved.rest) : undefined;
        const description = `Desktop: start the program ${command}\nIt runs as you, outside the sandbox, until Codico ends.`;
        if (!await this.approve('command', description, true)) { return 'Denied: the user did not approve starting the program'; }
        const env: NodeJS.ProcessEnv = { ...this.env, QT_LINUX_ACCESSIBILITY_ALWAYS_ON: '1', QT_ACCESSIBILITY: '1' };
        // Editors and terminals turn accessibility off for what they start (VS Code: NO_AT_BRIDGE=1).
        delete env.NO_AT_BRIDGE;
        if (env.GTK_A11Y === 'none') { delete env.GTK_A11Y; }
        // What was open before: a program already running (a browser, an editor) may take the work of the one started
        const before = await this.windows(signal, true);
        const options = { cwd: process.cwd(), env, stdio: 'ignore' as const, windowsHide: false, detached: this.platform !== 'win32' };
        const child = browsing ? spawn(browsing.program, browsing.addresses, options) : spawn(resolved.line, { ...options, shell: true });
        this.started.add(child);
        this.listed = undefined;
        child.on('exit', () => this.started.delete(child));
        const failed = await new Promise<string | undefined>(resolve => { child.once('error', error => resolve(error.message)); setTimeout(() => resolve(undefined), 300); });
        if (failed) { return `[desktop] Could not start it: ${failed}`; }
        // Its windows, once it shows them (a few seconds at most).
        for (let waited = 0; waited < 8000 && !signal.aborted; waited += 500) {
            await new Promise(resolve => setTimeout(resolve, 500));
            const windows = await this.windows(signal, true);
            if (typeof windows === 'string') { return `Started it (process ${child.pid}), but its windows cannot be seen: ${windows}`; }
            const own = windows.filter(window => window.pid === child.pid || (child.pid !== undefined && descendantOf(window.pid, child.pid)));
            if (own.length) { return `Started it (process ${child.pid}). Its window${own.length === 1 ? '' : 's'}: ${own.map(w => `${w.id} "${w.title || '(no title)'}"`).join(', ')}. Read it with desktop read.`; }
            if (child.exitCode !== null && child.exitCode !== 0) { return `[desktop] It ended at once (exit code ${child.exitCode}).`; }
            if (child.exitCode === 0) {
                // Ended at once without a fault: the program already running took it, in a window that opened or changed
                const changed = typeof before === 'string' ? [] : windows.filter(window => !before.some(old => old.id === window.id && old.title === window.title));
                if (changed.length) {
                    return `It handed its work to the program already running, and ended. New or changed window${changed.length === 1 ? '' : 's'}: ${changed.slice(0, 5).map(w => `${w.id} "${w.title || '(no title)'}" (${w.app})`).join(', ')}. Read it with desktop read.`;
                }
            }
        }
        if (child.exitCode === 0) { return 'It ended at once without a fault: a program already running may have taken its work. List the windows with desktop windows to find it.'; }
        return `Started it (process ${child.pid}); no window of it can be seen yet. List the windows with desktop windows in a moment.`;
    }

    /** The programs it started end, as Codico does, and so does the helper kept running. */
    stopAll(): void {
        this.bridge.close?.();
        for (const child of this.started) {
            if (child.exitCode !== null || !child.pid) { continue; }
            if (this.platform === 'win32') { killWindowsTree(child.pid, true); }
            else { try { process.kill(-child.pid, 'SIGTERM'); } catch { child.kill(); } }
        }
        this.started.clear();
    }
}

/** On Linux, whether a process descends from another (a shell started the program). */
function descendantOf(pid: number, ancestor: number): boolean {
    if (process.platform !== 'linux') { return false; }
    let current = pid;
    for (let depth = 0; depth < 6 && current > 1; depth++) {
        try {
            const status = fs.readFileSync(`/proc/${current}/stat`, 'utf8');
            current = Number(status.slice(status.lastIndexOf(')') + 2).split(' ')[1]);
            if (current === ancestor) { return true; }
        } catch { return false; }
    }
    return false;
}
