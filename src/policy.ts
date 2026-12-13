import {existsSync, lstatSync} from 'node:fs';
import path from 'node:path';

// What grok may touch, written into its own config before every start. The kernel sandbox (Landlock and bwrap, a
// custom profile that refuses to start when it cannot apply) is the boundary; the permission rules ask or refuse
// earlier, with a reason the model sees.

export const PROFILE = 'yena';

export type PolicyInput = {
	// Folders grok may write: the isolated projects, their docs and stages.
	writable: string[];
	// Readable but never writable, even inside a writable folder: rules files, deny-write paths.
	readOnly: string[];
	// Never readable: secrets of other modules, deny-read paths.
	deny: string[];
	askRead: string[];
	askWrite: string[];
	readOnlyChat?: boolean;
	// No rules module: every tool is refused.
	toolsOff?: boolean;
};

const GLOB = /[*?[\]]/;

const exists = (p: string): boolean => {
	try {
		lstatSync(p);
		return true;
	} catch {
		return false;
	}
};

// A literal path for the sandbox: absolute, normal, no glob characters (grok reads those as globs), existing
// (grok refuses to start on a deny it cannot bind). A path with glob characters is covered by its nearest clean parent.
export function literal(p: string): string | undefined {
	if (!path.isAbsolute(p) || p.includes('\0') || p.includes('\n')) return undefined;
	let q = path.normalize(p);
	while (GLOB.test(q) && q !== '/') q = path.dirname(q);
	if (q === '/' || !exists(q)) return undefined;
	return q;
}

const uniq = (list: (string | undefined)[]): string[] => [...new Set(list.filter((p): p is string => p !== undefined))].sort();

const toml = (s: string): string => JSON.stringify(s);
const list = (items: string[]): string => `[${items.map(toml).join(', ')}]`;

export function sandboxToml(input: PolicyInput): string {
	const deny = uniq(input.deny.map(literal));
	const readOnly = uniq(input.readOnly.map(literal));
	const writable = input.readOnlyChat ? [] : uniq(input.writable.map(literal)).filter(p => !deny.some(d => p === d || p.startsWith(`${d}/`)));
	return [
		'# Written by yena before every start of grok; changes here are lost.',
		`[profiles.${PROFILE}]`,
		'extends = "read-only"',
		`read_write = ${list(writable)}`,
		`read_only = ${list(readOnly)}`,
		`deny = ${list(deny)}`,
		'',
	].join('\n');
}

const ruleSafe = (p: string): boolean => path.isAbsolute(p) && !/[()\n\0]/.test(p);

const rulesFor = (tool: string, paths: string[]): string[] =>
	uniq(paths.filter(ruleSafe).map(p => path.normalize(p))).flatMap(p => [`${tool}(${p})`, `${tool}(${p}/**)`]);

// A bare `*` rule matches every tool, the read-only ones included (deny wins over grok's own auto-approvals).
export const ALL_TOOLS = '*';

export function configToml(input: PolicyInput): string {
	const deny = input.toolsOff
		? [ALL_TOOLS]
		: [...rulesFor('Read', input.deny), ...rulesFor('Edit', input.deny), ...rulesFor('Edit', input.readOnly)];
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
	].join('\n');
}

export const isInside = (p: string, dirs: readonly string[]): boolean => {
	const n = path.normalize(p);
	return dirs.some(d => n === d || n.startsWith(d.endsWith('/') ? d : `${d}/`));
};

export const presentDirs = (dirs: readonly string[]): string[] => dirs.filter(d => existsSync(d));
