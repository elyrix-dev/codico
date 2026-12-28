import { randomUUID } from 'node:crypto';
import type { LifecycleEvent } from '../hooks';
import type { ToolCall } from '../toolParser';
import { sanitize } from './tui/ansi';

export type HookStatus = 'success' | 'error' | 'denied' | 'cancelled';
export interface HookData {
    event: LifecycleEvent;
    /** A short, non-prompt value for matching, e.g. read_file, command, or success. */
    subject: string;
    model: string;
    turnId?: string;
    step?: number;
    status?: HookStatus;
    prompt?: string;
    output?: string;
    tool?: ToolCall;
    callId?: string;
    purpose?: 'turn' | 'compact' | 'review' | 'complete';
    changes?: number;
    tokens?: number;
    name?: string;
}
export interface HookInput extends HookData { sessionId: string }
export interface LifecycleSource {
    lifecycle?(input: HookInput, signal: AbortSignal): Promise<string>;
}

export const canRefuse = (event: LifecycleEvent): boolean =>
    event === 'beforePrompt' || event === 'beforeModel' || event === 'beforeTool' || event === 'beforeCompact';

export class HookDenied extends Error {}

/** A session outlives individual agent instances (model changes, switching modes and ACP prompts). */
export class Lifecycle {
    private active?: { id: string; model: string };
    private readonly fallback = randomUUID();
    constructor(
        private readonly sources: () => (LifecycleSource | undefined)[],
        private readonly report: (message: string) => void = () => {},
    ) {}

    async start(id: string | undefined, model: string, subject: 'new' | 'resume' | 'duplicate'): Promise<void> {
        await this.end('switch');
        this.active = { id: id ?? randomUUID(), model };
        await this.fire({ event: 'sessionStart', model, subject });
    }

    async end(subject: 'switch' | 'close' = 'close'): Promise<void> {
        if (!this.active) { return; }
        const { model } = this.active;
        const done = this.fire({ event: 'sessionEnd', subject, model }, AbortSignal.timeout(5000));
        this.active = undefined;
        await done;
    }

    async fire(data: HookData, signal = new AbortController().signal): Promise<void> {
        const input = { ...data, sessionId: this.active?.id ?? this.fallback };
        const blocking = canRefuse(data.event);
        for (const source of this.sources()) {
            if (!source?.lifecycle) { continue; }
            if (signal.aborted) { break; }
            let message: string;
            try { message = await source.lifecycle(input, signal); }
            catch (error) { message = error instanceof Error && error.message || 'Hook failed'; }
            if (!message || signal.aborted) { continue; }
            const text = sanitize(message).trim().slice(0, 4000) || 'Hook refused the action';
            if (blocking) { throw new HookDenied('Denied: ' + data.event + ' hook: ' + text); }
            this.report(text);
        }
        if (blocking) { signal.throwIfAborted(); }
    }
}
