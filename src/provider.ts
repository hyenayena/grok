import {randomUUID} from 'node:crypto';
import path from 'node:path';
import type {Credentials, Logger} from '../../../src/api.js';
import {API_KEY_ONLY, findApiKey, redactKeys} from './credentials.js';
import {
	isInteractive,
	makeReveal,
	makeScrub,
	type AskEnv,
	type ChatEvent,
	type ChatProvider,
	type OpenedChat,
	type OpenEnv,
	type OpenRequest,
	type Origin,
} from './deps/chat.js';
import {
	buildEnv,
	editableIn,
	gatherPolicy,
	isInstalled,
	keyHome,
	loginPresent,
	runtimeVersion,
	spawnAgent,
	withProjects,
	writeGrokConfig,
	type Paths,
} from './runtime.js';
import {createImageStore} from './images.js';
import {GrokChatSession, type AgentProcess, type AuthMethod} from './session.js';
import {loadRulesPolicy, NO_RULES_NOTICE, type RulesPolicy} from './deps/rules.js';
import {isModelId, Store} from './store.js';

export type ProviderDeps = {
	paths: Paths;
	store: Store;
	log: Logger;
	credentials?: Credentials;
	env: NodeJS.ProcessEnv;
	// Tests replace grok.
	spawn?: (spec: {binary: string; cwd: string; env: NodeJS.ProcessEnv; model?: string}) => AgentProcess;
	// Tests replace the rules module (undefined: not installed).
	rules?: () => Promise<RulesPolicy | undefined>;
	askTimeoutMs?: number;
};

export type Hub = {
	open: {session: GrokChatSession; keyOnly: boolean; startedAt: number} | undefined;
	asking: AbortController | undefined;
};

const ASK_TIMEOUT_MS = 5 * 60 * 1000;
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
	const {paths, store, log} = deps;
	const redact = (text: string) => redactKeys(text);
	const scrub = makeScrub(redact);
	const reveal = makeReveal(redact);

	// The login for the user's own chats; an API key when there is no login or the run is not interactive.
	const prepare = async (keyOnly: boolean): Promise<Prepared> => {
		if (!isInstalled(paths)) throw new Error(NOT_INSTALLED);
		if (!keyOnly && loginPresent(paths)) {
			return {auth: 'cached_token', account: 'Grok login', home: paths.home, grokHome: paths.grokHome, cleanup: () => undefined};
		}
		const key = await findApiKey(deps.credentials, deps.env, log);
		if (!key) throw new Error(keyOnly ? API_KEY_ONLY : 'Grok is not signed in. Run "grok login", or add an xAI API key: account add <name> xai-key');
		const home = keyHome();
		return {auth: 'xai.api_key', account: key.account, home: home.home, grokHome: home.grokHome, apiKey: key.value, cleanup: home.remove};
	};

	const makeSession = async (prep: Prepared, opts: {resume?: string; model?: string; mode?: OpenRequest['mode']; readOnly?: boolean; record: boolean; notice: (text: string) => void}) => {
		const rules = await (deps.rules ?? loadRulesPolicy)();
		if (!rules) {
			log.warn('rules module missing: tools off');
			opts.notice(NO_RULES_NOTICE);
		}
		const policy = await gatherPolicy({paths, log, projects: await withProjects(paths), ...(rules && {rules})}, {...(opts.readOnly && {readOnly: true})});
		writeGrokConfig(prep.grokHome, policy);
		const env = buildEnv(deps.env, prep.home, prep.grokHome, prep.apiKey);
		const spawn = deps.spawn ?? spawnAgent;
		const record = opts.record;
		return new GrokChatSession({
			spawn: () => spawn({binary: paths.binary, cwd: paths.projectDir, env, ...(opts.model && {model: opts.model})}),
			cwd: paths.projectDir,
			auth: prep.auth,
			...(opts.resume && {resume: opts.resume}),
			...(opts.mode && {mode: opts.mode}),
			redact,
			log,
			images: createImageStore(path.join(paths.dataDir, 'images'), prep.grokHome),
			editable: editableIn(policy.readOnlyChat ? [] : policy.writable),
			...((opts.readOnly || policy.toolsOff) && {denyAll: true}),
			hooks: {
				session: (id, model) => {
					if (!record) return;
					store.update({lastSessionId: id, ...(model && isModelId(model) && {lastModel: model})});
				},
				user: (id, text) => record && store.user(id, text, randomUUID()),
				assistant: (id, text) => record && store.assistant(id, text),
				turnEnd: (id, outcome) => record && store.end(id, outcome),
			},
		});
	};

	const runAsk = async (text: string, fresh: boolean, keyOnly: boolean, io: AskEnv): Promise<void> => {
		const prep = await prepare(keyOnly);
		const state = store.read();
		const resume = fresh || prep.auth !== 'cached_token' ? undefined : state.lastSessionId;
		const session = await makeSession(prep, {...(resume && {resume}), ...(state.chatModel && {model: state.chatModel}), readOnly: true, record: prep.auth === 'cached_token', notice: io.print});
		const controller = new AbortController();
		hub.asking = controller;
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
					() => session.send(text),
					err => {
						off();
						reject(err);
					},
				);
			});
			if (outcome.outcome !== 'ok') throw new Error(controller.signal.aborted ? 'The ask was stopped or timed out' : (outcome.error ?? `The ask ended: ${outcome.outcome}`));
			io.print(scrub(parts.join('\n\n')));
			io.print(scrub(`[session ${(session.sessionId ?? '').slice(0, 8)} · model ${session.model ?? 'unknown'} · ${prep.account}]`));
		} finally {
			clearTimeout(timer);
			io.signal?.removeEventListener('abort', onAbort);
			hub.asking = undefined;
			session.close();
			prep.cleanup();
		}
	};

	const provider: ChatProvider = {
		id: 'grok',
		label: 'Grok Build',
		modes: ['default', 'acceptEdits', 'plan'],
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
			if (hub.open && hub.open.session.state !== 'closed') throw new Error('A chat is already open');
			if (req.profile) throw new Error('Grok does not run module chats yet');
			const keyOnly = keyOnlyFor(req.origin);
			const prep = await prepare(keyOnly);
			const state = store.read();
			const viaLogin = prep.auth === 'cached_token';
			const wanted = req.resume ?? (req.fresh ? undefined : state.lastSessionId);
			if (req.resume && !viaLogin) {
				prep.cleanup();
				throw new Error('A chat of the signed-in Grok cannot be resumed with an API key');
			}
			const resume = viaLogin ? wanted : undefined;
			const model = req.model ?? state.chatModel;
			let session: GrokChatSession;
			try {
				session = await makeSession(prep, {...(resume && {resume}), ...(model && {model}), ...(req.mode && {mode: req.mode}), record: viaLogin, notice: io.notice});
				await session.start();
			} catch (err) {
				prep.cleanup();
				throw err;
			}
			if (resume) session.title = store.title(resume);
			hub.open = {session, keyOnly, startedAt: Date.now()};
			log.info('chat opened', {auth: prep.auth, resumed: resume !== undefined, keyOnly});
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
					if (keyOnlyFor(origin) && !keyOnly) throw new Error('The open chat does not take messages from unattended runs');
				},
				close: () => session.close(),
				flush: async () => {
					prep.cleanup();
					if (hub.open?.session === session) hub.open = undefined;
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
			if (hub.open?.session.sessionId === id) hub.open.session.setTitle(name);
		},
		projectDir: () => paths.projectDir,

		running: async () => {
			const open = hub.open;
			if (!open || open.session.state === 'closed') return {sessions: [], starting: false};
			const s = open.session;
			return {
				sessions: [
					{
						kind: 'chat',
						where: 'local',
						state: s.pendingPermissions.length > 0 ? 'waiting-permission' : s.state === 'running' ? 'running' : 'idle',
						...(s.title && {title: scrub(s.title).slice(0, 80)}),
						...(s.sessionId && {session8: s.sessionId.slice(0, 8)}),
						startedAt: open.startedAt,
						pid: process.pid,
						pending: s.pendingPermissions.length,
						queued: 0,
					},
				],
				starting: false,
			};
		},

		stop: async id => {
			if (hub.asking) {
				hub.asking.abort();
				return {kind: 'ask', via: 'signal'};
			}
			const open = hub.open;
			if (!open || open.session.state === 'closed') return undefined;
			if (id !== undefined && !(open.session.sessionId ?? '').startsWith(id.toLowerCase())) {
				throw new Error(`No running session matches "${scrub(id).slice(0, 40)}". Usage: chat stop [session]`);
			}
			await open.session.interrupt();
			return {kind: 'chat', via: 'signal'};
		},

		commandHints: () => (hub.open && hub.open.session.state !== 'closed' ? [...hub.open.session.commands] : []),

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
			if (hub.open && hub.open.session.state !== 'closed') throw new Error('A chat is open; ask there');
			await runAsk(req.text, req.fresh, keyOnlyFor(req.origin), io);
		},

		validModel: isModelId,
	};
	return provider;
}
