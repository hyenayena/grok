import path from 'node:path';
import {
	createImageStore,
	createKeys,
	ensurePrivateDir,
	NoGrant,
	PLAN_RULE,
	runtimeVersion,
	SKILL_TOOL,
	TABLE_SERVER,
	type AgentProcess,
	type ModelAdapter,
	type ModelEnv,
	type SignIn,
	type Skills,
} from './deps/connector.js';
import {loadPhantom, type Phantom} from './deps/phantom.js';
import {API_KEY, dialect, LOGIN} from './dialect.js';
import {openHookBox, type HookBox} from './hookbox.js';
import {phantomHook, POST_TOOLS, PRE_TOOLS, SHELL_TOOL_NAME} from './phantom.js';
import {clearTheWay, createSweeper} from './placeholders.js';
import {ASK_PROFILE, bwrapArgs, NO_SANDBOX, PROFILE, sandboxToml, type PolicyInput} from './policy.js';
import {
	agentMeta,
	buildEnv,
	forgetAsides,
	grokPaths,
	isInstalled,
	keyHome,
	loginPresent,
	mountsFor,
	sandboxProblem,
	spawnAgent,
	tmpRoot,
	writeGrokConfig,
	type SpawnSpec,
} from './runtime.js';

export const NOT_INSTALLED = 'Grok Build is not installed. Run modules/grok/bin/install.';
const API_KEY_ONLY = 'This run may use only an xAI API key, and none is stored. Add one: account add <name> --kind xai-key, then account secret <name> key';

// Grok refusing every command over a folder in its home it cannot look at (placeholders.ts).
export const SHELL_REFUSED = /\bspawn shell in .*Operation not permitted/;

const tableSystem = (prompt: string): string => `${prompt}

The tools Agent and SendMessage are on the MCP server ${TABLE_SERVER}. Call them with use_tool: tool_name "${TABLE_SERVER}__Agent" with tool_input {"subagent_type": "<name>", "prompt": "<text>"}, and tool_name "${TABLE_SERVER}__SendMessage" with tool_input {"to": "<name>", "message": "<text>"}. These are their full schemas, so there is no need for search_tool.`;

// Grok sees the tools of an MCP server only when it searches for them, so the list is in its system prompt too.
export const skillRules = (skills: Skills | undefined): string | undefined => {
	const list = skills?.list();
	return list && `Yena's skills: instructions for particular tasks. When a task fits one, first read it with yena's tool ${SKILL_TOOL}, then follow it: call use_tool with tool_name "<yena's server>__${SKILL_TOOL}" and tool_input {"name": "<skill>"}, no search_tool needed. They are shared by all of yena's assistants; there is no file to look for.\n\n${list}`;
};

export const PLAN_HINT = `${PLAN_RULE} Keep it with todo_write, whose list the user watches. When the user asks for 3 things or more, or you will change 2 files or more, call todo_write before any other tool, even when the work looks easy.`;

/** Tests replace grok, the start of it that shows whether its sandbox holds, and the phantom module. */
export type Seams = {
	spawn?: (spec: SpawnSpec) => AgentProcess;
	sandboxProblem?: (input: PolicyInput) => Promise<string | undefined>;
	phantom?: () => Promise<Phantom | undefined>;
};

export type GrokSignIn = SignIn & {home: string; grokHome: string; apiKey?: string};

export function createGrok({paths: base, log, env, credentials}: Omit<ModelEnv, 'busy' | 'store'>, seams: Seams = {}) {
	const paths = grokPaths(base);
	const keys = createKeys({id: 'grok', kind: 'xai-key', variable: 'XAI_API_KEY', ...(credentials && {credentials}), env, log});

	// Asked once for a policy; a failure is asked again with the next chat.
	let held: {policy: string; problem: Promise<string | undefined>} | undefined;
	const sandbox = async (input: PolicyInput): Promise<string | undefined> => {
		const policy = `${sandboxToml(input)}\n${bwrapArgs(input, '').join('\n')}`;
		if (held?.policy !== policy) held = {policy, problem: (seams.sandboxProblem ?? (p => sandboxProblem(paths.binary, env, p)))(input)};
		const asked = held;
		const problem = await asked.problem;
		if (problem !== undefined && held === asked) held = undefined;
		return problem;
	};

	// Every start writes the one config of this home, so a chat without the hooks must not take them from the others.
	let phantomHooks: Parameters<typeof writeGrokConfig>[2];

	// Grok's sandbox leaves closed folders in its home that would make it refuse the next shell command.
	const sweeperFor = async (grokHome: string, notice: (text: string) => void): Promise<ReturnType<typeof createSweeper>> => {
		const sweep = createSweeper(grokHome);
		const locked = await clearTheWay(grokHome);
		if (locked.length > 0) {
			log.warn('grok home has folders it cannot read', {count: locked.length});
			notice(`Grok will refuse shell commands in this chat: it cannot read ${locked.slice(0, 3).join(', ')} in its home (${grokHome}). Delete what is named there, then open the chat again.`);
		}
		return sweep;
	};

	const openHooks = (phantom: Phantom, policy: PolicyInput): HookBox => {
		const answers = path.join(paths.dataDir, 'hooks');
		for (const dir of [tmpRoot(), answers]) ensurePrivateDir(dir);
		const scope = {cwd: paths.projectDir, writable: policy.readOnlyChat ? [] : policy.writable, readOnly: policy.readOnly, deny: policy.deny};
		return openHookBox({requests: tmpRoot(), answers, answer: phantomHook(phantom, scope, log), log});
	};

	const adapter: ModelAdapter<GrokSignIn> = {
		id: 'grok',
		name: 'Grok',
		label: 'Grok Build',
		abilities: {tools: true, images: true},
		paths,
		dialect,
		redact: keys.redact,

		admit: async unattended => {
			if (unattended && !(await keys.find())) throw new Error(API_KEY_ONLY);
		},

		// The login for the user's own chats; an API key when there is no login or nobody is there.
		signIn: async unattended => {
			if (!isInstalled(paths)) throw new Error(NOT_INSTALLED);
			if (!unattended && loginPresent(paths)) {
				// The login takes only the user's messages, as long as xAI's terms do not say more: follow-ups wait for the next one.
				return {auth: {methodId: LOGIN}, account: 'Grok login', followUps: false, home: paths.home, grokHome: paths.grokHome};
			}
			const key = await keys.find().catch((err: unknown) => {
				// Someone with no login needs the login first, not a grant for a key they may not have.
				if (!unattended && err instanceof NoGrant) throw new Error('Grok is not signed in. Run "grok login"; or, to use a stored xAI API key, allow it (only you can): account grant grok');
				throw err;
			});
			if (!key) throw new Error(unattended ? API_KEY_ONLY : 'Grok is not signed in. Run "grok login", or add an xAI API key: account add <name> --kind xai-key');
			const {home, grokHome, remove} = keyHome();
			return {
				auth: {methodId: API_KEY},
				account: key.account,
				notKept: 'A chat of the signed-in Grok cannot be resumed with an API key',
				followUps: true,
				home,
				grokHome,
				apiKey: key.value,
				close: remove,
			};
		},

		prepare: async ({home, grokHome, apiKey}, plan) => {
			const {kind, profile, cwd, notice, skills} = plan;
			const {toolsOff} = plan.policy;
			const problem = toolsOff ? undefined : await sandbox(plan.policy);
			if (problem !== undefined) {
				log.warn('grok sandbox unavailable', {problem});
				notice(`Grok's sandbox cannot start (${keys.redact(problem)}); the shell is off in this chat.`);
			}
			const policy: PolicyInput = problem === undefined ? plan.policy : {...plan.policy, shell: false};
			const phantom = kind !== 'chat' || toolsOff ? undefined : await (seams.phantom ?? (() => loadPhantom(paths.dataDir, log)))();
			phantomHooks ??= phantom && {mark: phantom.mark, pre: PRE_TOOLS, post: POST_TOOLS, shell: SHELL_TOOL_NAME};
			writeGrokConfig(grokHome, policy, phantomHooks);
			const own = buildEnv(env, home, grokHome, {...(apiKey !== undefined && {apiKey}), profile: problem !== undefined ? NO_SANDBOX : kind === 'chat' ? PROFILE : ASK_PROFILE});
			// Without tools there is nothing to mask.
			const mounted = process.platform === 'linux' && problem === undefined && !toolsOff;
			const mounts = mounted && mountsFor(policy, grokHome, paths.binary);
			const sweep = mounted && grokHome === paths.grokHome ? await sweeperFor(grokHome, notice) : undefined;
			const box = phantom && openHooks(phantom, policy);
			const start = (spec: Omit<SpawnSpec, 'binary' | 'mounts' | 'model'>, model: string | undefined): AgentProcess => {
				const proc = (seams.spawn ?? spawnAgent)({binary: paths.binary, ...spec, ...(model !== undefined && {model}), ...mounts});
				// Its first answer comes from inside its sandbox, so its mounts are made.
				if (sweep) proc.stdout.once('data', () => sweep(proc.pid));
				return proc;
			};
			return {
				sandboxed: problem === undefined,
				start: ({model}) => start({cwd, env: {...own, ...box?.env}}, model),
				second: ({system, model}) => ({
					spawn: () => start({cwd: paths.asideDir, env: {...own, GROK_SANDBOX: problem !== undefined ? NO_SANDBOX : ASK_PROFILE}}, model),
					session: {cwd: paths.asideDir, mcpServers: [], _meta: agentMeta(system, 'none')},
				}),
				...(profile && {meta: agentMeta(tableSystem(profile.appendSystemPrompt), 'mcp')}),
				...(profile?.loadInstructions !== false && {
					instructions: () => [kind === 'chat' && !toolsOff ? PLAN_HINT : undefined, plan.instructions(), skillRules(skills), phantom?.hint].filter(t => t !== undefined).join('\n\n') || undefined,
				}),
				...(sweep && {
					toolText: (text: string) => {
						if (SHELL_REFUSED.test(text)) sweep();
					},
				}),
				images: createImageStore({dir: path.join(paths.dataDir, 'images'), from: grokHome, name: 'grok'}),
				close: () => box?.close(),
			};
		},

		idle: () => forgetAsides(paths),
		describe: () => [
			{label: 'Grok Build', value: isInstalled(paths) ? (runtimeVersion(paths.moduleDir) ?? 'installed') : '(not installed)'},
			{label: 'Signed in', value: loginPresent(paths) ? 'yes' : 'no'},
		],
	};
	return {adapter, paths, keys};
}
