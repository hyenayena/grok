import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {existsSync, mkdirSync, readFileSync, rmSync, writeFileSync, chmodSync, lstatSync} from 'node:fs';
import {homedir, tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import type {Logger} from '../../../src/api.js';
import {loadAccountDenied} from './deps/account.js';
import {loadClaudeDenied} from './deps/claude.js';
import {hubDirFor} from './deps/md.js';
import {loadProjectAccess, type ProjectAccessReader} from './deps/project.js';
import {INDEX_MAX_AGE_MS, rulesIndex, rulesLists} from './deps/rules.js';
import {configToml, isInside, sandboxToml, type PolicyInput} from './policy.js';
import type {AgentProcess} from './session.js';

export const MODULE_DIR = fileURLToPath(new URL('..', import.meta.url));

export type Paths = {
	dataDir: string;
	moduleDir: string;
	binary: string;
	// The folder chats start in (yena's checkout, as for Claude Code).
	projectDir: string;
	hubDir: string;
	// HOME and GROK_HOME of the signed-in grok; an API-key run gets its own in /tmp.
	home: string;
	grokHome: string;
	stateFile: string;
	historyDir: string;
};

export function resolvePaths(dataDir: string, moduleDir = MODULE_DIR): Paths {
	const home = path.join(dataDir, 'home');
	return {
		dataDir,
		moduleDir,
		binary: path.join(moduleDir, '.runtime', 'grok'),
		projectDir: path.resolve(moduleDir, '..', '..'),
		hubDir: hubDirFor(dataDir),
		home,
		grokHome: path.join(home, '.grok'),
		stateFile: path.join(dataDir, 'state.json'),
		historyDir: path.join(dataDir, 'history'),
	};
}

export const ensurePrivateDir = (dir: string): void => {
	mkdirSync(dir, {recursive: true, mode: 0o700});
	const st = lstatSync(dir);
	if (!st.isDirectory()) throw new Error(`Not a folder: ${dir}`);
	if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw new Error(`Not your folder: ${dir}`);
	chmodSync(dir, 0o700);
};

const uid = (): string => (typeof process.getuid === 'function' ? String(process.getuid()) : 'user');

// Other chats' private run folders (/tmp is writable in grok's read-only profile).
const closedTmp = (): string[] => [`yena-claude-${uid()}`, `yena-serve-${uid()}`].map(n => path.join(tmpdir(), n));

export const tmpRoot = (): string => path.join(tmpdir(), `yena-grok-${uid()}`);

// A one-run home for an API key: grok writes the key into its auth.json, which must not outlive the run or meet the login.
export function keyHome(): {home: string; grokHome: string; remove: () => void} {
	const root = tmpRoot();
	ensurePrivateDir(root);
	const home = path.join(root, `key-${randomBytes(6).toString('hex')}`);
	ensurePrivateDir(home);
	return {home, grokHome: path.join(home, '.grok'), remove: () => rmSync(home, {recursive: true, force: true})};
}

const ENV_KEEP = ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'TZ', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY'];

export function buildEnv(base: NodeJS.ProcessEnv, home: string, grokHome: string, apiKey?: string): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const k of ENV_KEEP) if (base[k] !== undefined) env[k] = base[k];
	env['HOME'] = home;
	env['GROK_HOME'] = grokHome;
	env['GROK_DISABLE_AUTOUPDATER'] = '1';
	env['RUST_LOG'] = 'off';
	if (apiKey !== undefined) env['XAI_API_KEY'] = apiKey;
	return env;
}

export type PolicyEnv = {
	paths: Paths;
	log: Logger;
	projects?: ProjectAccessReader;
};

export async function withProjects(paths: Paths): Promise<ProjectAccessReader | undefined> {
	return loadProjectAccess(paths.dataDir, paths.hubDir);
}

export async function gatherPolicy(env: PolicyEnv, opts: {readOnly?: boolean} = {}): Promise<PolicyInput & {writableRoots: string[]}> {
	const {paths, log, projects} = env;
	const access = await projects?.read();
	const writable = access?.writable ?? [];
	const index = rulesIndex(paths.dataDir, {root: paths.projectDir});
	const rules = await rulesLists(
		{
			roots: [paths.projectDir, paths.hubDir],
			...(projects && {projects: () => projects.read()}),
			...(projects?.rulesFile && {rulesFile: (name: string) => projects.rulesFile?.(name)}),
			index,
			modules: async () => (await index.layout())?.modules ?? [],
		},
		{maxAgeMs: INDEX_MAX_AGE_MS},
	);
	if (rules.truncated) log.warn('rules expansion truncated');
	const accountDenied = (await loadAccountDenied(paths.dataDir)) ?? [];
	const claudeDenied = (await loadClaudeDenied(paths.dataDir)) ?? [];
	const deny = [
		...accountDenied,
		...claudeDenied,
		...rules.denyRead,
		path.join(paths.projectDir, '.yena'),
		path.join(homedir(), '.ssh'),
		paths.stateFile,
	];
	return {
		writable,
		writableRoots: writable,
		readOnly: [...rules.denyWrite, ...rules.rulesFiles],
		deny,
		askRead: rules.askRead,
		askWrite: rules.askWrite,
		closedTmp: closedTmp(),
		...(opts.readOnly && {readOnlyChat: true}),
	};
}

const writePrivate = (file: string, text: string): void => {
	writeFileSync(file, text, {mode: 0o600});
	chmodSync(file, 0o600);
};

// Writes grok's config and sandbox profile into its home; done before every start, so a change of the isolated
// projects or the rules files reaches the next start.
export function writeGrokConfig(grokHome: string, input: PolicyInput): void {
	ensurePrivateDir(grokHome);
	writePrivate(path.join(grokHome, 'config.toml'), configToml(input));
	writePrivate(path.join(grokHome, 'sandbox.toml'), sandboxToml(input));
}

export const editableIn = (roots: readonly string[]) => (p: string): boolean => isInside(p, roots);

export type SpawnSpec = {binary: string; cwd: string; env: NodeJS.ProcessEnv; model?: string};

export function spawnAgent(spec: SpawnSpec): AgentProcess {
	const args = ['agent', ...(spec.model ? ['--model', spec.model] : []), 'stdio'];
	return spawn(spec.binary, args, {cwd: spec.cwd, env: spec.env, stdio: ['pipe', 'pipe', 'pipe']}) as unknown as AgentProcess;
}

export const isInstalled = (paths: Paths): boolean => existsSync(paths.binary);

export function runtimeVersion(paths: Paths): string | undefined {
	try {
		const v = readFileSync(path.join(paths.moduleDir, '.runtime', 'version'), 'utf8').trim();
		return /^\d+\.\d+\.\d+([-.\w]*)$/.test(v) ? v : undefined;
	} catch {
		return undefined;
	}
}

// Signed in when grok's auth.json holds a session (not only a stored API key, which lives in a key run's own home).
export function loginPresent(paths: Paths): boolean {
	try {
		const raw = JSON.parse(readFileSync(path.join(paths.grokHome, 'auth.json'), 'utf8')) as unknown;
		return typeof raw === 'object' && raw !== null && Object.keys(raw).length > 0;
	} catch {
		return false;
	}
}
