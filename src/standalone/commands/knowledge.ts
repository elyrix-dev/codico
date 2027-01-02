import { manageLearning } from '../learning';
import { keptNotes, saveNote } from '../memory';
import { sanitize } from '../tui/ansi';
import type { CommandContext } from './context';

type Ask = (question: string) => Promise<string | undefined>;

export async function knowledgeCommand(mode: 'learn' | 'memory', args: string[], ctx: CommandContext, ask: Ask): Promise<number> {
    const [action = 'list', ...rest] = args;
    const confirm = async (text: string) => {
        if (!ctx.interactive || ctx.json) { throw new Error('Review this change in an interactive terminal without --json'); }
        return (await ask(sanitize(text) + '\nConfirm [y/N] '))?.toLowerCase() === 'y';
    };
    if (mode === 'learn') {
        if (action === 'approve' || action === 'rollback') {
            if (rest.length !== 2) { throw new Error('Choose a skill name and version number'); }
            const preview = manageLearning(ctx.cwd, ['show', ...rest], false);
            if (!await confirm(preview + '\nActivate this version for future requests in this folder?')) { return 1; }
            ctx.out.write(manageLearning(ctx.cwd, args, false, preview) + '\n');
        } else {
            ctx.out.write(manageLearning(ctx.cwd, args, ctx.json) + '\n');
        }
        return 0;
    }
    const query = rest.join(' ').trim();
    if (action === 'list' || action === 'search') {
        const notes = keptNotes(ctx.cwd).filter(n => n.personal && (n.topic + ' ' + n.note).toLowerCase().includes(query.toLowerCase()));
        ctx.out.write((ctx.json ? JSON.stringify(notes) : notes.map(n => sanitize(n.topic + ' · ' + n.note)).join('\n') || 'No matching personal notes.') + '\n');
        return 0;
    }
    if (!query || !['add', 'forget', 'replace'].includes(action) || (action === 'replace' && rest.length !== 2)) {
        throw new Error('codico memory list|search <words>|add <note>|forget <unique words>|replace "<unique words>" "<new note>"');
    }
    if (action === 'replace' && rest.some(value => !value.trim())) { throw new Error('Provide both the existing words and the new note'); }
    const request = action === 'replace' ? { replaces: rest[0], note: rest[1] } : action === 'add' ? { note: query } : { replaces: query };
    const result = await saveNote(ctx.cwd, { ...request, everywhere: true }, (_, description) => confirm(description));
    ctx.out.write(sanitize(result.message) + '\n');
    return result.saved ? 0 : 1;
}
