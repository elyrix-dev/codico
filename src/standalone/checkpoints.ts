/**
 * Checkpoints for the CLI: before each request that may change files, the folder is recorded in a git
 * repository of Codico's own under ~/.codico/checkpoints (the project's .git is never read or written).
 * /undo puts the files back as they were before the last request (again: the one before), /redo takes
 * the undo back, /rewind goes back to before any request. Snapshots older than a week are dropped.
 * A folder that is no project has none: the home folder, and one with more to copy than a snapshot takes at once.
 */
import * as os from 'node:os';
import * as path from 'node:path';
import {
    ChangedFile, FileStat, Snapshot, SnapshotLimits, SNAPSHOT_LIMITS, changesBetween, diffBetween, dropEmptyStore, fileInSnapshot, keepSnapshot,
    pruneSnapshots, recordSnapshot, restoreSnapshot, shadowDir, statsBetween,
} from '../checkpointGit';
import { isHomeFolder, sameFolder } from './folders';

export interface Checkpoint { id: string; label: string; at: number }

export type UndoResult = { restored: ChangedFile[]; label: string } | { error: string };

/** What changed since a checkpoint: the files, and the lines added and removed in all of them. */
export interface ChangeStats { files: FileStat[]; added: number; removed: number }

/** Why a folder has no checkpoints, and what gives it some: said once in the chat, and to an agent that needs a copy. */
export interface CheckpointsOff { reason: string; hint: string }

const MAX_CHECKPOINTS = 50;
const TO_A_PROJECT = '/cd <folder> moves Codico to a project, where they work.';
const LEAVE_OUT = 'List what is not the project\'s in a .gitignore, and they work the next time Codico starts here.';

const size = (bytes: number) => bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1).replace(/\.0$/, '')} GB` : `${Math.ceil(bytes / 1024 ** 2)} MB`;

/** Why a folder that could not be recorded has no checkpoints; undefined when it may work next time (git failed). */
export function checkpointsOff(failure: Snapshot, limits: SnapshotLimits = SNAPSHOT_LIMITS): CheckpointsOff | undefined {
    if ('id' in failure || failure.failed === 'git') { return undefined; }
    if (failure.failed === 'slow') { return { reason: 'copying this folder took git more than 2 minutes', hint: LEAVE_OUT }; }
    const where = failure.most.length ? ` (the most in ${failure.most.join(', ')})` : '';
    const reason = failure.bytes !== undefined
        ? `this folder has ${size(failure.bytes)} of files to copy, more than the ${size(limits.bytes)} a checkpoint takes${where}`
        : `this folder has ${failure.files === undefined ? 'more files to copy' : `${failure.files.toLocaleString('en-US')} files to copy, more`} than the ${limits.files.toLocaleString('en-US')} a checkpoint takes${where}`;
    return { reason, hint: LEAVE_OUT };
}

export class Checkpoints {
    private readonly stack: Checkpoint[] = [];
    /** The state an undo left, so /redo can return to it. */
    private undone: Checkpoint | undefined;
    /** Why this folder has no checkpoints, once that is known: recording it is not tried again. */
    private stopped: CheckpointsOff | undefined;

    constructor(readonly cwd: string, private readonly root = path.join(path.dirname(process.env.CODICO_CONFIG || path.join(os.homedir(), '.codico', 'config.json')), 'checkpoints'),
        private readonly limits: SnapshotLimits = SNAPSHOT_LIMITS) {
        // Every program's settings and caches, and Codico's own files: tens of gigabytes, and files that other programs hold open
        if (isHomeFolder(cwd)) {
            this.stopped = { reason: sameFolder(cwd, os.homedir()) ? 'this is your home folder, not a project' : 'this folder holds your home folder', hint: TO_A_PROJECT };
        }
    }

    /** Why this folder has no checkpoints (undefined: it has, or may have). */
    get off(): CheckpointsOff | undefined { return this.stopped; }

    /** The work on the repository in progress. */
    private busy: Promise<unknown> = Promise.resolve();

    /**
     * Everything that records or restores the folder uses one git index, which takes one user at a time (a
     * second one fails on its lock), and cleaning up must not run while something is being recorded.
     */
    private inTurn<T>(work: () => Promise<T>): Promise<T> {
        const result = this.busy.then(work);
        this.busy = result.catch(() => undefined);
        return result;
    }

    /** The git repository the checkpoints of this folder are in. */
    get store(): string { return shadowDir(this.root, this.cwd); }
    get list(): readonly Checkpoint[] { return this.stack; }
    get canRedo(): boolean { return !!this.undone; }

    /**
     * Drop snapshots older than a week (best effort, at startup). In a folder that has no checkpoints, a store left with
     * none goes too: all it holds is what copies that never finished left (an older Codico tried at every request).
     */
    async prune(days = 7): Promise<void> {
        try {
            await this.inTurn(async () => {
                await pruneSnapshots(this.root, this.cwd, days);
                if (this.stopped) { await dropEmptyStore(this.root, this.cwd); }
            });
        } catch { /* cleanup only */ }
    }

    /**
     * The folder recorded, unless it has no checkpoints: then not even tried. A folder found to be too big to copy, or
     * too slow, is not tried again.
     */
    private async take(label: string, named = true): Promise<string | undefined> {
        if (this.stopped) { return undefined; }
        const taken = await recordSnapshot(this.root, this.cwd, label, named, this.limits);
        if ('id' in taken) { return taken.id; }
        this.stopped = checkpointsOff(taken, this.limits);
        return undefined;
    }

    /**
     * The checkpoints of a conversation that is continued, oldest first: /undo can go back to them again.
     * Not when this session has its own already: they are newer.
     */
    adopt(checkpoints: Checkpoint[]): void {
        if (this.stack.length) { return; }
        for (const checkpoint of checkpoints) {
            if (this.stack[this.stack.length - 1]?.id !== checkpoint.id) { this.stack.push(checkpoint); }
        }
        this.stack.splice(0, Math.max(0, this.stack.length - MAX_CHECKPOINTS));
    }

    /**
     * Record the folder before a request. Returns the id of the checkpoint that holds the folder as it is
     * now (a new one, or the last one when nothing changed since), or undefined when git is missing or failed,
     * or the folder has no checkpoints (off says why).
     */
    snapshot(label: string): Promise<string | undefined> { return this.inTurn(() => this.record(label)); }

    private async record(label: string): Promise<string | undefined> {
        const id = await this.take(label);
        if (!id) { return undefined; }
        // Only a change since the last checkpoint is worth a new one.
        const last = this.stack[this.stack.length - 1];
        if (last && (last.id === id || !(await changesBetween(this.root, this.cwd, last.id, id)).length)) { return last.id; }
        this.stack.push({ id, label, at: Date.now() });
        if (this.stack.length > MAX_CHECKPOINTS) { this.stack.shift(); }
        return id;
    }

    /** The folder as it is now, recorded without a name (to compare with, not to go back to). */
    now(): Promise<string | undefined> { return this.inTurn(() => this.take('now', false)); }

    /** The files that differ now from a checkpoint (default: the latest). */
    async changesSince(index = this.stack.length - 1): Promise<ChangedFile[] | undefined> {
        const target = this.stack[index];
        return target ? this.changesSinceId(target.id) : undefined;
    }

    /**
     * What /undo goes back to: the latest checkpoint the files differ from now, and how they differ. A
     * request that changed nothing (a question) is passed over; none that differs gives the latest with no
     * changes. Undefined: there is none, it is gone, or git is missing.
     */
    async latestDifference(): Promise<{ index: number; changes: ChangedFile[] } | undefined> {
        const last = this.stack.length - 1;
        try {
            const current = last >= 0 ? await this.now() : undefined;
            if (!current) { return undefined; }
            for (let index = last; index >= 0; index--) {
                const changes = await changesBetween(this.root, this.cwd, this.stack[index].id, current);
                if (changes.length) { return { index, changes }; }
            }
            return { index: last, changes: [] };
        } catch { return undefined; }
    }

    /** The files that differ now from the checkpoint with this id (undefined: it is gone, or git is missing). */
    async changesSinceId(id: string): Promise<ChangedFile[] | undefined> {
        try {
            const current = await this.now();
            return current ? await changesBetween(this.root, this.cwd, id, current) : undefined;
        } catch { return undefined; }
    }

    /**
     * Lines added and removed since the checkpoint with this id, per file and in all. `current`: a state
     * from now() to compare with (several comparisons, one recording).
     */
    async statsSince(id: string, paths: string[] = [], now?: string): Promise<ChangeStats | undefined> {
        try {
            const current = now ?? await this.now();
            if (!current) { return undefined; }
            const files = await statsBetween(this.root, this.cwd, id, current, paths);
            return { files, added: files.reduce((n, f) => n + f.added, 0), removed: files.reduce((n, f) => n + f.removed, 0) };
        } catch { return undefined; }
    }

    /** The unified diff from the checkpoint with this id to the folder as it is now (or to `now`, from now()). */
    async diffSince(id: string, paths: string[] = [], now?: string): Promise<string | undefined> {
        try {
            const current = now ?? await this.now();
            return current ? await diffBetween(this.root, this.cwd, id, current, paths) : undefined;
        } catch { return undefined; }
    }

    /** A file as it was at the checkpoint with this id (undefined: it did not exist then). */
    fileAt(id: string, file: string): Promise<Buffer | undefined> { return fileInSnapshot(this.root, this.cwd, id, file); }

    /** Put the files back as they were at a checkpoint (default: before the last request) and drop it and later ones. */
    async undo(index = this.stack.length - 1): Promise<UndoResult> {
        const target = this.stack[index];
        if (!target) { return { error: 'There is no checkpoint to go back to yet.' }; }
        return this.restore(target.id, target.label);
    }

    /**
     * Put the files back as they were at the checkpoint with this id; it and the checkpoints after it are
     * dropped from the /undo list. /redo returns to the state before.
     */
    restore(id: string, label: string): Promise<UndoResult> { return this.inTurn(() => this.putBack(id, label)); }

    private async putBack(id: string, label: string): Promise<UndoResult> {
        const current = await this.take(`before undo of: ${label}`);
        if (!current) { return { error: this.unrecorded() }; }
        const changes = await changesBetween(this.root, this.cwd, id, current);
        if (changes.length) {
            const restored = await restoreSnapshot(this.root, this.cwd, current, id, changes);
            if (restored.error) { return { error: restored.error }; }
            await keepSnapshot(this.root, this.cwd, 'cli-redo', current).catch(() => undefined);
            this.undone = { id: current, label, at: Date.now() };
        }
        const index = this.stack.findIndex(c => c.id === id);
        if (index >= 0) { this.stack.splice(index); }
        return { restored: changes, label };
    }

    /** Why the folder as it is now could not be recorded. */
    private unrecorded(): string {
        return this.stopped ? `No checkpoints here: ${this.stopped.reason}.` : 'Could not record the current state (is git installed?).';
    }

    /** Take the last undo back. */
    redo(): Promise<UndoResult> { return this.inTurn(() => this.takeBack()); }

    private async takeBack(): Promise<UndoResult> {
        const back = this.undone;
        if (!back) { return { error: 'There is nothing to redo.' }; }
        const current = await this.take('before redo');
        if (!current) { return { error: this.unrecorded() }; }
        const changes = await changesBetween(this.root, this.cwd, current, back.id);
        if (changes.length) {
            const restored = await restoreSnapshot(this.root, this.cwd, current, back.id, changes);
            if (restored.error) { return { error: restored.error }; }
        }
        this.undone = undefined;
        this.stack.push({ id: current, label: back.label, at: Date.now() });
        return { restored: changes, label: back.label };
    }
}
