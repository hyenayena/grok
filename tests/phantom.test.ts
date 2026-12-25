import assert from 'node:assert/strict';
import {spawn} from 'node:child_process';
import {existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {fileURLToPath} from 'node:url';
import type {Phantom, Taken} from '../src/deps/phantom.js';
import {openHookBox} from '../src/hookbox.js';
import {phantomHook, weave} from '../src/phantom.js';
import {configToml} from '../src/policy.js';
import {noopLog} from './helpers.js';

const M = '\u{1F47B}';
const CODE = 'const a = 1;\nconst b = 2;\nconst c = 3;\n';

type Placed = {file: string; text: string; taken: Taken[]; old?: string; at?: number};

// The phantom module, made small: notes by line, rows taken out by the mark.
const fakePhantom = (over: Record<number, string> = {}) => {
	const placed: Placed[] = [];
	const phantom: Phantom = {
		mark: M,
		hint: 'hint',
		notes: {
			view: async (_file, content, start) => {
				const rows = content.split('\n');
				if (!rows.some((_, i) => over[start + i] !== undefined)) return undefined;
				return rows.map((r, i) => (over[start + i] === undefined ? r : `// ${M} ${over[start + i]}\r${r}`)).join('\n').replace(/\n(\/\/ [^\r\n]*)\r/g, '\r$1\n');
			},
			take: async (_file, text) => {
				if (text.includes('broken')) return {text, taken: [], problem: 'A phantom comment is not closed'};
				const out: string[] = [];
				const taken: Taken[] = [];
				for (const l of text.split('\n')) {
					if (l.includes(M)) taken.push({text: l.split(M)[1]!.trim(), line: out.length});
					else out.push(l);
				}
				return {text: out.join('\n'), taken};
			},
			place: async (file, w) => {
				placed.push({file, ...w});
				return w.taken.map((t, i) => ({id: `k${i + 1}`, line: (w.at ?? 1) + t.line}));
			},
		},
	};
	return {phantom, placed};
};

const world = (over?: Record<number, string>) => {
	const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'grok-phantom-')));
	const project = path.join(dir, 'project');
	const secret = path.join(project, 'secret');
	const locked = path.join(project, 'locked');
	for (const d of [secret, locked, path.join(dir, 'out')]) mkdirSync(d, {recursive: true});
	const file = path.join(project, 'a.ts');
	writeFileSync(file, CODE);
	const {phantom, placed} = fakePhantom(over);
	const hook = phantomHook(phantom, {cwd: dir, writable: [project], readOnly: [locked], deny: [secret]}, noopLog);
	const pre = async (toolName: string, toolInput: unknown, more: object = {}): Promise<any> => ((await hook({hookEventName: 'pre_tool_use', cwd: dir, toolUseId: 'c1', toolName, toolInput, ...more})) as any)?.hookSpecificOutput;
	const post = async (toolName: string, toolInput: unknown, toolResult: unknown): Promise<any> => ((await hook({hookEventName: 'post_tool_use', cwd: dir, toolUseId: 'c1', toolName, toolInput, toolResult})) as any)?.hookSpecificOutput;
	return {dir, project, file, placed, pre, post};
};
const applied = (line: number) => ({type: 'SearchReplace', EditsApplied: {edits: {details: [{new_line: line}]}}});
const content = (file: string, text: string, raw: string) => ({type: 'ReadFile', FileContent: {content: text, content_concise: text, absolute_path: file, offset: null, raw_output: raw, total_lines: 3}});

test('an edit goes on without its phantom row, which is saved once the file was written', async () => {
	const w = world();
	const input = {file_path: w.file, old_string: 'const b = 2;', new_string: `// ${M} why\nconst b = 3;`, replace_all: false};
	const out = await w.pre('search_replace', input);
	assert.deepEqual(out, {hookEventName: 'PreToolUse', updatedInput: {...input, new_string: 'const b = 3;'}});
	assert.equal(w.placed.length, 0);
	const said = await w.post('search_replace', out.updatedInput, applied(2));
	assert.match(said.additionalContext, /k1 over line 2/);
	assert.deepEqual(w.placed, [{file: w.file, text: 'const b = 3;', old: 'const b = 2;', taken: [{text: 'why', line: 0}], by: 'grok', at: 2}]);
	assert.equal(await w.post('search_replace', out.updatedInput, applied(2)), undefined);
});

test('a refused edit saves no note, and a write saves the notes of the whole file', async () => {
	const w = world();
	const edit = {file_path: w.file, old_string: 'nope', new_string: `// ${M} why\nx`};
	await w.pre('search_replace', edit);
	assert.equal(await w.post('search_replace', edit, {type: 'SearchReplace', NoMatchesFound: {message: 'no', file_path: w.file}}), undefined);
	assert.equal(w.placed.length, 0);
	// A path from the folder of the chat; the file is not there yet.
	const out = await w.pre('write', {file_path: 'project/new/b.ts', content: `x();\n// ${M} later\ny();\n`});
	assert.equal(out.updatedInput.content, 'x();\ny();\n');
	await w.post('write', out.updatedInput, applied(1));
	assert.deepEqual(w.placed, [{file: path.join(w.project, 'new/b.ts'), text: 'x();\ny();\n', taken: [{text: 'later', line: 1}], by: 'grok'}]);
});

test('a row copied into old_string is taken out too, so the edit matches the file', async () => {
	const w = world();
	const out = await w.pre('search_replace', {file_path: w.file, old_string: `// ${M} k3 (line 2): x\nconst b = 2;`, new_string: 'const b = 3;'});
	assert.deepEqual([out.updatedInput.old_string, out.updatedInput.new_string], ['const b = 2;', 'const b = 3;']);
	// Alone it would leave an empty old_string: a new file for grok.
	const alone = await w.pre('search_replace', {file_path: w.file, old_string: `// ${M} k3: x`, new_string: ''});
	assert.equal(alone.permissionDecision, 'deny');
});

test('a note alone is saved without an edit, but not in plan mode', async () => {
	const w = world();
	const input = {file_path: w.file, old_string: 'const b = 2;', new_string: `// ${M} why\nconst b = 2;`};
	assert.match((await w.pre('search_replace', input, {permissionMode: 'plan'})).permissionDecisionReason, /plan mode/);
	assert.equal(w.placed.length, 0);
	const out = await w.pre('search_replace', input);
	assert.equal(out.permissionDecision, 'deny');
	assert.match(out.permissionDecisionReason, /a note alone needs no more.*k1/);
	assert.ok(out.permissionDecisionReason.length <= 256, 'grok cuts a longer reason');
	assert.equal(w.placed.length, 1);
});

test('what could put a phantom comment on disk is refused, and nothing is ever allowed', async () => {
	const w = world();
	const refused = [
		await w.pre('write', {file_path: w.file, content: `/* ${M} broken`}),
		await w.pre('write', '{"file_path": [truncated]', {toolInputTruncated: true}),
		await w.pre('apply_patch', {patch: `+// ${M} x`}),
	];
	assert.deepEqual(refused.map(r => r.permissionDecision), ['deny', 'deny', 'deny']);
	assert.equal(await w.pre('write', {file_path: w.file, content: 'plain'}), undefined);
	assert.equal(await w.pre('apply_patch', {patch: 'plain'}), undefined);
});

test('files outside the writable folders, locked and secret ones are left to grok, by links too', async () => {
	const w = world({1: 'n'});
	symlinkSync(path.join(w.dir, 'out'), path.join(w.project, 'link'));
	for (const f of ['../out/x.ts', 'locked/x.ts', 'secret/x.ts', 'link/x.ts']) {
		assert.equal(await w.pre('write', {file_path: path.join(w.project, f), content: `// ${M} x\ny`}), undefined, f);
	}
	assert.equal(await w.post('read_file', {}, content(path.join(w.project, 'secret/x.ts'), '1→x', 'x')), undefined);
	symlinkSync(path.join(w.project, 'secret'), path.join(w.project, 'open'));
	assert.equal(await w.post('read_file', {}, content(path.join(w.project, 'open/x.ts'), '1→x', 'x')), undefined);
	assert.equal(w.placed.length, 0);
});

test('a read shows the notes over their lines, and the line after a row says its number', async () => {
	const w = world({2: 'k1 (line 2): why'});
	const out = await w.post('read_file', {target_file: w.file}, content(w.file, `1→${CODE}`, CODE));
	assert.equal(out.updatedToolOutput.FileContent.content, `1→const a = 1;\n// ${M} k1 (line 2): why\n2→const b = 2;\nconst c = 3;\n`);
	assert.equal(out.updatedToolOutput.type, 'ReadFile');
	assert.equal(await world().post('read_file', {target_file: w.file}, content(w.file, `1→${CODE}`, CODE)), undefined);
	assert.equal(await w.post('read_file', {target_file: w.file}, {type: 'ReadFile', FileNotFound: 'no'}), undefined);
});

test('rows are woven into a part of a file, a cut one, and one with notes under its last line', () => {
	const raw = 'l8\nl9\nl10\nl11\n';
	const text = '8→l8\nl9\n10→l10\nl11';
	assert.equal(weave(text, raw, 'l8\rA\nl9\nl10\nl11\n'), '8→l8\nA\n9→l9\n10→l10\nl11');
	assert.equal(weave(text, raw, 'l8\nl9\nl10\nl11\rZ\n'), '8→l8\nl9\n10→l10\nl11\nZ');
	assert.equal(weave(`${text}\n... [9 characters truncated]`, raw, 'N\rl8\nl9\nl10\nl11\n'), 'N\n8→l8\nl9\n10→l10\nl11\n... [9 characters truncated]');
	assert.equal(weave('8→[image]\nl9', 'data:\nl9', 'N\rdata:\nl9'), undefined);
});

test('a read too long for a hook gets the notes of its lines beside the text', async () => {
	const w = world({2: 'k1 (line 2): why'});
	const out = await w.post('read_file', {target_file: 'project/a.ts', offset: 2, limit: 1}, '{"type":"ReadFile" [truncated]');
	assert.match(out.additionalContext, /k1 \(line 2\): why$/);
	assert.equal(await w.post('read_file', {target_file: 'project/a.ts', offset: 3}, 'cut'), undefined);
	const long = 'x'.repeat(70_000);
	assert.match((await w.post('read_file', {target_file: w.file}, content(w.file, `1→const a = 1;\nconst b = 2;\n${long}`, `const a = 1;\nconst b = 2;\n${long}`))).additionalContext, /k1/);
});

test('a command that carried the mark is told of it', async () => {
	const w = world();
	assert.match((await w.post('run_terminal_command', {command: `echo '// ${M} x' >> a.ts`}, {})).additionalContext, /run|shell/i);
	assert.equal(await w.post('run_terminal_command', {command: 'ls'}, {}), undefined);
});

test('the hooks are in the config only when asked for', () => {
	const input = {writable: [], readOnly: [], deny: [], askRead: [], askWrite: []};
	assert.doesNotMatch(configToml(input), /hooks\./);
	const text = configToml(input, {script: "/h/it's.sh", mark: M, pre: ['write'], post: ['read_file'], shell: 'sh'});
	assert.ok(text.includes(`command = ${JSON.stringify(`sh '/h/it'\\''s.sh' 'PreToolUse' '${M}' marked`)}`), text);
	assert.equal(text.match(/^\[\[hooks\.(Pre|Post)ToolUse\]\]$/gm)?.length, 3);
});

// --- the way of an event through the script and the folders

const SCRIPT = fileURLToPath(new URL('../src/phantom-hook.sh', import.meta.url));
const run = (event: string, input: string, env: NodeJS.ProcessEnv, marked = true): Promise<string> =>
	new Promise((resolve, reject) => {
		const p = spawn('sh', [SCRIPT, event, M, ...(marked ? ['marked'] : [])], {env: {PATH: process.env['PATH'], ...env}});
		let out = '';
		p.stdout.on('data', (d: Buffer) => (out += String(d)));
		p.once('error', reject);
		p.once('close', code => (code === 0 ? resolve(out) : reject(new Error(`exit ${code}`))));
		p.stdin.on('error', () => undefined);
		p.stdin.end(input);
	});

const box = (answer: (e: unknown) => Promise<Record<string, unknown> | undefined>) => {
	const dir = mkdtempSync(path.join(tmpdir(), 'grok-box-'));
	const requests = path.join(dir, 'in');
	const answers = path.join(dir, 'out');
	for (const d of [requests, answers]) mkdirSync(d);
	return {box: openHookBox({requests, answers, answer, log: noopLog}), requests, answers};
};

test('events reach yena through the script and get their own answers, many at once', async () => {
	const seen: unknown[] = [];
	const {box: b, requests, answers} = box(async e => {
		seen.push(e);
		return {echo: (e as {n: number}).n};
	});
	const got = await Promise.all(Array.from({length: 12}, (_, n) => run('PostToolUse', JSON.stringify({n, text: `${M} "\\ $x`}), b.env)));
	assert.deepEqual(got.map(g => JSON.parse(g).echo), Array.from({length: 12}, (_, n) => n));
	assert.equal(seen.length, 12);
	assert.equal(await run('PreToolUse', '{"plain":1}', b.env), '');
	assert.equal(await run('PreToolUse', '{"toolInputTruncated":true}', b.env), '{}');
	assert.equal(seen.length, 13);
	b.close();
	assert.deepEqual([...readdirSync(requests), ...readdirSync(answers)], []);
});

test('without an answer a marked write is refused and the rest goes on; a chat with no hooks is let be', async () => {
	const {box: b} = box(async () => undefined);
	b.close();
	assert.match(await run('PreToolUse', `"${M}"`, b.env), /"permissionDecision":"deny"/);
	assert.equal(await run('PostToolUse', `"${M}"`, b.env, false), '');
	assert.equal(await run('PreToolUse', `"${M}"`, {}), '');
});

test('only plain files are read as events, and folders of a yena that is gone are removed', async () => {
	const seen: unknown[] = [];
	const {box: b, requests, answers} = box(async e => {
		seen.push(e);
		return {};
	});
	const inbox = b.env.YENA_HOOK_IN;
	writeFileSync(path.join(requests, 'other.json'), '{"secret":1}');
	symlinkSync(path.join(requests, 'other.json'), path.join(inbox, '1-1.in'));
	writeFileSync(path.join(inbox, 'x.in'), '{}');
	assert.equal(await run('PostToolUse', '{}', b.env, false), '{}');
	assert.deepEqual(seen, [{}]);
	const old = path.join(answers, `hooks-${process.pid}-0123456789ab`);
	mkdirSync(old);
	const next = openHookBox({requests, answers, answer: async () => undefined, log: noopLog});
	assert.equal(existsSync(old), false);
	assert.equal(existsSync(inbox), true);
	next.close();
	b.close();
});
