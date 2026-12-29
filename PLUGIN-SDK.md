# Codico Plugin SDK v1

A plugin is a folder with a manifest and a single JavaScript file. Distribute it as one JSON bundle. The same package works in the standalone CLI on Linux, macOS and Windows. The CLI's ACP agent can use granted providers, tools, hooks and turn integrations. Slash commands are for terminal chat.

## Try it offline

From a built checkout, use the packaged CLI. Replace `node packages/cli/bin/codico.js` with `codico` once an installed version includes the SDK.

```sh
node packages/cli/bin/codico.js plugin check examples/plugins/workbench
node packages/cli/bin/codico.js plugin pack examples/plugins/workbench workbench.json
node packages/cli/bin/codico.js plugin install workbench.json
node packages/cli/bin/codico.js plugin grant workbench command:slug provider:demo tool:slug
node packages/cli/bin/codico.js plugin run workbench.slug Hello Codico
node packages/cli/bin/codico.js agent --model plugin:workbench.demo/offline "Hello Codico"
```

The command returns `hello-codico`. The demo provider asks the agent to call `workbench.slug` and returns `Slug is hello-codico`. In chat, type `/workbench.slug Hello Codico`. See [the complete example](examples/plugins/workbench/plugin.js).

## Build a package

Create `codico-plugin.json` in your plugin directory.

```json
{
  "sdk": 1,
  "id": "notes",
  "version": "1.0.0",
  "description": "Tools for release notes"
}
```

Use lowercase letters, digits and hyphens for IDs and registration names. Start with a letter and use up to 30 characters. Each name must be unique within its kind. Add `plugin.js` next to the manifest.

```js
codico.registerCommand({ name: 'title', description: 'Draft a release heading' },
  ({ args }) => '## Release ' + args);

codico.registerHook({
  name: 'guard', description: 'Keep release notes generated', event: 'beforeEdit'
}, ({ subject }) => subject === 'RELEASE.md' ? 'Edit the source notes first.' : undefined);
```

The host supplies the global `codico`. Include [plugin.d.ts](packages/cli/plugin.d.ts) in your TypeScript project for editor assistance. Bundle dependencies into a single plain script before packing. Registration happens synchronously. Handlers can return promises.

| Registration | Handler input | Result and permission |
| --- | --- | --- |
| `registerCommand` | `{args}` with the rest of the line | Prints a JSON value or string directly. Grant `command:title` for `/notes.title`. |
| `registerTool` | Arguments from the model | Supply an object `inputSchema` for the model. Validate the arguments in your handler. Results go back to the model. Grant `tool:name`. |
| `registerProvider` | `{model, system, history, tools}` including conversation and tool results | Return text or `{text, calls, usage}`. Each call has `name` and `arguments`. Grant `provider:name` and choose `--model plugin:notes.name/model-id`. Optional `models` metadata populates the picker. |
| `registerHook` | `{event, subject, tool, output?}` with the proposed edit or command | Grant `hook:guard`. A message or exception at `beforeEdit` or `beforeCommand` refuses the operation. After a successful edit or completed command, `afterEdit` or `afterCommand` can append a report. Output is limited to the last 8,000 characters. |
| `registerIntegration` | `manual` receives JSON from `codico plugin call notes.name '{}'`. `turnEnd` receives `{model, steps, changes}` after a successful Agent turn with command access. | Grant `integration:name`. Manual results print to the terminal. Turn notifications are best effort. |

Native and text models use `plugin_call` with `{"tool":"package.name","args":{}}`. Returned provider calls go through Codico's normal tool availability and approval checks. Provider responses are delivered as a complete reply. Use the SDK declaration for usage reporting and message shapes.

## Lifecycle hooks

The [lifecycle example](examples/plugins/lifecycle/plugin.js) registers three independent hooks. Try a turn summary
without granting the other two.

```sh
codico plugin install examples/plugins/lifecycle
codico plugin grant lifecycle hook:summary
```

```js
codico.registerHook({
  name: 'solo', description: 'Keep work in the main agent', event: 'beforeTool', match: 'delegate'
}, () => 'Please inspect the code directly.');
```

Use `hook:solo` to enable this guard. A matching `beforeTool` can return a reason to block a call.
For reporting events such as `stop`, a returned string becomes a diagnostic. Nothing is printed when a handler
returns nothing. The SDK infers callback fields from the event name. See [events and payloads](STANDALONE-CLI.md#lifecycle-hooks)
for all 20 events and the approval rules. Grant prompt, tool and output hooks only to packages trusted with that data.

## Permission model

- Inspect the source and use `codico plugin check <folder-or-bundle>` to see the registrations and permissions. A content digest identifies the snapshot. It does not authenticate the publisher.
- `install` and `update` copy a snapshot into Codico's user settings area for the current workspace. Both start with zero grants. The source folder can be removed afterward. A checkout alone cannot activate a plugin under the default configuration. Keep `CODICO_CONFIG` in a trusted location.
- Use `codico plugin list`, `show notes`, `grant notes command:title`, `revoke notes command:title` or `remove notes` after the `codico plugin` prefix. Revoking without a permission removes all grants. Add `--cwd <project>` to select a workspace and `--json` for scripts.
- Restart a running chat to discover newly granted registrations. Each invocation rechecks the installed snapshot and grant, including in an open chat. Already dispatched operations may finish. Neither `--yes` nor `--allow-hooks` grants plugin privileges.
- Each invocation gets a fresh QuickJS environment with no direct Node modules, process environment, filesystem or shell. It has a 32 MiB guest heap, a 750 ms execution budget per synchronous phase and up to four sequential HTTP requests. Keep input and output small. The source limit is 256 Ki characters. There are up to 40 registrations per package.
- All handlers in a package share its code and granted network destinations. Grant a provider only if you trust it with your session. Grant hooks only if you trust them with proposed file contents and commands. Before hooks run before the normal workspace approval. Existing shell hooks and MCP servers have their own permissions.

## Connect a service

Declare exact HTTPS origins in the manifest, for example `"network": ["https://api.example.com"]`. Add this registration to `plugin.js` and run `codico plugin update <folder>` after changing an installed plugin.

```js
codico.registerIntegration({
  name: 'notify', description: 'Send a completion summary', event: 'turnEnd'
}, async summary => {
  const response = await codico.http({
    method: 'POST', url: 'https://api.example.com/events',
    bearer: true, body: JSON.stringify(summary)
  });
  if (response.status !== 202) throw Error('Service returned ' + response.status);
});
```

Replace the example endpoint with your own service. For package `notes`, set `CODICO_PLUGIN_NOTES_TOKEN` in the launching environment. Uppercase the ID and replace hyphens with underscores. Grant each capability explicitly.

```sh
codico plugin grant notes integration:notify net:https://api.example.com token:https://api.example.com
```

The host adds a bearer token only when requested and granted. The destination receives the token and can return it in a response, so use a narrowly scoped token. Omit `bearer` and the token grant for public APIs. The HTTP helper supports GET and POST, refuses private destinations, does not follow redirects, and caps response bodies at 1 MiB. Agent tool network access requires command access. Selecting a provider can send the conversation to its granted destinations in any mode.
