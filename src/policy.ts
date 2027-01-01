import {statSync} from 'node:fs';
import path from 'node:path';
import {literal, uniq, type ChatPolicy} from './deps/connector.js';

// What grok may touch, written into its own config before every start. The kernel sandbox (Landlock and bwrap, a
// custom profile that refuses to start when it cannot apply) is the boundary; the permission rules ask or refuse
// earlier, with a reason the model sees.

export const PROFILE = 'yena';
// The same with nothing writable, for a one-shot ask that runs beside the chats.
export const ASK_PROFILE = 'yena-ask';
// Where the sandbox cannot hold: grok 1.0 would not start with a profile, and the shell is off.
export const NO_SANDBOX = 'off';

export type PolicyInput = ChatPolicy & {
	// The shell tool: off when grok's sandbox cannot start here.
	shell?: boolean;
};

const isDir = (p: string): boolean => {
	try {
		return statSync(p).isDirectory();
	} catch {
		return false;
	}
};

const toml = (s: string): string => JSON.stringify(s);
const quote = (s: string): string => `'${s.replaceAll("'", `'\\''`)}'`;
const list = (items: string[]): string => `[${items.map(toml).join(', ')}]`;

// What lies in a denied folder is shut with it, and nothing can be mounted there any more.
const outermost = (paths: readonly string[]): string[] => {
	const all = uniq(paths.map(literal));
	const dirs = all.filter(isDir);
	return all.filter(p => !dirs.some(d => p.startsWith(`${d}/`)));
};

export function sandboxToml(input: PolicyInput): string {
	const deny = outermost(input.deny);
	// Grok gives up its whole sandbox over a file in these two lists; read-only files are left to the mounts (bwrapArgs).
	const readOnly = uniq(input.readOnly.map(literal)).filter(isDir);
	const writable = input.readOnlyChat ? [] : uniq(input.writable.map(literal)).filter(p => isDir(p) && !deny.some(d => p === d || p.startsWith(`${d}/`)));
	const profile = (name: string, write: string[]): string[] => [
		`[profiles.${name}]`,
		'extends = "read-only"',
		`read_write = ${list(write)}`,
		`read_only = ${list(readOnly)}`,
		`deny = ${list(deny)}`,
		'',
	];
	return ['# Written by yena before every start of grok; changes here are lost.', ...profile(PROFILE, writable), ...profile(ASK_PROFILE, [])].join('\n');
}

const ruleSafe = (p: string): boolean => path.isAbsolute(p) && !/[()\n\0]/.test(p);

const rulesFor = (tool: string, paths: string[]): string[] =>
	uniq(paths.filter(ruleSafe).map(p => path.normalize(p))).flatMap(p => [`${tool}(${p})`, `${tool}(${p}/**)`]);

// A bare `*` rule matches every tool, the read-only ones included (deny wins over grok's own auto-approvals).
export const ALL_TOOLS = '*';
export const SHELL_TOOL = 'Bash(*)';

// How the rules name the tools of each kind.
const KINDS = {read: ['Read(*)', 'Grep(*)'], write: ['Edit(*)'], bash: [SHELL_TOOL], web: ['WebFetch(*)', 'WebSearch(*)']} as const;

// The hooks of phantom comments: grok runs the script for these tools, with the mark it looks for.
export type HookConfig = {script: string; mark: string; pre: string[]; post: string[]; shell: string};

function hooksToml({script, mark, pre, post, shell}: HookConfig): string[] {
	const group = (event: string, tools: string[], marked: boolean): string[] => {
		const command = `sh ${[script, event, mark].map(quote).join(' ')}${marked ? ' marked' : ''}`;
		// Longer than the script waits: past this grok goes on as if there were no hook.
		return [`[[hooks.${event}]]`, `matcher = ${toml(tools.join('|'))}`, `hooks = [{ type = "command", command = ${toml(command)}, timeout = 30 }]`, ''];
	};
	return [...group('PreToolUse', pre, true), ...group('PostToolUse', post, false), ...group('PostToolUse', [shell], true)];
}

export function configToml(input: PolicyInput, hooks?: HookConfig): string {
	const deny = input.toolsOff
		? [ALL_TOOLS]
		: [...rulesFor('Read', input.deny), ...rulesFor('Edit', input.deny), ...rulesFor('Edit', input.readOnly), ...(input.shell === false ? [SHELL_TOOL] : []), ...(input.without ?? []).flatMap(k => KINDS[k])];
	const ask = input.toolsOff ? [] : [...rulesFor('Read', input.askRead), ...rulesFor('Edit', input.askWrite)];
	return [
		'# Written by yena before every start of grok; changes here are lost.',
		'[sandbox]',
		`profile = ${toml(PROFILE)}`,
		'',
		// Commands the model runs get a small environment: no keys, tokens or secrets from yena's.
		'[shell_environment_policy]',
		'inherit = "core"',
		'',
		// Hooks and MCP servers of other tools would run inside the chat without yena's say.
		'[compat.claude]',
		'hooks = false',
		'mcps = false',
		'[compat.cursor]',
		'hooks = false',
		'mcps = false',
		'[compat.codex]',
		'hooks = false',
		'',
		'[permission]',
		`deny = ${list(deny)}`,
		`ask = ${list(ask)}`,
		'',
		...(hooks ? hooksToml(hooks) : []),
	].join('\n');
}

// The mounts grok starts in, on Linux. Its Landlock sandbox opens /dev/tty and, in a process with no terminal (yena's
// service), fails and leaves grok running with no sandbox at all: here that name is /dev/null. Landlock also cannot take
// anything back inside a folder it opened, so read-only paths are mounted so and denied ones are masked: an empty
// folder, an empty file (`empty`; not /dev/null, for grok shuts every name of a file it denies, and that is /dev/tty here).
// `program`: grok is shown under this name too, for its own folder may be denied (yena installs its modules in the data
// root, which is closed to every chat). It starts itself once more inside its sandbox, which shuts the folder again.
export function bwrapArgs(input: Pick<PolicyInput, 'deny' | 'readOnly'>, empty: string, program?: {from: string; to: string}): string[] {
	const args = ['--dev-bind', '/', '/', '--dev-bind', '/dev/null', '/dev/tty', '--die-with-parent'];
	if (program) args.push('--ro-bind', program.from, program.to);
	for (const r of uniq(input.readOnly.map(literal))) args.push('--ro-bind', r, r);
	for (const d of outermost(input.deny)) {
		if (isDir(d)) args.push('--tmpfs', d, '--remount-ro', d);
		else args.push('--ro-bind', empty, d);
	}
	return args;
}
