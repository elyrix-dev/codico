import * as fs from 'node:fs';
import * as path from 'node:path';
import type { ValidateFunction } from 'ajv';

export type JsonSchema = Record<string, unknown> | boolean;
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
type Checked = { value: JsonValue; text: string } | { problem: string };

// Never let JSON.stringify silently convert a number outside JS's range to null.
function finite(_key: string, value: unknown) {
    if (typeof value === 'number' && !Number.isFinite(value)) { throw new Error('Non-finite number'); }
    return value;
}

export class OutputSchema {
    private readonly validate: ValidateFunction;
    readonly instructions: string;
    readonly retries: number;

    constructor(schema: JsonSchema, retries = 1) {
        if (!Number.isInteger(retries) || retries < 0 || retries > 3) { throw new Error('Schema retries must be 0 to 3'); }
        this.retries = retries;
        if (typeof schema !== 'boolean' && (!schema || typeof schema !== 'object' || Array.isArray(schema))) {
            throw new Error('JSON Schema must be an object or boolean');
        }
        try {
            const json = JSON.stringify(schema, finite);
            const copy = JSON.parse(json);
            if (copy.$async !== undefined) { throw new Error('Asynchronous schemas are unsupported'); }
            // Keep the validator out of the startup path of ordinary CLI and editor sessions.
            const Validator: typeof import('ajv').default = /^https:\/\/json-schema\.org\/draft\/2020-12\/schema#?$/.test(copy.$schema)
                ? require('ajv/dist/2020').default : require('ajv').default;
            const addFormats: typeof import('ajv-formats').default = require('ajv-formats').default;
            // No remote loader, coercion, defaults or removal of properties. Only caller-supplied schemas are compiled.
            const ajv = new Validator({ strictSchema: true, strictTypes: false, strictTuples: false, ownProperties: true, logger: false });
            addFormats(ajv);
            this.validate = ajv.compile(copy);
            this.instructions = [
                'The final answer must be one JSON value matching this JSON Schema.',
                'Return only JSON without markdown, surrounding prose or tool calls. Do not invent missing facts.',
                json,
            ].join('\n');
        } catch (error) { throw new Error('Invalid JSON Schema: ' + (error as Error).message); }
    }

    check(answer: string): Checked {
        // Accept a single Markdown JSON block, never pick a plausible substring from prose or multiple results.
        const text = answer.trim().replace(/^```(?:json)?[ \t]*\r?\n([\s\S]*)\n[ \t]*```$/i, '$1');
        let value: JsonValue;
        try { value = JSON.parse(text, finite); }
        catch { return { problem: 'Expected one complete JSON value' }; }
        if (!this.validate(value)) {
            const issue = this.validate.errors?.[0];
            const extra = issue?.keyword === 'additionalProperties' ? ' ' + JSON.stringify(issue.params.additionalProperty) : '';
            return { problem: ((issue?.instancePath || '/') + ' ' + (issue?.message ?? 'failed validation') + extra).slice(0, 500) };
        }
        return { value, text: JSON.stringify(value) };
    }
}

export function loadOutputSchema(source: string, cwd: string, retries?: number): OutputSchema {
    let schema: JsonSchema;
    try {
        const text = source.startsWith('@') ? fs.readFileSync(path.resolve(cwd, source.slice(1)), 'utf8') : source;
        schema = JSON.parse(text.replace(/^\uFEFF/, ''), finite);
    } catch (error) { throw new Error('Cannot read JSON Schema: ' + (error as Error).message); }
    return new OutputSchema(schema, retries);
}
