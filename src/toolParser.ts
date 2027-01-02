import { createHash } from 'crypto';
import type { EditPair } from './severalEdits';
import { parseTeamFence, TeamTool } from './teamTools';
import { DebugTool, parseDebugFence } from './debugTools';
import { parseVerifyFence, VerifyTool } from './verifyTools';

export interface WriteFileTool {
    type: 'write_file';
    filepath: string;
    content: string;
}

export interface ReadFileTool {
    type: 'read_file';
    filepath: string;
    startLine?: number;
    endLine?: number;
    /** What the call asked that read_file does not have: said with the result, rather than left out in silence. */
    ignored?: string[];
}

export interface ListDirectoryTool {
    type: 'list_directory';
    dirpath: string;
}

export interface RunTerminalTool {
    type: 'run_terminal';
    command: string;
    /** Acceptance criteria the command shows (AC1…): a passing run records them as met on its result. */
    verifies?: string[];
    /** The standalone CLI: it runs on while the agent works, without a time limit. */
    background?: boolean;
}

/** The commands that run in the background (the standalone CLI): wait for one, see its new output, stop it, list them. */
export interface BackgroundTool {
    type: 'background_command';
    action: 'wait' | 'output' | 'stop' | 'list';
    /** c1, c2…; absent: all of them. */
    id?: string;
    seconds?: number;
    /** wait: until the output shows this text. */
    until?: string;
}

/** Criterion ids named in a list ("AC1, AC2", "ac3 AC4"). */
export function criterionIds(text: string | undefined): string[] {
    return [...new Set((text ?? '').split(/[\s,;]+/).filter(id => /^AC\d+$/i.test(id)).map(id => id.toUpperCase()))];
}

export interface SearchFilesTool {
    type: 'search_files';
    pattern: string;
    glob?: string;
    isRegex: boolean;
}

export interface EditFileTool {
    type: 'edit_file';
    filepath: string;
    oldStr: string;
    newStr: string;
    /** More replacements in the same file, made after that one: all of them or none (severalEdits.ts). */
    more?: EditPair[];
}

export interface GetDiagnosticsTool {
    type: 'get_diagnostics';
    filepath?: string;
}

export interface FetchUrlTool {
    type: 'fetch_url';
    url: string;
}

export interface WebSearchTool {
    type: 'web_search';
    query: string;
}

export interface RememberTool {
    type: 'remember';
    /** One short fact to keep for later sessions. Empty with `replaces`: remove that note. */
    note?: string;
    topic?: string;
    /** Words of an existing note to replace or remove. */
    replaces?: string;
    /** The standalone CLI: about the person and how they like to work, kept for every project. */
    everywhere?: boolean;
}

/** Earlier conversations (the standalone CLI): look for words in them, or read one. */
export interface RecallTool {
    type: 'recall';
    action: 'search' | 'read';
    words?: string;
    /** read: a conversation, or one exchange of it (1a2b3c4d#2). */
    id?: string;
    /** search: a date; only what came after it. */
    since?: string;
    /** search: in the conversations of every folder. */
    everywhere?: boolean;
}

/** The CLI: how a dialog the step opens is answered (prompt, alert, confirm): text for a prompt, true to accept, false to dismiss. */
export type DialogAnswer = string | boolean;

export interface BrowserNavigateTool {
    type: 'browser_navigate';
    url: string;
    dialog?: DialogAnswer;
}

export interface BrowserClickTool {
    type: 'browser_click';
    selector: string;
    dialog?: DialogAnswer;
}

export interface BrowserTypeTool {
    type: 'browser_type';
    selector: string;
    text: string;
    submit?: boolean;
    dialog?: DialogAnswer;
}

export interface BrowserGetTextTool {
    type: 'browser_get_text';
    selector?: string;
}

export interface BrowserScreenshotTool {
    type: 'browser_screenshot';
    /** The CLI: compare the page with this saved look (a name), saving it the first time. */
    baseline?: string;
    /** Take the page as it is now as the new baseline. */
    update?: boolean;
    /** Only this element. */
    selector?: string;
}

export interface BrowserCloseTool {
    type: 'browser_close';
}

export interface FindFilesTool {
    type: 'find_files';
    pattern: string;   // glob or filename fragment
    dirpath?: string;  // root dir, defaults to workspace root
}

export interface McpCallTool {
    type: 'mcp_call';
    server: string;
    tool: string;
    args: Record<string, unknown>;
}

export interface LspSymbolTool {
    type: 'lsp_symbol';
    /** Symbol name or prefix to search for across the workspace. */
    query: string;
}

/**
 * The CLI's desktop control (--allow-desktop): other applications' windows, read and acted on through the
 * system's accessibility interface. `element`: a path from `read`, or a name.
 */
export interface DesktopTool {
    type: 'desktop';
    action: 'windows' | 'read' | 'click' | 'type' | 'focus' | 'toggle' | 'key' | 'wait' | 'open'
        | 'right_click' | 'double_click' | 'scroll' | 'arrange' | 'clipboard' | 'screenshot' | 'drag';
    window?: string;
    element?: string;
    text?: string;
    /** key: the keys to press (enter, ctrl+enter, shift+tab…). */
    keys?: string;
    /** A point of the last screenshot, x,y, for a click, a drag… on what has no element; element then says what is there. */
    at?: string;
    /** scroll: up, down, left, right, top or bottom (not given: until the element shows). arrange: front, minimize, maximize, restore, close, left, right, or 800x600. drag: the point where it ends. */
    to?: string;
    /** wait: until the text is not shown any more (or the window closed), instead of shown. */
    gone?: boolean;
    /** wait: for how long at most; 0 looks once. */
    seconds?: number;
    /** open: the command line that starts the program (command, in the call). Not named as run_terminal's is: that one may run in the sandbox, this one never does. */
    launch?: string;
}

/**
 * One of the standalone chat's own commands, which the model runs for the person (asked first), as typed:
 * `/cd <folder>`, `/model <id>`, `/mode auto`… It runs when the reply ends; with `goOn`, the model then goes on.
 */
export interface ChatCommandTool {
    type: 'chat_command';
    command: string;
    /** With /cd: the folder is made when it is not there. */
    create?: boolean;
    goOn?: boolean;
}

/** A question to the language server of a file's language (the standalone CLI). Lines count from 1. */
export interface LspTool {
    type: 'lsp';
    action: 'definition' | 'references' | 'hover' | 'symbols' | 'diagnostics' | 'rename';
    file: string;
    line?: number;
    symbol?: string;
    newName?: string;
}

export interface DebugGetVariablesTool {
    type: 'debug_get_variables';
    /** Optional frame index (0 = top of call stack). Defaults to 0. */
    frameId?: number;
}

export interface DebugGetCallstackTool {
    type: 'debug_get_callstack';
}

export interface DebugListBreakpointsTool {
    type: 'debug_list_breakpoints';
}

export interface UpdateTodoTool {
    type: 'update_todo';
    items: Array<{ status: 'pending' | 'active' | 'done' | 'failed'; text: string }>;
}

/** Ranked search of the whole repository for a description or identifiers. */
export interface SearchCodeTool {
    type: 'search_code';
    query: string;
    /** Only files under this folder. */
    path?: string;
    maxResults?: number;
}

/** Hands a look-around task to a subagent with its own conversation; only its report comes back. */
export interface DelegateTool {
    type: 'delegate';
    task: string;
    /** A project agent (.codico/agents) whose instructions the subagent follows. */
    agent?: string;
}

export type ToolCall =
    | TeamTool
    | DebugTool
    | VerifyTool
    | RememberTool
    | WebSearchTool
    | WriteFileTool
    | ReadFileTool
    | ListDirectoryTool
    | RunTerminalTool
    | SearchFilesTool
    | FindFilesTool
    | EditFileTool
    | GetDiagnosticsTool
    | FetchUrlTool
    | BrowserNavigateTool
    | BrowserClickTool
    | BrowserTypeTool
    | BrowserGetTextTool
    | BrowserScreenshotTool
    | BrowserCloseTool
    | McpCallTool
    | { type: 'plugin_call'; tool: string; args: Record<string, unknown> }
    | LspSymbolTool
    | LspTool
    | DesktopTool
    | ChatCommandTool
    | BackgroundTool
    | RecallTool
    | DebugGetVariablesTool
    | DebugGetCallstackTool
    | DebugListBreakpointsTool
    | UpdateTodoTool
    | DelegateTool
    | SearchCodeTool;

/**
 * Identity of a tool call for loop detection: the tool type plus a hash of all
 * of its arguments. Two calls only share a fingerprint when they are truly
 * identical (e.g. the same file written with the same content).
 *
 * An acceptance claim is identified by what it claims (the criterion, the result and the evidence it
 * cites), not by its explanation: a model that is refused and tries again with the same claim worded
 * a little differently is repeating itself, and must not look like new work each time.
 */
export function toolFingerprint(tool: ToolCall): string {
    const identity = tool.type === 'acceptance'
        ? { type: tool.type, action: tool.action, criterion: tool.criterion, result: tool.result, evidence: tool.evidence ? [...tool.evidence].sort() : undefined, criteria: tool.criteria }
        : tool;
    const hash = createHash('sha1').update(JSON.stringify(identity)).digest('hex');
    return `${tool.type}:${hash}`;
}

const TOOL_NAMES = 'write_file|read_file|list_directory|run_terminal|search_files|find_files|edit_file|get_diagnostics|fetch_url|web_search|remember|browser_navigate|browser_click|browser_type|browser_get_text|browser_screenshot|browser_close|mcp_call|plugin_call|lsp_symbol|lsp|desktop|chat_command|background_command|recall|debug_get_variables|debug_get_callstack|debug_list_breakpoints|update_todo|delegate|search_code|team|app|browser_expect|acceptance|debug';
const TOOL_FENCE_OPEN_RE = new RegExp('(`{3,})(' + TOOL_NAMES + ')[ \\t]*\\r?\\n', 'g');
const FENCE_LINE_RE = /^ {0,3}(`{3,})(.*)$/;

export interface ToolFence {
    type: string;
    /** Index of the opening backticks. */
    start: number;
    /** Index just past the closing backticks. */
    end: number;
    body: string;
}

export interface ToolFenceScan {
    fences: ToolFence[];
    /** Start of a tool fence that has not been closed yet, or -1. */
    unclosedStart: number;
    unclosedType?: string;
    /** Body received so far for the unclosed fence. */
    unclosedBody?: string;
}

/**
 * Finds tool fences in model output. Unlike a plain regex this understands code
 * blocks nested in the fence body (e.g. a README written with write_file): a
 * fence line with an info string ("```bash") opens a nested block and the next
 * bare fence line closes it, so only the matching bare line closes the tool fence.
 * Fences opened with N backticks (e.g. ````write_file) only close on a bare line
 * of at least N backticks, so shorter fences inside are plain content.
 *
 * A closing line is only accepted once its newline has arrived (the stream may
 * still extend it to "```bash"), unless `final` is set because the stream ended.
 */
export function scanToolFences(text: string, from = 0, final = false): ToolFenceScan {
    const fences: ToolFence[] = [];
    let pos = from;
    for (;;) {
        TOOL_FENCE_OPEN_RE.lastIndex = pos;
        const open = TOOL_FENCE_OPEN_RE.exec(text);
        if (!open) { return { fences, unclosedStart: -1 }; }

        const fenceLen = open[1].length;
        const bodyStart = open.index + open[0].length;
        let depth = 0;
        let lineStart = bodyStart;
        let closed: ToolFence | null = null;
        while (lineStart <= text.length) {
            const nl = text.indexOf('\n', lineStart);
            const terminated = nl !== -1;
            const lineEnd = terminated ? nl : text.length;
            const fm = FENCE_LINE_RE.exec(text.slice(lineStart, lineEnd).replace(/\r$/, ''));
            if (fm && fm[1].length >= fenceLen) {
                if (fm[2].trim() !== '') {
                    depth++;
                } else if (depth > 0) {
                    depth--;
                } else if (terminated || final) {
                    const bodyEnd = Math.max(bodyStart, lineStart - 1);
                    closed = {
                        type: open[2],
                        start: open.index,
                        end: lineStart + fm[0].indexOf('`') + fm[1].length,
                        body: text.slice(bodyStart, bodyEnd).replace(/\r$/, ''),
                    };
                    break;
                }
            }
            if (!terminated) { break; }
            lineStart = nl + 1;
        }

        if (!closed) {
            return { fences, unclosedStart: open.index, unclosedType: open[2], unclosedBody: text.slice(bodyStart) };
        }
        fences.push(closed);
        pos = closed.end;
    }
}

/**
 * Index of a tool fence opened at or after `from` that is never closed, or -1.
 * Happens when a model ends its response without writing the closing ```.
 */
export function findUnclosedToolFence(text: string, from = 0): number {
    return scanToolFences(text, from, true).unclosedStart;
}

/**
 * Parses all tool call fenced blocks from the model's raw output.
 */
export function parseToolCalls(rawContent: string): ToolCall[] {
    const tools: ToolCall[] = [];
    for (const fence of scanToolFences(rawContent, 0, true).fences) {
        tools.push(...parseToolBody(fence.type, fence.body));
    }
    return tools;
}

/** Parses the body of a single tool fence (the text between its opening and closing lines). */
export function parseToolBody(toolType: string, body: string): ToolCall[] {
    const tools: ToolCall[] = [];
    switch (toolType) {
        case 'write_file': {
            const tool = parseWriteFileBlock(body);
            if (tool) { tools.push(tool); }
            break;
        }
        case 'read_file': {
            const fp = extractField(body, 'filepath');
            if (fp) {
                const fields = [...body.matchAll(/^([A-Za-z_]+):[ \t]*(.*)$/gm)].map(field => [field[1], field[2].trim()]);
                tools.push({ type: 'read_file', filepath: fp, ...readRange(Object.fromEntries(fields.filter(([, value]) => value && !/^<.*>$/.test(value)))) });
            }
            break;
        }
        case 'list_directory': {
            const dp = extractField(body, 'dirpath') ?? '.';
            tools.push({ type: 'list_directory', dirpath: dp });
            break;
        }
        case 'run_terminal': {
            const cmd = extractMultilineField(body, 'command');
            const verifies = criterionIds(extractField(body, 'verifies'));
            if (cmd) { tools.push({ type: 'run_terminal', command: cmd, ...(verifies.length ? { verifies } : {}), ...(/^true$/i.test(extractField(body, 'background') ?? '') ? { background: true } : {}) }); }
            break;
        }
        case 'search_files': {
            const pattern = extractField(body, 'pattern');
            if (pattern) {
                const glob = extractField(body, 'glob');
                const regexRaw = extractField(body, 'regex');
                const isRegex = regexRaw === 'true';
                tools.push({ type: 'search_files', pattern, glob, isRegex });
            }
            break;
        }
        case 'find_files': {
            const pattern = extractField(body, 'pattern');
            if (pattern) {
                const dirpath = extractField(body, 'dirpath');
                tools.push({ type: 'find_files', pattern, dirpath });
            }
            break;
        }
        case 'edit_file': {
            const tool = parseEditFileBlock(body);
            if (tool) { tools.push(tool); }
            break;
        }
        case 'get_diagnostics': {
            const fp = extractField(body, 'filepath');
            tools.push({ type: 'get_diagnostics', filepath: fp });
            break;
        }
        case 'fetch_url': {
            const url = extractField(body, 'url');
            if (url) { tools.push({ type: 'fetch_url', url }); }
            break;
        }
        case 'web_search': {
            const query = extractField(body, 'query');
            if (query) { tools.push({ type: 'web_search', query }); }
            break;
        }
        case 'remember': {
            const note = extractField(body, 'note'); const topic = extractField(body, 'topic'); const replaces = extractField(body, 'replaces');
            if (note || replaces) { tools.push({ type: 'remember', ...(note ? { note } : {}), ...(topic ? { topic } : {}), ...(replaces ? { replaces } : {}), ...(/^true$/i.test(extractField(body, 'everywhere') ?? '') ? { everywhere: true } : {}) }); }
            break;
        }
        case 'search_code': {
            const query = extractField(body, 'query');
            if (query) {
                const pathPrefix = extractField(body, 'path');
                const max = parseInt(extractField(body, 'max_results') ?? '', 10);
                tools.push({ type: 'search_code', query, ...(pathPrefix ? { path: pathPrefix } : {}), ...(max > 0 ? { maxResults: max } : {}) });
            }
            break;
        }
        case 'app': case 'browser_expect': case 'acceptance': {
            const tool = parseVerifyFence(toolType, body);
            if (tool) { tools.push(tool); }
            break;
        }
        case 'debug': {
            const tool = parseDebugFence(body);
            if (tool) { tools.push(tool); }
            break;
        }
        case 'team': {
            const tool = parseTeamFence(body);
            if (tool) { tools.push(tool); }
            break;
        }
        case 'delegate': {
            // The task runs to the end of the block; "agent:" is an optional first line
            const at = body.search(/^task:/m);
            const task = at >= 0 ? body.slice(at + 'task:'.length).trim() : '';
            const agent = at > 0 ? extractField(body.slice(0, at), 'agent') : undefined;
            if (task) { tools.push({ type: 'delegate', task, ...(agent ? { agent } : {}) }); }
            break;
        }
        case 'browser_navigate': {
            const url = extractField(body, 'url');
            if (url) { tools.push({ type: 'browser_navigate', url }); }
            break;
        }
        case 'browser_click': {
            const selector = extractField(body, 'selector');
            if (selector) { tools.push({ type: 'browser_click', selector }); }
            break;
        }
        case 'browser_type': {
            const selector = extractField(body, 'selector');
            const text = extractFieldAllowEmpty(body, 'text');
            if (selector && text != null) {
                const submitRaw = extractField(body, 'submit');
                tools.push({ type: 'browser_type', selector, text, submit: submitRaw === 'true' });
            }
            break;
        }
        case 'browser_get_text': {
            const selector = extractField(body, 'selector');
            tools.push({ type: 'browser_get_text', selector });
            break;
        }
        case 'browser_screenshot': {
            const baseline = extractField(body, 'baseline');
            const selector = extractField(body, 'selector');
            tools.push({ type: 'browser_screenshot', ...(baseline && /^[\w.-]{1,60}$/.test(baseline) ? { baseline } : {}), ...(extractField(body, 'update') === 'true' ? { update: true } : {}), ...(selector ? { selector } : {}) });
            break;
        }
        case 'browser_close': {
            tools.push({ type: 'browser_close' });
            break;
        }
        case 'plugin_call': {
            try {
                const { tool, args } = JSON.parse(body);
                if (typeof tool === 'string' && args && typeof args === 'object' && !Array.isArray(args)) {
                    tools.push({ type: 'plugin_call', tool, args });
                }
            } catch { /* malformed call */ }
            break;
        }
        case 'mcp_call': {
            const tool = parseMcpCallBlock(body);
            if (tool) { tools.push(tool); }
            break;
        }
        case 'lsp_symbol': {
            const query = extractField(body, 'query');
            if (query) { tools.push({ type: 'lsp_symbol', query }); }
            break;
        }
        case 'desktop': {
            const tool = desktopToolFromArgs({ action: extractField(body, 'action'), window: extractField(body, 'window'), element: extractField(body, 'element'), text: extractField(body, 'text'), keys: extractField(body, 'keys') ?? extractField(body, 'key'), to: extractField(body, 'to') ?? extractField(body, 'direction'), at: extractField(body, 'at'), x: extractField(body, 'x') ?? undefined, y: extractField(body, 'y') ?? undefined, gone: extractField(body, 'gone'), seconds: extractField(body, 'seconds'),
                command: extractField(body, 'command'), program: extractField(body, 'program'), args: extractField(body, 'args') ?? extractField(body, 'arguments') });
            if (tool) { tools.push(tool); }
            break;
        }
        case 'lsp': {
            const tool = lspToolFromArgs({ action: extractField(body, 'action'), file: extractField(body, 'file'), line: extractField(body, 'line'), symbol: extractField(body, 'symbol'), new_name: extractField(body, 'new_name') });
            if (tool) { tools.push(tool); }
            break;
        }
        case 'chat_command': {
            const tool = chatCommandToolFromArgs({ command: extractField(body, 'command'), create: extractField(body, 'create') === 'true', go_on: extractField(body, 'go_on') !== 'false' });
            if (tool) { tools.push(tool); }
            break;
        }
        case 'recall': {
            tools.push(recallToolFromArgs({ action: extractField(body, 'action'), words: extractField(body, 'words'), id: extractField(body, 'id'), since: extractField(body, 'since'), everywhere: extractField(body, 'everywhere') }));
            break;
        }
        case 'background_command': {
            tools.push(backgroundToolFromArgs({ action: extractField(body, 'action'), id: extractField(body, 'id'), seconds: extractField(body, 'seconds'), until: extractField(body, 'until'), command: extractMultilineField(body, 'command') }));
            break;
        }
        case 'debug_get_variables': {
            const frameIdRaw = extractField(body, 'frame_id');
            const frameId = frameIdRaw ? parseInt(frameIdRaw, 10) : undefined;
            tools.push({ type: 'debug_get_variables', frameId: Number.isNaN(frameId) ? undefined : frameId });
            break;
        }
        case 'debug_get_callstack': {
            tools.push({ type: 'debug_get_callstack' });
            break;
        }
        case 'debug_list_breakpoints': {
            tools.push({ type: 'debug_list_breakpoints' });
            break;
        }
        case 'update_todo': {
            const items: UpdateTodoTool['items'] = [];
            for (const line of body.split('\n')) {
                const trimmed = line.trim();
                const doneMatch = /^-\s+\[x\]\s+(.+)/i.exec(trimmed);
                const activeMatch = /^-\s+\[~\]\s+(.+)/.exec(trimmed);
                const failMatch = /^-\s+\[!\]\s+(.+)/.exec(trimmed);
                const pendingMatch = /^-\s+\[\s\]\s+(.+)/.exec(trimmed);
                if (doneMatch)    { items.push({ status: 'done',    text: doneMatch[1].trim() }); }
                else if (activeMatch) { items.push({ status: 'active', text: activeMatch[1].trim() }); }
                else if (failMatch)   { items.push({ status: 'failed', text: failMatch[1].trim() }); }
                else if (pendingMatch){ items.push({ status: 'pending',text: pendingMatch[1].trim() }); }
            }
            if (items.length > 0) { tools.push({ type: 'update_todo', items }); }
            break;
        }
    }

    return tools;
}

/**
 * The lines a read asks for. Besides start_line and end_line, the names other tools give them: offset and limit (the
 * first line and how many, as in Claude Code), and view_range or lines (160-190). Anything else is named as ignored.
 */
export function readRange(args: Record<string, unknown>): Pick<ReadFileTool, 'startLine' | 'endLine' | 'ignored'> {
    const ignored: string[] = [];
    const given: Record<string, number | undefined> = {};
    const line = (value: unknown): number | undefined => {
        const number = typeof value === 'number' ? value : typeof value === 'string' && /^\d+$/.test(value.trim()) ? Number(value) : NaN;
        return Number.isInteger(number) && number >= 0 ? number : undefined;
    };
    for (const [name, value] of Object.entries(args)) {
        const key = name.replace(/([a-z])([A-Z])/g, '$1_$2').toLowerCase();
        if (key === 'filepath' || value === undefined || value === null || value === '') { continue; }
        if (['start_line', 'end_line', 'offset', 'limit'].includes(key) && line(value) !== undefined) { given[key] = line(value); continue; }
        const pair = key === 'view_range' || key === 'lines' ? /^\[?\s*(\d+)\s*(?:[-–:,]|to)\s*(-1|\d+)\s*\]?$/.exec(Array.isArray(value) ? value.join(',') : String(value)) : null;
        if (pair) { given.start_line = Number(pair[1]); if (pair[2] !== '-1') { given.end_line = Number(pair[2]); } continue; }
        ignored.push(`${name}: ${typeof value === 'string' ? value : JSON.stringify(value)}`.slice(0, 80));
    }
    const startLine = (given.start_line ?? given.offset) || undefined;
    const endLine = (given.end_line ?? (given.limit ? (startLine ?? 1) + given.limit - 1 : undefined)) || undefined;
    return { ...(startLine ? { startLine } : {}), ...(endLine ? { endLine } : {}), ...(ignored.length ? { ignored: ignored.slice(0, 5) } : {}) };
}

/** Told with the result of a read that asked for something read_file does not have. */
export const ignoredNote = (tool: ReadFileTool): string => tool.ignored?.length
    ? `\n[Not used: ${tool.ignored.join(', ')}. read_file takes filepath, start_line and end_line.]` : '';

/** A chat command from the model's arguments, or null when it names none (a command starts with /). */
export function chatCommandToolFromArgs(args: Record<string, unknown>): ChatCommandTool | null {
    const command = typeof args.command === 'string' ? args.command.trim() : '';
    if (!command.startsWith('/') || command.length > 2000) { return null; }
    const goOn = args.go_on ?? args.goOn;
    return { type: 'chat_command', command, ...(args.create === true ? { create: true } : {}), ...(goOn === false ? { goOn: false } : {}) };
}

/** A look in earlier conversations, from the model's arguments: an id without words is read, anything else is searched. */
export function recallToolFromArgs(args: Record<string, unknown>): RecallTool {
    const text = (value: unknown): string | undefined => typeof value === 'string' && value.trim() ? value.trim() : undefined;
    const words = text(args.words) ?? text(args.query), id = text(args.id), since = text(args.since);
    return { type: 'recall', action: args.action === 'read' || (id && !words) ? 'read' : 'search', ...(words ? { words } : {}), ...(id ? { id } : {}), ...(since ? { since } : {}), ...(args.everywhere === true || args.everywhere === 'true' ? { everywhere: true } : {}) };
}

/** The names models give the actions of background_command. */
const BACKGROUND_ACTIONS: Record<string, BackgroundTool['action']> = { wait: 'wait', output: 'output', read: 'output', logs: 'output', status: 'list', list: 'list', stop: 'stop', kill: 'stop' };

/**
 * What to do with a background command, from the model's arguments. Without an action: a look at the output, or the list.
 * A model that was not given the definitions may start one here too: that is run_terminal's, with what it asks first.
 */
export function backgroundToolFromArgs(args: Record<string, unknown>): BackgroundTool | RunTerminalTool {
    const command = typeof args.command === 'string' ? args.command.trim() : '';
    if (command && (!args.action || /^(?:start|run|launch|exec(?:ute)?)$/i.test(String(args.action).trim()))) { return { type: 'run_terminal', command, background: true }; }
    const id = typeof args.id === 'number' ? `c${args.id}` : typeof args.id === 'string' ? args.id.trim().toLowerCase().replace(/^(?=\d)/, 'c') : '';
    const seconds = typeof args.seconds === 'string' && args.seconds.trim() ? Number(args.seconds) : args.seconds;
    const until = typeof args.until === 'string' ? args.until.trim() : '';
    return {
        type: 'background_command',
        action: BACKGROUND_ACTIONS[typeof args.action === 'string' ? args.action.trim().toLowerCase() : ''] ?? (id ? 'output' : 'list'),
        ...(id ? { id } : {}), ...(typeof seconds === 'number' && seconds >= 0 ? { seconds } : {}), ...(until ? { until } : {}),
    };
}

const DESKTOP_ACTIONS = ['windows', 'read', 'click', 'type', 'focus', 'toggle', 'key', 'wait', 'open', 'right_click', 'double_click', 'scroll', 'arrange', 'clipboard', 'screenshot', 'drag'] as const;
/** The names models give the actions (list the windows, press a key, launch a program). */
const DESKTOP_ALIASES: Record<string, DesktopTool['action']> = {
    list: 'windows', list_windows: 'windows', 'list-windows': 'windows', press: 'key', keys: 'key', hotkey: 'key', shortcut: 'key', launch: 'open', start: 'open',
    wait_for: 'wait', waitfor: 'wait', 'wait-for': 'wait', verify: 'wait', check: 'wait', expect: 'wait',
    rightclick: 'right_click', 'right-click': 'right_click', context_menu: 'right_click', doubleclick: 'double_click', 'double-click': 'double_click', dblclick: 'double_click',
    picture: 'screenshot', capture: 'screenshot', take_screenshot: 'screenshot', drag_and_drop: 'drag',
    read_clipboard: 'clipboard', get_clipboard: 'clipboard', set_clipboard: 'clipboard', write_clipboard: 'clipboard',
};

/** What a desktop call needs, said when one cannot be used: the model otherwise guesses. */
export const DESKTOP_USAGE = 'desktop takes action: windows, read, click, type, focus, toggle, key, wait, right_click, double_click, scroll, arrange, clipboard, screenshot, drag or open. All but windows, clipboard and open need window: (its id, its title or its application). '
    + 'click, right_click, double_click, type, focus and toggle need element: (its path from read, or its name), or at: (x,y in the last screenshot); drag needs at: and to: (two such points); type needs text:, key needs keys: (such as enter, ctrl+enter, or tab tab enter), wait takes text: (what should show; without it, the window itself), gone: true and seconds:, scroll takes to: (up, down, top, bottom…) or element:, arrange needs to: (front, minimize, maximize, restore, close, left, right, or a size such as 800x600), clipboard takes text: to put on it (without it, it is read), '
    + 'and open needs command: (the whole command line).';

/** A desktop call from the model's arguments, or null when it lacks what its action needs. */
export function desktopToolFromArgs(args: Record<string, unknown>): DesktopTool | null {
    const text = (key: string): string | undefined => typeof args[key] === 'string' && (args[key] as string).trim() ? (args[key] as string).trim() : undefined;
    const named = text('action')?.toLowerCase();
    // scroll_down, maximize, close…: the action and where to in one word
    const scrolled = /^scroll[_-](up|down|left|right|top|bottom)$/.exec(named ?? '')?.[1];
    const arranged = /^(front|minimize|maximize|restore|close)(?:[_-]window)?$/.exec(named ?? '')?.[1];
    const action = (named && (scrolled ? 'scroll' : arranged ? 'arrange' : DESKTOP_ALIASES[named] ?? named)) as DesktopTool['action'] | undefined;
    if (!action || !(DESKTOP_ACTIONS as readonly string[]).includes(action)) { return null; }
    const window = text('window');
    const element = text('element');
    // open: the command line, or a program with its arguments (quoted when its path has spaces)
    const program = text('program');
    const quoted = program && /\s/.test(program) && !/^".*"$/.test(program) ? `"${program}"` : program;
    const command = text('command') ?? (quoted ? [quoted, text('args') ?? text('arguments')].filter(Boolean).join(' ') : undefined);
    // What is typed is kept as it is, spaces too.
    const typed = typeof args.text === 'string' ? args.text : undefined;
    if (action === 'open' && !command) { return null; }
    if (action !== 'open' && action !== 'windows' && action !== 'clipboard' && !window) { return null; }
    // A point: in at, or as x and y, or a pair
    const pair = (value: unknown): string | undefined => Array.isArray(value) && value.length === 2 ? value.join(',') : typeof value === 'string' && value.trim() ? value.trim() : undefined;
    const at = pair(args.at) ?? pair(args.coordinate) ?? (args.x !== undefined && args.y !== undefined ? `${String(args.x)},${String(args.y)}` : undefined);
    if (action === 'drag') {
        const end = pair(args.to);
        return at && end ? { type: 'desktop', action, window, at, to: end, ...(element ? { element } : {}) } : null;
    }
    if (at && ['click', 'right_click', 'double_click', 'type', 'scroll'].includes(action)) {
        if (action === 'type' && typed === undefined) { return null; }
        const way = action === 'scroll' ? (scrolled ?? text('to') ?? text('direction') ?? 'down').toLowerCase() : undefined;
        return { type: 'desktop', action, window, at, ...(element ? { element } : {}), ...(way ? { to: way } : {}), ...(action === 'type' ? { text: typed } : {}) };
    }
    if (['click', 'right_click', 'double_click', 'type', 'focus', 'toggle'].includes(action) && !element) { return null; }
    if (action === 'scroll' || action === 'arrange') {
        const to = (scrolled ?? arranged ?? text('to') ?? text('direction') ?? text('size') ?? (action === 'arrange' ? text('text') : undefined))?.toLowerCase();
        if (!to && (action === 'arrange' || !element)) { return null; }
        return { type: 'desktop', action, window, ...(element ? { element } : {}), ...(to ? { to } : {}) };
    }
    if (action === 'type' && typed === undefined) { return null; }
    if (action === 'key') {
        // The keys: in keys, or where a model puts them (key, text)
        const keys = text('keys') ?? text('key') ?? typed?.trim();
        return keys ? { type: 'desktop', action, window, ...(element ? { element } : {}), keys } : null;
    }
    if (action === 'wait') {
        const awaited = typed?.trim() || element;
        const seconds = args.seconds === undefined || args.seconds === '' ? NaN : Number(args.seconds);
        return { type: 'desktop', action, window, ...(awaited ? { text: awaited } : {}), ...(args.gone === true || /^(?:true|yes)$/i.test(String(args.gone ?? '')) ? { gone: true } : {}),
            ...(Number.isFinite(seconds) ? { seconds } : {}) };
    }
    return { type: 'desktop', action, ...(window ? { window } : {}), ...(element ? { element } : {}), ...(typed !== undefined ? { text: typed } : {}), ...(command ? { launch: command } : {}) };
}

const LSP_ACTIONS = ['definition', 'references', 'hover', 'symbols', 'diagnostics', 'rename'] as const;

/** The language server call from its arguments; null when it cannot be asked. */
export function lspToolFromArgs(args: Record<string, unknown>): LspTool | null {
    const text = (key: string): string | undefined => typeof args[key] === 'string' && (args[key] as string).trim() ? (args[key] as string).trim() : undefined;
    const action = text('action')?.toLowerCase() as LspTool['action'] | undefined;
    const file = text('file') ?? text('filepath');
    if (!action || !(LSP_ACTIONS as readonly string[]).includes(action) || !file) { return null; }
    const line = typeof args.line === 'number' ? args.line : Number(text('line'));
    const symbol = text('symbol');
    const newName = text('new_name') ?? text('newName');
    if (action !== 'symbols' && action !== 'diagnostics' && !symbol) { return null; }
    if (action === 'rename' && !newName) { return null; }
    return { type: 'lsp', action, file, ...(Number.isInteger(line) && line > 0 ? { line } : {}), ...(symbol ? { symbol } : {}), ...(newName ? { newName } : {}) };
}

function extractField(body: string, key: string): string | undefined {
    for (const line of body.split(/\r?\n/)) {
        if (line.startsWith(`${key}:`)) {
            const val = line.slice(key.length + 1).trim();
            return val || undefined;
        }
    }
    return undefined;
}

function extractFieldAllowEmpty(body: string, key: string): string | undefined {
    for (const line of body.split(/\r?\n/)) {
        if (line.startsWith(`${key}:`)) {
            return line.slice(key.length + 1).trim();
        }
    }
    return undefined;
}

// Matches a "fieldname: value" header line — used to stop multiline field collection.
const FIELD_HEADER_RE = /^[a-z_]+:/;

function extractMultilineField(body: string, key: string): string | undefined {
    const lines = body.split(/\r?\n/);
    let inField = false;
    const result: string[] = [];

    for (const line of lines) {
        if (!inField) {
            if (line.startsWith(`${key}:`)) {
                inField = true;
                const inline = line.slice(key.length + 1).trim();
                if (inline) { result.push(inline); }
            }
        } else {
            // Stop when we hit another field header (but not the starting key itself)
            if (FIELD_HEADER_RE.test(line) && !line.startsWith(`${key}:`)) { break; }
            result.push(line);
        }
    }

    while (result.length > 0 && result[result.length - 1].trim() === '') {
        result.pop();
    }
    return result.length > 0 ? result.join('\n') : undefined;
}

function parseWriteFileBlock(body: string): WriteFileTool | null {
    const lines = body.split(/\r?\n/);
    let filepath = '';
    const contentLines: string[] = [];
    let inContent = false;

    for (const line of lines) {
        if (!inContent) {
            if (line.startsWith('filepath:')) {
                filepath = line.slice('filepath:'.length).trim();
            } else if (line.startsWith('content:')) {
                inContent = true;
                const inline = line.slice('content:'.length).trim();
                if (inline) { contentLines.push(inline); }
            }
        } else {
            contentLines.push(line);
        }
    }

    if (!filepath || !inContent) { return null; }

    // Strip only extra trailing blank lines — preserve a single trailing newline.
    while (contentLines.length > 1 && contentLines[contentLines.length - 1].trim() === '' && contentLines[contentLines.length - 2].trim() === '') {
        contentLines.pop();
    }

    return { type: 'write_file', filepath, content: contentLines.join('\n') };
}

function parseEditFileBlock(body: string): EditFileTool | null {
    const lines = body.split(/\r?\n/);
    let filepath = '';
    const pairs: Array<{ old: string[]; new: string[] }> = [];
    let state: 'header' | 'old' | 'new' = 'header';
    const marker = (line: string, name: string): boolean => line.startsWith(name + ':') && (line.length === name.length + 1 || /\s/.test(line[name.length + 1]));
    const begin = (line: string): void => {
        state = 'old';
        const inline = line.slice('old_str:'.length).trim();
        pairs.push({ old: inline ? [inline] : [], new: [] });
    };
    // The last new_str: of the block: an old_str: before it begins another edit, one after it is text of the file
    let lastNew = lines.length - 1;
    while (lastNew >= 0 && !marker(lines[lastNew], 'new_str')) { lastNew--; }

    lines.forEach((line, index) => {
        const pair = pairs[pairs.length - 1];
        if (state === 'header') {
            if (line.startsWith('filepath:')) {
                filepath = line.slice('filepath:'.length).trim();
            } else if (line.startsWith('old_str:')) { begin(line); }
        } else if (state === 'old') {
            // "new_str:foo" is text of the file; the marker stands alone or has its value after a space
            if (marker(line, 'new_str')) {
                state = 'new';
                const inline = line.slice('new_str:'.length).trim();
                if (inline) { pair.new.push(inline); }
            } else {
                pair.old.push(line);
            }
        } else if (index < lastNew && marker(line, 'old_str')) {
            begin(line);
        } else {
            pair.new.push(line);
        }
    });

    const blankEnd = (text: string[], at = 1): boolean => text.length >= at && text[text.length - at].trim() === '';
    // Strip only extra trailing blank lines — preserve a single trailing newline.
    const trimmed = (text: string[]): string => {
        while (text.length > 1 && blankEnd(text) && blankEnd(text, 2)) { text.pop(); }
        return text.join('\n');
    };
    if (!filepath || !pairs.length || pairs.some(pair => pair.old.length === 0)) { return null; }
    const [first, ...more] = pairs.map((pair, index) => {
        const oldStr = trimmed(pair.old);
        // A blank line before the next edit only sets the two apart, unless the old text ends with one as well
        if (index < pairs.length - 1 && !blankEnd(pair.old)) { while (pair.new.length && blankEnd(pair.new)) { pair.new.pop(); } }
        return { oldStr, newStr: trimmed(pair.new) };
    });
    return { type: 'edit_file', filepath, ...first, ...(more.length ? { more } : {}) };
}

/**
 * The arguments for an MCP tool, from a call a model wrote as text. Each argument on a line of its own is one way; the other,
 * `args: {…}`, puts them all in one object, which is read as an argument named "args": unwrapped here, unless the tool has one.
 * Text that is not a JSON object gives a problem to tell the model: sent as it is, the tool would only refuse it.
 */
export function mcpArguments(args: Record<string, unknown>, schema: unknown): { args: Record<string, unknown>; problem?: string } {
    const properties = (schema as { properties?: Record<string, unknown> } | undefined)?.properties ?? {};
    if (Object.keys(args).length !== 1 || !('args' in args) || 'args' in properties) { return { args }; }
    const inner = args.args;
    if (inner && typeof inner === 'object' && !Array.isArray(inner)) { return { args: inner as Record<string, unknown> }; }
    return { args, problem: 'args must be one valid JSON object, such as {"name":"value"}, with line breaks inside a text written as \\n. Nothing was called: write the call again.' };
}

/**
 * Parse an mcp_call block body:
 *   server: <name>
 *   tool: <tool-name>
 *   param1: value1
 *   param2: ["json","array"]
 */
function parseMcpCallBlock(body: string): McpCallTool | null {
    let server = '';
    let tool = '';
    const args: Record<string, unknown> = {};

    const lines = body.split('\n');
    let i = 0;
    while (i < lines.length) {
        const line = lines[i];
        const colonIdx = line.indexOf(':');
        if (colonIdx === -1) { i++; continue; }
        const key = line.slice(0, colonIdx).trim();
        const raw = line.slice(colonIdx + 1).trim();
        if (!key) { i++; continue; }

        if (key === 'server') { server = raw; i++; continue; }
        if (key === 'tool')   { tool   = raw; i++; continue; }

        if (!raw) { i++; continue; }

        const firstChar = raw[0];
        // Multi-line JSON: accumulate continuation lines until the JSON parses
        if (firstChar === '[' || firstChar === '{') {
            let accumulated = raw;
            let j = i + 1;
            let parsed: unknown | undefined;
            // Try single-line first
            try { parsed = JSON.parse(accumulated); } catch { /* keep accumulating */ }
            while (parsed === undefined && j < lines.length) {
                accumulated += '\n' + lines[j];
                j++;
                try { parsed = JSON.parse(accumulated); } catch { /* continue */ }
            }
            if (parsed !== undefined) {
                args[key] = parsed;
                i = j;
            } else {
                args[key] = raw; // give up, store raw
                i++;
            }
            continue;
        }

        // Scalar values
        try {
            if (firstChar === '"') {
                args[key] = JSON.parse(raw);
            } else if (raw === 'true')  { args[key] = true; }
            else if (raw === 'false') { args[key] = false; }
            else if (raw !== '' && !isNaN(Number(raw))) { args[key] = Number(raw); }
            else { args[key] = raw; }
        } catch {
            args[key] = raw;
        }
        i++;
    }

    if (!server || !tool) { return null; }
    return { type: 'mcp_call', server, tool, args };
}

/**
 * Said back for a tool block that could not be read (a required field missing, such as write_file without
 * `filepath:`). Dropping it silently left the model believing it had run, or guessing at what went wrong.
 */
export function unreadableFenceResult(type: string): string {
    if (type === 'desktop') { return `[desktop] Not run: this block could not be read. ${DESKTOP_USAGE}`; }
    return `[${type}] Not run: this block could not be read. A required field is missing or empty (for example \`filepath:\` for write_file and edit_file, \`command:\` for run_terminal). Write the block again, complete, in the format from the instructions.`;
}
