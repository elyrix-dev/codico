/**
 * Slash commands of your own: a Markdown file whose text is sent when you type its name. The project's are in
 * .codico/commands, and in Claude Code's .claude/commands; yours, for every project, in ~/.codico/commands and
 * ~/.claude/commands. The first of a name wins, in that order. A file in a folder has the folder in its name:
 * git/commit.md is /git:commit.
 *
 * Its header, between --- lines, may say:
 *   description     what the / menu shows (otherwise its first line)
 *   argument-hint   what to type after its name, shown in the menu: [issue] [priority]
 *   model           the model that answers it, an ID as /model takes
 *   allowed-tools   the only tools its request may use, by Codico's names or Claude Code's (Read, Grep, Edit, Bash…);
 *                   Bash(git add:*) lets it run only that command, with anything after it
 *
 * In its text, $ARGUMENTS is what was typed after its name, and $1, $2… each word of it ("quoted words" are one).
 * !`git status` runs that command first, as a command the model runs (shown, and asked as the mode says), and its
 * output takes its place. @path attaches the file, as when you type it. Only you run them: the model is not told of them.
 *
 * This module is the format and the rules; the agent runs them (StandaloneAgent.prepareCommand).
 */
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { parseFrontmatter } from '../userExtensions';
import { codicoHome } from './projectContext';

export interface CommandFile {
    /** What is typed after the /: commit, git:commit. */
    name: string;
    description: string;
    /** What to type after its name (argument-hint). */
    hint?: string;
    /** The model that answers it. */
    model?: string;
    /** The only tools its request may use (allowed-tools), as written. */
    tools?: string[];
    /** Whether its text takes what is typed after its name ($ARGUMENTS, $1…): the menu then waits for it. */
    takesArguments: boolean;
    /** Its text, without the header. */
    text: string;
    /** The file, as shown: .codico/commands/git/commit.md, ~/.claude/commands/review.md. */
    path: string;
}

/** A file that is no command, and why. `name`: the command it would have been. */
export interface CommandProblem { name?: string; path: string; problem: string }

export interface CommandFiles { commands: CommandFile[]; problems: CommandProblem[] }

export const MAX_COMMANDS = 100;
const MAX_TEXT = 50_000;
const MAX_BYTES = 200_000;
/** Folders in folders: git/commit.md is 2 deep. */
const MAX_DEPTH = 3;
const MAX_FILES_PER_FOLDER = 300;
const SEGMENT = /^[a-z0-9][a-z0-9_-]{0,39}$/;

/** Claude Code's own folder. */
function claudeHome(): string { return process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'); }

/**
 * A folder as messages show it, with / between its names: ~/… in the home folder. Compared as the file system names
 * them: Windows can give a folder its short name (C:\Users\RUNNER~1) where the home folder has its long one.
 */
function shownFolder(folder: string): string {
    const real = (at: string): string => { try { return fs.realpathSync.native(at); } catch { return path.resolve(at); } };
    const slashed = (at: string): string => at.split(path.sep).join('/');
    const inside = path.relative(real(os.homedir()), real(folder));
    return inside && !inside.startsWith('..') && !path.isAbsolute(inside) ? `~/${slashed(inside)}` : slashed(folder);
}

/**
 * Where command files are read, the first of a name winning: the project's, then yours; in each, Codico's folder, then
 * Claude Code's. `root`: nothing from it down to the folder may be a link.
 */
export function commandFolders(workspace: string): { root: string; relative: string; shown: string }[] {
    const home = codicoHome();
    const claude = claudeHome();
    return [
        { root: workspace, relative: '.codico/commands', shown: '.codico/commands' },
        { root: workspace, relative: '.claude/commands', shown: '.claude/commands' },
        { root: home, relative: 'commands', shown: shownFolder(path.join(home, 'commands')) },
        { root: claude, relative: 'commands', shown: shownFolder(path.join(claude, 'commands')) },
    ];
}

/** Whether every step from `root` to the folder is a folder itself, not a link to one elsewhere. */
function noLinks(root: string, relative: string): boolean {
    let current = root;
    for (const segment of relative.split('/')) {
        current = path.join(current, segment);
        try { if (!fs.lstatSync(current).isDirectory()) { return false; } } catch { return false; }
    }
    return true;
}

/** The .md files of a folder and of the folders in it, with the names of the folders each is in. No link is followed. */
function markdownFiles(folder: string, within: string[] = []): { file: string; names: string[] }[] {
    let entries: fs.Dirent[];
    try { entries = fs.readdirSync(folder, { withFileTypes: true }); } catch { return []; }
    const found: { file: string; names: string[] }[] = [];
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (found.length >= MAX_FILES_PER_FOLDER) { break; }
        if (entry.isDirectory() && within.length + 1 < MAX_DEPTH && !entry.name.startsWith('.')) {
            found.push(...markdownFiles(path.join(folder, entry.name), [...within, entry.name]));
        } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
            found.push({ file: path.join(folder, entry.name), names: [...within, entry.name.replace(/\.md$/i, '')] });
        }
    }
    return found.slice(0, MAX_FILES_PER_FOLDER);
}

/** allowed-tools as a list: `Read, Bash(git add:*)`, `[Read, Grep]`, or a list of `- Read` lines (already joined). */
export function toolList(value: string): string[] {
    const inner = value.trim().replace(/^\[([\s\S]*)\]$/, '$1');
    const items: string[] = [];
    let depth = 0;
    let current = '';
    for (const char of inner) {
        if (char === '(') { depth++; } else if (char === ')') { depth = Math.max(0, depth - 1); }
        if (char === ',' && depth === 0) { items.push(current); current = ''; continue; }
        current += char;
    }
    items.push(current);
    return items.map(item => item.trim().replace(/^(["'])(.*)\1$/, '$2').trim()).filter(Boolean);
}

/** One command file, `names`: its folders and its own name. */
export function parseCommandFile(text: string, names: string[], shown: string): { command: CommandFile } | { problem: CommandProblem } {
    const parts = names.map(part => part.toLowerCase());
    const bad = parts.find(part => !SEGMENT.test(part));
    if (bad !== undefined) {
        return { problem: { path: shown, problem: `"${bad}" cannot be in a command's name: it takes letters, digits, - and _ (40 at most), and starts with a letter or a digit` } };
    }
    const name = parts.join(':');
    const { fields, body } = parseFrontmatter(text);
    if (!body) { return { problem: { name, path: shown, problem: 'it has no text after its header' } }; }
    if (body.length > MAX_TEXT) {
        return { problem: { name, path: shown, problem: `its text is ${body.length.toLocaleString('en-US')} characters, more than the ${MAX_TEXT.toLocaleString('en-US')} a command takes` } };
    }
    const firstLine = body.split('\n').find(line => line.trim())?.replace(/^#+\s*/, '').trim() ?? '';
    const model = fields.model?.trim();
    // An empty list limits nothing: the request has the conversation's tools
    const tools = fields['allowed-tools'] !== undefined ? toolList(fields['allowed-tools']) : [];
    const command: CommandFile = {
        name,
        description: (fields.description || firstLine).replace(/\s+/g, ' ').trim().slice(0, 200),
        hint: fields['argument-hint']?.replace(/\s+/g, ' ').trim().slice(0, 80) || undefined,
        // "inherit": the conversation's own, as when none is named
        model: model && !/^(?:inherit|default)$/i.test(model) ? model : undefined,
        tools: tools.length ? tools : undefined,
        takesArguments: /\$(?:ARGUMENTS\b|\d)/.test(body),
        text: body,
        path: shown,
    };
    return { command };
}

/**
 * The command files of the project and yours, by name. `reserved`: names that are taken, and by what (Codico's own
 * commands, the project's skills): a file cannot have them.
 */
export function loadCommands(workspace: string, reserved: ReadonlyMap<string, string> = new Map()): CommandFiles {
    const commands = new Map<string, CommandFile>();
    const problems: CommandProblem[] = [];
    // The project can be the home folder: its folders are then read once
    const read = new Set<string>();
    for (const { root, relative, shown } of commandFolders(workspace)) {
        const folder = path.join(root, relative);
        if (!noLinks(root, relative)) { continue; }
        let real: string;
        try { real = fs.realpathSync.native(folder); } catch { continue; }
        const key = process.platform === 'win32' || process.platform === 'darwin' ? real.toLowerCase() : real;
        if (read.has(key)) { continue; }
        read.add(key);
        for (const { file, names } of markdownFiles(folder)) {
            const at = `${shown}/${path.relative(folder, file).split(path.sep).join('/')}`;
            let text: string;
            try {
                if (fs.statSync(file).size > MAX_BYTES) { problems.push({ path: at, problem: `it is larger than ${MAX_BYTES / 1000} kB` }); continue; }
                text = fs.readFileSync(file, 'utf8');
            } catch { continue; }
            const parsed = parseCommandFile(text, names, at);
            if ('problem' in parsed) { problems.push(parsed.problem); continue; }
            const { command } = parsed;
            const taken = reserved.get(command.name);
            if (taken) { problems.push({ name: command.name, path: at, problem: `/${command.name} is ${taken}: rename the file` }); continue; }
            const earlier = commands.get(command.name);
            if (earlier) { problems.push({ name: command.name, path: at, problem: `${earlier.path} has the same name, and is the one that runs` }); continue; }
            if (commands.size >= MAX_COMMANDS) { problems.push({ name: command.name, path: at, problem: `only the first ${MAX_COMMANDS} commands are read` }); continue; }
            commands.set(command.name, command);
        }
    }
    return { commands: [...commands.values()].sort((a, b) => a.name.localeCompare(b.name)), problems };
}

/** The command file a message calls, and what is typed after its name; undefined when it calls none. */
export function invokedCommand(message: string, commands: readonly CommandFile[]): { command: CommandFile; args: string } | undefined {
    const match = /^\/([A-Za-z0-9][\w:-]*)(?:\s+([\s\S]*))?$/.exec(message.trim());
    if (!match) { return undefined; }
    const command = commands.find(candidate => candidate.name === match[1].toLowerCase());
    return command ? { command, args: (match[2] ?? '').trim() } : undefined;
}

/** The words typed after a command's name: "quoted words" and 'quoted words' are one. */
export function argumentWords(args: string): string[] {
    return [...args.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)].map(match => match[1] ?? match[2] ?? match[3]);
}

/**
 * The text with what was typed in it: $ARGUMENTS, and $1, $2… for each word (one that was not typed stays as it is).
 * `used`: whether any of it went in.
 */
export function withArguments(text: string, args: string): { text: string; used: boolean } {
    const words = argumentWords(args);
    let used = false;
    const filled = text.replace(/\$ARGUMENTS\b|\$(\d+)/g, (all: string, number?: string) => {
        if (number === undefined) { used = true; return args; }
        const word = words[Number(number) - 1];
        if (word === undefined) { return all; }
        used = true;
        return word;
    });
    return { text: filled, used };
}

/** Where a command's output goes, until it has run. */
const mark = (index: number) => `\u0000${index}\u0000`;

/**
 * A command's text as it is sent, before its !`commands` have run: what was typed in it (or after it, when it takes
 * none), and a mark where each command's output goes. `commands`: those to run first, in order. A !`command` in a
 * ``` block is an example and stays; a typed word cannot make one.
 */
export function fillCommand(command: CommandFile, args: string): { text: string; commands: string[] } {
    const commands: string[] = [];
    let fenced = false;
    const lines = command.text.split('\n').map(line => {
        if (/^\s*(?:```|~~~)/.test(line)) { fenced = !fenced; return line; }
        return fenced ? line : line.replace(/!`([^`\n]+)`/g, (_all: string, run: string) => { commands.push(run); return mark(commands.length - 1); });
    });
    const filled = withArguments(lines.join('\n'), args);
    const text = filled.used || !args ? filled.text : `${filled.text}\n\nArguments: ${args}`;
    return { text, commands: commands.map(run => withArguments(run, args).text.trim()) };
}

/** What a !`command` that ran puts in the text: its output, and its exit code when it failed; or why it did not run. */
export function commandOutput(result: string): string {
    const ran = /^Exit code: (-?\d+)([^\n]*)\n?/.exec(result);
    if (!ran) { return `[not run: ${result.split('\n')[0].replace(/^Denied:\s*/, '').trim() || 'it was stopped'}]`; }
    const output = result.slice(ran[0].length).replace(/\s+$/, '');
    // That it ran in the sandbox is no news; that it timed out or was stopped is
    const extra = ran[2].replace(/\s*\(sandboxed\)/, '').trim();
    const status = ran[1] !== '0' || extra ? ` [exit code ${ran[1]}${extra ? ` ${extra}` : ''}]` : '';
    if (!output) { return `(no output)${status}`; }
    return output.includes('\n') ? `\n\`\`\`\n${output.replace(/```/g, '`\u200B``')}\n\`\`\`${status}\n` : `${output}${status}`;
}

/** The text with each command's output in its place. */
export function withOutputs(text: string, outputs: readonly string[]): string {
    return text.replace(/\u0000(\d+)\u0000/g, (_all: string, index: string) => outputs[Number(index)] ?? '');
}

/**
 * The tools a command's request may use (allowed-tools): Codico's names, and Claude Code's for the same tools.
 * `commands`: the only commands run_terminal may run, as Codico's rules (`git add *`); undefined: any. `unknown`: names
 * that are no tool here; `partial`: those kept without their limit (which files, which MCP tool).
 */
export interface ToolLimit { tools: Set<string>; commands?: string[]; unknown: string[]; partial: string[] }

/** Claude Code's tools, by Codico's names. */
const CLAUDE_TOOLS: Record<string, string[]> = {
    read: ['read_file'], notebookread: ['read_file'], ls: ['list_directory'], glob: ['find_files'], grep: ['search_files', 'search_code'],
    write: ['write_file'], edit: ['edit_file'], multiedit: ['edit_file'], notebookedit: ['edit_file'],
    webfetch: ['fetch_url'], websearch: ['web_search'], todowrite: ['update_todo'], todoread: ['update_todo'], task: ['delegate'],
};
/** The tools that run a command: Bash, in Claude Code's words. */
const COMMAND_TOOLS = ['run_terminal', 'background_command', 'app', 'get_diagnostics', 'debug'];

/** A Bash(…) limit as Codico's rule: `git add:*` and `git add *` are `git add *`, anything else the command itself. */
function commandRule(inner: string): string | undefined {
    const text = inner.trim().replace(/\s+/g, ' ');
    if (!text || text === '*' || text === ':*') { return undefined; }
    if (text.endsWith(':*')) { return `${text.slice(0, -2).trim()} *`; }
    return text;
}

export function toolLimit(list: readonly string[], known: ReadonlySet<string>): ToolLimit {
    const limit: ToolLimit = { tools: new Set(), unknown: [], partial: [] };
    let anyCommand = false;
    const rules: string[] = [];
    for (const item of list) {
        const match = /^([\w-]+)\s*(?:\(([\s\S]*)\))?$/.exec(item);
        if (!match) { limit.unknown.push(item); continue; }
        const [, name, inner] = match;
        const lower = name.toLowerCase();
        if (lower === 'bash' || lower === 'run_terminal') {
            const rule = inner === undefined ? undefined : commandRule(inner);
            if (rule) { rules.push(rule); limit.tools.add('run_terminal'); limit.tools.add('background_command'); }
            else { anyCommand = true; for (const tool of COMMAND_TOOLS) { limit.tools.add(tool); } }
            continue;
        }
        const tools = lower.startsWith('mcp__') ? ['mcp_call'] : CLAUDE_TOOLS[lower] ?? (known.has(lower) ? [lower] : undefined);
        if (!tools) { limit.unknown.push(item); continue; }
        for (const tool of tools) { limit.tools.add(tool); }
        if ((inner !== undefined && inner.trim()) || (lower.startsWith('mcp__') && lower.split('__').length > 2)) { limit.partial.push(item); }
    }
    if (rules.length && !anyCommand) { limit.commands = rules; }
    return limit;
}
