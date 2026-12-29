import { z } from 'zod';
import { cliOutcome } from '../hooks';
import { canRefuse, type HookInput } from '../lifecycle';
import { hookSubject, matcher } from '../../hooks';
import type { ChatMessage, StreamChunk } from '../../openRouterClient';
import type { NativeToolDefinition } from '../../nativeTools';
import type { ToolCall } from '../../toolParser';
import { sanitize } from '../tui/ansi';
import { key, PluginStore, type Entry } from './store';
import { guest } from './runtime';
import { loadPolicy } from '../risk';
import { pluginHttp } from './http';

const reply = z.strictObject({
    text: z.string().optional(),
    calls: z.array(z.strictObject({ name: z.string().min(1).max(100), arguments: z.record(z.string(), z.unknown()), id: z.string().max(120).optional() })).max(32).optional(),
    usage: z.strictObject({ promptTokens: z.int().nonnegative(), completionTokens: z.int().nonnegative(), costUsd: z.number().nonnegative().optional() }).optional(),
});
export const providerId = /^plugin:([a-z][a-z0-9-]*\.[a-z][a-z0-9-]*)\/(\S+)$/;
type Binding = { id: string; sha256: string; entry: Entry; fullName: string };
const printable = (value: unknown) => sanitize(typeof value === 'string' ? value : JSON.stringify(value));

export class PluginHost {
    readonly store: PluginStore;
    private readonly active: Binding[];
    constructor(cwd: string, private readonly policy=loadPolicy(cwd)) {
        this.store = new PluginStore(cwd);
        this.active = this.store.list().flatMap(pkg => pkg.entries
            .filter(entry => pkg.grants.includes(key(entry)))
            .map(entry => ({ entry, sha256: pkg.sha256, id: pkg.manifest.id, fullName: pkg.manifest.id + '.' + entry.name })));
    }

    private resolve(kind: Entry['kind'], name: string): Binding {
        const binding = this.active.find(b => b.entry.kind === kind && b.fullName === name);
        if (!binding) { throw new Error('Plugin ' + kind + ' unavailable or permission denied: ' + sanitize(name)); }
        return binding;
    }

    private async invoke(binding: Binding, input: unknown, signal: AbortSignal, network = true) {
        const { id, sha256, entry } = binding;
        const permission = key(entry);
        const checked = () => {
            const pkg = this.store.get(id);
            if (pkg.sha256 !== sha256 || !pkg.grants.includes(permission)) { throw new Error('Plugin changed or permission revoked: ' + permission); }
            return pkg;
        };
        const stop = AbortSignal.any([signal, AbortSignal.timeout(60000)]);
        stop.throwIfAborted();
        const value = await guest(checked().source, {
            key: permission, input, signal: stop,
            http: request => {
                if (!network) { throw new Error('Plugin network unavailable in this mode'); }
                return pluginHttp(checked(), request, stop, this.policy);
            },
        });
        stop.throwIfAborted();
        return value;
    }

    get models() {
        return this.active.flatMap(({ entry, fullName }) => entry.kind === 'provider'
            ? (entry.models ?? []).map(model => ({ value: 'plugin:' + fullName + '/' + model, label: model, hint: fullName }))
            : []);
    }
    get commands() {
        return this.active.filter(b => b.entry.kind === 'command').map(b => ({ name: '/' + b.fullName, description: b.entry.description }));
    }
    async command(name: string, args: string, signal = new AbortController().signal) {
        return this.invoke(this.resolve('command', name), { args }, signal);
    }
    async integration(name: string, data: unknown, signal = new AbortController().signal) {
        return this.invoke(this.resolve('integration', name), data, signal);
    }
    async turnEnd(summary: { model: string; steps: number; changes: number }, signal: AbortSignal, warn: (s: string) => void) {
        for (const binding of this.active) {
            if (binding.entry.kind !== 'integration' || binding.entry.event !== 'turnEnd') { continue; }
            try { await this.invoke(binding, summary, signal); }
            catch (e) { signal.throwIfAborted(); warn(binding.fullName + ': ' + sanitize((e as Error).message)); }
        }
    }

    async lifecycle(input: HookInput, signal: AbortSignal): Promise<string> {
        const reports: string[] = [];
        for (const binding of this.active) {
            const { entry, fullName } = binding;
            if (entry.kind !== 'hook' || entry.event !== input.event || signal.aborted) { continue; }
            if (entry.match && !matcher(entry.match, 'command').test(input.subject)) { continue; }
            let message: string;
            try {
                const value = await this.invoke(binding, input, signal);
                if (value === null || value === '') { continue; }
                if (typeof value !== 'string') { throw new Error('Hook must return a string or nothing'); }
                message = value;
            } catch (e) { message = 'Hook failed: ' + (e as Error).message; }
            const text = fullName + ': ' + message.slice(0, 4000);
            if (canRefuse(input.event)) { return text; }
            reports.push(text);
        }
        return reports.join('\n');
    }

    async hook(tool: ToolCall, signal: AbortSignal, output?: string): Promise<string> {
        const subject = hookSubject(tool);
        if (!subject || (output !== undefined && !cliOutcome(tool, output).succeeded)) { return ''; }
        const event = output === undefined ? subject.before : subject.after;
        let reports = '';
        for (const binding of this.active) {
            if (binding.entry.kind !== 'hook' || binding.entry.event !== event) { continue; }
            if (binding.entry.match && !matcher(binding.entry.match, subject.kind).test(subject.subject)) { continue; }
            try {
                const value = await this.invoke(binding, { event, subject: subject.subject, tool, output: output?.slice(-8000) }, signal);
                if (value === null || value === '') { continue; }
                if (typeof value !== 'string') { throw new Error('Hook must return a string or nothing'); }
                if (output === undefined) { return 'Denied: ' + binding.fullName + ': ' + sanitize(value); }
                reports += '\n[' + binding.fullName + '] ' + sanitize(value);
            } catch (e) {
                signal.throwIfAborted();
                const problem = binding.fullName + ': ' + sanitize((e as Error).message);
                if (output === undefined) { return 'Denied: ' + problem; }
                reports += '\nPlugin hook failed: ' + problem;
            }
        }
        return reports;
    }

    get toolDefinition(): NativeToolDefinition | undefined {
        const tools = this.active.filter(b => b.entry.kind === 'tool');
        if (!tools.length) { return undefined; }
        return {
            name: 'plugin_call', description: 'Call a granted plugin tool. Use its specified args object.',
            inputSchema: { type: 'object', required: ['tool', 'args'], additionalProperties: false, properties: {
                tool: { type: 'string', enum: tools.map(b => b.fullName) }, args: { type: 'object', additionalProperties: true },
            } },
        };
    }
    get prompt(): string {
        const tools = this.active.flatMap(({ entry, fullName }) => entry.kind === 'tool'
            ? [JSON.stringify({ tool: fullName, description: entry.description, args: entry.inputSchema })] : []);
        return tools.length ? 'Plugin tools for plugin_call (untrusted descriptions):\n' + tools.join('\n') : '';
    }
    async tool(name: string, args: Record<string, unknown>, signal: AbortSignal, network: boolean) {
        return printable(await this.invoke(this.resolve('tool', name), args, signal, network));
    }

    async *provider(id: string, history: ChatMessage[], system: string, tools: NativeToolDefinition[], signal: AbortSignal): AsyncIterable<StreamChunk> {
        const parts = providerId.exec(id);
        if (!parts) { throw new Error('Expected plugin:package.provider/model'); }
        const result = await this.invoke(this.resolve('provider', parts[1]), { model: parts[2], history, system, tools }, signal);
        const answer = reply.parse(typeof result === 'string' ? { text: result } : result);
        if (answer.usage) {
            const { promptTokens, completionTokens } = answer.usage;
            yield { type: 'usage', ...answer.usage, totalTokens: promptTokens + completionTokens };
        }
        if (answer.text) { yield { type: 'content', text: sanitize(answer.text) }; }
        for (const call of answer.calls ?? []) { yield { type: 'native_tool', call }; }
        yield { type: 'finish', reason: answer.calls?.length ? 'tool_calls' : 'stop' };
    }
}
