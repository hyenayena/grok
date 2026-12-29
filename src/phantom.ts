import {realpathSync} from 'node:fs';
import {open} from 'node:fs/promises';
import path from 'node:path';
import type {Logger} from '../../../src/api.js';
import {isInside, isRecord, str} from './deps/connector.js';
import type {Phantom, Taken} from './deps/phantom.js';
import type {Answer} from './hookbox.js';

// Phantom comments (the phantom module) in grok's file tools, through its hooks: a read shows them, an edit has them
// taken out of its input before grok asks or writes, and they are saved once the file was written. An answer never
// allows anything: grok's rules, its sandbox and the user's prompts hold as ever and see the cleaned input.

export type PhantomScope = {
	cwd: string;
	// What the chat may write, and what it may not write or read inside of that.
	writable: readonly string[];
	readOnly: readonly string[];
	deny: readonly string[];
};

type Args = Record<string, unknown>;
type Pending = {file: string; text: string; taken: Taken[]; old?: string};

const PENDING_MAX = 200;
const FILE_MAX = 2 * 1024 * 1024;
// Grok cuts an output a hook changed at 64 K characters and a note of a hook at 10 000.
const SHOWN_MAX = 60_000;
const ASIDE_MAX = 9000;

export const SHELL_TOOL_NAME = 'run_terminal_command';
export const PRE_TOOLS = ['search_replace', 'write', 'apply_patch', 'hashline_edit'];
export const POST_TOOLS = ['read_file', 'search_replace', 'write'];

const refuse = (reason: string): Answer => ({hookSpecificOutput: {hookEventName: 'PreToolUse', permissionDecision: 'deny', permissionDecisionReason: reason}});
const tell = (additionalContext: string): Answer => ({hookSpecificOutput: {hookEventName: 'PostToolUse', additionalContext}});
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

// The real path, of the nearest folder that exists for a file that does not yet.
function realOf(file: string): string {
	const rest: string[] = [];
	let at = file;
	for (;;) {
		try {
			return path.join(realpathSync(at), ...rest);
		} catch {
			const parent = path.dirname(at);
			if (parent === at) return file;
			rest.unshift(path.basename(at));
			at = parent;
		}
	}
}

const withReal = (paths: readonly string[]): string[] => paths.flatMap(p => [path.normalize(p), realOf(p)]);

// Rows over and under each line of `raw`, taken from the text phantom shows for it.
function rowsOf(raw: string, shown: string): {lines: string[]; above: string[][]; below: string[][]} {
	const lines = raw.split('\n');
	const above: string[][] = [];
	const below: string[][] = [];
	shown.split('\n').forEach((text, i) => {
		const parts = text.split('\r');
		const at = parts.indexOf(lines[i] ?? '');
		above.push(at < 0 ? [] : parts.slice(0, at));
		below.push(at < 0 ? [] : parts.slice(at + 1));
	});
	return {lines, above, below};
}

const FIRST = /^([0-9]+)→/;

// Grok numbers the first line it shows and every tenth. A row of a note would shift the count, so the line after one
// gets its number too. Undefined when the text is not what the file's lines say (a picture taken out of a line).
export function weave(content: string, raw: string, shown: string): string | undefined {
	const start = Number(FIRST.exec(content)?.[1] ?? Number.NaN);
	if (Number.isNaN(start)) return undefined;
	const {lines, above, below} = rowsOf(raw, shown);
	const rows = content.split('\n');
	const out: string[] = [];
	let count = true;
	for (const [i, row] of rows.entries()) {
		const line = lines[i];
		const noted = (above[i]?.length ?? 0) + (below[i]?.length ?? 0) > 0;
		const label = `${start + i}→`;
		if (line === undefined || !(row === line || row === label + line)) {
			if (noted) return undefined;
			out.push(row);
			continue;
		}
		out.push(...above[i]!, count || above[i]!.length > 0 ? label + line : row, ...below[i]!);
		count = below[i]!.length > 0;
	}
	return above.slice(rows.length).some(r => r.length > 0) ? undefined : out.join('\n');
}

async function readText(file: string): Promise<string | undefined> {
	// quiet: a file that is not there has no notes
	const handle = await open(file, 'r').catch(() => undefined);
	if (!handle) return undefined;
	try {
		const st = await handle.stat();
		if (!st.isFile() || st.size > FILE_MAX) return undefined;
		return await handle.readFile('utf8');
	} finally {
		await handle.close();
	}
}

const unix = (text: string): string => text.replace(/\r\n/g, '\n');

export function phantomHook(phantom: Phantom, scope: PhantomScope, log: Logger): (event: unknown) => Promise<Answer> {
	const {notes, mark} = phantom;
	const pending = new Map<string, Pending>();
	const writable = withReal(scope.writable);
	const readOnly = withReal(scope.readOnly);
	const deny = withReal(scope.deny);
	const mayRead = (file: string): boolean => !isInside(file, deny) && !isInside(realOf(file), deny);
	const mayWrite = (file: string): boolean => {
		const real = realOf(file);
		return mayRead(file) && isInside(real, writable) && !isInside(real, readOnly) && !isInside(file, readOnly);
	};
	const fileOf = (event: Args, args: Args, ...keys: string[]): string | undefined => {
		const given = keys.map(k => str(args[k])).find(v => v !== undefined && v !== '');
		return given === undefined || given.includes('\0') ? undefined : path.resolve(str(event['cwd']) ?? scope.cwd, given);
	};

	const save = async (p: Pending, at?: number): Promise<string> => {
		try {
			const saved = await notes.place(p.file, {text: p.text, taken: p.taken, by: 'grok', ...(p.old !== undefined && {old: p.old}), ...(at !== undefined && {at})});
			return `Phantom comments saved: ${saved.map(s => `${s.id} over line ${s.line}`).join(', ')}. They are not in the file.`;
		} catch (err) {
			log.warn('phantom notes not saved', {errClass: err instanceof Error ? err.name : typeof err});
			return `${messageOf(err)}. The file has no phantom comments in it; leave them again with the console line "phantom add <file>:<line> <text>".`;
		}
	};

	const before = async (event: Args): Promise<Answer> => {
		const tool = str(event['toolName']);
		if (event['toolInputTruncated'] === true) return refuse('The text is too long to look for phantom comments in it. Nothing was written; write it in parts under 100 KB.');
		const args = event['toolInput'];
		if (!isRecord(args)) return undefined;
		if (tool !== 'write' && tool !== 'search_replace') {
			return JSON.stringify(args).includes(mark) ? refuse('This tool takes no phantom comments. Nothing was written; leave them with the console line "phantom add <file>:<line> <text>".') : undefined;
		}
		const key = tool === 'write' ? 'content' : 'new_string';
		const file = fileOf(event, args, 'file_path');
		const raw = args[key];
		const rawOld = tool === 'write' ? undefined : str(args['old_string']);
		if (file === undefined || typeof raw !== 'string' || !(raw.includes(mark) || rawOld?.includes(mark))) return undefined;
		// Grok refuses the write itself.
		if (!mayWrite(file)) return undefined;
		const r = await notes.take(file, raw);
		if (r.problem !== undefined) return refuse(`${r.problem}. Nothing was written.`);
		// A copied row in old_string is not in the file: without it the edit matches. The notes themselves stay.
		const cleaned = rawOld === undefined ? undefined : await notes.take(file, rawOld);
		const old = cleaned === undefined || cleaned.problem !== undefined ? rawOld : cleaned.text;
		if (r.text === raw && old === rawOld) return undefined;
		// An empty old_string would make a new file of the edit.
		if (old === '' && rawOld !== '') return refuse('old_string holds only phantom comments, and they are not in the file. Change a note with the console line "phantom edit <id> <text>" or "phantom rm <id>".');
		const p: Pending = {file, text: r.text, taken: r.taken, ...(old !== undefined && {old})};
		if (r.text === old) {
			// Grok refuses an edit that changes nothing, so a note alone is saved here.
			if (event['permissionMode'] === 'plan') return refuse('Phantom comments are not saved in plan mode.');
			return refuse(r.taken.length > 0 ? `The edit changes no code, so it was not run; a note alone needs no more. ${await save(p)}` : 'The edit changes no code, so it was not run. The notes stay.');
		}
		const id = str(event['toolUseId']);
		if (id !== undefined && r.taken.length > 0) {
			if (pending.size >= PENDING_MAX) pending.delete(pending.keys().next().value as string);
			pending.set(id, p);
		}
		return {hookSpecificOutput: {hookEventName: 'PreToolUse', updatedInput: {...args, [key]: r.text, ...(old !== undefined && {old_string: old})}}};
	};

	const written = async (event: Args): Promise<Answer> => {
		const id = str(event['toolUseId']) ?? '';
		const p = pending.get(id);
		pending.delete(id);
		if (!p) return undefined;
		const result = event['toolResult'];
		// Only a long result comes as text; a refused edit comes here too, with another field than this.
		const applied = isRecord(result) ? result['EditsApplied'] : undefined;
		if (isRecord(result) && !isRecord(applied)) return undefined;
		const details = isRecord(applied) && isRecord(applied['edits']) ? applied['edits']['details'] : undefined;
		const line = Array.isArray(details) && isRecord(details[0]) ? details[0]['new_line'] : undefined;
		return tell(await save(p, p.old !== undefined && typeof line === 'number' ? line : undefined));
	};

	// The notes of the lines that were read, on their own: for a text a hook cannot change whole.
	const beside = async (file: string, args: Args): Promise<Answer> => {
		const text = await readText(file);
		if (text === undefined) return undefined;
		const {offset, limit} = args;
		const all = unix(text).split('\n');
		const from = typeof offset === 'number' && offset > 0 ? Math.floor(offset) : 1;
		const to = typeof limit === 'number' && limit > 0 && !(typeof offset === 'number' && offset < 0) ? from + Math.floor(limit) - 1 : all.length;
		const raw = all.slice(from - 1, to).join('\n');
		const shown = await notes.view(file, raw, from);
		if (shown === undefined) return undefined;
		const {above, below} = rowsOf(raw, shown);
		let out = 'Phantom comments on the lines of this file (they are not in it):';
		for (const row of above.flatMap((a, i) => [...a, ...below[i]!])) {
			if (out.length + row.length > ASIDE_MAX) {
				out += '\n… and more; "phantom list <file>" names them all.';
				break;
			}
			out += `\n${row.trim()}`;
		}
		return tell(out);
	};

	const read = async (event: Args): Promise<Answer> => {
		const args = isRecord(event['toolInput']) ? event['toolInput'] : {};
		const result = event['toolResult'];
		const got = isRecord(result) ? result['FileContent'] : undefined;
		if (isRecord(result) && !isRecord(got)) return undefined;
		const file = isRecord(got) && typeof got['absolute_path'] === 'string' ? path.normalize(got['absolute_path']) : fileOf(event, args, 'target_file', 'file_path', 'path');
		if (file === undefined || !path.isAbsolute(file) || !mayRead(file)) return undefined;
		if (!isRecord(got)) return beside(file, args);
		const {content, raw_output: output} = got;
		if (typeof content !== 'string' || typeof output !== 'string') return undefined;
		const raw = unix(output);
		const start = Number(FIRST.exec(content)?.[1] ?? Number.NaN);
		if (Number.isNaN(start)) return undefined;
		const shown = await notes.view(file, raw, start);
		if (shown === undefined) return undefined;
		const text = weave(content, raw, shown);
		if (text === undefined || text.length > SHOWN_MAX) return beside(file, args);
		return {hookSpecificOutput: {hookEventName: 'PostToolUse', updatedToolOutput: {...(result as Args), FileContent: {...got, content: text, content_concise: text, raw_output: ''}}}};
	};

	const shell = (event: Args): Answer =>
		JSON.stringify(event['toolInput'] ?? '').includes(mark)
			? tell(`This command carried ${mark}. The shell writes files as they are: if it wrote a phantom comment into one, take it out of the file and leave the note with search_replace or "phantom add".`)
			: undefined;

	return async event => {
		if (!isRecord(event)) return undefined;
		const tool = str(event['toolName']);
		if (event['hookEventName'] === 'pre_tool_use') {
			try {
				return await before(event);
			} catch (err) {
				log.warn('phantom comments not taken out', {errClass: err instanceof Error ? err.name : typeof err});
				return refuse('The phantom comments could not be taken out, so nothing was written. Try again without them.');
			}
		}
		if (event['hookEventName'] !== 'post_tool_use') return undefined;
		try {
			if (tool === 'read_file') return await read(event);
			if (tool === SHELL_TOOL_NAME) return shell(event);
			return await written(event);
		} catch (err) {
			log.warn('phantom notes not shown', {errClass: err instanceof Error ? err.name : typeof err});
			return undefined;
		}
	};
}
