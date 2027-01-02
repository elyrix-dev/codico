/** Classify evidence locally. Logs, arbitrary commands and generated prose never become durable advice. */
import type { CheckKind } from '../patchPassport';

const strategies = {
    dependency: 'Check the declared dependencies, installed versions and working directory before retrying.',
    types: 'Compare the failing signature with its callers. Narrow the type mismatch before editing.',
    assertion: 'Isolate the failing case and compare the expected and actual behavior. Preserve the assertion.',
    environment: 'Inspect the test environment and resource availability. Avoid changing the application to mask an environment failure.',
    test: 'Isolate the smallest failing test and compare the new behavior with its contract.',
    lint: 'Locate the first reported rule and inspect the nearby code before editing.',
    build: 'Start with the first build error and verify the build inputs and configuration.',
    typecheck: 'Inspect the first type diagnostic and follow the incompatible value back to its source.'
};
type Cause = keyof typeof strategies;
export interface Incident { command: string; cause: Cause; attempts: number }
export interface Lesson { file: string; cause: Cause; failures: number; recoveries: number }

function classify(kind: CheckKind, output: string): Cause {
    const sample = output.slice(0, 8000);
    if (/module_not_found|cannot find (?:module|package)|no module named|command not found|missing script/i.test(sample)) { return 'dependency'; }
    if (/eaddrinuse|eacces|enospc|permission denied|address already in use/i.test(sample)) { return 'environment'; }
    if (/error TS\d+|incompatible types|type mismatch/i.test(sample)) { return 'types'; }
    if (/assertionerror|assertion failed|expected .*received/i.test(sample)) { return 'assertion'; }
    return kind;
}

export class Reflection {
    private readonly incidents = new Map<string, Incident>();
    private latest?: Incident;

    observe(command: string, kind: CheckKind, output: string, passed: boolean): void {
        if (passed) {
            if (this.latest?.command === command) { this.latest = undefined; }
            return;
        }
        const cause = classify(kind, output);
        const key = command + '\n' + cause;
        this.latest = { command, cause, attempts: (this.incidents.get(key)?.attempts ?? 0) + 1 };
        this.incidents.set(key, this.latest);
    }

    get incidentsSeen(): Incident[] { return [...this.incidents.values()]; }

    get guidance(): string {
        const one = this.latest;
        if (!one) { return ''; }
        const retry = one.attempts >= 2 ? 'Repeated failure. Change the diagnostic approach before retrying. If blocked, report the blocker.'
            : 'A check failed. Verify the likely cause before retrying.';
        return '[Check reflection] ' + retry + ' ' + strategies[one.cause];
    }
}

export function validLesson(item: Lesson): boolean {
    const count = (n: number) => Number.isSafeInteger(n) && n >= 0;
    return typeof item.cause === 'string' && Object.prototype.hasOwnProperty.call(strategies, item.cause)
        && count(item.failures) && count(item.recoveries) && item.recoveries <= item.failures;
}

export function lessonHint(item: Lesson): string {
    return 'Earlier ' + item.cause + ' failures: ' + item.failures + ', verified recoveries: ' + item.recoveries +
        '. Check whether this still applies. ' + strategies[item.cause];
}
