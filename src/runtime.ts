import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync, chmodSync, lstatSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
import type {Logger} from '../../../src/api.js';
import {hubDirFor} from './deps/md.js';
import {loadProjectAccess, type ProjectAccessReader} from './deps/project.js';
import type {RulesPolicy} from './deps/rules.js';
import {bwrapArgs, configToml, isInside, PROFILE, sandboxToml, type HookConfig, type PolicyInput} from './policy.js';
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
	// The folder of module chats: empty, so no project instructions or config reach them.
	tableDir: string;
	// The folder of the second Groks beside a chat; their conversations are thrown away.
	asideDir: string;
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
		tableDir: path.join(dataDir, 'table'),
		asideDir: path.join(dataDir, 'aside'),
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

export const tmpRoot = (): string => path.join(tmpdir(), `yena-grok-${uid()}`);

// A one-run home for an API key: grok writes the key into its auth.json, which must not outlive the run or meet the login.
export function keyHome(): {home: string; grokHome: string; remove: () => void} {
	const root = tmpRoot();
	ensurePrivateDir(root);
	sweepHomes();
	const home = path.join(root, `key-${randomBytes(6).toString('hex')}`);
	ensurePrivateDir(home);
	return {home, grokHome: path.join(home, '.grok'), remove: () => removeHome(home)};
}

// Grok's sandbox leaves a folder and a file nobody may open in its home, and a folder that cannot be listed cannot be
// removed. A home that stays behind all the same must not fail what ran in it; its key goes first.
export function removeHome(home: string): void {
	const quietly = (work: () => void): void => {
		try {
			work();
		} catch {
			// the rest is still tried
		}
	};
	quietly(() => rmSync(path.join(home, '.grok', 'auth.json'), {force: true}));
	const open = (dir: string): void => {
		chmodSync(dir, 0o700);
		for (const e of readdirSync(dir, {withFileTypes: true})) if (e.isDirectory()) quietly(() => open(path.join(dir, e.name)));
	};
	quietly(() => open(home));
	quietly(() => rmSync(home, {recursive: true, force: true}));
}

const STALE_MS = 24 * 60 * 60 * 1000;

// Homes of runs that are over, left by a crash or by a version that could not remove them.
export function sweepHomes(now = Date.now()): void {
	let names: string[];
	try {
		names = readdirSync(tmpRoot());
	} catch {
		return;
	}
	for (const n of names) {
		const home = path.join(tmpRoot(), n);
		try {
			if (/^key-[0-9a-f]{12}$/.test(n) && now - lstatSync(home).mtimeMs > STALE_MS) removeHome(home);
		} catch {
			// gone already
		}
	}
}

// The console's MCP server is on the loopback interface, which no proxy reaches.
const noProxy = (env: NodeJS.ProcessEnv): void => {
	if (env['HTTPS_PROXY'] === undefined && env['HTTP_PROXY'] === undefined) return;
	const list = (env['NO_PROXY'] ?? '').split(',').filter(Boolean);
	if (!list.includes('127.0.0.1')) env['NO_PROXY'] = [...list, '127.0.0.1'].join(',');
};

const ENV_KEEP = ['PATH', 'LANG', 'LC_ALL', 'LC_CTYPE', 'TERM', 'TZ', 'SSL_CERT_FILE', 'SSL_CERT_DIR', 'NODE_EXTRA_CA_CERTS', 'HTTPS_PROXY', 'HTTP_PROXY', 'NO_PROXY'];

export function buildEnv(base: NodeJS.ProcessEnv, home: string, grokHome: string, opts: {apiKey?: string; profile?: string} = {}): NodeJS.ProcessEnv {
	const env: NodeJS.ProcessEnv = {};
	for (const k of ENV_KEEP) if (base[k] !== undefined) env[k] = base[k];
	noProxy(env);
	env['HOME'] = home;
	// Grok 1.0 asks the model for a one-line summary of every turn, which yena shows nowhere.
	env['GROK_TURN_SUMMARY'] = '0';
	env['GROK_HOME'] = grokHome;
	env['GROK_DISABLE_AUTOUPDATER'] = '1';
	env['RUST_LOG'] = 'off';
	if (opts.profile !== undefined) env['GROK_SANDBOX'] = opts.profile;
	if (opts.apiKey !== undefined) env['XAI_API_KEY'] = opts.apiKey;
	return env;
}

export type PolicyEnv = {
	paths: Paths;
	log: Logger;
	projects?: ProjectAccessReader;
	// The rules module; without it the chat gets no tools.
	rules?: RulesPolicy;
};

export async function withProjects(paths: Paths): Promise<ProjectAccessReader | undefined> {
	return loadProjectAccess(paths.dataDir, paths.hubDir);
}

// What the chat may touch, as the rules module decides it; grok only writes it into its config and sandbox profile.
export async function gatherPolicy(env: PolicyEnv, opts: {readOnly?: boolean} = {}): Promise<PolicyInput> {
	const {paths, log, projects, rules} = env;
	if (!rules) return TOOLS_OFF_INPUT;
	const policy = await rules.resolvePolicy({
		provider: 'grok',
		dataDir: paths.dataDir,
		projectDir: paths.projectDir,
		...(projects && {projects}),
		ownDenied: [paths.stateFile],
		...(opts.readOnly && {readOnly: true}),
	});
	if (policy.truncated) log.warn('rules expansion truncated');
	return {
		writable: policy.writable,
		readOnly: policy.readOnly,
		deny: policy.deny,
		askRead: policy.askRead,
		askWrite: policy.askWrite,
		...(policy.readOnlyChat && {readOnlyChat: true}),
	};
}

// No rules module: no tool runs, so nothing is listed.
export const TOOLS_OFF_INPUT: PolicyInput = {writable: [], readOnly: [], deny: [], askRead: [], askWrite: [], readOnlyChat: true, toolsOff: true};

// Whole at every moment: another chat may be starting and reading the file.
const writePrivate = (file: string, text: string): void => {
	const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
	writeFileSync(tmp, text, {mode: 0o600, flag: 'wx'});
	renameSync(tmp, file);
};

// Writes grok's config and sandbox profile into its home; done before every start, so a change of the isolated
// projects or the rules files reaches the next start.
export function writeGrokConfig(grokHome: string, input: PolicyInput, hooks?: Omit<HookConfig, 'script'>): void {
	ensurePrivateDir(grokHome);
	const script = path.join(grokHome, 'phantom-hook.sh');
	if (hooks) writePrivate(script, readFileSync(new URL('./phantom-hook.sh', import.meta.url), 'utf8'));
	writePrivate(path.join(grokHome, 'config.toml'), configToml(input, hooks && {...hooks, script}));
	writePrivate(path.join(grokHome, 'sandbox.toml'), sandboxToml(input));
	writePrivate(emptyFile(grokHome), '');
}

// What stands in for a denied file inside grok's mounts.
export const emptyFile = (grokHome: string): string => path.join(grokHome, 'empty');

// Grok keeps every conversation under the folder it ran in.
export function forgetAsides(paths: Paths): void {
	rmSync(path.join(paths.grokHome, 'sessions', encodeURIComponent(paths.asideDir)), {recursive: true, force: true});
}

export const MCP_TOOLS: readonly string[] = ['search_tool', 'use_tool'];

// An agent definition for `_meta` of session/new: this system prompt instead of grok's own, with the MCP tools or
// none. An empty list, or one with only unknown names, gives grok 1.0 all of its tools, so "none" is a list taken back.
export const agentMeta = (system: string, tools: 'mcp' | 'none'): Record<string, unknown> => ({
	agentProfile: {
		name: 'yena',
		description: 'yena',
		promptMode: 'full',
		promptBody: system,
		tools: MCP_TOOLS,
		...(tools === 'none' && {disallowedTools: MCP_TOOLS}),
		injectDefaultTools: false,
		discoverSkills: false,
	},
});

// Inside a writable folder, unless a rules file asks before that path is written.
export const editableIn = (roots: readonly string[], ask: readonly string[] = []) => (p: string): boolean => isInside(p, roots) && !isInside(p, ask);

export type SpawnSpec = {binary: string; cwd: string; env: NodeJS.ProcessEnv; model?: string; mounts?: string[]};

export function spawnAgent(spec: SpawnSpec): AgentProcess {
	const args = ['agent', ...(spec.model ? ['--model', spec.model] : []), 'stdio'];
	const [cmd, all] = spec.mounts ? ['bwrap', [...spec.mounts, '--', spec.binary, ...args]] : [spec.binary, args];
	return spawn(cmd, all, {cwd: spec.cwd, env: spec.env, stdio: ['pipe', 'pipe', 'pipe']}) as unknown as AgentProcess;
}

// Why grok's sandbox does not hold here, or undefined when it does. Grok goes on without it and tells only its event
// log, so grok is started with the chat's policy and nothing to do, and the log is read.
export async function sandboxProblem(binary: string, base: NodeJS.ProcessEnv, input: PolicyInput, timeoutMs = 15_000): Promise<string | undefined> {
	const home = keyHome();
	try {
		writeGrokConfig(home.grokHome, input);
		const env = buildEnv(base, home.home, home.grokHome, {profile: PROFILE});
		const proc = spawnAgent({binary, cwd: home.home, env, ...(process.platform === 'linux' && {mounts: bwrapArgs(input, emptyFile(home.grokHome))})});
		let stderr = '';
		const failed = await new Promise<string | undefined>(resolve => {
			const timer = setTimeout(() => {
				proc.kill('SIGKILL');
				resolve(undefined);
			}, timeoutMs);
			proc.once('error', err => {
				clearTimeout(timer);
				resolve((err as NodeJS.ErrnoException).code === 'ENOENT' ? 'bubblewrap is not installed' : err.name);
			});
			proc.once('exit', () => {
				clearTimeout(timer);
				resolve(undefined);
			});
			proc.stdin.on('error', () => undefined);
			proc.stdin.end();
			proc.stdout.resume();
			proc.stderr.on('data', (d: Buffer) => (stderr = (stderr + String(d)).slice(-4096)));
		});
		if (failed !== undefined) return failed;
		// Grok 1.0 keeps the log with the sessions, older ones in the home itself.
		const log = ['sessions', ''].map(d => path.join(home.grokHome, d, 'sandbox-events.jsonl')).find(f => existsSync(f));
		return log ? sandboxEvent(readFileSync(log, 'utf8')) : (/^error: (.+)$/m.exec(stderr)?.[1]?.slice(0, 200) ?? 'Grok did not apply its profile');
	} catch {
		return process.platform === 'linux' ? 'bubblewrap or Grok did not start' : 'Grok did not start';
	} finally {
		home.remove();
	}
}

export function sandboxEvent(log: string): string | undefined {
	const last = JSON.parse(log.trim().split('\n').at(-1) ?? '') as {enforced?: unknown; error?: unknown};
	if (last.enforced === true) return undefined;
	return typeof last.error === 'string' ? last.error.slice(0, 200) : 'it was not applied';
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
