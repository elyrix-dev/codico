<p align="center">
  <a href="https://github.com/elyrix-dev/codico"><img src="https://raw.githubusercontent.com/elyrix-dev/codico/main/media/logo-128.png" width="96" alt="Codico logo" /></a>
</p>

<h1 align="center">Codico</h1>

<p align="center"><strong>The coding agent for your terminal that runs on the model you choose.</strong><br />
Local or cloud. You approve every change, and you can undo it.</p>

<p align="center">
  <a href="https://www.npmjs.com/package/codico_cli"><img src="https://img.shields.io/npm/v/codico_cli?style=flat-square&color=4c8dff" alt="npm version" /></a>
  <a href="https://github.com/elyrix-dev/codico/blob/main/LICENSE"><img src="https://img.shields.io/npm/l/codico_cli?style=flat-square&color=4c8dff" alt="MIT license" /></a>
  <a href="https://nodejs.org"><img src="https://img.shields.io/node/v/codico_cli?style=flat-square&color=4c8dff" alt="Node.js 20 or later" /></a>
  <img src="https://img.shields.io/badge/runs%20on-Windows%20%7C%20macOS%20%7C%20Linux-4c8dff?style=flat-square" alt="Runs on Windows, macOS and Linux" />
</p>

<p align="center">
  <a href="#quick-start">Quick start</a> ·
  <a href="#choose-a-model">Models</a> ·
  <a href="#stay-in-control">Control</a> ·
  <a href="#scripts-and-ci">Scripts and CI</a> ·
  <a href="#nodejs-sdk">SDK</a> ·
  <a href="https://github.com/elyrix-dev/codico/blob/main/STANDALONE-CLI.md">Full guide</a>
</p>

<p align="center">
  <img src="https://raw.githubusercontent.com/elyrix-dev/codico/main/.github/assets/codico-terminal.png" width="820" alt="Codico fixing a leap year bug: it plans three tasks, reads the file, shows the change as a diff to approve, runs the tests after approval and explains the fix, with the model's context, the tasks and the changed file in a panel beside the conversation" />
</p>
<p align="center"><sub>The Standard layout, with tasks and changes beside the conversation. <code>/layout</code> switches; Compact is the default.</sub></p>

## Quick start

```sh
npm install -g codico_cli
codico
```

Run it in your project folder. The first time, Codico helps you get a model: paste an API key, download a free one, or use the Claude Code or Codex login you already have. Then say what you want, in plain words.

You need Node.js 20 or later. You don't need an editor or a Codico account. To try it without installing, run `npx codico_cli`.

**Use Codico in an ACP editor.** Run `codico setup` once. In Zed or another Agent Client Protocol client, set the command to `codico` and the arguments to `["--acp"]`. The editor shows replies, tool activity and approval requests. [Editor setup and permissions](https://github.com/elyrix-dev/codico/blob/main/STANDALONE-CLI.md#use-codico-from-an-acp-editor).

## Why Codico

| Feature | What you get |
| --- | --- |
| **Your choice of model** | Run a local model, use your own API key, or use the Claude Code or Codex login you already have. Switch with `/model` during a conversation. |
| **Private if you want it** | With a model on your computer, your code isn't sent to a cloud model. `codico local recommend` finds the models your computer runs well, and `codico local bench` measures them. Codico collects no telemetry. |
| **You approve changes** | You see the diff before a file changes and the command before it runs. Approve it, edit it, or say what to do instead. |
| **You see what happens** | A command's output appears as it runs, and a long one can run in the background while Codico goes on. Diagrams in answers are drawn right in the terminal. When a decision is yours, Codico asks and gives you answers to choose from. |
| **Easy to go back** | `/undo` puts files back. `/rewind` takes the files and the conversation back to an earlier request. Both need git installed. |
| **Agents side by side** | `/team` splits a task among agents that work at the same time, each in its own copy of the project. Their work comes in after you approve it. They message each other, share a task board, start by themselves once the tasks they wait for are done, and come back with the conversation after a restart. `codico pipeline` runs such steps from a file, and `codico dashboard` shows the agents of every project. |
| **Checks its work** | After a change, Codico tells you whether the project's tests or checks passed, or that nothing was verified. With the browser on, it starts your dev server and checks the page itself: what it shows, its errors, its dialogs. A reviewer model then reads each change and Codico fixes what it finds (`autoReview`, on by default). |
| **Uses your apps** | With `--allow-desktop`, Codico can use the windows of your apps: read them, click, type, press keys, scroll, and check what each step changed (Linux, macOS, Windows; most complete on Windows). On Windows it can also work from a picture, for what has no controls to read. You approve each step, or let Auto mode go on: a step that looks as if it sends, pays or deletes still asks. |
| **Knows your code** | With a language server installed (TypeScript, Python, Go, Rust, C/C++), Codico finds definitions and uses as your editor does, renames across files, and sees the errors each of its edits brings, so it fixes them right away. |
| **Reads your documents and mail** | Ask about a PDF, Word, Excel or PowerPoint file: it is read on your computer, and the model gets its text. Connect Gmail, Google Calendar, Drive and Contacts (`codico mcp add gmail`), or Outlook and OneDrive (`codico mcp add outlook`), to find a free time, draft and send; you see each email before it goes. |
| **Remembers** | "How did we fix that last month?": Codico looks it up in your earlier conversations. Notes about how you like to work follow you to every project, once you approve them. |
| **A personal assistant** | `codico assistant` opens a chat about your own things: "when am I free with Ana this week?". Looking in your mail and calendar doesn't ask; sending or changing anything does. |
| **Works in scripts** | Pipe text in, get JSON out, and run tasks in the background or on a schedule. |

## Choose a model

| You have | Do this |
| --- | --- |
| Nothing yet, and want it free and local | Install and start [Ollama](https://ollama.com), then run `codico` and choose the free model. Codico downloads it for you (about 5 GB). |
| An API key for Anthropic, OpenAI, Google, Groq, DeepSeek, Mistral, xAI, Cerebras or OpenRouter | Run `codico`, choose the API key and paste it. |
| Claude Code or Codex, signed in | Run `codico` and choose one of their models. |
| LM Studio, llama.cpp, vLLM or another OpenAI-compatible server | Run `codico`, choose the local server and give its address. |

`/model` changes the model at any time, adds another key or server, and remembers your choice. For one run, use `--model`, for example `codico --model ollama/qwen3:14b`.

## Stay in control

Shift+Tab changes how much Codico may do:

| Mode | What it does |
| --- | --- |
| **Ask** | Answers questions. Cannot change files or run commands. |
| **Plan** | Writes a plan for you to approve. Cannot change files or run commands. |
| **Agent** | Edits files and runs commands, asking before each one. |
| **Auto** | Approves routine work in trusted folders. High-risk actions ask. |

In Agent mode, press `a` on a command to always allow it in this folder, such as `npm test`. `/permissions` shows and changes what no longer needs asking. A command that runs without your approval runs in the operating system's sandbox on Linux and macOS: it writes only in the project, package caches and temporary folders. Set budgets for tokens and cost in `/settings`.

## Everyday use

| Type | To |
| --- | --- |
| `@src/app.ts` | attach a file, a folder, an image, or a PDF, Word, Excel or PowerPoint document |
| Ctrl+V | paste a screenshot |
| Ctrl+P | find any command, setting or earlier conversation |
| Ctrl+F | search the conversation |
| Ctrl+B | see tasks, changed files and context at a glance |
| `!npm test` | run a command yourself and share its output |
| `/diff` | see what changed, file by file |
| `/undo` or `/rewind` | go back |
| `/timeline` | see each request's steps in time, and go back to one |
| `/web` | let Codico search the web and read docs (free: DuckDuckGo, or your own SearXNG) |
| `/pr` | share your branch's pull request; `/pr create` opens one, `/pr comments` works through its review |
| `/background` | hand a task to Codico on a branch of its own and keep working; `/jobs` to review and merge its work |
| `/running` | see the output of the commands Codico runs in the background, or stop one |
| `/edits` | hold Codico's changes and review them when the request ends: all, change by change, or none |
| `/commit` | commit what the conversation changed, with a message the model writes (`autoCommit` does it after each request) |
| `/coverage` | ask for tests of the lines no test runs, from your coverage report |
| `/effort` | set how hard the model thinks |
| `/resume` | open an earlier conversation |
| `/cd` | move Codico to another folder, with the conversation |
| `/` or `?` | see every command or shortcut |

```sh
codico -c                          # continue the latest conversation
codico history search oauth        # find an old one
codico update                      # get the latest version
```

## Scripts and CI

```sh
git diff | codico "Review these changes"
codico agent "Summarise src/" --json
codico agent "Fix the failing tests" --worktree --auto --timeout 900
codico schedule add "0 9 * * 1-5" "Summarise yesterday's commits"
codico automate --allow-commands --publish   # GitHub issues labelled "codico" become draft pull requests
```

`codico agent` runs one task and exits. For routine changes without a terminal, use `--auto` or combine `--allow-edits` or `--allow-commands` with `--yes`. High-risk actions need an exact grant or confirmation. Use `codico permissions --help` for workspace rules and domain restrictions. `--worktree` keeps your checkout as it is. Schedules run while the daemon or `codico schedule run` is active.

### Keep working after the terminal closes

```sh
codico daemon start
codico daemon submit "Review the current changes" --cwd ./project
codico daemon status --json
codico daemon jobs
codico daemon approvals
codico daemon sessions
codico daemon stop
```

One local daemon manages jobs across projects and runs your saved schedules. Submissions start read-only.
Use `--allow-edits` or `--allow-commands` to request approvals. Stopping the daemon leaves existing jobs running.
See `codico daemon --help` for replies, approvals, cancellation and session resumption.

With the daemon running, use `codico dashboard --web` to open a live task board for this project.
Pair your browser with the private, single-use link. Save drafts, run tasks, review approvals and diffs, and
resume conversations. Add projects with `--project <folder>`. Phone access on your private network requires
HTTPS with a trusted certificate. See `codico dashboard --help` for the options. Ctrl+C disconnects all devices.

### GitHub automation

`codico automate` turns labelled GitHub issues and CI failures into draft pull requests, each worked on in a branch of its own, and goes back to them when CI fails or a reviewer asks for changes. `codico automate workflow --model <id>` writes the GitHub Actions workflow that runs it on GitHub's own events.

In CI, give the key as an environment variable: `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GOOGLE_API_KEY`, `GROQ_API_KEY`, `DEEPSEEK_API_KEY`, `MISTRAL_API_KEY`, `XAI_API_KEY`, `CEREBRAS_API_KEY` or `OPENROUTER_API_KEY`.

## Make it yours

- **Models:** `/models` picks a model for each kind of work (plans, reviews, summaries…) and what to do when one fails.
- **Look and keys:** `/layout` shows tasks and changed files beside the conversation, `/theme` has light, dark, high-contrast and colour-blind friendly colours, `/keys` changes any shortcut, and Tab in `/model` marks favourite models.
- **Instructions and rules:** write `AGENTS.md`, or add files to `.codico/rules/` that can apply to some paths only.
- **MCP servers:** add local or remote ones with `codico mcp add`, then manage and sign in from `/mcp`.
- **Skills and agents:** install skills with `codico skill add owner/repo`, or write your own in `.codico/skills` and `.codico/agents`.
- **Your own commands:** a Markdown file in `.codico/commands` (or `~/.codico/commands`) is a slash command: `/review` sends the text of `review.md`, with what you type after it in `$ARGUMENTS`. Its `` !`git diff` `` lines run first and their output goes in. Claude Code's `.claude/commands` work too.
- **Plugin SDK.** Run `codico plugin --help` to install workspace plugins and grant individual tools, providers, commands, hooks and integrations. [Build your first package](https://github.com/elyrix-dev/codico/blob/main/PLUGIN-SDK.md).
- **Marketplace:** `codico marketplace` (or `/marketplace` in the chat) installs community skills, agents, MCP servers and hooks into the project, each after a review of what it adds and a security scan. `codico package check` gets your own package ready for the registry.
- **Web and browser.** `--allow-web` enables web search. `--allow-browser` enables Chromium, Firefox or WebKit for page interactions, assertions and visual checks.
- **Debugger:** with commands allowed, Codico runs your program or `npm test` under the debugger and stops where it fails, with the call stack and the variables. Node needs nothing more; Python needs `debugpy`.
- **Search by meaning:** `codico index` (or `/index`) embeds the project with a model on your computer (`ollama pull nomic-embed-text`) or a provider's. Codico's code search then also finds code by what it does, not only by its words.
- **Smaller requests:** with [ACCO](https://github.com/elyrix-dev/ai-coding-context-optimizer) 1.24 running (`acco sdk-serve .`), `codico config set acco true` sends each request to OpenRouter or to your own key's provider through it first. It shortens large tool results and tool definitions, and `/status` shows the tokens saved. If ACCO does not answer, requests go out as they are.
- **GitHub:** `/pr create` opens a pull request for your branch, `/pr comments` works through its review comments, and `/github <words>` searches the repository's issues. Save a token with `codico auth set github <token>`, or sign in to the GitHub CLI.

### Validated JSON for CI

```sh
codico agent "List files that need tests" --json-schema '{"type":"array","items":{"type":"string"}}'
codico agent "Review the diff" --json-schema-file review.schema.json > review.json
```

The CLI prints a single validated value. Add `--json` for JSONL events with a parsed `run_result.structured_output`.
An invalid answer gets one correction without tools by default. Use `--schema-retries 0` to fail immediately.
See [JSON Schema output](https://github.com/elyrix-dev/codico/blob/main/STANDALONE-CLI.md#json-schema-output-for-ci-and-the-sdk)
for supported schemas and exit codes.

### Check a web app in Firefox or WebKit

```sh
codico browser install firefox webkit
codico chat --allow-browser --browser-engine firefox
codico chat --allow-browser --browser-engine webkit
```

Chromium remains the default. Use `codico config set browserEngine firefox` to change it for future sessions.
Browser access always requires `--allow-browser`. Use the matching Playwright builds for Firefox and WebKit.
Each engine has its own screenshot baselines. See [browser setup and SDK options](https://github.com/elyrix-dev/codico/blob/main/STANDALONE-CLI.md#browser-engines).

## Node.js SDK

Put the same agent in your own tools. TypeScript types are included, and both `import` and `require` work.

```js
import { createCodicoAgent } from 'codico_cli';

const agent = createCodicoAgent({ cwd: process.cwd(), model: 'ollama/qwen3:14b' });
console.log(await agent.run('Review this project'));
```

To receive parsed JSON, set `outputSchema` and call `await agent.runStructured(task)`.
The regular `run` method returns the validated JSON string and stores its parsed value in `agent.lastStructuredOutput`.

**An SDK agent can only read** until you allow more. Give it `permissions`, and an `approve` function that decides on each action:

```js
const agent = createCodicoAgent({
  cwd: process.cwd(),
  model: 'direct:anthropic/claude-sonnet-5-5',   // reads ANTHROPIC_API_KEY
  permissions: 'all',
  approve: async (kind, description) =>
    kind === 'write' || description === 'Run command: npm test',
});

for await (const event of agent.runStream('Fix the failing tests')) {
  if (event.type === 'delta') process.stdout.write(event.text ?? '');
  if (event.type === 'toolStart') console.log(`\n> ${event.tool} ${event.text ?? ''}`);
}

console.log(agent.lastVerification?.status);     // 'passed', 'failed' or 'unverified'
```

| Option | Meaning |
| --- | --- |
| `cwd`, `model` | The project folder and the model ID (required) |
| `permissions` | `'read'` (default), `'edits'` to also change files, or `'all'` to also run commands |
| `approve` | Called before each edit or command. Return `true` to allow it. Without it, everything is refused. |
| `review` | Like `approve`, but can also give a reason or a replacement: `{ approved, reason, content }` |
| `ollamaUrl` | Address of a local OpenAI-compatible server |
| `maxSteps`, `effort` | The most model requests per run, and how hard the model thinks: `'low'`, `'medium'` or `'high'` |
| `canAsk` | `true` lets the model end a reply with a question; `false` tells it to decide for itself |
| `commandTimeoutSeconds` | Seconds a command may run (120 unless set). One the model starts in the background has no limit, and is stopped when the run ends. |
| `extraInstructions` | Text added to the system prompt |

| Event | Carries |
| --- | --- |
| `delta`, `text` | `text`: a piece of the reply as it arrives, then the whole reply |
| `toolStart`, `toolResult` | `tool`, and `text`: the file or command, then the result. Results also have `ok`. |
| `toolOutput` | `text`: what a running command prints, as it prints it |
| `usage` | `promptTokens` and `completionTokens` |
| `verification` | `report`: whether checks passed after a change |

The SDK reads API keys from the environment, not the ones saved with `codico auth`. To stop a run, pass an `AbortSignal` as the second argument of `run` or `runStream`.

## Troubleshooting

- **PowerShell says "running scripts is disabled on this system"** (for `npm` or `codico`): run `Set-ExecutionPolicy -Scope CurrentUser RemoteSigned` once. Windows PowerShell runs no scripts by default, and `npm` and `codico` start through one (`npm.ps1`, `codico.ps1`). This allows scripts on your computer; scripts downloaded from the internet still need a signature. To leave the setting alone, type `npm.cmd` and `codico.cmd` instead.
- **A model doesn't answer:** run `codico doctor`. It checks the model, keys, git and search tools.
- **Something else:** [open an issue](https://github.com/elyrix-dev/codico/issues).

---

<p align="center">
  <a href="https://github.com/elyrix-dev/codico/blob/main/STANDALONE-CLI.md">Full guide</a> ·
  <a href="https://github.com/elyrix-dev/codico/blob/main/CHANGELOG.md">Changelog</a> ·
  <a href="https://github.com/elyrix-dev/codico">Source and VS Code extension</a> ·
  <a href="https://github.com/elyrix-dev/codico/blob/main/LICENSE">MIT license</a>
</p>

<p align="center">If Codico helps you, a <a href="https://github.com/elyrix-dev/codico">star on GitHub</a> helps others find it.</p>
