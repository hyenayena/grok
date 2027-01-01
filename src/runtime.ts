import {spawn} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {chmodSync, existsSync, lstatSync, readdirSync, readFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {cleanEnv, ensurePrivateDir, type AgentProcess, type ModelPaths} from './deps/connector.js';
import {writeFileAtomicSync} from './deps/host.js';
import {bwrapArgs, configToml, PROFILE, sandboxToml, type HookConfig, type PolicyInput} from './policy.js';

// An API-key run gets a home of its own in /tmp instead of `home` and `grokHome`.
export type Paths = ModelPaths & {binary: string; grokHome: string};

export const grokPaths = (base: ModelPaths): Paths => ({...base, binary: path.join(base.moduleDir, '.runtime', 'grok'), grokHome: path.join(base.home, '.grok')});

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
			// quiet: the rest is still tried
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
		// quiet: there is no such folder before the first run
		return;
	}
	for (const n of names) {
		const home = path.join(tmpRoot(), n);
		try {
			if (/^key-[0-9a-f]{12}$/.test(n) && now - lstatSync(home).mtimeMs > STALE_MS) removeHome(home);
		} catch {
			// quiet: it is gone already
		}
	}
}

export function buildEnv(base: NodeJS.ProcessEnv, home: string, grokHome: string, opts: {apiKey?: string; profile?: string} = {}): NodeJS.ProcessEnv {
	return cleanEnv(base, {
		HOME: home,
		// Grok 1.0 asks the model for a one-line summary of every turn, which yena shows nowhere.
		GROK_TURN_SUMMARY: '0',
		GROK_HOME: grokHome,
		GROK_DISABLE_AUTOUPDATER: '1',
		RUST_LOG: 'off',
		...(opts.profile !== undefined && {GROK_SANDBOX: opts.profile}),
		...(opts.apiKey !== undefined && {XAI_API_KEY: opts.apiKey}),
	});
}

// Writes grok's config and sandbox profile into its home; done before every start, so a change of the isolated
// projects or the rules files reaches the next start.
export function writeGrokConfig(grokHome: string, input: PolicyInput, hooks?: Omit<HookConfig, 'script'>): void {
	ensurePrivateDir(grokHome);
	const script = path.join(grokHome, 'phantom-hook.sh');
	if (hooks) writeFileAtomicSync(script, readFileSync(new URL('./phantom-hook.sh', import.meta.url), 'utf8'));
	writeFileAtomicSync(path.join(grokHome, 'config.toml'), configToml(input, hooks && {...hooks, script}));
	writeFileAtomicSync(path.join(grokHome, 'sandbox.toml'), sandboxToml(input));
	writeFileAtomicSync(emptyFile(grokHome), '');
	// Other chats may run from it: a mount stays on the file it was made on, so it is not written anew.
	if (!existsSync(programFile(grokHome))) writeFileAtomicSync(programFile(grokHome), '');
}

// What stands in for a denied file inside grok's mounts.
export const emptyFile = (grokHome: string): string => path.join(grokHome, 'empty');

// Where grok's program is mounted inside its mounts; outside of them the file is empty.
export const programFile = (grokHome: string): string => path.join(grokHome, 'grok-program');

/** The mounts of a start and the name grok has inside them. */
export const mountsFor = (input: PolicyInput, grokHome: string, binary: string): Required<Pick<SpawnSpec, 'mounts' | 'binary'>> => {
	const program = programFile(grokHome);
	return {binary: program, mounts: bwrapArgs(input, emptyFile(grokHome), {from: binary, to: program})};
};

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
		const proc = spawnAgent({binary, cwd: home.home, env, ...(process.platform === 'linux' && mountsFor(input, home.grokHome, binary))});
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
			// quiet: it ended before its input, which its exit tells
			proc.stdin.on('error', () => undefined);
			proc.stdin.end();
			proc.stdout.resume();
			proc.stderr.on('data', (d: Buffer) => (stderr = (stderr + String(d)).slice(-4096)));
		});
		if (failed !== undefined) return failed;
		// Grok 1.0 keeps the log with the sessions, older ones in the home itself.
		const log = ['sessions', ''].map(d => path.join(home.grokHome, d, 'sandbox-events.jsonl')).find(f => existsSync(f));
		return log ? sandboxEvent(readFileSync(log, 'utf8')) : (/^(?:error|bwrap): (.+)$/m.exec(stderr)?.[1]?.slice(0, 200) ?? 'Grok did not apply its profile');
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

// Signed in when grok's auth.json holds a session (not only a stored API key, which lives in a key run's own home).
export function loginPresent(paths: Paths): boolean {
	try {
		const raw = JSON.parse(readFileSync(path.join(paths.grokHome, 'auth.json'), 'utf8')) as unknown;
		return typeof raw === 'object' && raw !== null && Object.keys(raw).length > 0;
	} catch {
		return false;
	}
}
