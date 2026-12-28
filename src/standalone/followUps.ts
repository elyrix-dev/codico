/**
 * Follow-up suggestions, as the extension's: three short requests the person might make next, written by the model
 * from the end of the conversation. In the chat: /next, and after each answer when followUps is on.
 */
import type { ChatMessage } from '../openRouterClient';
import { parseFollowUps } from '../followUps';
import { messageText } from '../historyCompaction';

export const FOLLOW_UP_SYSTEM = 'You suggest what a developer might ask a coding agent to do next. Answer with a JSON array of strings only.';

/** The request for suggestions, from the last turns of the conversation (tool results left out); undefined before any answer. */
export function followUpPrompt(history: ChatMessage[]): string | undefined {
    const recent = history
        .filter(message => message.role === 'user' || message.role === 'assistant')
        .map(message => ({ role: message.role, text: messageText(message).trim() }))
        .filter(message => message.text && !message.text.startsWith('[Tool Results]'))
        .slice(-6);
    if (!recent.some(message => message.role === 'assistant')) { return undefined; }
    const conversation = recent.map(message => `${message.role}: ${message.text.slice(0, 600)}`).join('\n');
    return 'Given this conversation, suggest exactly 3 short, distinct follow-up requests the user might make next, written as the user would '
        + 'type them, at most 12 words each. Output ONLY a JSON array of 3 strings. No explanation, no markdown fences.\n\nConversation:\n' + conversation;
}

/** The model's suggestions: at most three, one line each (a JSON array found in a longer answer counts too). */
export function followUpsFrom(raw: string): string[] {
    let found = parseFollowUps(raw);
    if (!found.length) {
        const array = /\[[\s\S]*\]/.exec(raw)?.[0];
        if (array) { found = parseFollowUps(array); }
    }
    return found.map(item => item.replace(/\s+/g, ' ').trim()).filter(item => item && item.length <= 200).slice(0, 3);
}
