/** Adapt the standalone agent's synchronous progress events to ordered ACP notifications. */
import type * as ACP from '@agentclientprotocol/sdk' with { 'resolution-mode': 'import' };
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import type { StandaloneEvent } from './agent';
import type { ReviewRequest } from './nodeWorkspace';
import { MAX_IMAGE_BYTES } from './tui/input';

const kinds: Record<string, ACP.ToolKind> = {
    read_file: 'read', list_directory: 'read', write_file: 'edit', edit_file: 'edit', remember: 'edit',
    search_code: 'search', search_files: 'search', find_files: 'search', lsp_symbol: 'search',
    run_terminal: 'execute', background_command: 'execute', app: 'execute', debug: 'execute', get_diagnostics: 'execute', update_todo: 'think',
};
const content = (text: string): ACP.ToolCallContent => ({ type: 'content', content: { type: 'text', text } });

/** Links are references, never instructions to fetch a URL or read an arbitrary file. */
export function promptParts(blocks: ACP.ContentBlock[], supportsImages: boolean) {
    const texts: string[] = [], images: string[] = [];
    for (const block of blocks) {
        switch (block.type) {
            case 'text': texts.push(block.text); break;
            case 'resource_link': texts.push(`[Reference: ${block.name} — ${block.uri}]`); break;
            case 'resource':
                if (!('text' in block.resource)) { throw new Error('Only text resources are supported'); }
                texts.push(`\n[Attached context: ${block.resource.uri}]\n${block.resource.text}\n[End context]\n`);
                break;
            case 'image':
                if (!supportsImages || images.length >= 5 || !/^image\/(png|jpeg|gif|webp)$/.test(block.mimeType)
                    || !/^[a-zA-Z0-9+/]+={0,2}$/.test(block.data) || Buffer.byteLength(block.data, 'base64') > MAX_IMAGE_BYTES) {
                    throw new Error('Use an image-capable model and up to five PNG, JPEG, GIF or WebP images, each at most 5 MB');
                }
                images.push(`data:${block.mimeType};base64,${block.data}`);
                break;
            default: throw new Error('Unsupported prompt content');
        }
    }
    const text = texts.join('').trim() || (images.length ? 'Examine the attached images.' : '');
    if (!text) { throw new Error('Send a non-empty prompt'); }
    return { text, images };
}

export class AcpTurn {
    private pending = Promise.resolve();
    private streamed = '';
    // ToolBatch runs mutating tools serially. Only read-only calls can overlap.
    private current?: string;
    private readonly open = new Set<string>();

    constructor(private readonly client: ACP.AgentContext, private readonly sessionId: string,
        private readonly cwd: string, private readonly controller: AbortController) {}

    private send(update: ACP.SessionUpdate): void {
        this.pending = this.pending.then(() => this.client.notify('session/update', { sessionId: this.sessionId, update }))
            .catch(() => this.controller.abort());
    }

    private message(text: string): void {
        if (text) { this.send({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } }); }
    }

    event(event: StandaloneEvent): void {
        const { type, text = '', callId, tool = '' } = event;
        if (this.controller.signal.aborted) { return; }
        if (type === 'delta') {
            this.streamed += text;
            this.message(text);
        } else if (type === 'text') {
            // Held replies (e.g. awaiting verification) have no deltas. A review can also append a note.
            const shown = this.streamed.trim();
            if (!shown || text.startsWith(shown)) { this.message(text.slice(shown.length)); }
            this.streamed = '';
        } else if (type === 'toolStart' && callId) {
            this.streamed = '';
            this.current = callId;
            this.open.add(callId);
            this.send({ sessionUpdate: 'tool_call', toolCallId: callId, title: `${tool} ${text}`.trim(),
                kind: kinds[tool] ?? 'other', status: 'in_progress' });
        } else if (type === 'toolOutput' && callId) {
            this.send({ sessionUpdate: 'tool_call_update', toolCallId: callId, content: [content(text)] });
        } else if (type === 'toolResult' && callId) {
            this.open.delete(callId);
            if (callId === this.current) { this.current = undefined; }
            this.send({ sessionUpdate: 'tool_call_update', toolCallId: callId,
                status: event.ok ? 'completed' : 'failed', content: [content(text + (event.diff ? '\n' + event.diff.text : ''))] });
            if (event.items) {
                this.send({ sessionUpdate: 'plan', entries: event.items.map(item => ({
                    content: item.status === 'failed' ? 'Failed: ' + item.text : item.text, priority: 'medium',
                    status: item.status === 'done' ? 'completed' : item.status === 'active' ? 'in_progress' : 'pending',
                })) });
            }
        }
    }

    async approve(kind: 'write' | 'command', description: string, request?: ReviewRequest): Promise<boolean> {
        const signal = this.controller.signal;
        if (signal.aborted) { return false; }
        const id = this.current ?? randomUUID();
        const title = request?.filepath ? description.split('\n')[0] : description;
        const body: ACP.ToolCallContent[] = request?.filepath && request.proposed !== undefined
            ? [{ type: 'diff', path: path.resolve(this.cwd, request.filepath), oldText: request.original ?? null, newText: request.proposed }]
            : [content(description)];
        const toolCall: ACP.ToolCall = { toolCallId: id, title, kind: kind === 'write' ? 'edit' : 'execute',
            status: 'pending', content: body, rawInput: request?.command ? { command: request.command } : undefined };
        // MCP startup happens outside a model tool call.
        if (!this.current) { this.send({ sessionUpdate: 'tool_call', ...toolCall }); }
        await this.pending;
        if (signal.aborted) { return false; }
        let allowed = false;
        try {
            const { outcome } = await this.client.request('session/request_permission', {
                sessionId: this.sessionId, toolCall, options: [
                    { optionId: 'allow', name: 'Allow once', kind: 'allow_once' },
                    { optionId: 'deny', name: 'Reject', kind: 'reject_once' },
                ],
            }, { cancellationSignal: signal, stopWaitingOnCancel: true });
            allowed = !signal.aborted && outcome.outcome === 'selected' && outcome.optionId === 'allow';
        } catch { /* Missing client support, disconnect and cancellation all deny the action. */ }
        if (!this.current) { this.send({ sessionUpdate: 'tool_call_update', toolCallId: id, status: allowed ? 'completed' : 'failed' }); }
        return allowed;
    }

    async flush(): Promise<void> {
        for (const toolCallId of this.open) { this.send({ sessionUpdate: 'tool_call_update', toolCallId, status: 'failed' }); }
        await this.pending;
    }
}
