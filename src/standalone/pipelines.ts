/**
 * Pipelines: work of several steps, written once and run again, without a lead model. A pipeline is a JSON file (with
 * comments) in the project's .codico/pipelines or in ~/.codico/pipelines: its inputs, and its steps, each an agent with
 * a role and a task, run in the order they wait for each other (as tasks of the board that run by themselves, each told
 * what the steps before it found). Then the work of the steps named is brought in, asked like any, and the command
 * that checks it runs.
 *   codico pipeline list | show <name> | run <name> --input key=value… [--auto | --allow-edits …] [--json]
 *   In the chat: /pipeline <name> key=value…
 */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { AGENT_ROLES, AgentRole, Team, isAgentRole } from './agents';
import { codicoHome } from './projectContext';
import { parseJsonc } from './debugger';
import { cleanWorkerName } from '../teamTools';

export interface PipelineInput { description?: string; default?: string; required?: boolean }

export interface PipelineStep {
    /** Its name: the agent is named after it, and other steps name it in after and from. */
    id: string;
    title?: string;
    role: AgentRole;
    /** What the agent does, with ${input} filled in. */
    task: string;
    after: string[];
    /** The step whose agent's work its agent starts from. */
    from?: string;
    repo?: string;
}

export interface Pipeline {
    name: string;
    description?: string;
    inputs: Record<string, PipelineInput>;
    steps: PipelineStep[];
    /** The steps whose work comes into the project at the end: by default each that writes. */
    merge: string[];
    /** A command run in the project at the end, that checks the whole. */
    check?: string;
    file: string;
}

const MAX_STEPS = 30;
const NAME = /^[a-z0-9][a-z0-9-]{0,40}$/;

/** Where pipelines are: the project's, then the person's own. */
export function pipelineFolders(cwd: string): string[] {
    return [path.join(cwd, '.codico', 'pipelines'), path.join(codicoHome(), 'pipelines')];
}

/** The pipelines there are, by name: the project's first (one of the same name hides the person's). */
export function listPipelines(cwd: string): { name: string; description?: string; file: string; error?: string }[] {
    const found = new Map<string, { name: string; description?: string; file: string; error?: string }>();
    for (const folder of pipelineFolders(cwd)) {
        let names: string[] = [];
        try { names = fs.readdirSync(folder).filter(name => /\.jsonc?$/.test(name)).sort(); } catch { continue; }
        for (const name of names) {
            const key = name.replace(/\.jsonc?$/, '');
            if (found.has(key)) { continue; }
            const file = path.join(folder, name);
            try { const pipeline = readPipeline(file); found.set(key, { name: key, description: pipeline.description, file }); }
            catch (error) { found.set(key, { name: key, file, error: (error as Error).message }); }
        }
    }
    return [...found.values()];
}

/** A pipeline by name (from its folders) or by its file. */
export function loadPipeline(named: string, cwd: string): Pipeline {
    const direct = path.resolve(cwd, named);
    if (/\.jsonc?$/.test(named) && fs.existsSync(direct)) { return readPipeline(direct); }
    const found = listPipelines(cwd).find(item => item.name === named);
    if (!found) {
        const all = listPipelines(cwd).map(item => item.name);
        throw new Error(`no pipeline "${named}"${all.length ? `: there are ${all.join(', ')}` : `: put one in ${path.join('.codico', 'pipelines', `${named}.json`)}`}.`);
    }
    if (found.error) { throw new Error(`${found.file}: ${found.error}`); }
    return readPipeline(found.file);
}

/** A pipeline file read and checked: what is wrong in it is said, with where. */
export function readPipeline(file: string): Pipeline {
    let raw: unknown;
    try { raw = parseJsonc(fs.readFileSync(file, 'utf8')); } catch (error) { throw new Error(`it is not valid JSON: ${(error as Error).message}`); }
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) { throw new Error('a pipeline is an object, with its steps.'); }
    const value = raw as Record<string, unknown>;
    const text = (item: unknown): string | undefined => typeof item === 'string' && item.trim() ? item.trim() : undefined;
    const name = text(value.name) ?? path.basename(file).replace(/\.jsonc?$/, '');
    const inputs: Record<string, PipelineInput> = {};
    if (value.inputs !== undefined) {
        if (!value.inputs || typeof value.inputs !== 'object' || Array.isArray(value.inputs)) { throw new Error('"inputs" is an object: each input by its name.'); }
        for (const [key, spec] of Object.entries(value.inputs as Record<string, unknown>)) {
            if (!/^[A-Za-z_][\w-]*$/.test(key)) { throw new Error(`input "${key}": a name is letters, digits, _ and -.`); }
            const given = typeof spec === 'string' ? { description: spec } : spec && typeof spec === 'object' ? spec as Record<string, unknown> : {};
            inputs[key] = { ...(text(given.description) ? { description: text(given.description) } : {}), ...(typeof given.default === 'string' ? { default: given.default } : {}),
                ...(given.required === true || (given.required === undefined && typeof given.default !== 'string') ? { required: true } : {}) };
        }
    }
    if (!Array.isArray(value.steps) || !value.steps.length) { throw new Error('"steps" lists what is done, at least one.'); }
    if (value.steps.length > MAX_STEPS) { throw new Error(`${MAX_STEPS} steps at most.`); }
    const steps: PipelineStep[] = [];
    for (const [index, item] of value.steps.entries()) {
        if (!item || typeof item !== 'object') { throw new Error(`step ${index + 1} is not an object.`); }
        const step = item as Record<string, unknown>;
        const id = cleanWorkerName(text(step.id));
        const where = `step ${id ?? index + 1}`;
        if (!id || !NAME.test(id)) { throw new Error(`step ${index + 1}: "id" names it (letters, digits and -).`); }
        if (steps.some(other => other.id === id)) { throw new Error(`two steps are named "${id}".`); }
        const role = text(step.role)?.toLowerCase() ?? 'developer';
        if (!isAgentRole(role)) { throw new Error(`${where}: "role" is one of ${Object.keys(AGENT_ROLES).join(', ')}.`); }
        const task = text(step.task);
        if (!task) { throw new Error(`${where}: "task" says what its agent does.`); }
        const list = (key: string): string[] => {
            const given = step[key];
            const ids = typeof given === 'string' ? given.split(/[\s,]+/).filter(Boolean) : Array.isArray(given) ? given.filter((other): other is string => typeof other === 'string') : [];
            for (const other of ids) { if (!steps.some(earlier => earlier.id === other)) { throw new Error(`${where}: "${key}" names "${other}", which is not a step before it.`); } }
            return ids;
        };
        const after = list('after');
        const from = text(step.from);
        if (from && !steps.some(earlier => earlier.id === from)) { throw new Error(`${where}: "from" names "${from}", which is not a step before it.`); }
        for (const [, name] of task.matchAll(/\$\{([^}]*)\}/g)) {
            if (!(name.trim() in inputs)) { throw new Error(`${where}: \${${name}} is not one of the inputs${Object.keys(inputs).length ? ` (${Object.keys(inputs).join(', ')})` : ''}.`); }
        }
        steps.push({ id, role, task, after, ...(text(step.title) ? { title: text(step.title) } : {}), ...(from ? { from } : {}), ...(text(step.repo) ? { repo: text(step.repo) } : {}) });
    }
    const merge = value.merge === undefined ? steps.filter(step => AGENT_ROLES[step.role].writes).map(step => step.id)
        : value.merge === 'none' ? [] : Array.isArray(value.merge) ? value.merge.filter((id): id is string => typeof id === 'string') : undefined;
    if (!merge) { throw new Error('"merge" lists the steps whose work is brought in, or is "none".'); }
    for (const id of merge) { if (!steps.some(step => step.id === id)) { throw new Error(`"merge" names "${id}", which is not a step.`); } }
    const check = text(value.check);
    return { name, inputs, steps, merge, file, ...(text(value.description) ? { description: text(value.description) } : {}), ...(check ? { check } : {}) };
}

/** The inputs a run has: those given (key=value), else their default. One missing or unknown is said. */
export function pipelineInputs(pipeline: Pipeline, given: Record<string, string>): Record<string, string> {
    for (const key of Object.keys(given)) { if (!(key in pipeline.inputs)) { throw new Error(`"${key}" is not an input of ${pipeline.name}${Object.keys(pipeline.inputs).length ? `: its inputs are ${Object.keys(pipeline.inputs).join(', ')}` : ', which has none'}.`); } }
    const values: Record<string, string> = {};
    for (const [key, input] of Object.entries(pipeline.inputs)) {
        const value = given[key] ?? input.default;
        if (value === undefined) { throw new Error(`${pipeline.name} needs ${key}${input.description ? ` (${input.description})` : ''}: give it with --input ${key}=…`); }
        values[key] = value;
    }
    return values;
}

/** "key=value" pairs, as typed: the value runs to the end of the pair, = in it included. */
export function parseInputPairs(pairs: string[]): Record<string, string> {
    const values: Record<string, string> = {};
    for (const pair of pairs) {
        const at = pair.indexOf('=');
        if (at <= 0) { throw new Error(`an input is key=value: "${pair}" is not.`); }
        values[pair.slice(0, at).trim()] = pair.slice(at + 1);
    }
    return values;
}

const fill = (text: string, inputs: Record<string, string>): string => text.replace(/\$\{([^}]*)\}/g, (_match, name: string) => inputs[name.trim()] ?? '');

export interface PipelineStepResult { id: string; role: AgentRole; task?: string; status: string; agent?: string; report?: string }
export interface PipelineResult {
    ok: boolean;
    steps: PipelineStepResult[];
    /** The steps whose work came in, and those whose did not (and why). */
    merged: string[];
    notMerged: { id: string; reason: string }[];
    check?: { command: string; exitCode: number | null; output: string; declined?: boolean };
    /** Why it stopped before the end. */
    error?: string;
}

export interface PipelineHost {
    /** Runs the check command in the project, asked like any command. */
    check?(command: string, signal: AbortSignal): Promise<{ exitCode: number | null; output: string; declined?: boolean }>;
    /** One line of what happens: a step's work brought in, the check. */
    say?(text: string): void;
}

/**
 * Runs a pipeline with a team: each step a task of its board that runs by itself (its agent named after the step),
 * until none is left to run; then the work of the steps named is brought in (asked, as any), and the check runs.
 */
export async function runPipeline(pipeline: Pipeline, inputs: Record<string, string>, team: Team, host: PipelineHost, signal: AbortSignal): Promise<PipelineResult> {
    const taskOf = new Map<string, string>();
    const result: PipelineResult = { ok: false, steps: [], merged: [], notMerged: [] };
    const lead = (args: Record<string, unknown>): Promise<string> => team.run({ type: 'team', action: 'task', ...args } as never, signal);
    for (const step of pipeline.steps) {
        const added = await lead({ title: step.title ?? step.id, text: fill(step.task, inputs), roleName: step.role, worker: step.id,
            after: step.after.map(id => taskOf.get(id)!), ...(step.from ? { from: taskOf.get(step.from) } : {}), ...(step.repo ? { repo: step.repo } : {}) });
        const id = /^\[team task\] Added (t\d+) /.exec(added)?.[1];
        if (!id) { result.error = `step ${step.id}: ${added.replace(/^\[team task\] (ERROR: )?/, '')}`; return finish(); }
        taskOf.set(step.id, id);
    }
    await team.idle(signal);
    if (signal.aborted) { result.error = 'stopped'; return finish(); }
    // The work of each step named, that was done and changed something, comes in: in the pipeline's order
    for (const id of pipeline.merge) {
        const task = team.board.find(taskOf.get(id));
        if (task?.status !== 'done') { result.notMerged.push({ id, reason: `the step is ${task?.status ?? 'missing'}` }); continue; }
        const merged = await team.run({ type: 'team', action: 'merge', worker: agentOf(team, taskOf.get(id)!) ?? id }, signal);
        if (/^\[team merge\] Brought in /.test(merged)) { result.merged.push(id); host.say?.(`brought in ${id}'s work`); }
        else if (/has not changed any file|only reads/.test(merged)) { /* nothing to bring in */ }
        else { result.notMerged.push({ id, reason: merged.replace(/^\[team merge\] (ERROR: )?/, '').split('\n')[0] }); }
    }
    if (pipeline.check && host.check && !signal.aborted) {
        host.say?.(`checking: ${pipeline.check}`);
        const ran = await host.check(pipeline.check, signal);
        result.check = { command: pipeline.check, exitCode: ran.exitCode, output: ran.output.slice(-4000), ...(ran.declined ? { declined: true } : {}) };
    }
    return finish();

    function finish(): PipelineResult {
        result.steps = pipeline.steps.map(step => {
            const task = team.board.find(taskOf.get(step.id));
            const agent = task ? agentOf(team, task.id) : undefined;
            return { id: step.id, role: step.role, ...(task ? { task: task.id } : {}), status: task?.status ?? 'not added', ...(agent ? { agent } : {}),
                ...(task?.notes.length ? { report: task.notes[task.notes.length - 1].text } : {}) };
        });
        result.ok = !result.error && result.steps.every(step => step.status === 'done') && !result.notMerged.length
            && (!result.check || result.check.exitCode === 0);
        return result;
    }
}

/** The agent that worked on a task of the board last. */
function agentOf(team: Team, task: string): string | undefined {
    return [...team.agents].reverse().find(agent => agent.boardTask === task && !agent.helper)?.name;
}

/** A pipeline as `codico pipeline show` prints it: its inputs, its steps in order, what comes in, the check. */
export function describePipeline(pipeline: Pipeline): string[] {
    const lines = [`${pipeline.name}${pipeline.description ? ` · ${pipeline.description}` : ''}`, `  ${pipeline.file}`];
    const inputs = Object.entries(pipeline.inputs);
    if (inputs.length) {
        lines.push('Inputs:');
        for (const [key, input] of inputs) { lines.push(`  ${key}${input.default !== undefined ? ` (default: ${input.default})` : input.required ? ' (needed)' : ''}${input.description ? ` · ${input.description}` : ''}`); }
    }
    lines.push('Steps:');
    for (const step of pipeline.steps) {
        const waits = [...step.after, ...(step.from && !step.after.includes(step.from) ? [step.from] : [])];
        lines.push(`  ${step.id} (${step.role})${waits.length ? ` after ${waits.join(', ')}` : ''}${step.from ? `, from ${step.from}'s work` : ''}${step.repo ? ` in ${step.repo}` : ''}: ${step.task.replace(/\s+/g, ' ').slice(0, 120)}`);
    }
    lines.push(`Brought in: ${pipeline.merge.length ? pipeline.merge.join(', ') : 'nothing'}`);
    if (pipeline.check) { lines.push(`Check: ${pipeline.check}`); }
    return lines;
}

/** How a run ended, a line for each step, what came in and the check: for the terminal. */
export function pipelineSummary(pipeline: Pipeline, result: PipelineResult, paint: { green(s: string): string; red(s: string): string; yellow(s: string): string; gray(s: string): string; bold(s: string): string }): string[] {
    const mark: Record<string, string> = { done: paint.green('✓'), failed: paint.red('✗'), blocked: paint.yellow('■') };
    const lines = [`${paint.bold(`Pipeline ${pipeline.name}`)} ${result.ok ? paint.green('done') : paint.red('did not finish')}${result.error ? paint.red(` · ${result.error}`) : ''}`];
    for (const step of result.steps) {
        const report = step.report ? paint.gray(` · ${step.report.replace(/\s+/g, ' ').slice(0, 100)}`) : '';
        lines.push(`  ${mark[step.status] ?? paint.gray('○')} ${step.id} ${paint.gray(`(${step.role}) · ${step.status === 'todo' ? 'not run' : step.status}`)}${report}`);
    }
    if (result.merged.length) { lines.push(`  ${paint.green('✓')} brought in: ${result.merged.join(', ')}`); }
    for (const left of result.notMerged) { lines.push(`  ${paint.yellow('■')} ${left.id}'s work is not in: ${left.reason}`); }
    if (result.check) {
        const ok = result.check.exitCode === 0;
        lines.push(`  ${ok ? paint.green('✓') : paint.red('✗')} check: ${result.check.command} ${paint.gray(result.check.declined ? '· not run: declined' : `· exit ${result.check.exitCode ?? '?'}`)}`);
    }
    return lines;
}

export const PIPELINE_HELP = `Usage: codico pipeline list | show <name> | run <name> [--input key=value]… [options]

A pipeline is work of several steps, run again without a lead model: each step an agent with a role and a task, run
in the order they wait for each other, as many at once as maxAgents allows. It is a JSON file (comments allowed) in
the project's .codico/pipelines/<name>.json, or in ~/.codico/pipelines for every project:

  {
    "description": "Build a feature, test it, document it",
    "inputs": { "feature": "What to build", "area": { "default": "src" } },
    "steps": [
      { "id": "build", "role": "developer", "task": "Build \${feature} in \${area}." },
      { "id": "test", "role": "tester", "from": "build", "task": "Test \${feature}." },
      { "id": "docs", "role": "writer", "after": ["build"], "task": "Document \${feature}." },
      { "id": "review", "role": "reviewer", "after": ["test", "docs"], "task": "Review \${feature}." }
    ],
    "merge": ["build", "test", "docs"],
    "check": "npm test"
  }

Roles: developer, tester, writer, explorer (reads), reviewer (reads). Each step's agent is told what the steps it waits
for found; with "from" it starts from that step's work, in a copy of its own. At the end the work of the steps in
"merge" (by default each step that writes) is brought in, asked like any change, and "check" runs, asked like any
command: --auto, or --allow-edits and --allow-commands with --yes, run it all without asking (a command the risk rules
call high, such as node -e, still asks; npm test does not). Options are those of codico agent (--model, --timeout…).

Exit code 0: every step done, its work in, and the check passed; 1 otherwise; 64 for a pipeline that is not right.
--json ends with a pipeline_result line. In the chat: /pipeline <name> key=value…
`;
