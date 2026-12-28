import type { QuickJSWASMModule } from 'quickjs-emscripten-core';
import { sanitize } from '../tui/ansi';

// No Node globals, module loader or live JS objects cross the boundary. All calls, including
// discovery during install, run in a new guest. The only possible host operation is a JSON request.
let engine: Promise<QuickJSWASMModule> | undefined;
async function load(): Promise<QuickJSWASMModule> {
    const { newQuickJSWASMModuleFromVariant } = await import('quickjs-emscripten-core');
    const variant = require('@jitl/quickjs-singlefile-cjs-release-sync').default;
    return newQuickJSWASMModuleFromVariant(variant);
}

const bootstrap = `
'use strict';
const handlers = new Map(), registrations = [];
function register(kind) {
    return (metadata, run) => {
        if (typeof run !== 'function') throw Error('A handler is required');
        registrations.push({...metadata, kind});
        handlers.set(kind + ':' + metadata.name, run);
    };
}
let state = {}, resume;
const codico = Object.freeze({
    registerTool: register('tool'), registerCommand: register('command'),
    registerProvider: register('provider'), registerHook: register('hook'),
    registerIntegration: register('integration'),
    http: request => new Promise(resolve => {
        if (resume) throw Error('Await each HTTP request before starting another');
        state = { request };
        resume = resolve;
    })
});
function respond(response) {
    const resolve = resume;
    resume = undefined;
    state = {};
    resolve(response);
}
async function invoke(name, input) {
    try {
        const value = await handlers.get(name)(input);
        state = { result: value === undefined ? null : value };
    } catch (e) { state = { error: String(e) }; }
}
`;

export async function guest(source: string, call?: {
    key: string; input: unknown; signal: AbortSignal;
    http(request: unknown): Promise<unknown>;
}): Promise<unknown> {
    const module = await (engine ??= load());
    const vm = module.newContext();
    const rt = vm.runtime;
    let deadline = Date.now() + 750;
    rt.setMemoryLimit(32 * 1024 * 1024);
    rt.setMaxStackSize(512 * 1024);
    let interrupted = false;
    rt.setInterruptHandler(() => {
        interrupted ||= Date.now() > deadline || !!call?.signal.aborted;
        return interrupted;
    });
    const evaluate = (code: string, read = false): string => {
        call?.signal.throwIfAborted();
        const result = vm.evalCode(code, 'plugin.js', { type: 'global' });
        if (result.error) {
            result.error.dispose();
            throw new Error('Plugin execution failed (invalid script, exception or resource limit)');
        }
        try {
            if (!read) { return ''; }
            if (vm.typeof(result.value) !== 'string') { throw new Error('Expected plugin JSON'); }
            const value = vm.getString(result.value);
            if (value.length > 1024 * 1024) { throw new Error('Plugin response exceeds 1 MiB'); }
            return value;
        } finally { result.value.dispose(); }
    };
    // Encode as a JSON string, not an object literal (including for keys like __proto__).
    const arg = (value: unknown) => 'JSON.parse(' + JSON.stringify(JSON.stringify(value)) + ')';
    try {
        evaluate(bootstrap);
        evaluate(source);
        if (interrupted) { throw new Error('Plugin execution time limit exceeded'); }
        if (!call) { return JSON.parse(evaluate('JSON.stringify(registrations)', true)); }
        evaluate('invoke(' + arg(call.key) + ',' + arg(call.input) + ')');
        for (let i = 0; i <= 4; i++) {
            const jobs = rt.executePendingJobs(1000);
            if (jobs.error) { jobs.error.dispose(); throw new Error('Plugin job failed'); }
            if (interrupted) { throw new Error('Plugin execution time limit exceeded'); }
            if (rt.hasPendingJob()) { throw new Error('Plugin job limit reached'); }
            const state = JSON.parse(evaluate('JSON.stringify(state)', true));
            if (typeof state?.error === 'string') { throw new Error(sanitize(state.error).slice(0, 500)); }
            if (state && Object.prototype.hasOwnProperty.call(state, 'result')) { return state.result; }
            if (!state?.request) { throw new Error('Plugin did not return a result'); }
            if (i === 4) { throw new Error('Plugin HTTP request limit reached'); }
            call.signal.throwIfAborted();
            const response = await call.http(state.request);
            deadline = Date.now() + 750;
            evaluate('respond(' + arg(response) + ')');
        }
    } finally { vm.dispose(); }
}
