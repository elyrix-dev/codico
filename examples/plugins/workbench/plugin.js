/// <reference path="../../../packages/cli/plugin.d.ts" />
// This example stays offline. The provider is a deterministic demo for testing tool calls.
/** @param {unknown} text */
const slug = text => String(text).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

codico.registerCommand({ name: 'slug', description: 'Format words for a URL' },
    ({ args }) => slug(args));

codico.registerTool({
    name: 'slug', description: 'Turn text into a URL slug',
    inputSchema: { type: 'object', properties: { text: { type: 'string' } }, required: ['text'] },
}, ({ text }) => {
    if (typeof text !== 'string') throw Error('Expected text');
    return slug(text);
});

codico.registerProvider({ name: 'demo', models: ['offline'], description: 'Offline slug demo' }, ({ history, tools }) => {
    const last = history.at(-1);
    if (!last) return "Ask me to make a slug";
    if (last.role === 'tool') return 'Slug is ' + last.content;
    if (!tools.some(t => t.name === 'plugin_call')) return 'Grant tool:slug to run the demo';
    return { calls: [{ name: 'plugin_call', arguments: { tool: 'workbench.slug', args: { text: last.content } } }] };
});

codico.registerHook({ name: 'lock', description: 'Keep generated files untouched', event: 'beforeEdit' },
    ({ subject }) => subject.startsWith('generated/') ? 'Edit the source instead.' : undefined);

codico.registerIntegration({ name: 'ticket', description: 'Format a ticket title', event: 'manual' },
    data => {
        if (!data || typeof data !== 'object' || Array.isArray(data)) throw Error('Expected a ticket');
        return { label: '[' + data.id + '] ' + data.title };
    });
