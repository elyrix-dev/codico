/// <reference path="../../../packages/cli/plugin.d.ts" />

codico.registerHook({
    name: 'solo', event: 'beforeTool', match: 'delegate', description: 'Disallow read-only helpers',
}, () => 'Please inspect the code directly.');

codico.registerHook({
    name: 'failed', event: 'toolError', description: 'Report failed tools without printing their arguments',
}, ({ subject, status }) => subject + ' ended with ' + status);

codico.registerHook({
    name: 'summary', event: 'stop', description: 'Print the outcome and reported token count',
}, ({ status, tokens }) => 'Turn ' + status + ' (' + tokens + ' tokens)');
