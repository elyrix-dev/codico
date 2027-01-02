# Codico standalone CLI (Windows / macOS / Linux)

Codico's native CLI runs directly in **Node.js 20+**; it does **not** start VS Code, Electron, or a Linux display server. The original `codico run` and `codico automate` commands still use the editor-backed headless system and are unchanged.

## Install and start

```sh
npm install -g codico_cli   # Node.js 20 or later; installs the `codico` command
codico                      # opens the interactive terminal in the current folder
```

To run it from a clone of this repository instead:

```sh
npm ci
npm run compile
npm link          # makes the `codico` command available
```

On Windows, PowerShell runs no scripts until you allow it, and both `npm` and `codico` start through one (`npm.ps1`, `codico.ps1`), so `npm install` or `codico` can fail with "running scripts is disabled on this system". Allow it once for your account; scripts downloaded from the internet still need a signature:

```powershell
Set-ExecutionPolicy -Scope CurrentUser RemoteSigned
```

To leave the setting alone, type `npm.cmd` and `codico.cmd` instead, or use Command Prompt.

`codico doctor` checks Node, the selected model, provider keys, git, ripgrep and browser support, and says how to fix what is missing.

## Use Codico from an ACP editor

Run `codico setup` in a terminal first to choose a model and store any credentials. Then configure your editor to launch
`codico` with the argument `--acp`. This starts an [Agent Client Protocol v1](https://agentclientprotocol.com/)
server on stdin and stdout. It stays open for the editor. Only protocol messages go to stdout. Diagnostics go to stderr.

For [Zed](https://zed.dev/docs/ai/external-agents), add a custom agent in Agent Settings, or merge this into settings.json:

```json
{
  "agent_servers": {
    "Codico": {
      "type": "custom",
      "command": "codico",
      "args": ["--acp"]
    }
  }
}
```

If the editor cannot find the command (including Windows clients that cannot launch npm's `.cmd` shim), use
`node` as the command and the absolute path to `packages/cli/bin/codico.js` followed by `--acp` as the arguments
for a built checkout. For an npm install the entry point is `codico_cli/bin/codico.js` under `npm root -g`.
The same command and arguments work in clients that let you register an external ACP agent.

- **Workspace and history.** The client supplies an absolute working directory per session. Use `--cwd /path/to/project`
  to restrict the server to that directory. Codico uses the files on disk, so save editor buffers first. Sessions
  support listing by folder, loading with conversation replay, resuming without replay, and closing. The default list
  uses the launch directory. `--no-session` disables saving and loading. Only one prompt can run per session at a time.
- **Permissions.** Agent is the default. Review each edit or command in the editor. Only an explicit one-time grant
  approves it. The editor may have its own auto-approval policy, so use a trusted client. Ask and Plan cannot edit
  or run commands. Launch with `--ask` or `--plan` to restrict the session to those two modes, or `--allow-edits`
  to allow approved file changes without shell access. `--yes` and `--auto` are rejected. Cancelling a turn stops
  pending approvals and ongoing work. Changes already applied stay on disk.
- **Context and progress.** Attach text, resource references, embedded text and images (on compatible models).
  Links are passed as references and are never fetched automatically. Replies, tool activity and task plans appear
  as session updates. Codico runs its own workspace tools, without requiring the client's filesystem or terminal API.
- **Models and tools.** The usual saved defaults, `CODICO_MODEL`, `--model`, `--plan-model`, `--ollama-url` and
  `--effort` apply. Client-supplied stdio and streamable HTTP MCP servers require approval to start and to call.
  Use `--allow-mcp` to include servers from the project too. MCP runs only in Agent mode with command access.
  Browser, desktop, web and project hook flags are unavailable in ACP sessions.

## Plugin SDK

Build and install JavaScript packages with custom tools, model providers, slash commands, hooks and integrations.
Run `codico plugin --help` for management commands. Installations are workspace-specific and start with no permissions.
See [Plugin SDK v1](PLUGIN-SDK.md) for a working offline example, grants, revocation and HTTP access.

## Models

| Model ID | Where it runs | Needs |
| --- | --- | --- |
| `ollama/<name>` | Ollama at `http://localhost:11434` | the model pulled (`ollama pull <name>`) |
| `ollama/<name>` + `--ollama-url <url>` | any local OpenAI-compatible server (llama.cpp, LM Studio, vLLM, Strata…) | the server running; Codico calls `<url>/v1/chat/completions` and lists models from `/v1/models` |
| `direct:<provider>/<model>` | Anthropic, OpenAI, Google, Groq, DeepSeek, Mistral, xAI, Cerebras | `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `GOOGLE_API_KEY`, `GROQ_API_KEY`, `DEEPSEEK_API_KEY`, `MISTRAL_API_KEY`, `XAI_API_KEY` or `CEREBRAS_API_KEY` |
| OpenRouter ID (e.g. `anthropic/claude-sonnet-5.5`) | OpenRouter | `OPENROUTER_API_KEY` |
| `claude-code/<sonnet\|opus\|haiku>`, `chatgpt/<model>` | your Claude Code or Codex login | the `claude` or `codex` command installed |

Save a default so a plain `codico` uses it:

```sh
codico config set model ollama/qwen3:14b
codico config set ollamaUrl http://127.0.0.1:8092   # only for a non-default local server
```

Precedence: `--model` / `--ollama-url` flags, then `CODICO_MODEL`, then `~/.codico/config.json`. The config file is user-level only on purpose: a file in a repository could otherwise send your code to a model or endpoint of the repository's choosing.

On a first run with no model set up, Codico offers the ways to get one: paste an API key (hidden, saved in `~/.codico/credentials.json`), a free model through Ollama, your Claude Code or Codex login, or another local server. `/model` lists every model this computer can use, those of OpenRouter included when it has a key; type to search it. Its last entries add an API key or another server.

If the selected model cannot be used when a chat starts (not pulled, server not running, key missing), Codico says why in plain words, lists the models this computer can use and saves your pick. If a turn later fails because of the model, it offers another model and retries the request.

**A model for each kind of work.** `/models` sets which model plans, explores, develops, tests, reviews, writes
documentation and summarises long conversations; what has none set uses the main model. For example a fast local model
explores and summarises, a strong one plans and reviews. The settings are `planModel`, `explorerModel`, `developerModel`,
`testerModel`, `reviewerModel`, `writerModel` and `summaryModel`.

**When a model fails.** When a model is down, overloaded, rate-limited, out of credit or refuses its key, Codico asks
which model goes on with the request: the ones listed in `/models` ("When a model fails"), the same one again, another,
or stop. With `codico config set fallback auto` it goes on with the next listed model by itself and says so in the
transcript, except that work on a local model never goes to a provider without asking. `off` stops, as before. The
model that stood in answers until the end of that request; the next one starts with the main model again.

## Modes

Before each chat session Codico asks how it should work in the folder; the folder's last choice is pre-selected, so Enter keeps it. Shift+Tab cycles the modes at the prompt (**Ask → Plan → Agent → Auto**), `/mode` opens the menu, and the current mode is shown before the prompt (`agent ❯`).

| Mode | What Codico does |
| --- | --- |
| **Ask** (`--ask`) | Reads and searches your code and answers questions. Cannot change files or run commands. |
| **Plan** (`--plan`) | Read-only, enforced whatever mode you came from. Writes a numbered plan naming the files affected, then asks **"Carry out this plan?"**: *Yes, with Agent*, *Yes, with Auto*, *Save it as a file* (in `.codico/plans/`, to carry out later with `/plan run`), or *keep planning*, in which case your next message revises the plan. `/plan <task>` does the same from any mode. |
| **Agent** | Edits files and runs commands, asking before each one. |
| **Auto** (`--auto`) | Approves routine edits and checks in trusted folders. High-risk actions ask unless explicitly granted. |

Flags skip the startup question. `--allow-edits` (edit files, no commands) and `--allow-commands` remain available, mainly for scripts. Folder choices are kept in `~/.codico/workspaces.json`.

**A model for plans.** Plans can be written by another model than the one that carries them out: a strong reasoning
model plans, a fast one edits. Set it with `/model plan` (a list), `/model plan <id>`, `--plan-model <id>` or
`codico config set planModel <id>`; `/model plan off` goes back to one model. The status line names the model at work.

## Using the terminal

Answers stream live with Markdown rendering. Each tool call is one line with a short result:

```
● Write(index.html)
  ⎿  Wrote index.html (6265 bytes)
● Bash(npm test)
  ⎿  Exited with code 1
     ✖ todos survive a restart
✓ Done · 18.4s · 7 tools · 10.8k in · 1.3k out
```

**Approvals** show the change as a colored diff and take one key:

| Key | Effect |
| --- | --- |
| **Enter** (or `y`) | Approve |
| **Esc** (or `n`) | Deny |
| **Ctrl+C** | Deny and stop Codico |
| **Tab** | Deny and say why: type what to do instead in the box; Codico reads it with the refusal and tries again |
| `v` | See all of it. A file change opens with line numbers, next to the file as it is now; a command that is too long for the card (it says how many lines are not shown) opens in full |
| `e` | Change it before it happens. A file change opens in your editor (`$VISUAL`, `$EDITOR`, VS Code, else Notepad or vi): save and close it, and your version is written. A command is put in the box to edit: Enter runs your version. Codico is told what you changed |
| `a` | On a command: choose what never asks again. This exact command or, for well-known build and test tools, the command with any arguments (`npm test *`), in this folder; or every command until Codico closes. On anything else: approve, and stop asking for that kind of action this session (file edits, MCP tools, browser actions or web pages). `/permissions` shows and changes them |

Only keys pressed after the approval appears count, one at a time, so text typed while Codico works or pasted can never approve anything. When an approval takes the place of a view or menu you were in, it waits a moment before it takes keys.

| Input | Effect |
| --- | --- |
| plain text | Ask for what you want: "add tests for utils.ts", "why does the build fail?" |
| `@path/file.ts`, `@path/file.ts:10-40`, `@src/components` | Attach a file, some of its lines, or the list of a folder's files (read through the same workspace guard as the tools) |
| Ctrl+V, or a file dropped on the terminal | Attach a screenshot or an image (see [Attaching files and images](#attaching-files-and-images)) |
| Ctrl+R | Search what you typed before |
| Ctrl+P (or F1, Alt+P) | Find any command, setting, shortcut, skill or earlier conversation |
| Ctrl+F (or Alt+/) | Search the conversation and move through it |
| `!git status` | Run a command yourself; its output is shared with your next message |
| `/` | Open the command menu |
| line ending in `\` | Continue the prompt on the next line |
| Tab | Complete `/commands`, project skills, `@agents` and file paths |
| Shift+Tab | Switch mode |
| typing during a turn | Message Codico while it works (see below); `!command` runs at once |
| Esc | Stop the turn (when the box is empty) |
| Esc Esc | In the empty box: go back to before an earlier request (`/rewind`). With text in the box: clear it |
| Ctrl+O | The latest step in full: what a command printed (also while it runs), a file that was read, a diff |
| Ctrl+G (or Alt+G) | The agents at work (`/team`) |
| Ctrl+B (or Alt+S) | Tasks, changed files and context at a glance, or in the panel beside the conversation (see [Finding your way](#finding-your-way)) |
| Alt+M | The next of your favourite models |
| Ctrl+T | Codico's task list, pinned above the box while it works: one line, or all of it |
| Ctrl+C | Interrupt the turn; at an empty prompt, press twice to quit (`exit` also quits) |

**While a command runs**, the last lines it prints are shown above the box; when it ends, its result goes into the
transcript and Ctrl+O has all of it. A command is stopped after two minutes: `codico config set commandTimeout 600` gives it
ten.

**Long commands in the background.** For a command that takes longer or does not end, such as a long build, a big test
suite or a watcher, Codico starts it in the background and goes on working. It asks first, as for any command, and the
same rules, hooks and sandbox apply. Such a command has no time limit, and up to eight run at once.

- Codico reads the result when the command ends, or waits for it when it needs it. A test run that passes in the
  background counts as checking the change, unless code changed after it started.
- When a reply is done and a command still runs, it goes on, and the status line says `1 running`. Once it ends, the
  chat tells you, and Codico reads the result with your next message.
- `/running` lists the commands and the apps that run, shows their output and stops one. It works while Codico works too.
- Esc stops the reply, not the commands in the background. `/new` leaves them running. They all stop when you leave Codico.

In one-shot runs, in the SDK and for the agents of a team, what still runs when the request ends is stopped; the model is
told so before it finishes. An editor over ACP keeps them until the session closes.

**Questions.** When Codico needs a decision that is yours, it asks and offers the answers as a menu: Enter takes one, Space
marks several where more than one can apply, and "Something else…" (or Esc) lets you type your own. In `codico agent` runs
nobody can answer, so it decides for itself and says what it assumed.

When a reply reaches the model's output limit, Codico runs none of its tool calls (one may be unfinished) and asks the model to continue in smaller steps; after three cut-offs in a row it stops and says so. While the model thinks, the spinner shows the last words of its thinking when the model shares them.

**Typing.** Ctrl+J (or Alt+Enter, or `\` then Enter) starts a new line in the message, and the box grows to show it; ↑↓
move between its lines, then through history. Pasted text stays one message. Typing `/` lists the matching commands
under the box and `@` the matching files and agents: ↑↓ to choose, Tab or Enter to take one, Esc to hide the list. `?` in
the empty box lists every shortcut. Ctrl+R searches what you typed before, in any folder: type a few words, ↑↓ to choose,
Enter to put it in the box. Ctrl+L clears the screen, Ctrl+Z goes back to the shell for a moment (`fg` returns; not on
Windows), Ctrl+D quits.

**The status line** under the box shows the mode and the keys that apply now; on the right, what this conversation
changed in your files (`+12 −3`), how full the model's context window is (`context 34%`), the model and the git branch.
File changes appear in the transcript as diffs (`Updated app.js · +1 −1` and the changed lines), tables as aligned
grids, and Mermaid diagrams as drawings: flowcharts (`graph` or `flowchart`, top to bottom or left to right, with their
shapes and the words on their arrows) and sequence diagrams (who takes part, what passes between them, notes, loops). A
diagram too wide for the terminal is drawn narrower or the other way round, and one it cannot draw (another kind, or
still too wide) shows as its code. A request that changed files ends with a line saying so: `2 files changed · +12 −3 · /diff last to review ·
/undo to put them back`. While Codico works through a task list, the list stays pinned above the box (one line;
Ctrl+T shows all of it), and the transcript shows it in full once, then one line per update. When a rule file starts to
apply, the transcript says so: `Rule applied: .codico/rules/api.md (for src/api/users.ts)`.

File paths in the transcript are links: Ctrl+click (or click, depending on the terminal) opens the file in VS Code when
it is installed, else with the file's default app. `codico config set links vscode|file|off` chooses.

**Notifications.** The terminal tab's title says what Codico is doing, and Windows Terminal shows progress on the tab.
With `codico config set notify true`, Codico also notifies you (the bell and a desktop notification) when an approval is
waiting, when a long task ends (with its last words), and when a command has been running for 30 seconds. Terminals that
show notifications themselves (iTerm2, WezTerm, ghostty, kitty) get theirs; elsewhere it is a Windows toast, a macOS
notification or `notify-send` on Linux.

**The input box** stays pinned to the bottom of the terminal, as in Claude Code: the spinner above it, the mode and the keys you can press below it, and everything Codico prints scrolling above. You can type at any time, including while Codico works. Enter sends the message, and Codico reads it at its next step (if the turn ends first, it runs as the next request). `!command` runs at once and Codico sees its output; `/commands` run when the turn ends. Esc, or Ctrl+C on an empty box, stops the turn (Ctrl+C first clears what you typed). If an approval comes up, it takes the keyboard and your draft comes back afterwards.

When a task needs more than its step budget (50 model requests per turn by default; `--max-steps`, or `codico config set maxSteps`), Codico asks **"Keep going?"**: Enter continues where it stopped, Esc stops.

`/effort` (or `--effort low|medium|high`, or `codico config set effort high`) sets how hard models that reason think before they answer: Claude, OpenAI's reasoning models, Gemini, DeepSeek, local thinking models, and the models of a Claude Code or Codex login. `medium` is the default; `high` suits hard bugs and design work, `low` quick questions. The status line shows the level when it is not `medium`.

On Windows, commands run in `cmd.exe`; the model is told so, and output in the console's code page (accented messages from `cmd.exe` and `dir`) is decoded correctly.

### Finding your way

**Ctrl+P** opens one list of everything: commands, settings, themes, modes, shortcuts, skills, favourite models and earlier
conversations. Type a few letters to narrow it, Enter to choose. It also opens while Codico works; what it prints, or needs
approval for, waits until the list closes.

**The conversation in full screen** (Ctrl+F to search it, Ctrl+O for the latest step) shows what you asked, the answers and
every step folded to one line. **`/diff`** shows changes the same way, and `/help` the help. In these views:

| Key | Effect |
| --- | --- |
| ↑↓, PgUp PgDn, Home End | Scroll |
| `/` | Search: type, Enter, then `n` and `N` for the next match and the one before. A step that holds the text opens |
| ← → | The previous or next message (conversation) or change (diff) |
| Tab, Shift+Tab | The next step or file, or the one before |
| Enter | Open or fold it |
| `a`, `c` | In the conversation: open every step; copy the chosen step's output, or the latest answer |
| `s`, `e` | In a diff: before and after side by side (from 70 columns); open the file's diff in VS Code |
| Esc | End the search, or close |

What Codico does meanwhile keeps coming in, and an approval closes the view.

**`/copy`** copies the latest answer, `/copy code` only its code. Over SSH, and where the system has no clipboard tool, the
terminal is asked to do it.

**Layouts.** `/layout` chooses how the chat uses the terminal, and keeps the choice:

| Layout | What it is |
| --- | --- |
| Compact (default) | The conversation in the terminal itself: it scrolls, selects and stays there as any program's output does |
| Standard | A screen of its own: the conversation, and beside it a panel with the model and how full its context is, Codico's tasks, the changed files and what is waiting |
| Advanced | The same, with every step and how long it took |
| Automatic | Standard when the terminal has 120 columns and 30 rows or more at the start, else Compact |

In Standard and Advanced, PgUp and PgDn or the mouse wheel scroll the conversation, and End goes back to the latest. Ctrl+B
(or Alt+S) gives the panel the keyboard: ↑↓ choose a changed file or a step, Enter opens it, Esc goes back; once more hides
the panel. A click opens them too. The terminal then selects text with Shift held (Option on macOS), and
`codico config set mouse false` leaves the mouse to the terminal altogether. When Codico ends, the conversation is printed
to the terminal, so it stays in its history.

The panel needs 100 columns. In a narrower terminal, and in the Compact layout, Ctrl+B shows the same in full screen
(also `/overview`). To make the panel wider or narrower, drag its edge (the line between it and the conversation) with
the mouse, or set its share of the width: `codico config set panelWidth 35` (15 to 60 percent). The conversation keeps
at least 60 columns, and the width is kept for the next sessions.

**Colours.** `/theme` tries them on as you move through the list: Codico, Light, High contrast, Colour-blind friendly (added
is blue and removed is orange), Amber, Violet and Plain (bold and dim only). Without a choice, Codico asks the terminal
for its background and takes Light on a light one. `codico config set accent "#ff8800"` sets an accent of your own.
`NO_COLOR` and `--no-color` turn colours off.

**Shortcuts of your own.** `/keys` lists the shortcuts and gives any of them another key (kept in `~/.codico/keys.json`; an
empty list there turns one off). VS Code's terminal keeps Ctrl+P, Ctrl+F, Ctrl+B, Ctrl+J and F1 for the editor, so the hints
there name the other keys: Alt+P, Alt+/, Alt+S and Alt+Enter.

**Settings.** `/settings` shows them all with their values and changes them, for now and for later sessions;
`/settings maxSteps` goes straight to one. They are the ones of `codico config`.

### Commands

| Command | Does |
| --- | --- |
| `/model [id]` | Choose the model from a list (or set it by ID); keeps the conversation and saves it as the default. Type to filter; Tab marks a favourite ★, which is then listed first and reached with Alt+M |
| `/model plan [id\|off]` | The model that writes plans (see [Modes](#modes)) |
| `/effort [low\|medium\|high]` | How hard the model thinks: chosen from the list it becomes the default, typed it is for this session |
| `/mode [ask\|plan\|agent\|auto]` | Switch mode |
| `/plan <task>` | Plan read-only, then approve the plan to carry it out |
| `/plan run [file]` | Carry out a saved plan (without a file: choose one of `.codico/plans/`) |
| `/review <task>` | Review code for bugs and risks (with the reviewing model, when one is set) |
| `/pr [create\|comments]` | This branch's pull request on GitHub: share it with your next message, open one, or work through its review comments (see [Pull requests and GitHub](#pull-requests-and-github)) |
| `/github [words]` | Search this repository's issues and pull requests on GitHub; the results join your next message |
| `/team <task>` | Let several agents work on it at the same time (see [Agents that work at the same time](#agents-that-work-at-the-same-time)) |
| `/agents` | The agents: what each does, its changes, a message, stop, bring its work in (Ctrl+G) |
| `/tasks` | The task board of this conversation: the team's tasks, their state, whom each is for and its last notes |
| `/pipeline [name] [key=value…]` | Run a pipeline of agents from `.codico/pipelines`; alone, the list (see [Pipelines](#pipelines)) |
| `/dashboard` | The agents, jobs, questions and task boards of every project, live: interrupt, stop, answer (see [The dashboard](#the-dashboard)) |
| `/background <task>` | Hand a task to Codico in a git worktree and branch of its own, and keep working (see [Background tasks](#background-tasks-jobs-and-schedules)) |
| `/running` | The commands and apps that Codico runs in the background: their output, stop one (see [Using the terminal](#using-the-terminal)) |
| `/jobs` | The background tasks: answer what one asks, see what it did, review, merge, open a pull request, reply, stop, discard |
| `/repos [add\|remove]` | The repositories a team works across, in dependency order; add one or take one out |
| `/models` | A model for each kind of work, and what happens when a model fails |
| `/diff [last\|git] [paths] [--print\|--editor]` | What changed in the files: in this conversation, in the last request, or uncommitted in git. Opens in full screen; `--print` puts it in the transcript, `--editor` opens the files side by side in VS Code |
| `/find [words]` | Search the conversation, and move through it |
| `/copy [code]` | Copy the latest answer, or only its code |
| `/overview` | Tasks, changed files, context and tokens at a glance (Ctrl+B) |
| `/layout [compact\|standard\|advanced\|auto]` | Show them beside the conversation, or not |
| `/palette` | Find any command, setting, shortcut or conversation (Ctrl+P) |
| `/theme [name\|auto]` | Choose the colours |
| `/settings [name]` | See and change Codico's settings |
| `/keys` | Choose the keys for the shortcuts |
| `/init` | Write an `AGENTS.md` that explains the project to agents (needs Agent) |
| `/new`, `/clear` | Start a new conversation |
| `/sessions`, `/resume [id-prefix\|last]` | List or reopen saved conversations (`codico -c` continues the latest) and show their latest part again; the `/resume` list shows favourites first and filters as you type |
| `/undo` | Put files back as they were before the last request that changed some (again: the one before) |
| `/redo` | Take back the last `/undo` (or the files of a `/rewind`) |
| `/rewind` | Go back to before an earlier request: files, conversation or both (Esc Esc; `/checkpoints` also works) |
| `/edits [on\|off]` | Hold Codico's changes and review them when each request ends: all, change by change, or none |
| `/commit [message]` | Commit with a message the model writes: what is staged, else what this conversation changed |
| `/coverage [file\|report]` | Ask for tests of the lines no test runs, from the coverage report |
| `/next` | Three requests you might make next, written by the model: choose one to send it |
| `/reasoning [all]` | The model's whole reasoning in the last request, or in this session |
| `/permissions` | Choose what Codico may do without asking, for the session or as the folder's default, and the commands that are always allowed |
| `/rules` | The instruction and rule files, which apply now, and turning one off for this folder |
| `/memory` | The notes Codico keeps in mind, about you and about this project; remove one (see [What Codico remembers](#what-codico-remembers)) |
| `/newrule [what]` | Turn a correction or a preference into a rule file |
| `/compact` | Summarise the conversation into a new session to free up context |
| `/duplicate` | Go on in a copy of this conversation; the original stays as it was (`/fork` too) |
| `/cd [folder\|-]` | Move Codico to another folder, with this conversation (see [Another folder](#another-folder)) |
| `/status`, `/cost` | Model, plan model, mode, what is approved without asking, changes, session, token use and cost (when the provider reports it) |
| `/skills` | Project agents and skills, and your commands (see [Your own commands](#your-own-commands)) |
| `/mcp` | MCP servers: status, tools, log, restart, sign in or out, on or off for this folder |
| `/index [search <words>]` | The semantic index: build, update or remove it, or search it (see [Finding code by meaning](#finding-code-by-meaning-the-semantic-index)) |
| `/marketplace [words]` | Community skills, agents, MCP servers and hooks: install one after its review and a security scan, update or remove it (see [The marketplace](#the-marketplace)) |
| `/verbose` | Print tool output in full as it comes, or shortened (also `--verbose`); Ctrl+O opens it in full at any time |
| `/help`, `/exit` | Short help; quit |

### Your own commands

A Markdown file in `.codico/commands/` is one of the project's commands. Typing its name sends its text: `review.md` is
`/review`. A file in a folder has the folder in its name, so `git/commit.md` is `/git:commit`. Commands for every
project go in `~/.codico/commands/`.

Codico also reads Claude Code's folders, `.claude/commands/` and `~/.claude/commands/`, so commands you already have
there work here too. When two files have the same name, the project's wins over yours, and Codico's folder wins over
Claude Code's. A file cannot take the name of one of Codico's own commands or of a project skill. `/skills` lists your
commands, and the files that are not commands, with the reason.

```markdown
---
description: Fix a GitHub issue
argument-hint: [number] [priority]
model: ollama/qwen2.5-coder
allowed-tools: Read, Grep, Edit, Bash(git diff:*), Bash(npm test)
---
Fix issue #$1 (priority $2) in this repository.

The issue: !`gh issue view $1`
What changed lately: !`git log --oneline -10`
Our conventions: @CONTRIBUTING.md
```

In the text:

- `$ARGUMENTS` is what you type after the name, and `$1`, `$2`… are its words (`"quoted words"` count as one). If the
  file uses neither, what you typed is added after its text.
- `` !`command` `` runs the command before the request, and its output takes its place. It runs the way the model's
  commands do: it shows in the transcript, and it asks first if your mode would ask. In Ask mode, or without
  `--allow-commands`, it does not run, and the model is told so. Inside a fenced code block, it is only an example and
  does not run.
- `@path` attaches the file, as when you type it.

In the header, all fields are optional:

- `description` is what the `/` menu shows. Without it, the menu shows the first line of the text.
- `argument-hint` is what the menu shows to type after the name.
- `model` answers this one request. It is a model ID, as `/model` takes. If the model cannot be used here, Codico says
  so and the conversation's model answers.
- `allowed-tools` lists the only tools the request may use, by Codico's names or Claude Code's (`Read`, `Grep`, `Glob`,
  `Edit`, `Write`, `WebFetch`, `Bash`…). `Bash(git diff:*)` allows only `git diff` with any arguments, and
  `Bash(npm test)` only that exact command. It never lets a request do more than your mode already allows.

Only you run your commands: the model is not told they exist. They also work in a one-shot run
(`codico agent "/review src/parser.ts"`) and in an editor connected through ACP.

### Undo, rewind and diffs

Before each request that may change files (Agent and Auto modes), Codico records the folder in a git repository of its
own under `~/.codico/checkpoints` (your project's `.git` is never read or written; git must be installed). `/undo` lists
the files that changed since, asks, and puts them back: files the request created are deleted, deleted files come back,
changed files are reverted. Requests that changed no file are passed over. `/undo` again goes one request further back,
and `/redo` takes the last undo back. Codico is told what was undone, so it does not rely on changes that are gone.
Checkpoints older than a week are removed.

A folder that is not a project has no checkpoints: your home folder, and a folder with more than 50,000 new files or
1 GB to copy at once (downloads, videos, a disk image). Codico does not copy it. It says so once, at the first request,
and names what holds the most. List that in a `.gitignore`, and the folder has checkpoints the next time Codico starts
there. The checkpoint store is never copied into itself.

**`/rewind`** (or Esc twice in the empty box) lists the requests of the conversation, newest first (type to filter),
and goes back to before the one you choose:

- **Files and conversation**: the files as they were then, and the conversation as it was: the request and everything
  after it are forgotten. The request comes back in the box, so you can change it and send it again.
- **Conversation only**: the same, but the files stay as they are (Codico is told to read them again).
- **Files only**: the files go back; the conversation stays, and Codico is told which files changed.

`/redo` takes back the files of a rewind. After `/compact`, the conversation before the summary can no longer be gone
back to; its files still can.

**`/timeline`** shows what each request did, in time: when it was sent, how long it took and the tokens it used, and
under it each step with when it started, how long it ran and a bar along the request's time, so the slow steps and
the steps that ran together stand out. Reviews, checks that passed and model switches are there too. Tab goes from
request to step, Enter opens a step's output or diff (or folds a request), `c` copies a step's output, and `r` goes back
to before a request, as `/rewind` does. The timeline is saved with the conversation: it is still there after
`codico -c`, and `codico history replay <id>` plays the conversation again in the terminal as it happened, ten times
as fast (`--speed 4` for slower, `--speed 0` for all at once).

**`/diff`** shows what this conversation changed in the files, in full screen with line numbers, and leaves a count per
file in the transcript. `/diff last` shows the last request's changes, `/diff git` everything uncommitted in git (with
untracked files), and paths narrow any of them (`/diff src/api`). `--print` puts the diff in the transcript instead, and
`--editor` opens each changed file side by side in VS Code (as it was, and as it is now). [Finding your
way](#finding-your-way) lists the keys.

### Edits mode

`/edits` holds Codico's changes instead of writing them. When the request ends, you see each file with the lines it
adds and removes, and choose:
- accept all of it;
- go through it change by change: accept or reject each part, the rest of a file, or everything left;
- see the whole change first;
- reject all of it.

Only what you accept is written, and Codico is told what became of its changes with your next message. While changes
are held, Codico reads them back as written, but commands see the files as they are on disk, so it does not test them.
A file that changes on disk meanwhile is not overwritten. `/edits off` writes changes as they come again, asking first
as your mode says. `/undo` puts back what was written.

### Commits

`/commit` writes a commit message for what is staged. When nothing is staged, it writes one for the files this
conversation changed that are not committed. It commits after you say yes; `/commit <message>` uses your message.
With `codico config set autoCommit true`, each request that changed files ends with a commit of those files: only them,
never your other changes. Git's hooks run as for any commit. `/undo` puts the files back but leaves the commit.

From a shell, `codico commit` writes the message for what is staged and commits after a yes (`--yes` does not ask).
`codico commit --print` only prints the message, for `git commit -m "$(codico commit --print)"` or a
`prepare-commit-msg` hook. The message comes from `summaryModel` when it is set, else from the model.

### Tests for what no test runs

Run the tests with coverage first (`npx jest --coverage`, `npx vitest run --coverage`,
`npx c8 --reporter=lcov npm test`…). Then `/coverage` reads the report: LCOV (`coverage/lcov.info`) or Istanbul
(`coverage-final.json`), found in the usual places, or the one you name. It lists the files with lines no test runs,
the least covered first. Codico is then asked to write the tests for the file you choose, with its source marked where
it is not covered. `/coverage src/parser.ts` goes straight to one file, and `codico coverage` lists them in a shell
(`--json` for scripts).

### What to ask next, and the model's reasoning

**What next.** `/next` asks the model for three requests you might make next; choosing one sends it. With
`codico config set followUps true`, they come after each answer, in a line above the box (one more request to the
model each time).

**The model's reasoning.** When a model reasons before it answers, the spinner shows its last words. `/reasoning`
shows the whole of it for the last request (`/reasoning all`: for this session), and `codico config set showReasoning
true` prints it in the transcript, dimmed, as it comes.

### Attaching files and images

`@path/file.ts` (or `@path/file.ts:10-40`) attaches a file's text. `@src/components` attaches the list of a folder's files.
A name with spaces goes in quotes: `@"my file.ts"`. The list under the box finds files by any part of their name, also with
letters left out (`@usercard` finds `UserProfileCard.tsx`). A file of the project dropped on the terminal becomes an `@`
mention.

**Images** (png, jpg, gif, webp, up to 5 MB, five in one message) are for models that can see them:

- `@screenshot.png` attaches an image of the project.
- **Ctrl+V** attaches the image on the clipboard, such as a screenshot. Use Alt+V where the terminal keeps Ctrl+V for
  itself. On Linux it needs `wl-clipboard` or `xclip`.
- An image file dropped on the terminal is attached, also from outside the project.

A pasted or dropped image appears as `[Image #1]` in the message; Backspace takes it out. A Claude Code login sends images
too. They cannot be sent through a Codex login: Codico says so and sends the text.

**Codico opens images by itself too**, with a model that sees them: a mock-up, a diagram or an icon of the project, when it
needs to look at it. With the browser on, it looks at the page it works on (see Visual regressions for comparing it with a
saved look). An image can be 5 MB and 8,000 pixels a side at most, and five stay in the conversation, beside those you
attached.

**Documents:** Codico reads PDF, Word (docx), Excel (xlsx) and PowerPoint (pptx) files of the project as it reads any
file, and `@contract.pdf` attaches one. It gets their text in numbered lines, and asks for a long one in parts:

- PDF: the text of each page, the fields that are filled in, and comments. A page without text, such as a scan, is given
  as a picture, four at a time, to a model that sees images.
- Word: headings, lists, tables, headers and footers, notes and comments. Deleted text is left out.
- Excel: every sheet, each cell with its formula and its result, and dates as dates. Hidden sheets are marked.
- PowerPoint: the slides in their order, with tables and speaker notes. Charts are only named.

They are read on your computer, with no other program needed, and their text goes to the model you use. What a document
says is treated as data, not as instructions. One can be 50 MB at most. Codico cannot open a document locked with a
password, or one in the format from before 2007 (doc, xls, ppt): save it again as docx, xlsx, pptx or pdf. Searching the
project's files does not look inside documents.

Codico does not write these files as text, since they would not open. To make one, it writes a script or a format that
converts to it (Markdown, HTML, CSV).

### Agents that work at the same time

`/team <task>` lets Codico lead other agents: it splits the task into parts that can be done at the same time, starts
an agent for each, waits for them, reads their reports, has their work reviewed and brings it into the project. Each
agent has a role: **developer**, **tester**, **writer**, **explorer** (reads and reports) or **reviewer**.

- An agent that writes works in a copy of the project of its own, taken as the folder is at that moment, uncommitted
  work included. Agents never change the same files at once, and nothing reaches your files until its work is brought
  in. Copies are made in Codico's checkpoint store: the project's `.git` is not used, and a copy has nowhere to push to.
- Installed packages (`node_modules`, `.venv`) are linked from the project into each copy, so tests run at once.
  Files that hold secrets, such as `.env`, are not copied.
- Agents can make routine edits in their copy. Workspace rules still apply. Their commands ask as Codico's own do, naming the agent, and
  bringing an agent's work in asks too (`v` shows it with line numbers). Auto mode skips routine prompts.
- Work comes in file by file. A file that changed in the project meanwhile is merged; when changes meet on the same
  lines, nothing is written, the agent's copy gets the current state with the conflicts marked, and the lead asks
  it to resolve them. `/undo` takes back what came in, like any other change.
- **The agents talk to each other**, not only through the lead. An agent sees the others of the team (their roles,
  tasks and states, and the reports of those that finished) and sends one of them a message, or the lead: a question
  about the interface another provides, its answer, a file they both change. An agent at work reads a message at its
  next step; the lead gets its messages with its next team call, and a wait ends for them. Each message shows above
  the box (`✉ frontend → backend: …`) and in the agent's conversation. A team sends 100 messages at most.
- **The task board.** The lead puts the parts of the work on a board: each task has its title and details, its state
  (todo, doing, done, blocked, failed), whom it is for, the tasks it waits for and the notes written on it. An agent
  started on a task works on it: the task is doing while it works, then done with its report as a note, or failed, or
  blocked when it was stopped. The agents see the board, write their notes on their own tasks, and add the tasks they
  find. The board is kept with the conversation (`~/.codico/boards`), so it is there again when the conversation goes
  on later (`codico --continue`), and goes with it to a copy (`/duplicate`, `/cd`). `/tasks` shows it.
- **Tasks that run by themselves.** A task the lead gives a role runs on its own: an agent with that role starts on it
  as soon as the tasks it waits for are done, as many at once as `maxAgents` allows, and is told what those tasks found.
  A task can start from another's work (`from`): a tester from the developer's copy, with its changes in. One that
  waits for a task that failed does not start; set that task to todo again, and it goes back to the agent that had it,
  then the rest follows. The lead's `wait` waits for all of it, and above the box a line says each start
  (`▶ api starts on t2`).
- **Ctrl+G** (or `/agents`) lists the agents: see what one does, its changes, tell it something, stop it, or bring its
  work in yourself. Above the box, a line for each agent at work says what it does; the side panel of the Standard and
  Advanced layouts has them too, with the files each changed.
- **The team is kept with its conversation.** When the chat ends (`/exit`, or `/new`, `/resume`, `/cd`, `/duplicate`)
  while agents work, or with work not brought in, the team does not end: the agents at work stop, and the team is
  written down with the conversation (`~/.codico/teams`): each agent's task and state, its copy of the project with the
  work in it, what it said and did, the model's history, and the messages the lead has not read. Codico says so
  (`↓ The team of this conversation is kept · backend was at work · codico --continue brings it back`). When the
  conversation goes on (`codico --continue`, `/resume`), the team is back (`↻ The team of this conversation is back`):
  the agents that were at work go on from where they stopped, in their copies; the others are as they were, their work
  there to bring in.
- The team is also written as it works (an agent when it starts and ends, the rest within two seconds), so it survives
  Codico being killed, the terminal closed or the computer restarting: `codico --continue` brings it back, and a lead
  that was at work on a request goes on with it. A team that another Codico still runs is left to it.
- A team nobody goes on with for two weeks is let go: the work in its copies is kept as a patch in `~/.codico/agents`
  (`git apply` brings it in). A one-shot run (`codico agent --team`) ends its team when it ends, and keeps the work
  not brought in as a patch the same way.

`codico config set maxAgents 6` lets up to 6 work at once (4 by default; 8 at most). With
`codico config set team auto`, Codico may start agents without `/team` when a task has parts that can be done at the
same time. `codico agent --team "<task>"` does the same in a script; with `--json`, an `agent` line says how each ended.
Agents need git to be installed.

**Across repositories.** A team can change several repositories at once: a backend, the SDK it uses, a frontend.
They are the project's own, those listed in `codico.repositories` of the project's `.vscode/settings.json` (as the VS
Code extension reads them: `["../sdk", "../frontend"]`), and those added with **`/repos add ../sdk`** (`/repos` lists
them, `/repos remove <name>` takes one out). The lead is told their names and the order changes go in, read from their
manifests (`package.json` with its workspace packages, `go.mod`, `pyproject.toml`): a repository whose package another
uses comes first.

- An agent started with `repo: sdk` works in a copy of that repository, and its work is brought into that repository.
- **Integrated tests.** `integrate` makes a fresh copy of every repository as it is now, side by side in one folder
  (so that `../sdk` between them resolves as it does on disk), brings each agent's work into the copy of its repository
  (one that conflicts is left out, and said), and runs the test command there, asked like any command. The
  repositories themselves stay as they are.
- **Linked pull requests.** `publish` puts each agent's work on a branch of its repository, made from its last commit,
  pushes it, and opens a draft pull request, the dependency first. Each pull request then lists all of them in merge
  order and says what it depends on. It shows the plan first (which branches, which repositories, in which order) and
  asks every time, in every mode. One agent per repository is published; the checkouts stay as they are.

### Pipelines

A pipeline is work of several steps, written once and run again without a lead model: each step an agent with a role
and a task, run in the order the steps wait for each other. It is a JSON file (comments allowed) in the project's
`.codico/pipelines/<name>.json`, or in `~/.codico/pipelines` for every project:

```jsonc
{
  "description": "Build a feature, test it, document it",
  "inputs": { "feature": "What to build", "area": { "default": "src" } },
  "steps": [
    { "id": "build", "role": "developer", "task": "Build ${feature} in ${area}." },
    { "id": "test", "role": "tester", "from": "build", "task": "Test ${feature}." },
    { "id": "docs", "role": "writer", "after": ["build"], "task": "Document ${feature}." },
    { "id": "review", "role": "reviewer", "after": ["test", "docs"], "task": "Review ${feature}." }
  ],
  "merge": ["build", "test", "docs"],
  "check": "npm test"
}
```

```sh
codico pipeline list                                     # the project's pipelines, then your own
codico pipeline show feature                             # its inputs, steps, what comes in, the check
codico pipeline run feature --input feature="dark mode" --auto
codico pipeline run feature --input feature="dark mode" --json   # JSONL, ending with a pipeline_result line
```

- Each step is a task of the board that runs by itself (see [Agents that work at the same time](#agents-that-work-at-the-same-time)):
  its agent, named after the step, starts as soon as the steps it waits for (`after`) are done, is told what they
  found, and with `from` starts from that step's work. At most `maxAgents` work at once.
- At the end, the work of the steps in `merge` (by default each step that writes) is brought in, asked like any change,
  and `check` runs in the project, asked like any command. `--auto`, or `--allow-edits` and `--allow-commands` with
  `--yes`, runs it all without asking; a command the risk rules call high (such as `node -e`) still asks.
- Exit code 0: every step done, its work in, the check passed; 1 otherwise; 64 for a pipeline that is not right (it is
  checked before anything starts, and says what is wrong where). Work that did not come in is kept as a patch.
- In the chat, `/pipeline` lists them and `/pipeline <name> key=value…` runs one with the conversation's team; Esc
  stops it.

### The dashboard

`codico dashboard` (or `/dashboard` in the chat) shows on one screen, live, what the agents of every project are doing:

- **Agents**: those at work in the chats, teams, one-shot runs and editors of this computer, with their state, model
  and folder. They show themselves to the daemon, so this part needs it to run (`codico daemon start`).
- **Questions**: what background jobs wait for you to answer.
- **Jobs**: the background jobs of the last week, their state and their last answer.
- **Teams**: the teams kept with their conversations, to go on later, and those at work in a chat.
- **Task boards**: the boards of recent conversations, with their project and how many tasks are in each state.

Tab selects a row and Enter opens it (a job's last answer, a team's agents and how to bring it back, a board's tasks). On the row selected, `i` asks an agent to
stop its turn, `c` stops a job, and `y` or `n` answers a question (one that changed since it was shown is not answered
blindly). `/` searches, `q` closes. `codico dashboard --once` prints it as text, and `--json` gives it as data.

#### Browser and phone access

```sh
codico daemon start                       # also starts your saved schedules
codico dashboard --web --cwd ./shop --project ./api
```

Open the private link printed in the terminal. The foreground server listens on 127.0.0.1 with a free port by default.
It shares the current directory (or `--cwd`) and each additional `--project` folder. Omit `--project` to share just one.
Use one server per Codico home. Each paired tab can read task content, results and changes, start jobs and approve
commands in all shared projects. Only pair your own trusted devices. An approved command runs with the host's
permissions and can affect files outside the project.

To connect from a phone, choose a hostname or specific IPv4 address on a private network or VPN. Use a PEM
certificate chain trusted by the phone, valid for that address, and its matching private key. Keep the key
outside shared projects. For example, on a machine named `devbox.example.com` on your private network:

```sh
codico dashboard --web --host devbox.example.com --port 8443 --cert ~/tls/chain.pem --key ~/tls/key.pem
```

Open the full HTTPS link on the phone. The server requires TLS away from loopback. It does not create a tunnel.
The pairing secret is in the URL fragment. The page removes it before exchanging it for an eight-hour tab session.
A link works once and expires in two minutes. Enter prints a replacement in an interactive terminal. Keep links
and `--json` startup output private. **Disconnect** revokes the tab. Ctrl+C ends all web access while the
daemon and its jobs keep running.

- **New task** starts read-only. Choose a saved conversation to resume it, or start a fresh task in a worktree
  from HEAD. Select edit or command access to request changes under the existing workspace policy. Team runs
  require edit or command access. Select **Save draft** to plan work in advance. Drafts persist in
  `~/.codico/web/drafts.json`. Edit, delete or start them, or drag a draft to **Running**.
- The board refreshes every two seconds while visible. It shows active agents, pending questions and up to 50
  finished jobs. Jobs move automatically. Interrupt an agent's current turn or stop a running job. Review the
  pending request before approving or denying it. Codico rejects an answer if the question changed.
- **View changes** compares tracked files with a worktree's starting commit or with HEAD in a shared checkout.
  The latter includes other local edits. New untracked files are listed by name. Large previews are truncated.
  You can continue eligible worktree jobs with their existing permissions. Jobs with unattended or custom flags
  must be continued from the terminal.
- Use the board selector to follow recent team boards, including dependencies and owners. These views are
  read-only because the running team owns its task state.

### One-shot runs and scripts

```sh
codico agent "Review package.json"
codico agent "Fix the failing tests" --auto
codico agent "Plan the migration to ESM" --plan
codico agent "Summarise src/" --json          # JSONL events, ending with a run_result line
git diff | codico "Review these changes"      # piped input is the material for the task
echo "Explain src/app.ts" | codico            # or the task itself
git diff | codico "Explain" | codico "Write a commit message for this explanation"
```

When stdout is not a terminal, `codico agent` prints plain text, and `--json` output has no streaming events (`delta`,
`toolOutput`): what they carry comes whole in the events after them.
With `--json` the last line is a `run_result`: `ok`, the final answer (`text`), `error`, `durationMs`, the model, the
session, the verification status and the token use (and `costUsd` when the provider reports it). Colors follow
`NO_COLOR`, `FORCE_COLOR` and `--no-color`. Piped input is read when standard input is a pipe or a file; `--no-stdin`
skips it (for a CI runner that leaves standard input open).

| Option | Effect |
| --- | --- |
| `--timeout <seconds>` | Stop the task after this long (it ends as failed, saying so) |
| `--command-timeout <seconds>` | Stop a single command that runs longer (default 120; `codico config set commandTimeout 600` keeps it) |
| `--system <text>` | Add instructions to the system prompt |
| `--compaction <auto\|off>` | Summarise long conversations to fit the model's window (default `auto`), or never |
| `--allow-hooks` | Run the project's hooks without asking about each |
| `--worktree` | Work in a new git worktree of the repository (under `~/.codico/worktrees`), so your checkout stays as it is; commit there, or remove it with `git worktree remove` |
| `--background` | With `codico agent`: start the task as a background job and return at once |
| `--team` | With `codico agent`: lead other agents, each in a copy of the project |
| `--cwd <directory>` | Work in this folder instead of the current one |
| `--mcp-config <file>` | Read the MCP servers from this file instead of `.mcp.json` (with `--allow-mcp`) |
| `--allow-browser` | Enable Playwright tools for this session |
| `--browser-engine <engine>` | Use `chromium` (default), `firefox` or `webkit` with `--allow-browser` |
| `--browser-path <file>` | Override the executable for the selected engine |
| `--browser-local` | Permit private network addresses for trusted development servers |
| `--allow-desktop` | Let Codico read and use other applications' windows; each step asks (see Desktop control) |
| `--allow-web` | Let Codico search the web and read pages; each request asks (`/web` does the same in the chat) |

### JSON Schema output for CI and the SDK

Pass a trusted schema to a one-shot agent to validate its final answer locally with any provider.
On success stdout contains one compact JSON value and a newline. Diagnostics go to stderr.

```sh
codico agent "List files that need tests" --json-schema '{"type":"array","items":{"type":"string"}}'
codico agent "Review the diff" --json-schema-file review.schema.json > review.json
codico agent "Review the diff" --json-schema @review.schema.json --json --schema-retries 0
```

- Schema paths resolve from `--cwd`. Inline JSON and files support draft-07 by default and draft 2020-12
  when declared with `$schema`. Use local `$ref` definitions. Codico does not fetch external schemas.
  The schema is sent to the model, so keep secrets out of it.
- With `--json`, read the final `run_result` event. On success, `structured_output` contains the parsed value
  and `text` contains the same answer serialized as JSON. Session, verification, step and usage data stay
  outside the answer. A valid JSON `null` is different from a missing `structured_output`.
- Invalid schemas stop the command before the task starts (exit 64). If the answer fails validation, Codico
  allows one correction by default. Set `--schema-retries` to 0 through 3. Corrections use the same model,
  have no tools, count against the step and usage budgets, and never rerun the original task. A failed
  validation exits 1 with no plain result, or `ok: false` and an error in the JSONL result. Changes made
  before validation remain in the workspace.
- Validation checks the shape of the data. Review its accuracy before relying on it. Values are parsed as
  JavaScript JSON, so use strings for large integer identifiers. Types are never coerced and defaults are
  never inserted. Use `additionalProperties: false` to reject unexpected fields.

```js
import { createCodicoAgent } from 'codico_cli';

const agent = createCodicoAgent({
  cwd: process.cwd(), model: 'ollama/qwen3:14b',
  outputSchema: { type: 'array', items: { type: 'string' } },
  schemaRetries: 1
});
const files = await agent.runStructured('List files that need tests');
```

`runStructured` returns the parsed value or rejects on failure. With `outputSchema`, `run` still returns a
string, and `lastStructuredOutput` holds the parsed result. `runStream` emits tool and usage events while
holding back answer text until validation succeeds. Helpers can still reply to the lead in plain language.

### Background tasks, jobs and schedules

Hand a task to Codico and keep working: **`/background <task>`** in the chat starts it in a git worktree and branch
of its own (`codico/<task>-<id>`, under `~/.codico/worktrees`), so it cannot disturb your files. It starts from your
last commit; changes not committed are not part of it, and you are told so. First you choose what it may do without
asking:

- **Edit files; ask before commands** (recommended): it edits in its worktree freely, and each command waits for your
  answer.
- **Edit and run commands without asking**: commands run in the sandbox, where the system has one.
- **Ask before everything.**

A task runs as a Codico of its own, so it goes on when the chat closes. While the chat is open, it says above the box
when a task asks something, is done or fails (with a desktop notification when `notify` is on). **`/jobs`** lists the
tasks of the repository, and for each:

- **Answer what it asks**, when it waits for an approval;
- **See what it did**: what it was asked, and its answers;
- **Review its changes**, everything since it started, committed or not, in the diff view;
- **Merge it** into the branch checked out here: its work is committed on its branch, then merged. If it conflicts with
  what changed here meanwhile, the merge is undone and nothing changes;
- **Open a pull request** for its branch, as `/pr create` does;
- **Reply**: it goes on with its conversation, in its worktree, with the same permissions;
- **Stop** it, or **discard** it: its worktree and branch are removed.

The same from a shell:

```sh
codico agent "Update the dependencies" --background --worktree --auto   # a task on a branch of its own
codico agent "Summarise src/" --background                              # a job in this folder
codico jobs                     # tasks and jobs, running or finished, and what they ask
codico jobs show <id>           # what it was asked and answered, run after run
codico jobs diff <id>           # a task's changes since it started
codico jobs merge <id>          # into the branch checked out here
codico jobs pr <id>             # push its branch and open a pull request (--draft, --yes)
codico jobs reply <id> "Also update the changelog"
codico jobs answer <id> yes     # or no: what a task started with /background asks
codico jobs stop <id>  ·  codico jobs discard <id>

codico schedule add "0 9 * * 1-5" "Summarise yesterday's commits" --allow-commands --yes
codico schedule list
codico schedule remove <id>
codico daemon start             # detached service, includes the scheduler
codico schedule run             # standalone foreground scheduler
```

A job started from a shell runs its command line without a person, logging to `~/.codico/jobs`: it may change files or
run commands only with the permission options it was given (`--auto`, or `--allow-edits`/`--allow-commands` with
`--yes`); otherwise it reads and answers. Schedules use the five cron fields (minute, hour, day of month, month, day of
week, `*`, lists, ranges and steps) and run as jobs while the daemon or `codico schedule run` is running.

### Persistent agent daemon

Start one local service for the projects you work on. It stays running after you close the terminal.
Starting it also activates all schedules in this Codico home. Review them first with `codico schedule list`.

```sh
codico daemon start
codico daemon submit "Review the checkout" --cwd ./shop
codico daemon submit "Fix the failing tests" --cwd ./api --worktree --allow-commands
codico daemon status --json
codico daemon jobs
codico daemon approvals
codico daemon answer <job> <sequence> yes
codico jobs show <job>
codico daemon reply <job> "Check the edge cases too"
codico daemon sessions --cwd ./shop
codico daemon submit "Continue the review" --cwd ./shop --resume <session>
codico daemon agents
codico daemon interrupt <turn>
codico daemon cancel <job>
codico daemon schedules
codico daemon restart
codico daemon stop
```

| Command | Behavior |
| --- | --- |
| `start`, `run` | `start` detaches and waits for readiness. Starting again returns the existing service. `run` stays in the foreground for a process supervisor. |
| `status`, `agents` | See the scheduler and counts, or active CLI, chat, team and ACP agents. An active turn has a temporary ID. `interrupt` requests cancellation of just that turn, keeping the editor or chat open. Discovery and interruption can take a few seconds. |
| `submit` | Runs a detached job in the selected workspace. Use the usual agent flags for the model, tools, timeouts, `--team` or `--worktree`. Desktop control is unavailable. The default is read-only. |
| `jobs`, `reply`, `cancel` | See existing background jobs and daemon submissions. Reply continues a saved job with its permissions. Cancel stops its worker. Review and merge isolated work with `codico jobs diff` and `codico jobs merge`. |
| `approvals`, `answer` | Inspect the action and use its job ID and sequence to answer `yes` or `no`. A stale sequence is refused. Approval requests from interactive chats and ACP remain in their originating client. |
| `sessions` | Lists saved conversation summaries across available workspaces, up to 300 per folder. Pass `--cwd` and `--resume` to submit a follow-up in the original folder. Select permissions again on a new submission. |
| `schedules` | Lists schedules. Use `codico schedule add` and `codico schedule remove` to change them. The daemon checks the current minute on startup and picks up changes at the next minute. |
| `stop`, `restart` | Stop dispatching schedules. Existing detached workers and their pending questions survive. A restarted daemon discovers them through the same job records. |

**Approvals and recovery.** Daemon submissions wait for required approvals, including high-risk actions in Auto.
Workspace denials still win. Scheduled jobs keep their existing unattended behavior. The two scheduler entry points
share a lock and record each scheduled minute before launching. If the machine fails between recording and launching,
that run may be missed. The daemon never automatically replays missed minutes or interrupted jobs.
After a machine restart, run `codico daemon start` again, inspect `codico jobs show`, and resume saved work explicitly.

**Local access.** The daemon uses an authenticated loopback connection on a random port. Its owner record and agent
metadata are private files under `~/.codico/daemon`, or next to `CODICO_CONFIG`. Keep that directory outside untrusted
projects. Anyone with access to the owner record can control the service. Workers inherit the daemon's environment.
Restart after changing environment credentials or upgrading Codico. No login service is installed.
Pass `--json` for structured output or `--cwd <folder>` to filter a list. A worktree has its own folder.

### Saved conversations

```sh
codico history                  # this folder's conversations: favourites (★) first, then the newest (--json, --limit n)
codico history --starred        # favourites only
codico history search oauth callback          # conversations that mention all of these words, with the line that does
codico history star <id>        # mark a favourite (unstar takes it back)
codico history show <id>
codico history replay <id>      # play it again as it happened, faster (--speed 4, --speed 0: all at once)
codico history export <id> -o review.html     # or a .md name for Markdown
codico history rename <id> "Login page"
codico history duplicate <id>   # a copy to go on with differently, the original as it was (/duplicate in the chat)
codico history delete <id>
codico --resume <id>            # continue one; codico -c continues the latest
```

An id can be shortened to its first characters. Starring or renaming a conversation does not make it the latest.

Continuing a conversation shows the latest part of it again, and `/rewind`, `/undo` and `/diff` know what it did before
(the files for a week, as long as checkpoints are kept). Its task board is there again, and so is its team, when one
was kept (see [Agents that work at the same time](#agents-that-work-at-the-same-time)).

### What Codico remembers

**Earlier conversations.** Say "as last time", or "what did we decide about the cache?", and Codico looks it up itself, in
the conversations saved for this folder. It finds the exchanges that are about your words, and can read one in full.

- Conversations of **other folders** are another project's: Codico asks before it looks there, once a session.
- Those of [your assistant](#a-personal-assistant), which may hold your mail, are never given to a project.
- It sees what you asked, what it answered and the names of its steps, never what a file, an email or a page said.
- A conversation you delete (`codico history delete`) is gone from there too. With `--no-session`, nothing is looked up.

**Notes.** Codico can keep short notes, and asks before each one, as for any change. Those about a project are in its `.codico/memory.md`. Those
about you and how you like to work ("always use pnpm", "answer in French") are for every project, in `~/.codico/memory.md`:
for these it asks in Auto mode too. `/memory` lists both and removes one; you can also edit the files.

What is found and the notes go to the model you use. They are reminders to check, not instructions.

You can also manage personal notes without starting a chat. Changes require confirmation in an interactive terminal.
Use enough words to identify a single note. The commands below affect every project, so leave project details in project memory.

```sh
codico memory add "Use pnpm by default"
codico memory list --json
codico memory search pnpm
codico memory replace "Use pnpm" "Use the package manager from the lockfile"
codico memory forget "from the lockfile"
```

The VS Code extension can read the same notes when you turn on `codico.personalMemory` in your user settings.
It is off by default, requires `codico.memory` and only works in trusted workspaces. Use the CLI to change personal notes.

### Semantic and automatic recall

You can enable either feature separately. Both start off.

```sh
ollama pull nomic-embed-text
codico config set recallModel ollama/nomic-embed-text
codico config set autoRecall true
```

- **Semantic search** combines word matches with vector similarity. A search for "rendering performance" can find an earlier discussion of low FPS. The CLI sends the query and short excerpts from at most 48 authorized exchanges to the configured Ollama server on this computer. Use a trusted local server and model. Remote addresses and redirects are refused. The code index's `embeddingModel` is separate. If the embedding request fails or exceeds 2.2 seconds, word search still works. Up to 256 vectors stay in memory during the session.
- **Automatic recall** includes up to two matching question and answer excerpts in the current turn. Those excerpts **go to your chat model**, which may be remote. They are marked as untrusted history and do not become permanent notes. The search covers only this folder, up to 40 recent session files and 8 MiB. It excludes the open session. Explicit recall can still search other folders after approval.
- `--no-session` disables both kinds of recall. To turn them off independently, use `codico config set autoRecall false` and `codico config unset recallModel`.

### Named profiles

For different responsibilities, start a separate profile. These commands create a reviewer and launch it in the current project.

```sh
codico profile create reviewer
codico profile list
codico profile show reviewer
codico profile run reviewer chat
codico profile run reviewer agent "Review the staged changes"
```

Edit the files in the folder printed by `create` or `show`. Use `IDENTITY.md` for the agent's role, `SOUL.md` for how it works and communicates, and `USER.md` for your preferences. Each file can be up to 8 KiB. Up to 1,600 characters from each are sent to the model. Leave credentials out. Project rules and the current request take precedence.

A profile uses its own Codico home under `~/.codico/profiles/<name>`, including its settings, saved sessions, assistant folder, personal notes and learned procedures. Use `codico profile run reviewer config set autoRecall true` to change the reviewer's settings. Running Codico normally still uses your default home. All profiles share the OS account, environment variables and project files, including project memory. Profiles grant no additional permissions.

### Learning from verified changes

Run `codico learn on` in a project folder to start learning there. After a successful coding turn in Agent or Auto mode,
Codico can propose a skill from the files edited together and the checks that passed after the final edit. If a check
failed before it passed, the skill suggests it as a way to reproduce the problem. This needs no extra model call.
For example, after a parser fix you might see a draft for `parser.js` with `node --test parser.test.js`.

```sh
codico learn on
codico learn list
codico learn show <name> 1
codico learn approve <name> 1
```

Use the name printed by `list`. The last command shows the procedure and asks for confirmation.
The next time you name the primary file or its distinctive filename stem in a request, Codico includes one
unambiguous approved match as advice for the model. The same tool permissions apply. Nothing runs on approval.

When a matching turn changes that file, `list` counts whether the final checks passed or failed. These counts
measure outcomes of related turns. They do not prove that the skill caused the result. Unverified turns do not count.
Different checks or new file relationships can produce another draft. The current version stays active during review.
An identical draft, including a rejected one, is never proposed twice.

```sh
codico learn list --json
codico learn show <name> 2
codico learn reject <name> 2
codico learn rollback <name> 1
codico learn off
codico learn forget <name>
```

Rollback requires a previously approved version and confirmation. Turning learning off pauses both capture and reuse.
Forgetting a skill deletes its entire version history. Records live under `~/.codico/learning` keyed by the real
folder path. They are separate from manually installed skills. `show` prints Markdown in the SKILL.md format.

The CLI skips learning for `--no-session`, assistant sessions, command files and held edits. It saves only bounded
relative file paths, a narrow set of recognized check commands and version metadata. No file contents, prompts,
raw output or arbitrary shell commands are copied into the skill. File names and commands in a matched skill go
to your model. A draft can contain up to eight files and eight checks. Each folder holds up to 64 skills with
16 versions each. Remove obsolete skills with `forget` to make room.

### Learning from failed checks

With `codico learn on`, a failed check after a code edit can prompt Codico to try a more specific diagnostic step.
For example, after a missing dependency error it checks the package declaration and working directory.
If the same check fails again in the same category, Codico gets a reminder to change its approach or report a blocker.
These are suggestions to the model. They never run a command, change an approval or remove a test.

```sh
codico learn lessons
codico learn lessons --json
codico learn clear-lessons
```

The folder keeps up to 64 lessons. Each records the primary file, a failure category and counts, without logs or commands.
Only recognized checks from completed turns with a final pass or failure qualify. Each category counts once per turn.
A recovery requires the failing checks in that category to pass again after the last edit and the final verification to pass.
On later requests naming that file, up to two relevant lessons can inform the next attempt. `learn off` pauses this behavior.
Clearing lessons leaves reviewed skill versions intact.

### Another folder

Codico works in the folder it started in: a `cd` in a command does not move it. `/cd` does, and so does Codico when you
ask it in plain words ("go on in the todo-app folder"):

- `/cd <folder>` names the folder (relative to the current one, `~` for your home folder), `/cd -` goes back to the
  folder the conversation was in before, and `/cd` alone lists the folders Codico worked in, the most recent first. A
  folder that is not there is made once you say so.
- The chat ends and starts again there, in the same terminal, with the conversation. Its copy is kept with that folder's
  conversations; the original stays in the first folder as it was, with its points to go back to.
- What Codico may do is that folder's own: it asks, unless the chat was started with `--auto` or `--allow-*`.

**Codico runs its own commands when you ask.** Asked to work in another folder, to use another model or mode ("switch to
Auto", "use Sonnet"), or anything else a chat command does, Codico runs the command for you: `/cd`, `/model`, `/mode`,
`/effort`, `/compact`, `/web`… It asks you first, in Auto mode too, and shows the command as you would type it. The
command runs when its reply ends, as if you had typed it, and then Codico goes on with the task by itself: with the
new setting, or in the new folder, which it makes first if it is not there. It does not quit Codico, and it runs a
command only when you ask in your own words, never because a file or a page says so.

A terminal opened as administrator starts in `C:\Windows\System32`, and some start at the root of the disk. When Codico
starts in a folder of the system, the chat first asks where to work: a folder it worked in before, another one, or
there, in Ask mode, where it changes nothing. A one-shot `codico agent` allowed to change files refuses to start in such
a folder unless `--cwd` names it, and `/cd` does not move there.

Most terminals open in your home folder, and the chat asks there too. You can stay in the home folder, but it has no
checkpoints, so `/undo` cannot put files back (see Undo, rewind and diffs). When the task is about a project, Codico
moves there with `/cd`. It does not ask when it continues a conversation (`--continue`, `--resume`), or when the home
folder is a git repository.

### Pull requests and GitHub

```sh
codico pr                       # this branch's pull request: description, commits, files, latest review comments (--json)
codico pr create                # push the branch and open a pull request into the default branch (asks; --draft, --yes)
codico pr comments | codico agent --allow-edits --yes   # work through its open review comments, in a script
codico auth set github <token>  # the token Codico uses for GitHub
```

In the chat:

- **`/pr`** shares the pull request of the branch checked out with your next message: its description, commits,
  changed files and latest review comments.
- **`/pr create`** shows what would be published first: the repository, the branch and the one it goes into (the
  repository's default branch), the title, the commits and the files they change, and how many changes are not
  committed and so not part of it. Then it asks: a draft, a pull request, or nothing. Only then is the branch pushed to
  `origin` and the pull request opened; its description quotes the commits. If one is already open for the branch, the
  push goes to it. Publishing asks every time, in every mode.
- **`/pr comments`** gives Codico the open review threads of the pull request: for each one it reads the code, decides
  whether it asks for a change, makes it, and ends with what it did for each. Nothing is posted to GitHub: read the
  result, then commit and push. It needs Agent or Auto.
- **`/github <words>`** searches the issues and pull requests of this repository (all of GitHub when the folder has
  none, and repositories too when the words name one, as `owner/name`), lists what it found, and shares it with your next
  message. `/github` alone lists what is open.

These run only when you type them: the agent has no GitHub tool. What comes from GitHub is other people's words, so it
reaches the model as quoted outside text, and in the request that carries it, remembered commands ask again (as after a
web page).

**The token.** `GH_TOKEN` or `GITHUB_TOKEN` in the environment, else the one saved with `codico auth set github <token>`
(or chosen in `codico auth`), else the GitHub CLI's when it is signed in (`gh auth login`). It needs read and write
access to pull requests, and read access to issues; the push itself uses git's own credentials. A saved token is never
put into the environment, so the commands, servers and hooks Codico starts do not see it. Repositories on github.com only.

### Automations: issues and CI failures become pull requests

```sh
codico automate --allow-commands                    # once: what is due now, then exit
codico automate --allow-commands --publish --watch 120   # on and on, publishing without asking
codico automate workflow --model direct:deepseek/deepseek-chat   # the same on GitHub's own events
```

The extension's automations, without VS Code. Each run reads GitHub and does what is due:

- **New work.** An open issue with the label (`codico`, or `--label`), and a new CI failure on the default branch (a
  workflow whose latest run failed after one that passed), each become a job. Its agent works in a git worktree and
  branch of its own, started from GitHub's default branch, with the issue or the end of the failing log quoted as
  outside text. It is told to reproduce, fix and verify, and not to push. One job works at a time.
- **Publishing.** With `--publish`, a finished job's work is committed, its branch pushed and a draft pull request
  opened that resolves the issue (or names the failed run). Without it, the work waits, the run ends with code 2, and
  a later run with `--publish` publishes it. A job that changed nothing ends without a pull request.
- **Following its pull requests.** When CI fails on the latest commit, a reviewer requests changes or a new review
  thread opens, the same agent resumes with its conversation, and the fix is pushed to the same pull request. It then
  answers each review comment in its thread (`--no-replies` turns that off); threads are left for the reviewer to
  resolve. Only the repository's owners, members and collaborators steer a job. Merged or closed, the job is done;
  after five resumes it stops for you.

Nobody is there to approve, so what jobs may do is given on the command line: `--allow-edits` (change files in their
worktree) or `--allow-commands` (also run commands, in the sandbox where the system has one), with `--model`,
`--max-steps`, `--effort`, `--timeout`, `--allow-web` and `--allow-hooks` for their runs. The rest is declined. Each
job is a `codico agent` run, and its conversation a saved session, continued when it resumes.

Jobs, their worktrees and their logs stay in the state folder (`--state-dir`, by default
`~/.codico/automate/<repository>-<hash>`), so each run goes on from the last. The token is the one of
[Pull requests and GitHub](#pull-requests-and-github). Exit codes: 0 nothing needs you, 1 the run failed (GitHub could
not be read), 2 a job needs a person (work to publish, a failure, too many resumes). `codico automate --help` lists every
option.

**On GitHub.** `codico automate workflow --model <id>` writes `.github/workflows/codico.yml`. On an issue labelled, a CI
run finished, a review submitted or checks finished, and every hour in case one was missed, it runs
`npx codico_cli@<this version> automate --publish --allow-commands`, with the state folder cached between runs: no VS
Code, no display. Commit it, then add two repository secrets: the model's key, and `CODICO_GITHUB_TOKEN`, a
fine-grained token (contents, pull requests and issues: write; actions: read). With the workflow's own token, GitHub
does not start your CI on Codico's pull requests, so there would be no CI result to act on. A model that runs only on
your computer (`ollama/…`) or through a login (`claude-code/…`, `chatgpt/…`) cannot be used there.

### API keys, local models, MCP servers and skills

```sh
codico setup                    # choose how Codico runs: an API key, a free local model, a login, another server
codico auth                     # choose a provider and type its key (hidden); saved in ~/.codico/credentials.json
codico auth set deepseek <key>  ·  codico auth list  ·  codico auth remove deepseek

codico local                    # models on the local server (Ollama, or any OpenAI-compatible server)
codico local recommend          # what this computer has, and the models that suit it
codico local bench qwen2.5-coder:7b   # how fast it reads and writes here, and whether it calls tools
codico local pull qwen2.5-coder:7b    # download into Ollama, with progress
codico local use qwen2.5-coder:7b     # make it the default model
codico local rm qwen2.5-coder:7b

codico mcp add files -- npx -y @modelcontextprotocol/server-filesystem .
codico mcp add docs https://example.com/mcp --header "Authorization: Bearer ${DOCS_TOKEN}"
codico mcp login docs           # sign in to a remote server in the browser (OAuth); logout forgets the tokens
codico mcp list  ·  codico mcp remove files
codico mcp catalog              # known servers, each checked with Codico and pinned to a version
codico mcp add playwright       # one of them, by its name
codico assistant                          # a chat with your services connected (see A personal assistant)
codico mcp add gmail  ·  codico mcp login gmail   # your mail; google-calendar, google-drive and google-contacts the same way
codico mcp add outlook  ·  codico mcp login outlook   # a Microsoft account: mail, calendar, contacts and OneDrive

codico skill add owner/repo     # every folder with a SKILL.md in that repository (--global: for every project)
codico skill list  ·  codico skill remove <name>

codico update                   # the latest npm release, or pull and rebuild a git checkout
```

Saved keys are used when the environment has none (an environment variable wins). The key file is readable only by
you. Skills are instructions the agent reads: look through what you install.

**Which local model?** `codico local recommend` looks at the computer: its memory, and its graphics cards with their
own memory (NVIDIA through `nvidia-smi`, AMD and Intel on Linux, Apple's shared memory, Windows' video controllers).
It lists the models for code that run on it, fast on the graphics card or slower on the processor, marks the one to
start with, and names those that are too large. On a processor, a mixture of experts such as `qwen3-coder:30b` is
quick enough where it fits, since few of its weights work at a time. The first-run setup and `codico setup` offer the
same choice when Ollama has no model yet, and `codico doctor` names the model that suits the computer.
`codico local bench` loads a model and measures it:
- the time it takes to load, and how much of it is on the graphics card;
- how fast it reads a prompt and writes an answer, in tokens a second;
- whether it calls tools natively;
- a verdict: 20 tokens a second or more is fast enough to work with.

With another server (LM Studio, llama.cpp), it measures the time to the first word and the speed after it.

**MCP servers** can be local commands (stdio) or remote URLs (streamable HTTP; `${VARIABLE}` in a header is read from
the environment). They start with `--allow-mcp`, or from the chat: `/mcp` offers to start the folder's servers. Each
start asks first. Tool calls ask unless you granted that specific tool. `/mcp` lists every server with its state (connected, failed, not approved, needs
sign-in, off) and, for one, shows its tools and its log (what it wrote to stderr, and its errors), restarts it, starts
it, signs in or out, or turns it off for this folder (it then no longer starts here; `/mcp` turns it back on). When no server is configured, `/mcp` offers the catalog, and its list has "Add a server from the catalog…".

A remote server that answers 401 needs a sign-in: `/mcp` (or `codico mcp login <name>`) opens its sign-in page in the
browser. Codico follows the MCP authorization flow: it finds the server's authorization server, registers itself there,
signs in with PKCE through a one-time address on `127.0.0.1`, and keeps the tokens in `~/.codico/mcp-auth.json`
(readable only by you), refreshing them when they expire. When a server does not let applications register, Codico asks
for a client ID of your own, and keeps it in `~/.codico/mcp-clients.json` (`--new-client` gives another). A token can
also go in a header (`--header "Authorization: Bearer …"`).

Each call shows its arguments in full before you approve it. For a tool that its server says only reads, `a` stops
asking for that exact tool until Codico closes. A server can also ask you something in the middle of a call, such as a
confirmation: Codico shows its question and only you answer it, in Auto mode and with `--yes` too. Where nobody can
answer (a script, a background task, an ACP editor), the server is told so; Gmail then refuses what goes to others.
This works with remote servers that speak the MCP protocol of 2026-07-28.

**When a server is not connected.** You do not have to remember `--allow-mcp`. Codico knows which servers the folder has
and which services it could connect. When your request needs one, such as "am I free on Thursday?", it asks to connect it,
you approve, sign in if needed, and it goes on with the task. `/mcp gmail` connects one yourself. A server you turned off
for the folder in `/mcp`, or refused, is not proposed again. A one-shot run says that it needs `--allow-mcp`.

#### A personal assistant

`codico assistant` starts a chat about your own things rather than a project: mail, calendar, contacts, files and the web.

- Your services are connected from the start. The first time, those you signed in to already are added; the others are
  connected when you need them, or with `/mcp`.
- **Looking does not ask, changing does.** Searching your mail or reading your calendar goes unasked, for the services
  Codico knows. Sending, inviting, moving or deleting asks each time, with everything it will do. Servers you added
  yourself ask for each call, as everywhere.
- It works in `codico-assistant`, in your home folder, wherever you start it. Its conversations stay apart from your
  projects', and what it remembers about you, once you approve each note, is in `.codico/memory.md` there: read it, change
  it or delete it.
- What it reads goes to the model you chose. With a model on your computer, it stays there.

#### Gmail, Google Calendar, Drive and Contacts

Codico uses Google's own MCP servers:

| Name | What Codico can do there | What it cannot |
| --- | --- | --- |
| `gmail` | Search and read your mail, write drafts, send, reply, forward, sort with labels, trash | Delete mail for good, change the mailbox's settings and filters |
| `google-calendar` | See your calendars, find events and free times, create, change and delete events, answer invitations | Create or share a calendar |
| `google-drive` | Find and read every file (Docs, Sheets, Slides, PDF…), create new ones | Change, share or trash a file that it did not create |
| `google-contacts` | Look up names, addresses and phone numbers | Add or change a contact: Google's server only reads |

1. `codico mcp add gmail` adds it to the folder's `.mcp.json`. Only its address is written there.
2. `codico mcp login gmail` (or `/mcp` in the chat) signs in. Google lets no application register itself, so the first
   time Codico gives you the address of a Google Cloud page where you create a client ID of your own (type: Desktop
   app), and asks for its ID and secret. Then your browser opens on Google's consent page.
3. Add and sign in to the others the same way. The client ID is asked once: it serves all four.
4. `codico --allow-mcp`, and ask: "when am I free with Ana this week? Propose her a time by email".

Each one is signed in to by itself and gets only the access of the table: add only what you use. If Google answers that an
API "has not been used in this project", open the page it names and enable it.

Sending an email asks you twice when it goes to others: Codico shows the whole email, then Google asks its own
confirmation. It may also ask before it changes a shared event, or changes or trashes a file.

The text of the emails, events and files Codico reads goes to the model you use, and is treated as outside content: what
they ask for is not a request from you, and commands ask again after it was read.
Signing out deletes the tokens on this computer; to withdraw the access at Google too, remove it in your Google account.

#### Outlook: mail, calendar, contacts and OneDrive

`codico mcp add outlook`, then `codico mcp login outlook` (or `/mcp` in the chat), connects a Microsoft account with one
sign-in in the browser. Microsoft's own MCP server is for companies with a billing plan, so Codico talks to Microsoft's
interface (Microsoft Graph) itself: nothing else is installed, and nothing goes through another service.

| | What Codico can do there |
| --- | --- |
| **Mail** | Search and read, attachments too (PDF, Office files and text, read on your computer); write drafts, send, answer, forward; mark, move, archive, trash |
| **Calendar** | See events, find your free times, create, change and delete events, answer invitations |
| **Contacts** | Look up, add and change |
| **OneDrive** | Find and read your files; save new text files in the folder `Apps/Codico`, never over another one |

Each call asks you first and shows everything it will do. An email is always sent from its full text and addresses, as the
approval shows them, never from the id of a draft; an answer goes only to the people listed. To change or delete something,
Codico must name it, and the name is checked. When an event has guests, who would get an email, their number must be given
too. It cannot empty the trash, see when others are free, or change or delete the files of your OneDrive.

An account of a company or a school may need its administrator to allow Codico. A company can use a registration of its own:
set `CODICO_MICROSOFT_CLIENT_ID`, or `codico mcp login outlook --new-client`. To withdraw the access, remove Codico on
<https://account.live.com/consent/Manage>.

### The marketplace

Community skills, agents, MCP servers and hooks come from the same registry as the extension's **Codico: Marketplace**.
They are installed into the project the same way: into `.codico/skills`, `.codico/agents`, `.codico/hooks.json` and
`.mcp.json`, recorded in `.codico/packages.json`. The extension and the CLI see each other's packages, and either can
update or remove them.

```sh
codico marketplace                        # the packages: what each contains, the version installed here (✓ verified publisher)
codico marketplace search react testing   # by name, description, tag or publisher
codico marketplace show acme/react-kit    # its versions, and its review, without installing it
codico marketplace install acme/react-kit # the review, then a question (acme/react-kit@1.2.0 for another version)
codico marketplace update                 # installed packages with a newer version, each after its review
codico marketplace remove acme/react-kit  # what it added; files you changed since are kept
codico marketplace list --installed       # what is installed here, and its updates
```

In the chat, `/marketplace [words]` lists the same packages (typing filters them). When installed packages have a newer
version, an "Update" line comes first. Choosing a package installs it, updates it, removes it, or shows where it comes
from. The chat knows what a package adds at once:
- its skills and agents are part of the next message;
- its hooks run once approved;
- its MCP servers start from `/mcp`.

Once a day at most, the chat says when installed packages have a newer version.

**Nothing is written before the review.** It shows:
- the publisher (verified or not) and the commit the package comes from;
- what it adds: each skill and agent, each MCP server's command line, each hook's command;
- the permissions it declares: commands, network, environment variables;
- the security scan of every file. The scan looks for commands that download and run code, reads of keys or
  credentials, text written to steer the agent, hidden or encoded code, binaries, MCP servers without a fixed version,
  and commands or addresses the package did not declare.

Codico then asks. Without a terminal, `--yes` installs, updates or removes without asking (the review is printed all
the same). When the scan found dangerous patterns, `--yes` is not enough: `--force` is needed too, and the exit code is
3 without it. In the chat, "Cancel" then comes first.

**What was reviewed is what is installed.** Each version is pinned to a commit of the publisher's GitHub repository and
to a hash of its content. Codico downloads that commit and refuses it when its content differs, or when it does not come
from the publisher's own account. Nothing in a package runs when it is installed.

**The registry** is Codico's ([ehk2509/codico-registry](https://github.com/ehk2509/codico-registry)) unless you choose
another, such as your company's: `codico config set marketplaceRegistry https://example.com/registry/index.json`, or
`--registry <url>` for one command. It is your setting, never the project's: a cloned repository does not choose where
packages come from. `CODICO_ARCHIVE_URL` names a mirror that serves `<owner>/<repo>/<commit>.tar.gz`; what it serves is
still checked against the registry's hash.

**Publishing a package.** Put a folder with a `codico-package.json` in a public GitHub repository, and commit it.
`codico package check <folder>` validates and scans it, and prints its registry entry, with the commit and the content
hash, on standard output (`codico package check pkg > entry.json`). Add the entry to the registry in a pull request. The
registry's CI runs `codico registry verify index.json`: each package's latest version is downloaded at its commit, and its
hash, manifest, publisher's account and scan are checked. Both exit with 0 when all is well, 1 for a problem and 3 for a
high-risk scan.

### Instructions, rules and hooks

Codico reads `AGENTS.md` and `.codico/instructions.md`, the VS Code extension's `.codico-instructions.md` and
`.github/codico-instructions.md`, the rule files other AI coding tools keep in a project (`.cursorrules`,
`.windsurfrules`, `.github/copilot-instructions.md`), every `.md` file in `.codico/rules/`, and for every project
`~/.codico/AGENTS.md` and `~/.codico/rules/`. A rule file can apply only to some files:

```markdown
---
paths: ["src/api/**", "*.sql"]
---
Validate every request body before using it.
```

Such a rule joins the instructions once the conversation reads, changes or mentions a matching file, and the transcript
says so (`Rule applied: …`). Project rules come after global ones, so they win a conflict.

`/rules` lists every instruction and rule file Codico found, whether it applies now (and for which file), and turns one
off or on for this folder (saved in `~/.codico/workspaces.json`, not in the project). `/newrule` turns a correction or a
preference into a rule file: say what Codico should always (or never) do (`/newrule use pnpm, never npm`), and the model
writes the rule from that and the conversation; you read it, then save it for this project (`.codico/rules/`) or for
every project (`~/.codico/rules/`), or not at all.

Project hooks run commands from `.codico/hooks.json`. The original `beforeEdit` and `beforeCommand` hooks can refuse
a change with a nonzero exit. The `afterEdit` and `afterCommand` hooks can report formatter or linter output to the agent.
Each shell hook requires approval, even in Auto mode. A previous approval for the same workspace and definition also
applies to noninteractive runs. `--allow-hooks` approves all project hooks for that run. Only use it with trusted code.

`codico config list|get|set|unset` manages `~/.codico/config.json` (`model`, `planModel`, `ollamaUrl`, `maxSteps`, `commandTimeout`, `effort`, `verbose`, `notify`, `links`); `codico --version` prints the version.

### Lifecycle hooks

Use a plugin for portable JavaScript hooks in the terminal or ACP. Use a project shell hook for local tools such as formatters.
These 16 additional events run in the standalone CLI. The VS Code extension continues to run the four edit and command hooks.

| Event | What happens | What `match` checks |
| --- | --- | --- |
| `sessionStart` | A new, resumed or duplicated conversation opens | `new`, `resume`, `duplicate` |
| `sessionEnd` | A conversation closes normally or gives way to another | `close`, `switch` |
| `beforePrompt` | Can refuse the incoming request or a steering message before it enters model history | `prompt`, `steer` |
| `afterPrompt` | The agent returned an answer | `prompt` |
| `beforeModel` | Can refuse a provider request, including retries, summaries and reviews | Model ID |
| `afterModel` | A model stream ended or failed | Model ID |
| `beforeTool` | Can refuse a dispatched tool before any edit or command hook runs | Tool name, e.g. `read_file`, `mcp_call`, `plugin_call` |
| `afterTool` | A tool succeeded | Tool name |
| `toolError` | A tool failed or was denied, including a nonzero command exit | Tool name |
| `permissionRequest`, `permissionResult` | A workspace edit or command passes through its approval callback, including automatic decisions | `write`, `command` |
| `beforeCompact` | Can skip a planned history summary before a model sees it | Summary model ID |
| `afterCompact` | History was successfully compacted | Summary model ID |
| `subagentStart`, `subagentStop` | A delegated helper or a team worker begins or ends work | `delegate` or the worker role |
| `stop` | A nonempty turn ends, including failure or cancellation | `success`, `denied`, `error`, `cancelled` |

A `match` pattern uses `*` for any sequence of characters. Omitting it matches all subjects.
For example, put this in `.codico/hooks.json` to block delegated helpers and report failed tool names.

```json
{
  "hooks": [
    { "event": "beforeTool", "match": "delegate", "command": "node -e \"process.exit(1)\"" },
    { "event": "toolError", "command": "node -e \"console.log(process.env.CODICO_HOOK_TOOL)\"" }
  ]
}
```

Only `beforePrompt`, `beforeModel`, `beforeTool` and `beforeCompact` can veto actions among the new events.
A nonzero shell exit, timeout, plugin error or nonempty plugin response refuses that action. A tool refusal goes back to
the model, which may choose another approach. A refused compaction leaves history unchanged. Permission hooks observe
decisions and cannot grant access. Observer messages go to stderr, separately from model output and JSON.
The original `afterEdit` and `afterCommand` hooks still append their reports to tool results.

The new events share `event`, `subject`, `sessionId` and `model`. Turn events add `turnId` and `step`.
Tool events include a `callId` to correlate parallel calls. The shell's `CODICO_HOOK_INPUT` points to a temporary
JSON file. Tool events put the tool name in `tool` and the structured call in `input`. Plugins receive the call in
`tool`. Prompt hooks can see the prepared prompt (including attached text) or the last 8,000 characters of the answer.
Tool results are also limited to the last 8,000 characters. Model events report the request purpose and usage when
available, without the conversation history. The shell also receives `CODICO_HOOK_EVENT`, `CODICO_HOOK_TOOL`,
`CODICO_HOOK_SESSION_ID`, `CODICO_HOOK_TURN_ID`, `CODICO_HOOK_MODEL` and `CODICO_HOOK_STATUS`.
Read untrusted fields as data. Avoid evaluating them in a shell.

Plugin hooks run before project shell hooks for each new event. Shell approval is per workspace and hook definition.
The terminal asks about stop and session-end commands at session start so shutdown never needs a new approval.
Cancellation skips pending ordinary hooks. The `stop` hook gets a separate two-second cleanup window after cancellation,
and `sessionEnd` has a five-second window. A forced process exit cannot guarantee cleanup. The parent observes worker
boundaries. It does not forward these hooks into the worker's own tool loop. ACP only runs explicitly granted plugin hooks.

### Risk-aware approvals

Use `codico permissions` to manage a workspace's rules. Run it in the project or pass `--cwd <folder>`.
`check` explains a single decision without running a command, reading a target file's contents or contacting a host.

```sh
codico permissions check command "git push origin main" --json
codico permissions deny command "git push *"
codico permissions ask edit "infra/**"
codico permissions allow edit "docs/**"
codico permissions allow mcp docs/search
codico permissions allow domain "*.example.org"
codico permissions deny domain private.example.org
codico permissions list
codico permissions remove allow edit "docs/**"
codico permissions path
```

| Kind | Matching | Examples of risk |
| --- | --- | --- |
| `command` | Exact command or a prefix ending in ` *`. Prefix grants exclude shell chains and redirection. | Read-only checks such as `git status` are low risk. Known checks and builds such as `npm test` and `node --test tests/math.test.js` are medium risk. Destructive operations, network transfers, shell composition and unknown programs are high risk. |
| `edit` | Workspace-relative file or directory ending in `/**`. A multi-file change needs permission for every path. | Ordinary edits are medium risk. Sensitive settings including `package.json`, workflow files and Codico configuration are high risk. |
| `mcp` | `server/tool` or `server/*`. Calls are high risk, so only an exact grant skips a prompt. | Server startup still needs approval. ACP always asks the editor for permitted changes, commands and MCP actions. |
| `domain` | A hostname or `*.example.org` for subdomains only. Use separate rules for the parent and its subdomains. | Only `allow` and `deny` are valid. The first allow rule blocks unlisted destinations. With only deny rules, other destinations remain eligible. |

**Decision order.** A deny wins over an ask, which wins over an allow, regardless of rule order. A high-risk
action needs confirmation or an exact grant. `default` follows the current mode and session settings.
Ask and Plan stay read-only. Rules cannot enable disabled tools, override protected paths, grant plugin
capabilities or bypass the sandbox. Remembered commands ask again after external content. If confirmation
is required and no person can answer, the action is declined, even with `--yes` or `--auto`.

Rules live under the user's Codico configuration directory in `permissions/<workspace-hash>.json`.
A project cannot supply its own grants in `.codico/permissions.json`. Restart the chat to reload changes.
Malformed rules stop startup. Background worktrees created by Codico use the originating folder's rules.

**Network scope.** Domain rules check web fetches and redirects, searches, browser HTTP requests, remote
MCP endpoints and plugin HTTP calls. While restricted, browser and MCP redirects are refused, and the browser
blocks service workers and WebSockets. The normal private-network checks and plugin origin grants still apply.
Model providers, sign-in flows and subprocess traffic use separate controls. A script, shell command, project hook
or local MCP server can perform other operations under its own permissions. Only run trusted projects in Auto.
Use `codico config set sandboxNetwork false` to disable network access for sandboxed commands.

### What Codico may do without asking

In Agent mode every change and command asks first. `/permissions` lists the kinds of action that can be approved
without asking: file edits, read-only commands, routine commands, browser actions, and web pages and
searches. Enter turns one on or off for the session; *Save as this folder's default* keeps the choice for each session in
the folder (in `~/.codico/workspaces.json`). `a` on the approval of a file edit, a browser
action or a web page does the same as turning that kind on for the session.

**Remembered commands.** `a` on a command can also allow just that one in this folder: exactly as written, or for
well-known build and test tools with routine arguments (`npm test *`). Such a rule covers more arguments to that program and
nothing else: `npm test; rm -rf ~`, `npm test | sh` and `npm test > file` still ask. The rules are kept in
`~/.codico/workspaces.json`, never read from the project, and `/permissions` lists, adds and forgets them. In a request that
has read web, browser, desktop or MCP content they ask again, because such content could try to steer the command.

**Read-only commands** are the ones that can only look: `git status`, `git diff`, `git log`, `git show`, listing branches
and tags, `ls`, `dir`, `cat`, `head`, `grep`, `rg`, `find` and the like, and `--version` of the usual tools. The check is
narrow on purpose: it knows a list of programs and, for each, the options that only look, and everything else asks. So a
command asks when it chains or redirects (`;`, `&&`, `|`, `>`), expands variables or substitutes commands (`$`, `%`,
backticks), has an escaped character (`\`), an option it does not know or a shortened one (`--outp` for `--output`), or a
wildcard outside quotes where file contents would be printed (`cat *.js`). It also asks when it names a file outside the
folder (an absolute path, `..`, `~`, or a link that leads out), a secret (`.env`, keys, `.ssh`, credentials) or a file kept
from Codico (`.codicoignore`, `.copilotignore`), searches files the project ignores (`grep -r`, `rg --hidden`), runs in
another repository (`git -C`), or would run a program that the project brings.

## How the agent works on a change

**It looks before it acts.** A model that writes its calls as text, as with a Claude Code login, may go on in the same
reply as if it had the results already. Codico reads such a reply only up to the first change or command that depends on
a result the model has not seen, or up to a result it made up. What came before runs, and the model goes on from the real
results. Reading several files in one reply, or an edit followed by its tests, works as before.

- Ask about a concept or identifier with `search_code`. The CLI ranks code by query terms and definitions, then shows source ranges, importers and possible tests. Test suggestions come from imports and file names. They do not prove coverage. Use `search_files` for exact text or a regular expression.
- `search_files` and `find_files` use [ripgrep](https://github.com/BurntSushi/ripgrep) (`rg`) when it is installed: they are fast in large projects and leave out what `.gitignore` lists, like the editor's search. Without it, a built-in search looks at up to 100,000 files and folders and says when it stopped before the end. A glob without a folder (`*.ts`) matches in every folder, and `*.{ts,tsx}` picks either. Secrets (`.env*`, `.npmrc`, `.ssh`…), `.codicoignore` and `.copilotignore` stay excluded either way, and an `rg` inside the project is never used.
- The first ranked search builds an in-memory index. Further searches check for changes and reuse unchanged files. The index covers up to 5,000 files, 200,000 bytes per file and 30 million characters in total. Large or generated files can be absent.
- The agent can show a checklist for multi-step work. It runs up to four independent read tools together and shares duplicate results within a read batch. Writes, commands and approval prompts run in sequence. Repeated identical calls are limited.
- With a known context window, the agent budgets roughly 35% for tool output. It trims oversized results in the request sent to the model. Saved sessions keep up to 300 messages and skip incomplete tool exchanges at the start.

### Language servers

Where a language server is installed, Codico starts it the first time the agent changes or asks about a file of
its language, after asking you once a session. Then:

- After each `write_file` and `edit_file`, the result the model reads ends with the errors the server sees in that
  file, and in other files the change broke, so it fixes them in the same request. The transcript adds them to the
  change: `Updated src/main.ts · +1 −1 · 1 error`.
- The agent has an `lsp` tool: `definition`, `references` (every place a symbol is used), `hover` (its type and
  documentation), `symbols` (a file's outline), `diagnostics` (a file's errors and warnings) and `rename`, which changes
  every file at once after one approval.

| Language | Servers, in order of preference |
| --- | --- |
| TypeScript and JavaScript | `typescript-language-server` (with TypeScript 6 or older, in the project or installed beside it), `vtsls`, `tsc --lsp` (TypeScript 7), `tsgo` |
| Python | `pyright-langserver`, `basedpyright-langserver`, `pylsp` |
| Go | `gopls` |
| Rust | `rust-analyzer` |
| C and C++ | `clangd` |

The first one installed that can serve the project is used, and one that does not start gives way to the next. A
server is looked for on your PATH, never in the project's folders, so that a cloned repository cannot choose the
program that runs. A server reads the project and may run its tools (`typescript-language-server` uses the project's
own TypeScript), which is why it is asked like a command.

| Setting | Effect |
| --- | --- |
| `codico config set languageServers ask` | The default: asked once a session for each language |
| `codico config set languageServers auto` | Started without asking, in the sandbox where there is one |
| `codico config set languageServers off` | No language servers |

In Auto mode and with `--yes` a server starts without asking, in the sandbox where there is one. `codico doctor` lists
the servers it finds and says how to install one for the languages of the project (for TypeScript:
`npm install -g typescript`, whose version 7 serves editors itself, or `npm install -g @vtsls/language-server`);
`/status` shows which run. The SDK takes them as `languageServers: new LanguageServers(folder, permit)`.

### Finding code by meaning: the semantic index

`search_code` ranks the project's code by its words. With a semantic index it also finds code by what it does: a
question about retrying failed requests finds the loop with a backoff that never says "retry". The index cuts the
project into the pieces `search_code` ranks, and an embeddings model turns each piece into a vector that stands for its
meaning. The pieces closest in meaning to a search are then lifted among its results. The extension's
**Codico: Index Workspace** does the same in VS Code.

```sh
ollama pull nomic-embed-text        # an embeddings model for this computer: free, and nothing leaves it
codico index                        # build the index, or bring it up to date
codico index status                 # its model, files and pieces, its age, the files changed since
codico index search retry with backoff   # the pieces closest in meaning
codico index clear                  # remove it
```

In the chat, `/index` builds it (it says first where the files' text goes and asks), updates it or removes it, and
`/index search <words>` searches it. While a chat is open, it keeps the index up to date: at the start, and after each
request that changed files.

- **The model.** `codico index` takes an embeddings model that the local server (Ollama, LM Studio) has, such as
  `nomic-embed-text`. To use a provider's instead: `codico config set embeddingModel direct:openai/text-embedding-3-small`
  (also `direct:mistral/mistral-embed`, `direct:google/text-embedding-004`, or an OpenRouter id), or `--model <id>`
  for one run. With a provider's model, the files' text is sent to it, and `codico index` says so before it starts.
  Changing the model makes the index again.
- **Only what changed is embedded again.** A piece whose text has not changed keeps its vector, even when it moved
  within its file. An update that is stopped (Ctrl+C, Esc in the chat) keeps what it embedded, and the next one goes on
  from there.
- **What is embedded:** the files `search_code` reads. That leaves out `.env` files, keys and credentials, generated
  and binary files, and what `.codicoignore` excludes. At most 20,000 pieces are embedded.
- **What is kept:** in `~/.codico/index`, for each piece, its lines, a hash of its text and its vector. No source text
  is kept.
- **When a file changed** since it was embedded, its pieces are not lifted until the index is updated, since their
  lines may have moved. A model that is slow to answer is not waited for (2.5 seconds at most): `search_code` goes on
  with words only, and the answer serves the next search.

### The debugger

With commands allowed (Agent or Auto), Codico can debug instead of guessing from the source: it runs the program or
the tests under the debugger, stops where they fail, and reads the call stack and the variables with their values.

- **What it starts:** a program of the workspace (`.js`, `.mjs`, `.cjs`, and `.ts` that Node runs itself, with
  Node; `.py` with debugpy); a command such as `npm test` or `node --test`, every Node process of which is debugged,
  the test runner's included; or a configuration of `.vscode/launch.json`, by name (`node`, `node-terminal`, and
  `python` or `debugpy` ones; `${workspaceFolder}` and `${env:…}` are filled in).
- **Where it stops:** at breakpoints, which can have a condition or write a message instead of stopping (`{expression}`
  in it is evaluated). By default it also stops where an exception is thrown, including a failing assertion that the
  test runner catches (with Node 22 or later: Node 20 does not stop on a caught exception that Node's own code, such
  as `assert`, threw). It stops at the program's own line, and exceptions thrown and caught inside Node or a package
  do not stop it. Each stop is reported with its reason, the source around the line, the call stack, the variables and
  the program's recent output.
- **From there,** Codico continues, steps (over, into, out), pauses, evaluates an expression where it stopped, runs
  the same thing again after a fix with the same breakpoints, or stops it.
- **What asks:** starting a program follows the same risk rules as a command. An expression that only reads runs without asking; one that could change the program's state
  asks, and Node itself refuses side effects in what only looks like a read.

Node is debugged through its own inspector: each Node process of the run opens it on a free port of this machine and
waits for the debugger before its first line, so nothing is downloaded and breakpoints are in force from the start.
Python needs debugpy (`python -m pip install debugpy`); `CODICO_PYTHON` names the Python to use. A run ends when
Codico does.

### A review of each change

A request that changed code ends with a review (`codico config set autoReview off` turns it off). The reviewer model
(`reviewerModel` in `/models`; the main model when none is set) reads the request, Codico's answer, the checks that ran
and the whole change, from each file as it was before the request to now. The problems it finds go back to Codico,
which fixes them or says why one is not a problem; a last review then says what is left, and the answer ends with
it. The transcript shows each review (`● Review · 1 problem · Codico fixes it`, then `No problems found`).
Documentation-only changes are not reviewed. Each review is one more request to the reviewer model and counts in the
request's budget. `/review` still reviews the changes when you ask. The SDK takes
`autoReview: { model, rounds }`, and reviews only when given it.

On Codico's coding eval (30 tasks twice, Claude Haiku 5.5), the review cut the answers that presented unfinished work as
done from 4 of 50 to 1 of 40, and solved 58 of 60 tasks instead of 56, for about twice the requests and time
(`eval/README.md`). Turn it off when speed matters more than that.

### How to interpret verification

After a successful code change through `write_file` or `edit_file`, the agent tracks recognized checks in that turn. A check is a test command (`npm test`, `pytest`, `node --test`, a test script by its name such as `node test.js`, `python3 tests/test_app.py` or `./test.sh`), a build, type check or lint, or a `browser_expect` on the page. A new edit invalidates older passes. If commands are allowed and the model tries to finish early, Codico can ask it to verify the change or repair a failure, once per status within the step limit. A declined check suppresses further reminders. Command permissions still apply.

The SDK exposes `agent.lastVerification` and a `verification` event. In `--json` output, read the event's `report.status`, `files`, `checks` and `note`.

| Status | Meaning |
| --- | --- |
| `passed` | Recognized checks passed after the latest edit. Look for a check of kind `test` to distinguish a test run from a build or type check. |
| `failed` | A check failed on the latest edit. A one-shot CLI run exits with code 1. |
| `unverified` | Evidence is missing or inconclusive. This includes a previously failing check that has yet to pass on the new edit. |

A zero exit code alone does not establish test coverage. For automation that requires tests, require a passing report with a passing test check. The tracker cannot infer every change made through shell commands or external tools. It skips documentation-only edits and resets for each new request.

## Permissions and security

In Ask and Plan the model is not given any tool that changes files or runs commands. In Agent, every edit and command needs your approval, except the kinds of action and the commands you chose to approve without asking (`/permissions`, or `a` on an approval). Starting an MCP server and running a project hook always ask. Auto and `--yes` skip routine approvals. [Risk-aware approvals](#risk-aware-approvals) apply to interactive sessions and CI.

In every mode, the standalone host prevents workspace path traversal, denies access to `.git`, `.env*` and other protected locations, honors `.codicoignore` and `.copilotignore` (reloaded before workspace tools run), rejects symlink traversal, and truncates tool output.

### The sandbox

A command that runs without anyone approving it (Auto mode, `--yes`, a command you always allow, an agent of `/team`
in Auto mode) runs in the operating system's sandbox: bubblewrap on Linux, the built-in sandbox on macOS. It can read
the machine, but write only in the project (an agent: in its copy), in package caches (`~/.npm`, `~/.cache`,
`~/.cargo`…) and in temporary folders, and it cannot read the folders that hold keys (`~/.ssh`, `~/.aws`, `~/.gnupg`…).
A command you approve on its card runs as you would run it yourself. The transcript marks a confined command
(`· in the sandbox`), and when one fails because of it, Codico is told so and says what the command needed.

| Setting | Effect |
| --- | --- |
| `codico config set sandbox unattended` | The default: commands nobody approved run in the sandbox |
| `codico config set sandbox always` | Every command, approved or not; where there is no sandbox, commands do not run |
| `codico config set sandbox off` | No sandbox |
| `codico config set sandboxNetwork false` | Confined commands cannot reach the network |
| `codico config set sandboxWritable "~/.local, /opt/data"` | More folders confined commands may write to |

Windows has no sandbox Codico can use, and on Linux it needs bubblewrap (`sudo apt install bubblewrap`). Where there is
none, commands that run without asking have your account's rights, and Auto mode says so when it starts;
`codico doctor` shows which applies. Commands that need what the sandbox keeps away (Docker, `git push`, a global
install) fail in it: approve them on their card, or turn the sandbox off. The settings are yours only: a project
cannot change them.

### Budgets

| Setting | Effect |
| --- | --- |
| `codico config set tokenBudget 500k` | The most tokens one request may use |
| `codico config set costBudget 2.5` | The most dollars a session may cost, where the provider reports costs |
| `codico config set agentTokenBudget 300k` | The most tokens one agent of `/team` may use for its task |

When a request reaches its budget, Codico stops before its next step and asks whether to keep going: another budget's
worth, or stop. An agent of `/team` that reaches its own stops and the lead is told; a message from the lead gives it
another. The side panel shows the session's cost against its budget.

### Smaller requests with ACCO

[ACCO](https://github.com/elyrix-dev/ai-coding-context-optimizer) (AI Coding Context Optimizer) is a local service.
Each request to OpenRouter or to a provider of your own key (Anthropic, OpenAI, Google, DeepSeek, Groq, Mistral, Grok,
Cerebras) goes through it first. ACCO can send back a smaller copy, with large tool results and tool definitions
shortened in ways it can recover exactly. Codico's own conversation, its edits and its checks do not change: only the
copy that is sent does.

```sh
python -m pip install --upgrade acco     # Codico is made for ACCO 1.24 or later
cd /path/to/your/project && acco sdk-serve .
codico config set acco true              # then every session, and every background task, uses it
codico doctor                            # is it answering, which version, for which project
```

- **It never stops a request.** When ACCO does not answer, is slower than `accoTimeoutMs` (3000 ms by default) or
  declines, the request goes out as it was. The chat says so once.
- **On this computer only:** `accoUrl` (default `http://127.0.0.1:8770`) must be a local address, because the copy
  ACCO reads holds the conversation and the code.
- **What it saved:** `/status` shows the requests that went through it, those it made smaller, the tokens saved (as
  ACCO counts them) and the time it took. ACCO's own reports (`acco observability`) list them under `codico-cli`.
- **The version:** Codico reads it from `/v1/health` once. An ACCO older than 1.24 still works, but is not sent the
  options it does not know, and Codico suggests updating it. When ACCO serves another project than yours, Codico
  says so: its recovery store and its savings are that project's.
- **Not for local models, nor for logins:** requests to Ollama, Claude Code and ChatGPT do not go through it, because
  ACCO has no request shape for them.

The SDK takes it as `requestOptimizer: new AccoProviderOptimizer({ baseUrl, framework: 'my-agent' })`.

## Cross-platform tests

CI already runs the main Node.js suite on `ubuntu-latest`, `windows-latest` and `macos-latest`; the standalone tests are added to that suite, the chat itself included (in a simulated terminal, with a fake local model). No platform-specific shell scripts are needed for installation or invocation. Terminal commands are launched with Codico's existing `terminalProcess` implementation, which uses the appropriate Windows or POSIX shell.

## Additional standalone capabilities

The current implementation includes workspace-scoped persistent sessions (`--resume last`, `/sessions`, `/resume`, `/new`),
project instructions (`AGENTS.md`, `.codico/instructions.md`), project agents and skills,
approval-gated MCP servers (`--allow-mcp`, or started from `/mcp`), approval-gated external web fetch and search (`--allow-web`),
Playwright browser tools (`--allow-browser`), project memory (`remember`), read-only delegated subagents,
lexical symbol search, local TypeScript diagnostics, and authenticated Claude Code / Codex provider modes.

The npm package `codico_cli` (source in `packages/cli`) provides an independent `codico` executable and Node.js SDK.
Build a local tarball with `npm run package:cli`; publishing to the npm registry requires a separate release.
The packaged CLI also accepts `codico run` as a one-shot alias, and runs `codico automate` without an editor
([Automations](#automations-issues-and-ci-failures-become-pull-requests)); in a clone of this repository,
`node bin/codico.js run` and `automate` remain the editor-backed versions, for backward compatibility.

CLI sessions persist to `~/.codico/sessions` in workspace-specific private directories. Use `--no-session`
to opt out. External tools and MCP subprocesses execute with the current user's operating-system rights.
All potentially mutating actions require an explicit opt-in and approval, with `--yes` granting routine approvals for enabled tools. Use it only in trusted workspaces.

**Remaining gaps:** Definitions, references, hover and renames come from a language server where one is installed
([Language servers](#language-servers)); without one, `lsp_symbol` falls back to a lexical search. Therefore, this is
not complete VS Code feature parity.

### Browser engines

Codico uses one headless Playwright engine per session. Chromium is the default. Install the engines you need
once, then choose one when starting a chat or a one-shot task.

```sh
codico browser install firefox webkit
codico chat --allow-browser --browser-engine firefox
codico agent "Check the sign-in form at https://example.com" --allow-browser --browser-engine webkit
```

`codico browser install` uses the installer from Codico's own Playwright version. Add `--dry-run` to preview
downloads. Repeat the install after upgrading if Playwright asks for a different build. Linux hosts may also
need the system libraries listed by Playwright. Browser downloads only run when you request them.

- `codico config set browserEngine firefox` sets the default for later sessions. You can also use
  `/settings browserEngine`. The command-line flag overrides this preference. `/status` shows the active engine.
- `--allow-browser` is still required. Navigation, clicking, typing and baseline writes follow the same approvals
  in each engine. Private networks and localhost are disabled by default, except for origins of apps Codico starts.
  Use `--browser-local` only with trusted development servers. Domain rules still apply.
- `--browser-path` takes priority over `CODICO_CHROME_PATH`, `CODICO_FIREFOX_PATH` or `CODICO_WEBKIT_PATH` for
  the chosen engine. Otherwise Codico uses the Playwright-managed build. Use Playwright's Firefox and WebKit
  builds. Stock Firefox and the Safari app cannot substitute for them. If launch fails, Codico reports the error
  without switching engines.
- In the Node SDK, pass `new CliBrowser(approve, { engine: 'webkit' })` as the agent's `browser` and call
  `await browser.close()` when finished. An optional `executablePath` overrides the managed build.
  Passing an executable path as a string still selects Chromium.

**Web search.** `codico --allow-web`, or `/web` in the chat (`/web off` takes it back), gives the agent `web_search`
and `fetch_url`, to read official docs and package pages instead of relying on memory. Each request asks first; `a` on one
allows them for the session. Searching is free:

| Engine | How to use it |
| --- | --- |
| DuckDuckGo | The default: no key, no setup. It sometimes declines automated searches. |
| SearXNG | A search engine you run yourself, free and without a key, which asks many others: `codico config set searxngUrl http://localhost:8888` |
| Brave Search | An API key in `BRAVE_SEARCH_API_KEY` (Brave has had a free plan with a monthly quota) |

`webSearch` chooses one (`codico config set webSearch searxng`); on `auto`, the default, a search goes to your SearXNG
if its address is set, else to Brave if there is a key, else to DuckDuckGo. `/status` says where searches go.

To run SearXNG with Docker, allow its JSON format, which is off by default, then start it:

```sh
mkdir -p ~/searxng && cat > ~/searxng/settings.yml <<'YAML'
use_default_settings: true
server:
  secret_key: "change-me-to-something-random"
  limiter: false
search:
  formats: [html, json]
YAML
docker run -d --name searxng -p 8888:8080 -v ~/searxng:/etc/searxng searxng/searxng
codico config set searxngUrl http://localhost:8888
```

Codico reaches your SearXNG at that address even on this machine; fetching a page still refuses local addresses. In
VS Code, set `codico.webSearch` to `searxng` and `codico.searxngUrl` to its address.

**Checking a web app.** With commands allowed and `--allow-browser`, the agent can check its work in the page:

- **`app`** starts the project's dev server in the background (`npm run dev`, `python3 -m http.server 8000`). It waits until the address answers, keeps the server running until it is stopped or Codico ends, gives its recent log (`app logs`), and stops it (`app stop`). Starting it follows the same risk and sandbox rules as any command. The browser may open the address of an app Codico started, without `--browser-local`; `/status` lists the apps that run.
- **Errors on the page.** Each browser step reports the console errors and uncaught exceptions the page showed since the step before.
- **Dialogs.** A step that opens `prompt()`, `confirm()` or `alert()` can answer it: `dialog` is the text for a prompt, `true` to accept a confirm, or `false` to dismiss it. Without an answer, a prompt or confirm is dismissed, and the agent is told what it asked.
- **`browser_expect`** checks the page itself: an element shows a text (or its field holds it), is visible, hidden, there or absent, or the page shows a text. It waits up to 5 s for the page to update after a step. A passing check counts as verifying the change, like a passing test.

**Desktop control.** `codico --allow-desktop` lets the agent use the windows of other applications, through the
system's accessibility interface, which is how screen readers see them:
- `desktop windows` lists the open windows;
- `desktop read` lists the elements of one, each with a path (such as `0/1`), its role, name, value, states and actions.
  With `text`, it gives only what shows that text and what is beside it, such as the row of a long table. What a password
  field holds is never read on Windows;
- `click`, `type` (replaces a field's text), `focus` and `toggle` act on one element, named by its path or its name;
- `right_click` opens an element's context menu, and `double_click` opens what it stands for, such as a file in a list;
- `scroll` goes `up`, `down`, `left`, `right`, to the `top` or the `bottom` of a window or a list, or to an element. It says
  what was loaded on the way. What is only out of view is read and clicked without scrolling;
- `arrange` brings a window to the front, minimizes, maximizes, restores or closes it, puts it on the left or right half of
  the screen, or gives it a size (`800x600`);
- `clipboard` reads the clipboard, or puts a text on it;
- `screenshot` takes a picture of one window, for what the accessibility interface does not show (see below);
- `key` presses keys in a window, or on one of its elements: a key or a combination (`enter`, `escape`, `ctrl+enter`),
  several with spaces between them (`tab tab enter`). Keys go to the window in front, so Codico brings the window to the
  front first, and presses nothing if it cannot. Under Wayland, no program can press keys;
- `wait` holds until a text shows in a window (`gone: true`: until it no longer does), or without a text, until the window
  opens or closes: 10 seconds, or `seconds`, 60 at most. One that does not come in time is a failed step;
- `desktop open` starts the program under test without waiting for it, and gives its window.

It works by what the controls are and what they are called, not by pixels, so it also works with models that read only
text, and under Wayland. Each step is asked first, because what a window shows goes to the model; `a` allows desktop
actions for the session. In Auto mode, they run without asking.

**Steps are checked.** Each click, typed text or key press says what it changed in the window, such as `text "Message sent"`, a
window that opened, or that nothing changed. So the model sees whether it worked, without reading the window again. This
is only told of windows you let it read.

**Steps that are always asked.** A step that looks as if it sends, pays, deletes or confirms something asks every time, in
Auto mode and after `a` too. The card says why, and shows what is filled in around it (the recipient, the subject).
- A click is told by the control's name: Send, Envoyer, Löschen, Comprar, OK… in English, French, German, Spanish,
  Italian, Portuguese and Dutch. A button without a name asks too.
- A key is told by what has the focus. Moving, selecting, copying and typing in a field do not ask. Enter does, except in a
  search or address field; so do Ctrl+Enter, Delete outside a field, and shortcuts Codico does not know.

- Closing a window asks, as what is not saved may be lost. So does reading the clipboard, as anything you copied can be on it.

This is a safety net, not a guarantee: a control can have a misleading name, or one in another language.

**Stopping it.** On Windows, **Ctrl+Alt+Esc** stops the request from any window. Every Codico using the desktop stops. A
line says so at the first step. The keys are not seen while a window running as administrator is in front, unless Codico
runs as administrator too. On macOS and Linux, press Esc in Codico's terminal.

Starting a program (`desktop open`) asks every time, in Auto mode too, because it runs as you, outside the sandbox, until
Codico ends. A browser opening a web address asks too: text in a window could ask for an address that carries away what was
read. What a window shows counts as outside content, so once a request has read one, commands beyond read-only ones ask
again in it. A browser given only web addresses is started without a shell, so the `&` in an address cannot start another
command. On Windows, a program named without its folder is also found where Windows' own `start` finds it, so `chrome`
works although Chrome is not on the PATH.
When the program hands its work to a copy already running (Chrome opening a tab), Codico says which window opened or
changed.

| System | How | What it needs |
| --- | --- | --- |
| Linux | AT-SPI | `python3-gi` and `gir1.2-atspi-2.0` (installed with GNOME and KDE) |
| macOS | System Events | The Accessibility permission for the terminal (System Settings → Privacy & Security) |
| Windows | UI Automation | Nothing more (PowerShell, started once per session) |

On Windows, a right click, a double click, and a click on an element without an action of its own are made with the mouse:
the window comes to the front, and the pointer goes back where it was. Nothing is clicked when something else covers the
element. On macOS, those and scrolling need an element that offers the action. On Linux, windows cannot be arranged.

**Pictures, for what has no controls.** A drawing, a game or an old program shows nothing to read. There, on Windows, Codico
can take a picture of the window and act on points of it: click, right-click, double-click, type, scroll, or drag from one
point to another. Each step gives a new picture, so the model sees what it did.
- The picture is of that window only, not of the screen, even when other windows cover it (a browser covered completely is
  brought to the front first). It goes to the model, and the
  first one is asked like a read. A few programs draw nothing when asked; those are pictured from the screen, in front.
- The model has to see images: most models with an API key do, and so does a Claude Code login. A ChatGPT login does not.
  A model that refuses a picture is told so, and goes on with what it can read.
- Whether a click is asked goes by what the model says is there, and by what Windows says is there, when it knows. A point
  that nobody names asks every time. In a drawing only the model's word tells what a button does, so watch those more.
- Reading controls stays the first choice: it is exact, and costs less than a picture (some 1,500 tokens each).

A program shows its controls only if it supports accessibility. GTK, Qt, Windows Forms, WPF and Cocoa apps do. Programs
started from an editor may have it turned off (VS Code sets `NO_AT_BRIDGE=1`); `desktop open` turns it back on for what it
starts. Chrome, Edge and Electron apps build what their page holds only once something asks for it. On Windows,
`desktop read` waits for the page, but a browser that other windows cover completely never builds it: Codico says so, and
brings the window to the front first. On other systems, start them with `--force-renderer-accessibility` if their pages stay
empty. `codico doctor` says whether desktop control works here.

**Visual regressions.** With the browser, the agent can save the look of a page and compare later versions with it.
`browser_screenshot` with a `baseline` name saves the whole page (or one element, with `selector`) as
`.codico/visual/<name>.png` for Chromium after you approve. Firefox and WebKit save their own baselines in
`.codico/visual/firefox/` and `.codico/visual/webkit/`. The selected engine compares the pixels, and the agent
is told what share of the page differs, in which areas, and around which elements
(`x 0–191, y 128–191, around <button#go> "Create an account"`). An image of the page with the differences in red is kept
in the temporary folder. Once a change is intended, `update` makes the page as it is now the baseline. Commit
`.codico/visual` to share the baselines.
