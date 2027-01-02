/** The notes Codico keeps: of a project, in its folder, and about the person, in ~/.codico, for every project. Each is approved. */
import * as fs from 'node:fs';
import * as path from 'node:path';
import { randomUUID } from 'node:crypto';
import { changeMemory, parseMemory, PERSONAL_MEMORY_FILE, withoutNote, type MemoryTopic } from '../projectMemory';
import type { CliApproval } from './nodeWorkspace';
import { codicoHome } from './projectContext';

interface NoteRequest { note?: string; topic?: string; replaces?: string; everywhere?: boolean }
const shownName = (personal: boolean): string => personal ? PERSONAL_MEMORY_FILE : '.codico/memory.md';

/** The folder and the file of the notes, after checking that neither leads elsewhere. */
function memoryPlace(workspace: string, personal: boolean): { folder: string; target: string } {
    const folder = personal ? codicoHome() : path.join(workspace, '.codico');
    const target = path.join(folder, 'memory.md');
    if (fs.existsSync(folder) && !fs.lstatSync(folder).isDirectory()) { throw new Error(`${personal ? folder : '.codico'} must be a directory`); }
    if (fs.existsSync(target) && !fs.lstatSync(target).isFile()) { throw new Error('the memory must be a regular file'); }
    return { folder, target };
}

const textOf = (file: string): string => fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';

function write(folder: string, target: string, content: string): void {
    fs.mkdirSync(folder, { recursive: true, mode: 0o700 });
    const tmp = path.join(folder, '.codico-memory-' + randomUUID());
    try {
        fs.writeFileSync(tmp, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
        fs.renameSync(tmp, target);
    } finally { try { fs.rmSync(tmp, { force: true }); } catch { /* no temp */ } }
}

export async function rememberInWorkspace(workspace: string, request: NoteRequest, approve: CliApproval): Promise<string> {
    return (await saveNote(workspace, request, approve)).message;
}

export async function saveNote(workspace: string, request: NoteRequest, approve: CliApproval): Promise<{ saved: boolean; message: string }> {
    const refused = (message: string) => ({ saved: false, message });
    const personal = request.everywhere === true;
    let place: { folder: string; target: string };
    try { place = memoryPlace(workspace, personal); } catch (error) { return refused('Denied: ' + (error as Error).message); }
    try {
        const original = textOf(place.target);
        if (original.length > 100_000) { return refused('Denied: the memory is too large'); }
        const next = changeMemory(original, request, personal);
        if (!next.ok) { return refused(next.error); }
        // What is kept for every project is read in all of them: the person is asked each time, in Auto mode too, and sees the note itself
        const change = personal ? [request.replaces ? `Instead of the note with: ${request.replaces}` : '', request.note ? `Note: ${request.note}` : '(that note is removed)'].filter(Boolean).join('\n') : next.content.slice(0, 400);
        if (!await approve('write', `Update ${shownName(personal)}${personal ? ', which every project reads' : ''}: ${next.said}\n${change}`, personal)) { return refused('Denied: memory update not approved'); }
        if (textOf(place.target) !== original) { return refused('Edit rejected: memory changed while awaiting approval'); }
        write(place.folder, place.target, next.content);
        return { saved: true, message: next.said + (personal ? ' It is for every project.' : '') };
    } catch (error) { return refused('Memory error: ' + String(error)); }
}

/** A note as /memory lists it. */
export interface KeptNote { personal: boolean; topic: string; note: string }

/** The notes that are kept: about the person first, then those of this project. */
export function keptNotes(workspace: string): KeptNote[] {
    const of = (personal: boolean): KeptNote[] => {
        let topics: MemoryTopic[] = [];
        try { topics = parseMemory(textOf(memoryPlace(workspace, personal).target)); } catch { /* none to show */ }
        return topics.flatMap(topic => topic.notes.map(note => ({ personal, topic: topic.name, note })));
    };
    const project = path.resolve(workspace, '.codico') === path.resolve(codicoHome()) ? [] : of(false);
    return [...of(true), ...project];
}

/** Takes a note out, as the person asked in /memory; what went wrong, if anything. */
export function forgetNote(workspace: string, note: KeptNote): string | undefined {
    try {
        const { folder, target } = memoryPlace(workspace, note.personal);
        const left = withoutNote(textOf(target), note.note, note.personal);
        if (left === undefined) { return 'the note is no longer there'; }
        write(folder, target, left);
        return undefined;
    } catch (error) { return (error as Error).message; }
}
