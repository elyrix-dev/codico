/** Codico Plugin SDK v1. Include this declaration in an authoring project. No runtime import is needed. */
declare namespace CodicoPlugin {
    type Json = string | number | boolean | null | Json[] | { [key: string]: Json };
    type Handler<Input, Output> = (input: Input) => Output | Promise<Output>;
    interface Metadata { name: string; description: string }
    interface Tool { name: string; description: string; inputSchema: Record<string, unknown> }
    interface Call { name: string; arguments: Record<string, Json>; id?: string }
    interface Message {
        role: 'system' | 'user' | 'assistant' | 'tool';
        content: string | ({ type: 'text'; text: string } | { type: 'image_url'; image_url: { url: string } })[];
        nativeToolCalls?: Call[];
        toolName?: string;
        toolCallId?: string;
    }
    interface Request { model: string; system: string; history: Message[]; tools: Tool[] }
    interface Reply {
        text?: string;
        calls?: Call[];
        usage?: { promptTokens: number; completionTokens: number; costUsd?: number };
    }
    type HookEvent = 'beforeEdit' | 'afterEdit' | 'beforeCommand' | 'afterCommand';
    interface HookInput { event: HookEvent; subject: string; tool: Record<string, Json>; output?: string }
    interface TurnSummary { model: string; changes: number; steps: number }
    interface SDK {
        registerTool(meta: Metadata & { inputSchema: { type: 'object'; [key: string]: unknown } }, run: Handler<Record<string, Json>, Json>): void;
        registerCommand(meta: Metadata, run: Handler<{ args: string }, Json>): void;
        registerProvider(meta: Metadata & { models?: string[] }, run: Handler<Request, Reply | string>): void;
        registerHook(meta: Metadata & { event: HookEvent }, run: Handler<HookInput, string | void>): void;
        registerIntegration(meta: Metadata & { event: 'manual' }, run: Handler<Json, Json | void>): void;
        registerIntegration(meta: Metadata & { event: 'turnEnd' }, run: Handler<TurnSummary, Json | void>): void;
        http(options: { url: string; method?: 'GET' | 'POST'; body?: string; bearer?: boolean }): Promise<{ status: number; body: string }>;
    }
}
declare const codico: CodicoPlugin.SDK;
