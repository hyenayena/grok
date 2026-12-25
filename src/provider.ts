import {randomUUID} from 'node:crypto';
import path from 'node:path';
import type {CommandBridge, Credentials, Logger} from '../../../src/api.js';
import {API_KEY_ONLY, findApiKey, NoGrant, redactKeys} from './credentials.js';
import {
	isFollowUp,
	isInteractive,
	narrowReader,
	makeReveal,
	makeScrub,
	type AskEnv,
	type ChatEvent,
	type ChatProfile,
	type ChatProvider,
	type OpenedChat,
	type OpenEnv,
	type OpenRequest,
	type Origin,
	type TableEntry,
	type Workspace,
} from './deps/chat.js';
import {Aside} from './aside.js';
import {createJudge, JUDGE_TIMEOUT_MS, judgePrompt} from './auto.js';
import {
	agentMeta,
	buildEnv,
	editableIn,
	emptyFile,
	ensurePrivateDir,
	forgetAsides,
	gatherPolicy,
	isInstalled,
	keyHome,
	loginPresent,
	runtimeVersion,
	sandboxProblem,
	spawnAgent,
	tmpRoot,
	withProjects,
	writeGrokConfig,
	type Paths,
	type SpawnSpec,
} from './runtime.js';
import {createImageStore} from './images.js';
import {clearTheWay, createSweeper} from './placeholders.js';
import {ASK_PROFILE, bwrapArgs, NO_SANDBOX, PROFILE, sandboxToml, userDecides, type PolicyInput} from './policy.js';
import {GrokChatSession, type AgentProcess, type AuthMethod} from './session.js';
import {loadPhantom, type Phantom} from './deps/phantom.js';
import {openHookBox, type HookBox} from './hookbox.js';
import {phantomHook, POST_TOOLS, PRE_TOOLS, SHELL_TOOL_NAME} from './phantom.js';
import {loadRulesPolicy, NO_RULES_NOTICE, type RulesPolicy} from './deps/rules.js';
import {instructionsToEdit, readInstructions} from './instructions.js';
import {createSkills, skillRules} from './skills.js';
import {isModelId, NOT_IN_RECORD, Store} from './store.js';
import {checkTools, createTable, TABLE_SERVER} from './table.js';

export type ProviderDeps = {
	paths: Paths;
	store: Store;
	log: Logger;
	credentials?: Credentials;
	env: NodeJS.ProcessEnv;
	// The installed modules, for their skills.
	modules?: readonly {name: string; skill?: string}[];
	// Tests replace grok.
	spawn?: (spec: SpawnSpec) => AgentProcess;
	// Tests replace the start of grok that shows whether its sandbox holds.
	sandboxProblem?: (input: PolicyInput) => Promise<string | undefined>;
	// Tests replace the rules module (undefined: not installed).
	rules?: () => Promise<RulesPolicy | undefined>;
	// Tests replace the phantom module (undefined: not installed).
	phantom?: () => Promise<Phantom | undefined>;
	askTimeoutMs?: number;
};

export type Hub = {
	open: Map<GrokChatSession, {startedAt: number}>;
	// Chats that are starting: they count as open, and their session cannot be opened twice.
	opening: Set<{resume?: string}>;
	asking: AbortController | undefined;
};

export const createHub = (): Hub => ({open: new Map(), opening: new Set(), asking: undefined});

// As many as the claude module holds.
export const MAX_OPEN = 8;
export const MAX_WORKING = 4;

export const openSessions = (hub: Hub): GrokChatSession[] => [...hub.open.keys()].filter(s => s.state !== 'closed');

const ASK_THERE = 'That chat is open; ask there, or start a new one';
const ASK_TIMEOUT_MS = 5 * 60 * 1000;
const ASIDE_IDLE_MS = 10 * 60 * 1000;
const AGENT_TIMEOUT_MS = 3 * 60 * 1000;

const tableSystem = (profile: ChatProfile): string => `${profile.appendSystemPrompt}

The tools Agent and SendMessage are on the MCP server ${TABLE_SERVER}. Call them with use_tool: tool_name "${TABLE_SERVER}__Agent" with tool_input {"subagent_type": "<name>", "prompt": "<text>"}, and tool_name "${TABLE_SERVER}__SendMessage" with tool_input {"to": "<name>", "message": "<text>"}. These are their full schemas, so there is no need for search_tool.`;
// The chat a new one copies: all of it, or up to and with prompt `until`.
type ForkFrom = {source: string; until?: string; fork: {source: string; keep?: number; total: number}};

const NOT_INSTALLED = 'Grok Build is not installed. Run modules/grok/bin/install.';

// Fails closed: whatever is not known to be interactive (a missing or unexpected value included) is key-only.
const keyOnlyFor = (origin: Origin): boolean => !isInteractive(origin);

type Prepared = {
	auth: AuthMethod;
	account: string;
	home: string;
	grokHome: string;
	apiKey?: string;
	cleanup: () => void;
};

export function createGrokProvider(deps: ProviderDeps, hub: Hub): ChatProvider {
	const isOpen = (id: string | undefined): boolean =>
		id !== undefined && (openSessions(hub).some(s => s.sessionId === id) || [...hub.opening].some(o => o.resume === id));

	const admitTurn = (): void => {
		if (openSessions(hub).filter(s => s.state === 'running').length >= MAX_WORKING) {
			throw new Error(`${MAX_WORKING} chats are working right now, the most at once. Your message stays in the input; send it when one of them is done.`);
		}
	};
	const {paths, store, log} = deps;
	const redact = (text: string) => redactKeys(text);
	const scrub = makeScrub(redact);
	const reveal = makeReveal(redact);

	// Asked once for a policy; a failure is asked again with the next chat.
	let held: {policy: string; problem: Promise<string | undefined>} | undefined;
	const sandbox = async (input: PolicyInput): Promise<string | undefined> => {
		const policy = `${sandboxToml(input)}\n${bwrapArgs(input, '').join('\n')}`;
		if (held?.policy !== policy) held = {policy, problem: (deps.sandboxProblem ?? (p => sandboxProblem(paths.binary, deps.env, p)))(input)};
		const asked = held;
		const problem = await asked.problem;
		if (problem !== undefined && held === asked) held = undefined;
		return problem;
	};

	let phantomHooks: Parameters<typeof writeGrokConfig>[2];
	const promptAt = (id: string, uuid: string): {index: number; total: number} | undefined => {
		const all = store.prompts(id);
		const index = all.findIndex(p => p.uuid === uuid);
		return index < 0 ? undefined : {index, total: all.length};
	};

	const forkFrom = (source: string, until: string | undefined): ForkFrom => {
		const total = store.prompts(source).length;
		if (until === undefined) return {source, fork: {source, total}};
		const at = promptAt(source, until);
		if (!at) throw new Error(NOT_IN_RECORD);
		return {source, until, fork: {source, keep: at.index + 1, total}};
	};

	// The login for the user's own chats; an API key when there is no login or the run is not interactive.
	const prepare = async (keyOnly: boolean): Promise<Prepared> => {
		if (!isInstalled(paths)) throw new Error(NOT_INSTALLED);
		if (!keyOnly && loginPresent(paths)) {
			return {auth: 'cached_token', account: 'Grok login', home: paths.home, grokHome: paths.grokHome, cleanup: () => undefined};
		}
		const key = await findApiKey(deps.credentials, deps.env, log).catch((err: unknown) => {
			// Someone with no login needs the login first, not a grant for a key they may not have.
			if (!keyOnly && err instanceof NoGrant) throw new Error('Grok is not signed in. Run "grok login"; or, to use a stored xAI API key, allow it (only you can): account grant grok');
			throw err;
		});
		if (!key) throw new Error(keyOnly ? API_KEY_ONLY : 'Grok is not signed in. Run "grok login", or add an xAI API key: account add <name> --kind xai-key');
		const home = keyHome();
		return {auth: 'xai.api_key', account: key.account, home: home.home, grokHome: home.grokHome, apiKey: key.value, cleanup: home.remove};
	};

	const makeSession = async (prep: Prepared, opts: {resume?: string; model?: string; mode?: OpenRequest['mode']; readOnly?: boolean; record: boolean; notice: (text: string) => void; bridge?: CommandBridge; from?: ForkFrom; profile?: ChatProfile; table?: readonly TableEntry[]; workspace?: Workspace}) => {
		const rules = await (deps.rules ?? loadRulesPolicy)();
		if (!rules) {
			log.warn('rules module missing: tools off');
			opts.notice(NO_RULES_NOTICE);
		}
		const wide = await withProjects(paths);
		const projects = wide && narrowReader(wide, opts.workspace);
		const gathered = await gatherPolicy({paths, log, ...(projects && {projects}), ...(rules && {rules})});
		const problem = gathered.toolsOff ? undefined : await sandbox(gathered);
		if (problem !== undefined) {
			log.warn('grok sandbox unavailable');
			opts.notice(`Grok's sandbox cannot start (${redact(problem)}); the shell is off in this chat.`);
		}
		const policy = problem === undefined ? gathered : {...gathered, shell: false};
		// Without tools there is nothing to mask.
		const mounted = process.platform === 'linux' && problem === undefined && !policy.toolsOff;
		const phantom = opts.readOnly || opts.profile || policy.toolsOff ? undefined : await (deps.phantom ?? (() => loadPhantom(paths.dataDir, log)))();
		// Every start writes the one config of this home, so a chat without the hooks must not take them from the others.
		phantomHooks ??= phantom && {mark: phantom.mark, pre: PRE_TOOLS, post: POST_TOOLS, shell: SHELL_TOOL_NAME};
		writeGrokConfig(prep.grokHome, policy, phantomHooks);
		const env = buildEnv(deps.env, prep.home, prep.grokHome, {...(prep.apiKey !== undefined && {apiKey: prep.apiKey}), profile: problem !== undefined ? NO_SANDBOX : opts.readOnly || opts.profile ? ASK_PROFILE : PROFILE});
		const sweep = mounted && prep.grokHome === paths.grokHome ? createSweeper(prep.grokHome) : undefined;
		if (sweep) {
			const locked = await clearTheWay(prep.grokHome);
			if (locked.length > 0) {
				log.warn('grok home has folders it cannot read', {count: locked.length});
				opts.notice(`Grok will refuse shell commands in this chat: it cannot read ${locked.slice(0, 3).join(', ')} in its home (${prep.grokHome}). Delete what is named there, then open the chat again.`);
			}
		}
		let box: HookBox | undefined;
		if (phantom) {
			const answers = path.join(paths.dataDir, 'hooks');
			for (const dir of [tmpRoot(), answers]) ensurePrivateDir(dir);
			const scope = {cwd: paths.projectDir, writable: policy.readOnlyChat ? [] : policy.writable, readOnly: policy.readOnly, deny: policy.deny};
			box = openHookBox({requests: tmpRoot(), answers, answer: phantomHook(phantom, scope, log), log});
			const {cleanup} = prep;
			prep.cleanup = () => {
				box?.close();
				cleanup();
			};
		}
		const spawn = (spec: SpawnSpec) => {
			const proc = (deps.spawn ?? spawnAgent)(spec);
			// Its first answer comes from inside its sandbox, so its mounts are made.
			if (sweep) proc.stdout.once('data', () => sweep(proc.pid));
			return proc;
		};
		const record = opts.record;
		const {profile} = opts;
		const cwd = profile ? paths.tableDir : paths.projectDir;
		if (profile) ensurePrivateDir(paths.tableDir);
		const mounts = mounted && {mounts: bwrapArgs(policy, emptyFile(prep.grokHome))};
		// A second Grok beside this chat, with nothing writable and no tools. It takes the model of the chat.
		const aside = (system: string, o: {remembers: boolean; idleMs: number; timeoutMs: number}): Aside => {
			ensurePrivateDir(paths.asideDir);
			return new Aside({
				...o,
				spawn: () => spawn({binary: paths.binary, cwd: paths.asideDir, env: {...env, GROK_SANDBOX: problem !== undefined ? NO_SANDBOX : ASK_PROFILE}, ...(session.model !== undefined && {model: session.model}), ...mounts}),
				auth: {methodId: prep.auth},
				session: {cwd: paths.asideDir, mcpServers: [], _meta: agentMeta(system, 'none')},
				redact,
				log,
			});
		};
		const skills = opts.readOnly || profile || policy.toolsOff || !opts.bridge ? undefined : createSkills({hub: paths.hubDir, deny: policy.deny, ...(deps.modules && {modules: deps.modules})});
		const toEdit = opts.readOnly || profile || opts.workspace || policy.toolsOff || policy.readOnlyChat ? undefined : instructionsToEdit(paths.hubDir, [...policy.deny, ...policy.readOnly]);
		// `chat continue` goes back to the last ordinary chat the user wrote in, not to an empty one.
		const goBackTo = (id: string): void => {
			if (store.read().lastSessionId !== id) store.update({lastSessionId: id});
		};
		const session: GrokChatSession = new GrokChatSession({
			spawn: launch => spawn({binary: paths.binary, cwd, env: {...env, ...box?.env}, ...(launch.model !== undefined && {model: launch.model}), ...mounts}),
			cwd,
			auth: prep.auth,
			...(sweep && {shellRefused: () => sweep()}),
			...(profile?.loadInstructions !== false && {
				instructions: () => [readInstructions(paths.hubDir, policy.deny, opts.notice), skillRules(skills), phantom?.hint].filter(t => t !== undefined).join('\n\n') || undefined,
				instructionsOf: id => store.instructions(id),
			}),
			...(profile
				? {
						meta: agentMeta(tableSystem(profile), 'mcp'),
						table: createTable({
							profile,
							voice: name => aside(profile.agents[name]!.prompt, {remembers: true, idleMs: profile.keepAliveMs ?? ASIDE_IDLE_MS, timeoutMs: AGENT_TIMEOUT_MS}),
							redact,
							log,
							...(opts.table && {earlier: opts.table}),
						}),
					}
				: !opts.readOnly &&
					!policy.toolsOff && {
						auto: {
							judge: createJudge({
								voice: aside(
									judgePrompt({projectDir: cwd, writable: policy.readOnlyChat ? [] : policy.writable, ask: [...policy.askRead, ...policy.askWrite], sandboxed: problem === undefined}),
									{remembers: false, idleMs: ASIDE_IDLE_MS, timeoutMs: JUDGE_TIMEOUT_MS},
								),
								log,
							}),
							userDecides: userDecides(policy, cwd),
						},
					}),
			...(opts.resume && {resume: opts.resume}),
			...(opts.mode && {mode: opts.mode}),
			redact,
			log,
			images: createImageStore(path.join(paths.dataDir, 'images'), prep.grokHome),
			editable: editableIn(opts.readOnly || policy.readOnlyChat ? [] : policy.writable, policy.askWrite),
			...((opts.readOnly || policy.toolsOff) && {denyAll: true}),
			...(opts.model && {model: opts.model}),
			...(opts.bridge && {commandBridge: opts.bridge}),
			...(toEdit && {instructionsFile: toEdit}),
			...(skills && {skills}),
			...(!opts.readOnly && {admitTurn}),
			...(opts.from && {fork: opts.from.fork}),
			promptAt,
			hooks: {
				forked: id => opts.from && store.fork(opts.from.source, id, opts.from.until),
				session: (id, model) => {
					if (!record || profile) return;
					if (opts.resume || opts.from) goBackTo(id);
					if (model && isModelId(model)) store.update({lastModel: model});
				},
				user: (id, text) => {
					if (!record) return;
					store.user(id, text, randomUUID());
					if (!profile) goBackTo(id);
				},
				assistant: (id, text) => record && store.assistant(id, text),
				instructions: (id, mark) => record && store.setInstructions(id, mark),
				turnEnd: (id, outcome) => record && store.end(id, outcome),
			},
		});
		return session;
	};

	const runAsk = async (text: string, fresh: boolean, keyOnly: boolean, io: AskEnv): Promise<void> => {
		const prep = await prepare(keyOnly);
		const state = store.read();
		const resume = fresh || prep.auth !== 'cached_token' ? undefined : state.lastSessionId;
		if (isOpen(resume)) {
			prep.cleanup();
			throw new Error(ASK_THERE);
		}
		const session = await makeSession(prep, {...(resume && {resume}), ...(state.chatModel && {model: state.chatModel}), readOnly: true, record: prep.auth === 'cached_token', notice: io.print});
		const controller = hub.asking ?? new AbortController();
		const timer = setTimeout(() => controller.abort(), deps.askTimeoutMs ?? ASK_TIMEOUT_MS);
		timer.unref?.();
		const onAbort = () => controller.abort();
		io.signal?.addEventListener('abort', onAbort, {once: true});
		const parts: string[] = [];
		try {
			io.print('Asking yena (Grok)…');
			const outcome = await new Promise<{outcome: string; error?: string}>((resolve, reject) => {
				const off = session.subscribe((e: ChatEvent) => {
					if (e.type === 'ui' && e.event.kind === 'text') parts.push(e.event.text);
					if (e.type === 'turn-end') {
						off();
						resolve({outcome: e.outcome, ...(e.error !== undefined && {error: e.error})});
					}
				});
				controller.signal.addEventListener('abort', () => void session.interrupt(), {once: true});
				session.start().then(
					() => {
						if (controller.signal.aborted) throw new Error('The ask was stopped or timed out');
						session.send(text);
					},
				).catch((err: unknown) => {
					off();
					reject(err as Error);
				});
			});
			if (outcome.outcome !== 'ok') throw new Error(controller.signal.aborted ? 'The ask was stopped or timed out' : (outcome.error ?? `The ask ended: ${outcome.outcome}`));
			io.print(scrub(parts.join('\n\n')));
			io.print(scrub(`[session ${(session.sessionId ?? '').slice(0, 8)} · model ${session.model ?? 'unknown'} · ${prep.account}]`));
		} finally {
			clearTimeout(timer);
			io.signal?.removeEventListener('abort', onAbort);
			session.close();
			prep.cleanup();
		}
	};

	const provider: ChatProvider = {
		id: 'grok',
		label: 'Grok Build',
		modes: ['default', 'acceptEdits', 'plan', 'auto'],
		profiles: true,
		workspaces: true,
		redact,

		admit: async origin => {
			if (hub.asking) throw new Error('An ask is already running');
			if (keyOnlyFor(origin) && !(await findApiKey(deps.credentials, deps.env, log))) throw new Error(API_KEY_ONLY);
		},

		openingModel: async req => {
			const state = store.read();
			return req.model ?? state.chatModel ?? (req.fresh ? undefined : state.lastModel);
		},

		open: async (req: OpenRequest, io: OpenEnv): Promise<OpenedChat | undefined> => {
			if (hub.asking) throw new Error('An ask is already running');
			const {profile} = req;
			if (profile) checkTools(profile);
			const keyOnly = keyOnlyFor(req.origin);
			const prep = await prepare(keyOnly);
			const state = store.read();
			const viaLogin = prep.auth === 'cached_token';
			const wanted = req.resume ?? (req.fresh || profile ? undefined : state.lastSessionId);
			if (req.resume && !viaLogin) {
				prep.cleanup();
				throw new Error('A chat of the signed-in Grok cannot be resumed with an API key');
			}
			const resume = viaLogin ? wanted : undefined;
			const forking = req.fork === true && resume !== undefined;
			const model = req.model ?? state.chatModel;
			const opening = {...(resume && !forking && {resume})};
			let session: GrokChatSession;
			try {
				if (openSessions(hub).length + hub.opening.size >= MAX_OPEN) throw new Error(`${MAX_OPEN} chats are open here, the most at once; end one first`);
				if (!forking && isOpen(resume)) throw new Error('This chat is already open');
				if (openSessions(hub).length + hub.opening.size === 0) forgetAsides(paths);
				hub.opening.add(opening);
				session = await makeSession(prep, {
					...(profile && {profile, ...(req.table && {table: req.table})}),
					...(forking ? {from: forkFrom(resume, req.resumeAt)} : resume && {resume}),
					...(model && {model}),
					...(req.mode && {mode: req.mode}),
					record: viaLogin,
					notice: io.notice,
					...(io.commandBridge && {bridge: io.commandBridge}),
					...(req.workspace && {workspace: req.workspace}),
				});
				await session.start();
			} catch (err) {
				prep.cleanup();
				throw err;
			} finally {
				hub.opening.delete(opening);
			}
			if (resume) session.title = store.title(session.sessionId ?? resume);
			hub.open.set(session, {startedAt: Date.now()});
			log.info('chat opened', {auth: prep.auth, ...(profile && {profile: profile.id}), resumed: resume !== undefined, forked: forking, keyOnly});
			return {
				session,
				scrub,
				reveal,
				projectDir: paths.projectDir,
				...(session.model !== undefined && {model: session.model}),
				account: prep.account,
				...(resume && {resume}),
				detachedWhileRunning: () => false,
				admitSend: origin => {
					// With an API key follow-ups (a subchat's report, a watch's event) go in; the grok login takes only the user's
					// messages, as long as xAI's terms do not say more: there they wait for the user's next one.
					if (keyOnlyFor(origin) && !keyOnly && !(isFollowUp(origin) && !viaLogin)) throw new Error('The open chat does not take messages from unattended runs');
				},
				close: () => session.close(),
				flush: async () => {
					prep.cleanup();
					hub.open.delete(session);
				},
			};
		},

		lastSession: async () => store.read().lastSessionId,
		sessions: async limit => store.sessions(limit),
		history: async (id, opts) => store.history(id, opts?.limit, opts?.until),
		prompts: async id => store.prompts(id),
		detail: async id => store.detail(id),
		title: async id => store.title(id),
		rename: async (id, name) => {
			store.rename(id, name);
			for (const s of openSessions(hub)) if (s.sessionId === id) s.setTitle(name);
		},
		projectDir: () => paths.projectDir,

		running: async () => {
			const sessions = openSessions(hub).map(s => ({
				kind: 'chat' as const,
				where: 'local' as const,
				state: s.pendingPermissions.length > 0 ? ('waiting-permission' as const) : s.state === 'running' ? ('running' as const) : ('idle' as const),
				...(s.title && {title: scrub(s.title).slice(0, 80)}),
				...(s.sessionId && {session8: s.sessionId.slice(0, 8)}),
				startedAt: hub.open.get(s)!.startedAt,
				pid: process.pid,
				pending: s.pendingPermissions.length,
				queued: 0,
			}));
			return {sessions, starting: hub.opening.size > 0};
		},

		stop: async id => {
			const open = openSessions(hub);
			if (id === undefined) {
				if (hub.asking) {
					hub.asking.abort();
					return {kind: 'ask', via: 'signal'};
				}
				if (open.length === 0) return undefined;
				await Promise.all(open.map(s => s.interrupt()));
				return {kind: 'chat', via: 'signal'};
			}
			const found = open.filter(s => (s.sessionId ?? '').startsWith(id.toLowerCase()));
			if (found.length === 0) throw new Error(`No running session matches "${scrub(id).slice(0, 40)}". Usage: chat stop [session]`);
			if (found.length > 1) throw new Error(`Several running sessions match "${scrub(id).slice(0, 40)}"; give more of the id`);
			await found[0]!.interrupt();
			return {kind: 'chat', via: 'signal'};
		},

		commandHints: () => [...(openSessions(hub).at(-1)?.commands ?? [])],

		describe: async () => {
			const state = store.read();
			return [
				{label: 'Session', value: scrub(state.lastSessionId ?? '(none)')},
				{label: 'Model', value: scrub(state.lastModel ?? '(unknown)')},
				{label: 'Chat model', value: scrub(state.chatModel ?? 'default')},
				{label: 'Grok Build', value: isInstalled(paths) ? (runtimeVersion(paths) ?? 'installed') : '(not installed)'},
				{label: 'Signed in', value: loginPresent(paths) ? 'yes' : 'no'},
			];
		},

		ask: async (req, io) => {
			if (hub.asking) throw new Error('An ask is already running');
			// Taken before the first wait, so a second ask cannot start beside it.
			hub.asking = new AbortController();
			try {
				await runAsk(req.text, req.fresh, keyOnlyFor(req.origin), io);
			} finally {
				hub.asking = undefined;
			}
		},

		validModel: isModelId,
	};
	return provider;
}
