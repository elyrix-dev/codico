/**
 * What an MCP server asks the person in the middle of a tool call (a "form elicitation"): a message and a flat
 * form, such as Gmail's "Allow once / Don't allow" before an email goes to someone else. This module reads the
 * form and checks the answers; the CLI shows it. Only a person answers it: never the model, and never Auto mode.
 */

export interface FormField {
    name: string;
    title: string;
    description?: string;
    required: boolean;
    kind: 'choice' | 'choices' | 'yesno' | 'number' | 'text';
    options: Array<{ value: string; label: string }>;
    default?: unknown;
    schema: Record<string, unknown>;
}
export interface McpForm { message: string; fields: FormField[] }
export interface McpFormAnswer { action: 'accept' | 'decline' | 'cancel'; content?: Record<string, unknown> }
/** Shows a server's form to the person; `tool` is what was being called. */
export type AskForm = (server: string, tool: string, form: McpForm, signal?: AbortSignal) => Promise<McpFormAnswer>;

const record = (value: unknown): Record<string, unknown> | undefined =>
    value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const text = (value: unknown): string | undefined => typeof value === 'string' && value.trim() ? value : undefined;

/** The choices of an enum, in each way the specification writes them. */
function optionsOf(schema: Record<string, unknown>): Array<{ value: string; label: string }> {
    const titled = Array.isArray(schema.oneOf) ? schema.oneOf : Array.isArray(schema.anyOf) ? schema.anyOf : undefined;
    if (titled) {
        return titled.map(record).filter((one): one is Record<string, unknown> => typeof one?.const === 'string')
            .map(one => ({ value: one.const as string, label: text(one.title) ?? one.const as string }));
    }
    const names = Array.isArray(schema.enumNames) ? schema.enumNames : [];
    return Array.isArray(schema.enum)
        ? schema.enum.filter((value): value is string => typeof value === 'string').map((value, i) => ({ value, label: text(names[i]) ?? value })) : [];
}

/** The form of an `elicitation/create` request. Throws when it is not one Codico can show. */
export function parseForm(params: unknown): McpForm {
    const given = record(params);
    if (!given || (given.mode !== undefined && given.mode !== 'form')) { throw new Error('The MCP server asked for an answer Codico cannot show (only forms)'); }
    const schema = record(given.requestedSchema) ?? {};
    const required = Array.isArray(schema.required) ? schema.required : [];
    const fields = Object.entries(record(schema.properties) ?? {}).slice(0, 20).map(([name, value]): FormField => {
        const property = record(value) ?? {};
        const base = { name, title: text(property.title) ?? name, description: text(property.description), required: required.includes(name), default: property.default, schema: property };
        if (property.type === 'array') {
            const options = optionsOf(record(property.items) ?? {});
            if (options.length) { return { ...base, kind: 'choices', options }; }
        } else {
            const options = optionsOf(property);
            if (options.length) { return { ...base, kind: 'choice', options }; }
            if (property.type === 'boolean') { return { ...base, kind: 'yesno', options: [] }; }
            if (property.type === 'number' || property.type === 'integer') { return { ...base, kind: 'number', options: [] }; }
            if (property.type === 'string') { return { ...base, kind: 'text', options: [] }; }
        }
        throw new Error(`The MCP server asked for an answer Codico cannot show (field "${name.slice(0, 60)}")`);
    });
    return { message: text(given.message) ?? '', fields };
}

/** What the person typed, as the field wants it, or what is wrong with it. An empty answer leaves the field out. */
export function readField(field: FormField, typed: string): { value?: string | number; problem?: string } {
    const { schema } = field;
    const given = typed.trim();
    if (!given) { return field.required ? { problem: 'An answer is needed here.' } : {}; }
    const limit = (name: string): number | undefined => typeof schema[name] === 'number' ? schema[name] as number : undefined;
    if (field.kind === 'number') {
        const value = Number(given);
        if (!Number.isFinite(value)) { return { problem: 'This must be a number.' }; }
        if (schema.type === 'integer' && !Number.isInteger(value)) { return { problem: 'This must be a whole number.' }; }
        if (value < (limit('minimum') ?? -Infinity)) { return { problem: `At least ${limit('minimum')}.` }; }
        if (value > (limit('maximum') ?? Infinity)) { return { problem: `At most ${limit('maximum')}.` }; }
        return { value };
    }
    if (given.length < (limit('minLength') ?? 0)) { return { problem: `At least ${limit('minLength')} characters.` }; }
    if (given.length > (limit('maxLength') ?? Infinity)) { return { problem: `At most ${limit('maxLength')} characters.` }; }
    if (schema.format === 'email' && !/^\S+@\S+$/.test(given)) { return { problem: 'This must be an email address.' }; }
    return { value: given };
}

/**
 * A tool's input as the model reads it, in far fewer characters than its JSON Schema: `to?: string[], body?: string`.
 * References are followed, so nothing the model needs is lost in definitions written before the fields.
 */
export function inputSignature(schema: Record<string, unknown>, limit = 900): string {
    const definitions = { ...record(schema.$defs), ...record(schema.definitions) };
    const typeOf = (given: unknown, depth: number): string => {
        let value = record(given);
        for (let i = 0; i < 5 && typeof value?.$ref === 'string'; i++) { value = record(definitions[(value.$ref as string).split('/').pop()!]); }
        if (!value) { return 'any'; }
        if (Array.isArray(value.enum)) { return value.enum.map(one => JSON.stringify(one)).join('|'); }
        if (value.const !== undefined) { return JSON.stringify(value.const); }
        const either = Array.isArray(value.anyOf) ? value.anyOf : Array.isArray(value.oneOf) ? value.oneOf : undefined;
        if (either) { return [...new Set(either.map(one => typeOf(one, depth)))].join('|'); }
        if (value.type === 'array') { const item = typeOf(value.items, depth); return /[|]/.test(item) ? `(${item})[]` : item + '[]'; }
        if (record(value.properties)) { return depth >= 3 ? 'object' : `{${fields(value, depth + 1, false)}}`; }
        return Array.isArray(value.type) ? value.type.join('|') : typeof value.type === 'string' ? value.type : 'any';
    };
    const fields = (value: Record<string, unknown>, depth: number, described: boolean): string => {
        const required = Array.isArray(value.required) ? value.required : [];
        return Object.entries(record(value.properties) ?? {}).filter(([, one]) => record(one)?.readOnly !== true).map(([name, one]) => {
            const about = described ? text(record(one)?.description)?.replace(/\s+/g, ' ').replace(/^(?:Optional|Required)\. /, '') : undefined;
            return `${name}${required.includes(name) ? '' : '?'}: ${typeOf(one, depth)}${about ? ` /* ${about.length > 90 ? about.slice(0, 89) + '…' : about} */` : ''}`;
        }).join(', ');
    };
    // The descriptions go first when it is too long, then the end is cut.
    const full = fields(schema, 0, true);
    const short = full.length <= limit ? full : fields(schema, 0, false);
    return `{${short.length > limit ? short.slice(0, limit - 1) + '…' : short}}`;
}
