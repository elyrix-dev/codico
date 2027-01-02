/**
 * Steps of one reply that rest on a result the model has not seen yet. A model without native tools does not stop after
 * its calls: it may write a read, make up what it gives, and write the change that follows from that. Codico reads
 * such a reply only up to there: the reads run, and the model goes on from what they really gave.
 */
import { classifyCheck } from '../patchPassport';
import { toolFingerprint, type ToolCall } from '../toolParser';
import type { WrittenToolCall } from '../xmlToolCalls';
import { isReadOnlyCommand } from './permissions';

/** Calls whose result the next steps are made from. */
const LOOKS = new Set<ToolCall['type']>(['read_file', 'list_directory', 'find_files', 'search_files', 'search_code', 'get_diagnostics', 'lsp_symbol',
    'fetch_url', 'web_search', 'delegate', 'recall', 'browser_navigate', 'browser_get_text', 'browser_screenshot']);

/** What the model knows before the reply. */
export interface Known {
    /** It has read the file, written it, or been given it. */
    file(name: string): boolean;
    /** It has had the result of this very look. */
    look(key: string): boolean;
    /** The MCP tool says it only reads. */
    reads(server: string, tool: string): boolean;
    /** One form for the several ways to write a file's name. */
    place(name: string): string;
}

/** Whether the result of a call is worth remembering as seen (`Known.look`). */
export const isLook = (tool: ToolCall): boolean => LOOKS.has(tool.type);

/** Follows the calls of one reply, in the order written. */
export class UnseenSteps {
    /** A look of this reply whose result the model does not know. */
    looked = false;
    /** Files this reply reads for the first time, and those it writes: what it wrote, it knows. */
    private readonly read = new Set<string>();
    private readonly written = new Set<string>();

    constructor(private readonly known: Known) {}

    /** Takes the next call; true when it rests on something unseen (it is then not counted as done). */
    take(tool: ToolCall | string): boolean {
        if (typeof tool === 'string') { return false; }
        if (this.rests(tool)) { return true; }
        if (tool.type === 'write_file' || tool.type === 'edit_file') { this.written.add(this.known.place(tool.filepath)); }
        else if (tool.type === 'read_file') {
            const file = this.known.place(tool.filepath);
            if (!this.known.file(tool.filepath) && !this.written.has(file)) { this.looked = true; this.read.add(file); }
        } else if (tool.type === 'mcp_call' ? this.known.reads(tool.server, tool.tool) : isLook(tool)) {
            if (!this.known.look(toolFingerprint(tool))) { this.looked = true; }
        }
        return false;
    }

    private rests(tool: ToolCall): boolean {
        if (!this.looked) { return false; }
        switch (tool.type) {
            case 'write_file': return true;
            // The old text must be in the file: that is known from an earlier read only
            case 'edit_file': return !this.known.file(tool.filepath) && !this.written.has(this.known.place(tool.filepath));
            case 'run_terminal': return !isReadOnlyCommand(tool.command) && !classifyCheck(tool.command);
            case 'app': return tool.action === 'start';
            case 'mcp_call': return !this.known.reads(tool.server, tool.tool);
            case 'plugin_call': case 'remember': return true;
            default: return false;
        }
    }

    /** With native calls, whose results a model waits for: only a file written whole in the reply that first reads it. */
    overwritesUnread(tool: ToolCall): boolean { return tool.type === 'write_file' && this.read.has(this.known.place(tool.filepath)); }
}

/** A result made up after a call, in the forms models know: nothing but Codico gives results. */
const INVENTED = /^[ \t]*(?:<(?:\w+:)?function_results?>|<(?:tool_)?results?(?:\s+name=[^>\n]*)?>|\[Tool Results?\]|\[\{"type":\s*"text",\s*"text":)/m;

/** Where a reply stops being read, and why. */
export interface ReplyEnd { at: number; why: 'unseen' | 'invented'; what?: string }

/**
 * Where the reply goes on without results it needs: at a step that rests on one, or at a result it made up. `calls`: those
 * written so far; `open`: where one still being written starts (the end of the text when there is none). `hold`: false lets
 * steps that rest on something unseen run; a result made up ends the reply all the same.
 */
export function replyEnd(text: string, calls: readonly WrittenToolCall[], open: number, known: Known, hold = true): ReplyEnd | undefined {
    const steps = new UnseenSteps(known);
    const invented = (from: number, to: number): ReplyEnd | undefined => {
        const found = INVENTED.exec(text.slice(from, to));
        return found ? { at: from + found.index, why: 'invented' } : undefined;
    };
    for (const [index, call] of calls.entries()) {
        const made = index ? invented(calls[index - 1].end, call.start) : undefined;
        if (made) { return made; }
        if (steps.take(call.tool) && hold) { return { at: call.start, why: 'unseen', what: callName(call.tool as ToolCall) }; }
    }
    if (!calls.length) { return undefined; }
    const made = invented(calls[calls.length - 1].end, open);
    if (made) { return made; }
    // A file being written whole: nothing is gained by waiting for the end of it
    const writing = hold && steps.looked && open < text.length && /^\s*(?:<[^<>\n]*>\s*)*?(?:`{3,}|<(?:\w+:)?invoke\s+name=["']|<function=)write_file\b/.test(text.slice(open, open + 200));
    return writing ? { at: open, why: 'unseen', what: 'write_file' } : undefined;
}

/** A call as it is named to the model. */
const callName = (tool: ToolCall): string => {
    const on = 'filepath' in tool && tool.filepath ? tool.filepath : tool.type === 'run_terminal' ? tool.command.split('\n')[0].slice(0, 80) : tool.type === 'mcp_call' ? `${tool.server}/${tool.tool}` : '';
    return `${tool.type}${on ? ` ${on}` : ''}`;
};

/** Told after the results of a reply that was read only so far. */
export const UNSEEN_NOTE = (end: ReplyEnd): string => end.why === 'invented'
    ? '[After its calls, your reply went on with results it made up. Codico read it only up to there. The real results are above: go on from them, and end each reply after its calls.]'
    : `[Your reply was read only up to ${end.what}: it was written before you saw the results above, so it did not run. Look at them, then do what they call for. A step that needs a result goes in the next reply.]`;
