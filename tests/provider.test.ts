import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, unlinkSync, utimesSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {after, test} from 'node:test';
import type {CredentialAccount, Credentials} from '../../../src/api.js';
import {createGrok} from '../src/adapter.js';
import {keyHome, grokPaths, sandboxEvent, sandboxProblem, type SpawnSpec} from '../src/runtime.js';
import {createHub, createModelCommand, createModelProvider, modelPaths, setChatLimit, Store, type ChatProfile, type ChatSession, type OpenedChat, type UiEvent} from '../src/deps/testing.js';
import type {Phantom} from '../src/deps/phantom.js';
import {grokCommand} from '../src/commands.js';
import {FakeAgent, fakeBridge, mcp, noopLog, tick} from './helpers.js';

const KEY = 'xai-' + 'K3y'.repeat(10);

const setup = (opts: {phantom?: Phantom; noGrant?: boolean; login?: boolean; key?: boolean; noRules?: boolean; problem?: string; onPrompt?: (agent: FakeAgent) => void; onAgent?: (agent: FakeAgent) => void} = {}) => {
	const root = mkdtempSync(path.join(tmpdir(), 'grok-provider-'));
	const moduleDir = path.join(root, 'modules', 'grok');
	mkdirSync(path.join(moduleDir, '.runtime'), {recursive: true});
	writeFileSync(path.join(moduleDir, '.runtime', 'grok'), '');
	const dataDir = path.join(root, 'data', 'grok');
	mkdirSync(dataDir, {recursive: true});
	const paths = grokPaths(modelPaths(dataDir, moduleDir));
	if (opts.login) {
		mkdirSync(paths.grokHome, {recursive: true});
		writeFileSync(path.join(paths.grokHome, 'auth.json'), JSON.stringify({session: 'x'}));
	}
	const accounts: CredentialAccount[] = opts.key ? [{name: 'mykey', kind: 'xai-key', fields: {}, secrets: ['key'], disabled: false, missing: []}] : [];
	const credentials: Credentials = {
		available: () => true,
		grants: async () => [],
		list: async () => {
			if (opts.noGrant) throw Object.assign(new Error('no access'), {code: 'CREDENTIAL_ACCESS'});
			return accounts;
		},
		read: async () => KEY,
		write: async () => undefined,
		create: async () => accounts[0]!,
		remove: async () => undefined,
	};
	const store = new Store(paths.stateFile, paths.historyDir);
	const agents: FakeAgent[] = [];
	const spawns: SpawnSpec[] = [];
	const hub = createHub();
	const env = {paths, store, log: noopLog, credentials, env: {PATH: '/bin', ANTHROPIC_API_KEY: 'sk-ant-secret'}};
	const made = createGrok(
		env,
		{
			sandboxProblem: async () => opts.problem,
			phantom: async () => opts.phantom,
			spawn: spec => {
				spawns.push(spec);
				const agent = new FakeAgent(`sess-${agents.length + 1}`);
				opts.onAgent?.(agent);
				agent.handlers['session/prompt'] = (_p, msg) => {
					opts.onPrompt?.(agent);
					agent.update({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: `answer to ${_p.prompt.at(-1).text}`}});
					setTimeout(() => agent.reply(msg.id!, {stopReason: 'end_turn'}), 2);
					return undefined;
				};
				agents.push(agent);
				return agent.process();
			},
		},
	);
	const provider = createModelProvider(made.adapter, {store, log: noopLog, ...(opts.noRules && {rules: async () => undefined})}, hub);
	const command = createModelCommand(made.adapter, {store, hub, log: noopLog}, grokCommand({...env, busy: () => false}, made));
	return {provider, command, paths, store, agents, spawns, hub};
};

const say = (session: ChatSession, text: string): Promise<void> =>
	new Promise(resolve => {
		const off = session.subscribe(e => {
			if (e.type !== 'turn-end') return;
			off();
			resolve();
		});
		session.send(text);
	});

const io = {print: () => undefined, notice: () => undefined, wait: async () => true};

test('the user chat runs on the login, with yena-only config and a clean environment', async () => {
	const {provider, paths, agents, spawns, store} = setup({login: true, key: true});
	const opened = await provider.open({origin: 'user', fresh: true}, io);
	assert.ok(opened);
	assert.equal(agents[0]!.received[1]!.params.methodId, 'cached_token');
	assert.equal(opened.account, 'Grok login');
	const env = spawns[0]!.env;
	assert.equal(env['GROK_HOME'], paths.grokHome);
	assert.equal(env['XAI_API_KEY'], undefined);
	assert.equal(env['ANTHROPIC_API_KEY'], undefined);
	const config = readFileSync(path.join(paths.grokHome, 'config.toml'), 'utf8');
	assert.match(config, /profile = "yena"/);
	assert.ok(existsSync(path.join(paths.grokHome, 'sandbox.toml')));
	assert.equal(store.read().lastSessionId, undefined, '`chat continue` does not go back to a chat nobody wrote in');
	await say(opened.session, 'hi');
	assert.equal(store.read().lastSessionId, 'sess-1');
	await assert.rejects(provider.open({origin: 'user', fresh: false}, io), /This chat is already open/);
	for (const origin of ['unattended', 'report', 'event'] as const) assert.throws(() => opened.admitSend(origin), /does not take messages from unattended runs/);
	opened.close();
	await opened.flush();
});

test('an unattended run uses only the key, in a home of its own that is removed after', async () => {
	const {provider, paths, agents, spawns} = setup({login: true, key: true});
	await provider.admit('unattended');
	const opened = await provider.open({origin: 'unattended', fresh: false}, io);
	assert.ok(opened);
	assert.equal(agents[0]!.received[1]!.params.methodId, 'xai.api_key');
	const env = spawns[0]!.env;
	assert.equal(env['XAI_API_KEY'], KEY);
	assert.notEqual(env['GROK_HOME'], paths.grokHome);
	const home = env['HOME']!;
	assert.ok(existsSync(home));
	assert.equal(agents[0]!.received[2]!.method, 'session/new', 'a key run never resumes the login session');
	opened.close();
	await opened.flush();
	assert.ok(!existsSync(home));
	assert.equal(provider.redact(`key ${KEY}`), 'key [xai key]');
});

test('without a key an unattended run is refused; without a login the user chat falls back to the key', async () => {
	const none = setup({login: true, key: false});
	await assert.rejects(none.provider.admit('unattended'), /only an xAI API key/);
	await assert.rejects(none.provider.open({origin: 'module', fresh: true}, io), /only an xAI API key/);

	const keyOnly = setup({login: false, key: true});
	const opened = await keyOnly.provider.open({origin: 'user', fresh: true}, io);
	assert.ok(opened);
	assert.equal(keyOnly.agents[0]!.received[1]!.params.methodId, 'xai.api_key');
	opened.close();
	await opened.flush();

	const nothing = setup({});
	await assert.rejects(nothing.provider.open({origin: 'user', fresh: true}, io), /not signed in/);

	const closed = setup({noGrant: true});
	await assert.rejects(closed.provider.open({origin: 'user', fresh: true}, io), /not signed in\. Run "grok login".*account grant grok/);
	await assert.rejects(closed.provider.open({origin: 'module', fresh: true}, io), /^Error: grok may not use stored credentials/);
});

test('without the rules module the chat only talks: every tool refused and it says so', async () => {
	const notices: string[] = [];
	let permission: unknown;
	const {provider, paths} = setup({
		login: true,
		noRules: true,
		onPrompt: agent =>
			void agent
				.ask('session/request_permission', {
					sessionId: 'sess-1',
					toolCall: {toolCallId: 'r', title: 'read', kind: 'read'},
					options: [
						{optionId: 'y', name: 'Allow', kind: 'allow_once'},
						{optionId: 'n', name: 'Reject', kind: 'reject_once'},
					],
				})
				.then(r => (permission = r.result)),
	});
	const opened = await provider.open({origin: 'user', fresh: true}, {print: () => undefined, notice: t => void notices.push(t), wait: async () => true});
	assert.ok(opened);
	assert.match(notices[0]!, /rules module is not installed/);
	const config = readFileSync(path.join(paths.grokHome, 'config.toml'), 'utf8');
	assert.match(config, /\[permission\]\ndeny = \["\*"\]\nask = \[\]/);
	assert.match(readFileSync(path.join(paths.grokHome, 'sandbox.toml'), 'utf8'), /read_write = \[\]/);
	opened.session.send('hi');
	while (permission === undefined) await new Promise(r => setTimeout(r, 2));
	assert.deepEqual(permission, {outcome: {outcome: 'selected', optionId: 'n'}});
	opened.close();
	await opened.flush();
});

test('ask: a read-only one-shot that prints the answer and records it', async () => {
	const {provider, paths, store, spawns} = setup({login: true});
	const lines: string[] = [];
	await provider.ask({origin: 'user', text: 'what is up', fresh: true}, {print: t => lines.push(t)});
	assert.ok(lines.includes('answer to what is up'));
	assert.match(lines.at(-1)!, /^\[session sess-1 · model grok-4.6 · Grok login\]$/);
	assert.equal(spawns[0]!.env['GROK_SANDBOX'], 'yena-ask');
	assert.match(readFileSync(path.join(paths.grokHome, 'sandbox.toml'), 'utf8'), /\[profiles\.yena-ask\]\nextends = "read-only"\nread_write = \[\]/);
	assert.deepEqual(store.history('sess-1'), [
		{role: 'user', text: 'what is up'},
		{role: 'assistant', text: 'answer to what is up'},
	]);
});

test('sessions, history, rename and the chat model', async () => {
	const {provider, store, spawns} = setup({login: true});
	store.update({chatModel: 'grok-4.5'});
	assert.equal(await provider.openingModel!({origin: 'user', fresh: true}), 'grok-4.5');
	const opened = await provider.open({origin: 'user', fresh: true}, io);
	assert.equal(spawns[0]!.model, 'grok-4.5');
	opened!.session.send('hello');
	while (opened!.session.state === 'running') await new Promise(r => setTimeout(r, 2));
	await provider.rename('sess-1', 'Greeting');
	assert.equal(opened!.session.title, 'Greeting');
	const list = await provider.sessions(5);
	assert.equal(list[0]!.title, 'Greeting');
	assert.equal((await provider.running()).sessions.length, 1);
	opened!.close();
	await opened!.flush();
	assert.equal((await provider.running()).sessions.length, 0);
	assert.equal(provider.validModel('grok-4.6'), true);
	assert.equal(provider.validModel('rm -rf'), false);
});

const idle = async (session: {state: string}): Promise<void> => {
	while (session.state === 'running') await tick(2);
};

const hold = (agent: FakeAgent): void => {
	agent.handlers['session/prompt'] = () => undefined;
	agent.events.on('session/cancel', () => agent.reply(agent.received.filter(m => m.method === 'session/prompt').at(-1)!.id!, {stopReason: 'cancelled'}));
};

test('chats run side by side: their own answers, as many at work as the user allows, stopped one by one', async () => {
	const {provider, agents, hub} = setup({login: true});
	const chats: OpenedChat[] = [];
	for (let i = 0; i < 8; i++) chats.push((await provider.open({origin: 'user', fresh: true}, io))!);
	chats[0]!.session.send('one');
	chats[1]!.session.send('two');
	await Promise.all([idle(chats[0]!.session), idle(chats[1]!.session)]);
	assert.deepEqual((await provider.history('sess-1')).map(m => m.text), ['one', 'answer to one']);
	assert.deepEqual((await provider.history('sess-2')).map(m => m.text), ['two', 'answer to two']);

	agents.forEach(hold);
	setChatLimit(4);
	after(() => setChatLimit(undefined));
	for (let i = 0; i < 4; i++) chats[i]!.session.send('work');
	assert.throws(() => chats[5]!.session.send('more'), /4 chats are working right now/);
	assert.equal(chats[5]!.session.state, 'idle');
	const running = await provider.running();
	assert.equal(running.sessions.length, 8);
	assert.equal(running.sessions.filter(s => s.state === 'running').length, 4);
	while (agents.slice(0, 4).some(a => !a.received.some(m => m.method === 'session/prompt' && m.params.prompt.at(-1).text === 'work'))) await tick(2);
	await assert.rejects(provider.stop('nope'), /No running session matches/);
	await assert.rejects(provider.stop('sess-'), /Several running sessions match/);
	await provider.stop('sess-2');
	await idle(chats[1]!.session);
	assert.equal(chats[0]!.session.state, 'running');
	await provider.stop();
	await Promise.all(chats.map(c => idle(c.session)));

	chats[7]!.close();
	await chats[7]!.flush();
	await assert.rejects(provider.open({origin: 'user', fresh: false, resume: 'sess-3'}, io), /This chat is already open/);
	for (const c of chats) {
		c.close();
		await c.flush();
	}
	assert.equal(hub.open.size, 0);
});

test('an ask runs beside the chats, but not in a chat that is open', async () => {
	const {provider, agents, spawns} = setup({login: true});
	const opened = (await provider.open({origin: 'user', fresh: true}, {...io, commandBridge: fakeBridge(() => ({status: 'ok', output: ''}))}))!;
	assert.equal(agents[0]!.received[2]!.params.mcpServers.length, 1);
	await say(opened.session, 'hi');
	await assert.rejects(provider.ask({origin: 'user', text: 'x', fresh: false}, {print: () => undefined}), /That chat is open; ask there/);
	const lines: string[] = [];
	const first = provider.ask({origin: 'user', text: 'x', fresh: true}, {print: t => lines.push(t)});
	await assert.rejects(provider.ask({origin: 'user', text: 'y', fresh: true}, {print: () => undefined}), /An ask is already running/);
	await first;
	assert.ok(lines.includes('answer to x'));
	assert.deepEqual(agents[1]!.received[2]!.params.mcpServers, [], 'an ask has no console');
	assert.deepEqual(spawns.map(s => s.env['GROK_SANDBOX']), ['yena', 'yena-ask']);
	opened.close();
	await opened.flush();
});

test('a new model reaches the open chats', async () => {
	const {provider, agents, command} = setup({login: true});
	const lines: string[] = [];
	const ctx = {print: (t: string) => void lines.push(t)} as unknown as Parameters<typeof command.run>[1];
	const a = (await provider.open({origin: 'user', fresh: true}, io))!;
	const b = (await provider.open({origin: 'user', fresh: true}, io))!;
	await command.run(['model', 'model-x'], ctx);
	for (const agent of agents) assert.deepEqual(agent.received.at(-1)!.params, {sessionId: agent.id, modelId: 'model-x'});
	assert.equal(a.session.model, 'model-x');
	assert.deepEqual(lines, ['New chats use model-x.', 'The 2 open chats use it too.']);
	agents[1]!.handlers['session/set_model'] = () => Promise.reject(new Error('unknown model id'));
	await assert.rejects(command.run(['model', 'model-y'], ctx) as Promise<void>, /Grok did not take the model model-y: unknown model id/);
	assert.equal(a.session.model, 'model-y');
	assert.equal(b.session.model, 'model-x');
	for (const c of [a, b]) {
		c.close();
		await c.flush();
	}
});

const twoTurns = async (env: ReturnType<typeof setup>) => {
	const opened = (await env.provider.open({origin: 'user', fresh: true}, io))!;
	for (const text of ['one', 'two']) {
		opened.session.send(text);
		await idle(opened.session);
	}
	return opened;
};

const native = (agent: FakeAgent, points = 2): void => {
	agent.handlers['_x.ai/session/fork'] = () => ({newSessionId: agent.id});
	agent.handlers['_x.ai/rewind/points'] = () => ({rewind_points: Array.from({length: points}, (_, i) => ({prompt_index: i, has_file_changes: i === 1}))});
	agent.handlers['_x.ai/rewind/execute'] = p => (p.force ? {success: true, reverted_files: ['/w/a.ts'], conflicts: []} : {success: false, conflicts: []});
};

test('a fork is a copy grok makes; a rewind cuts it before the chosen message', async () => {
	const env = setup({login: true, onAgent: a => native(a)});
	const source = await twoTurns(env);
	const fork = (await env.provider.open({origin: 'user', fresh: false, resume: 'sess-1', fork: true}, io))!;
	assert.deepEqual(env.agents[1]!.received.slice(2).map(m => m.method), ['_x.ai/session/fork', 'session/load']);
	assert.equal(env.agents[1]!.received[2]!.params.sourceSessionId, 'sess-1');
	assert.equal(fork.session.sessionId, 'sess-2');
	assert.equal((await env.provider.history('sess-2')).length, 4);

	const [first, second] = await env.provider.prompts('sess-1');
	const back = (await env.provider.open({origin: 'user', fresh: false, resume: 'sess-1', fork: true, resumeAt: second!.parentUuid!, historyUntil: second!.uuid}, io))!;
	assert.equal(second!.parentUuid, first!.uuid);
	assert.deepEqual(env.agents[2]!.received.at(-1)!.params, {sessionId: 'sess-3', targetPromptIndex: 1, mode: 'conversation_only', force: true});
	assert.deepEqual((await env.provider.history('sess-3')).map(m => m.text), ['one', 'answer to one']);
	assert.equal((await env.provider.history('sess-1')).length, 4, 'the source stays whole');
	for (const c of [source, fork, back]) {
		c.close();
		await c.flush();
	}
});

test("a rewind stops when grok's list of messages is not yena's", async () => {
	const env = setup({login: true, onAgent: a => native(a, 3)});
	const source = await twoTurns(env);
	const first = (await env.provider.prompts('sess-1'))[0]!;
	await assert.rejects(env.provider.open({origin: 'user', fresh: false, resume: 'sess-1', fork: true, resumeAt: first.uuid}, io), /Grok keeps 3 messages of this chat and yena 2/);
	assert.equal(env.hub.opening.size, 0);
	source.close();
	await source.flush();
});

test('files go back to before a message, unless something else changed them since', async () => {
	const env = setup({login: true, onAgent: a => native(a)});
	const opened = await twoTurns(env);
	const [first, second] = await env.provider.prompts('sess-1');
	assert.deepEqual(await opened.session.rewindFiles!(second!.uuid), {canRewind: true, filesChanged: ['/w/a.ts']});
	assert.deepEqual(env.agents[0]!.received.at(-1)!.params, {sessionId: 'sess-1', targetPromptIndex: 1, mode: 'files_only', force: true});
	env.agents[0]!.handlers['_x.ai/rewind/execute'] = p => (p.force ? assert.fail('nothing is overwritten') : {success: false, conflicts: [{path: '/w/b.ts'}]});
	assert.deepEqual(await opened.session.rewindFiles!(first!.uuid), {canRewind: false, error: 'changed since by something else: /w/b.ts'});
	assert.equal((await opened.session.rewindFiles!('nope')).canRewind, false);
	opened.close();
	await opened.flush();
});

test("grok starts in mounts that let its sandbox hold; where it cannot, the shell is off and the chat says so", async () => {
	const good = setup({login: true});
	const opened = (await good.provider.open({origin: 'user', fresh: true}, io))!;
	if (process.platform === 'linux') assert.ok(good.spawns[0]!.mounts!.join(' ').includes('--dev-bind /dev/null /dev/tty'));
	assert.doesNotMatch(readFileSync(path.join(good.paths.grokHome, 'config.toml'), 'utf8'), /Bash/);
	opened.close();
	await opened.flush();

	const notices: string[] = [];
	const bad = setup({login: true, problem: 'bubblewrap is not installed'});
	const second = (await bad.provider.open({origin: 'user', fresh: true}, {...io, notice: (t: string) => void notices.push(t)}))!;
	assert.equal(bad.spawns[0]!.mounts, undefined);
	assert.match(notices[0]!, /sandbox cannot start \(bubblewrap is not installed\); the shell is off/);
	assert.match(readFileSync(path.join(bad.paths.grokHome, 'config.toml'), 'utf8'), /deny = \[.*"Bash\(\*\)"\]/);
	second.close();
	await second.flush();

	assert.equal(sandboxEvent('{"enforced":false,"error":"x"}\n{"event_type":"ProfileApplied","enforced":true}\n'), undefined);
	assert.equal(sandboxEvent('{"event_type":"ApplyFailed","enforced":false,"error":"Landlock path error"}'), 'Landlock path error');
});

// What grok's sandbox leaves in its home.
const blocked = (grokHome: string): void => {
	mkdirSync(path.join(grokHome, 'sandbox-blocked-dir.7'), {recursive: true});
	writeFileSync(path.join(grokHome, 'sandbox-blocked.7'), '');
	chmodSync(path.join(grokHome, 'sandbox-blocked-dir.7'), 0);
	chmodSync(path.join(grokHome, 'sandbox-blocked.7'), 0);
};

test('the home of a key run goes away with the closed folder of the sandbox in it, and a link in it is not followed', () => {
	const outside = mkdtempSync(path.join(tmpdir(), 'grok-outside-'));
	writeFileSync(path.join(outside, 'kept'), 'x');
	const old = keyHome();
	blocked(old.grokHome);
	utimesSync(old.home, 0, 0);
	const home = keyHome();
	assert.ok(!existsSync(old.home), 'an old one left behind is swept');
	blocked(home.grokHome);
	writeFileSync(path.join(home.grokHome, 'auth.json'), KEY);
	symlinkSync(outside, path.join(home.grokHome, 'link'));
	home.remove();
	assert.ok(!existsSync(home.home));
	assert.equal(readFileSync(path.join(outside, 'kept'), 'utf8'), 'x');
	home.remove();
});

test('the check of the sandbox gives its result when grok left a closed folder', {skip: process.platform === 'linux' && spawnSync('bwrap', ['--dev-bind', '/', '/', 'true']).status !== 0}, async () => {
	const dir = mkdtempSync(path.join(tmpdir(), 'grok-bin-'));
	const bin = path.join(dir, 'grok');
	writeFileSync(bin, '#!/bin/sh\nmkdir "$GROK_HOME/sandbox-blocked-dir.7"\necho \'{"enforced":true}\' > "$GROK_HOME/sandbox-events.jsonl"\nchmod 000 "$GROK_HOME/sandbox-blocked-dir.7"\n');
	chmodSync(bin, 0o755);
	assert.equal(await sandboxProblem(bin, {PATH: process.env['PATH']}, {writable: [], readOnly: [], deny: [], askRead: [], askWrite: []}), undefined);
});

// A module's profile, as `clan` gives it.
const clan: ChatProfile = {
	id: 'clan',
	owner: 'clan',
	appendSystemPrompt: 'You are the moderator',
	mainTools: ['Agent', 'SendMessage'],
	agents: {skeptic: {label: 'Skeptic', description: 'doubts', prompt: 'You doubt everything', tone: 'blue'}},
};

test('a module chat: the moderator has the prompt of the profile and only its agents, each a grok with no tools', async () => {
	const {provider, paths, agents, spawns, store} = setup({login: true});
	const opened = (await provider.open({origin: 'user', fresh: true, profile: clan}, {...io, commandBridge: fakeBridge(() => ({status: 'ok', output: ''}))}))!;
	const made = agents[0]!.received.find(m => m.method === 'session/new')!.params;
	assert.equal(made.cwd, paths.tableDir);
	assert.equal(made._meta.agentProfile.promptMode, 'full');
	assert.match(made._meta.agentProfile.promptBody, /^You are the moderator/);
	assert.deepEqual(made._meta.agentProfile.tools, ['search_tool', 'use_tool']);
	assert.equal(made._meta.agentProfile.disallowedTools, undefined);
	assert.deepEqual(made.mcpServers.map((s: {name: string}) => s.name), ['yenatable'], 'not the console of yena');
	assert.equal(store.read().lastSessionId, undefined, '`chat continue` does not open a module chat');

	const events: UiEvent[] = [];
	opened.session.subscribe(e => e.type === 'ui' && events.push(e.event));
	agents[0]!.handlers['session/prompt'] = (_p, msg) => {
		void mcp(made.mcpServers[0], 'tools/call', {name: 'Agent', arguments: {subagent_type: 'skeptic', prompt: 'is it so?'}}).then(r => {
			agents[0]!.update({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: `it said ${r.result.content[0].text}`}});
			agents[0]!.reply(msg.id!, {stopReason: 'end_turn'});
		});
		return undefined;
	};
	opened.session.send('hello');
	while (!events.some(e => e.kind === 'result')) await tick(2);
	const voice = agents[1]!.received.find(m => m.method === 'session/new')!.params;
	assert.equal(voice.cwd, paths.asideDir);
	assert.deepEqual(voice.mcpServers, []);
	assert.equal(voice._meta.agentProfile.promptBody, 'You doubt everything');
	assert.deepEqual(voice._meta.agentProfile.disallowedTools, voice._meta.agentProfile.tools, 'all it is given is taken back');
	assert.equal(spawns[1]!.env['GROK_SANDBOX'], 'yena-ask');
	assert.ok(events.some(e => e.kind === 'text' && e.text === 'it said answer to is it so?'));
	assert.deepEqual(events.filter(e => e.kind === 'tool-use').map(e => e.kind === 'tool-use' && e.name), ['Agent']);
	opened.session.setMode('auto');
	assert.equal(opened.session.mode, 'default');
	opened.close();
	await opened.flush();
	assert.ok(agents[1]!.killed.length > 0, 'the agents stop with the chat');
	await assert.rejects(provider.open({origin: 'user', fresh: true, profile: {...clan, mainTools: ['Bash']}}, io), /not Bash/);
});

test('auto mode asks a second grok that has no tools', async () => {
	const {provider, paths, agents} = setup({login: true});
	const opened = (await provider.open({origin: 'user', fresh: true, mode: 'auto'}, io))!;
	assert.equal(opened.session.mode, 'auto');
	let outcome: unknown;
	agents[0]!.handlers['session/prompt'] = (_p, msg) => {
		void agents[0]!
			.ask('session/request_permission', {sessionId: 'sess-1', toolCall: {toolCallId: 'r', title: 'ls', kind: 'execute', rawInput: {command: 'ls'}}, options: [{optionId: 'y', name: 'Allow', kind: 'allow_once'}, {optionId: 'n', name: 'Reject', kind: 'reject_once'}]})
			.then(r => {
				outcome = r.result.outcome;
				agents[0]!.reply(msg.id!, {stopReason: 'end_turn'});
			});
		return undefined;
	};
	opened.session.send('list');
	// The stand-in answers with something that is no verdict, so the user is asked.
	while (opened.session.pendingPermissions.length === 0) await tick(2);
	const judge = agents[1]!.received.find(m => m.method === 'session/new')!.params;
	assert.equal(judge.cwd, paths.asideDir);
	assert.deepEqual(judge._meta.agentProfile.disallowedTools, judge._meta.agentProfile.tools);
	assert.match(judge._meta.agentProfile.promptBody, /safety check/);
	opened.session.answerPermission(opened.session.pendingPermissions[0]!.id, {kind: 'allow'});
	while (outcome === undefined) await tick(2);
	assert.deepEqual(outcome, {outcome: 'selected', optionId: 'y'});
	opened.close();
	await opened.flush();
});

test('the YENA.md of the md hub goes to every chat, not to a clan and not to the second grok', async () => {
	const {provider, paths, agents} = setup({login: true});
	mkdirSync(paths.hubDir, {recursive: true});
	writeFileSync(path.join(paths.hubDir, 'YENA.md'), 'Answer in Ukrainian.');
	const hello = (i: number) => agents[i]!.received.find(m => m.method === 'initialize')!.params;
	const opened = (await provider.open({origin: 'user', fresh: true, mode: 'auto'}, io))!;
	assert.match(hello(0)._meta.rules, /Answer in Ukrainian\.$/);
	agents[0]!.handlers['session/prompt'] = () => {
		void agents[0]!.ask('session/request_permission', {sessionId: 'sess-1', toolCall: {toolCallId: 'r', title: 'ls', kind: 'execute', rawInput: {command: 'ls'}}, options: [{optionId: 'y', name: 'Allow', kind: 'allow_once'}]});
		return undefined;
	};
	opened.session.send('list');
	while (opened.session.pendingPermissions.length === 0) await tick(2);
	assert.equal(hello(1)._meta, undefined, 'the check of auto mode');
	opened.close();
	await opened.flush();
	const table = (await provider.open({origin: 'user', fresh: true, profile: {...clan, loadInstructions: false}}, io))!;
	assert.equal(hello(2)._meta, undefined);
	table.close();
	await table.flush();
});

test('a chat opened again is told once of a changed YENA.md, and its copy knows what it has', async () => {
	const {provider, paths, agents, store} = setup({login: true});
	mkdirSync(paths.hubDir, {recursive: true});
	const write = (text: string) => writeFileSync(path.join(paths.hubDir, 'YENA.md'), text);
	const ask = async (req: object, ...texts: string[]): Promise<string[]> => {
		const opened = (await provider.open({origin: 'user', fresh: false, ...req}, io))!;
		for (const t of texts) {
			opened.session.send(t);
			while (opened.session.state === 'running') await tick(2);
		}
		opened.close();
		await opened.flush();
		return agents.at(-1)!.received.filter(m => m.method === 'session/prompt').map(m => m.params.prompt.map((b: {text: string}) => b.text).join('|'));
	};
	write('ONE');
	assert.deepEqual(await ask({fresh: true}, 'a'), ['a'], 'it is in the system prompt');
	assert.deepEqual(await ask({resume: 'sess-1'}, 'b'), ['b']);
	write('TWO');
	const told = await ask({resume: 'sess-1'}, '/compact', 'c', 'd');
	assert.equal(told[0], '/compact', 'a command goes alone');
	assert.match(told[1]!, /^These instructions replace[\s\S]*TWO\|c$/);
	assert.equal(told[2], 'd');
	assert.deepEqual(await ask({resume: 'sess-1'}, 'e'), ['e']);
	store.fork('sess-1', 'copy', store.prompts('sess-1')[1]!.uuid);
	assert.notEqual(store.instructions('copy'), store.instructions('sess-1'), 'a copy cut before the change has the old text');
	unlinkSync(path.join(paths.hubDir, 'YENA.md'));
	const without = (await ask({resume: 'sess-1'}, 'f'))[0]!;
	assert.match(without, /^These instructions replace the ones given before[^|]*Keep a plan for work of 3 steps or more[^|]*\|f$/, 'only what yena itself says is left');
	assert.doesNotMatch(without, /TWO/);
	assert.deepEqual(store.history('sess-1').filter(m => m.role === 'user').map(m => m.text), ['a', 'b', '/compact', 'c', 'd', 'e', 'f']);
});

test('a subchat writes only in its workspace, and only while the project is isolated', async () => {
	const {provider, paths} = setup({key: true, login: true});
	const data = path.dirname(paths.dataDir);
	const workplace = path.join(path.dirname(data), 'workplace');
	const tree = path.join(workplace, 'app', '.yena-worktrees', 'x');
	mkdirSync(tree, {recursive: true});
	mkdirSync(path.join(data, 'project'), {recursive: true});
	writeFileSync(path.join(data, 'project', 'state.json'), JSON.stringify({v: 1, workplace, stage: path.join(path.dirname(data), 'stage'), session: {isolated: ['app'], stages: []}}));
	const written: string[] = [];
	for (const workspace of [undefined, {write: [tree, path.join(workplace, 'other')]}, {write: []}]) {
		const opened = await provider.open({origin: workspace ? 'assistant' : 'user', fresh: true, ...(workspace && {workspace})}, io);
		assert.ok(opened);
		written.push(readFileSync(path.join(paths.grokHome, 'sandbox.toml'), 'utf8'));
		opened.close();
		await opened.flush();
	}
	const has = (text: string, dir: string): boolean => text.replaceAll('\\', '').includes(dir);
	assert.deepEqual(written.map(w => [has(w, path.join(workplace, 'app')), has(w, tree), has(w, path.join(workplace, 'other'))]), [[true, false, false], [true, true, false], [false, false, false]]);
});

test('a chat of the user on an API key takes follow-ups, and still no unattended runs', async () => {
	const {provider} = setup({login: false, key: true});
	const opened = await provider.open({origin: 'user', fresh: true}, io);
	assert.ok(opened);
	for (const origin of ['report', 'event'] as const) opened.admitSend(origin);
	for (const origin of ['module', 'unattended'] as const) assert.throws(() => opened.admitSend(origin));
	opened.close();
	await opened.flush();
});

test('an ordinary chat may change the instructions and read the skills; an ask, a module chat and (the instructions) a subchat may not', async () => {
	const {provider, paths, agents} = setup({login: true});
	mkdirSync(paths.hubDir, {recursive: true});
	const file = path.join(paths.hubDir, 'YENA.md');
	writeFileSync(file, 'old rule');
	mkdirSync(path.join(paths.hubDir, 'skills', 'notes'), {recursive: true});
	writeFileSync(path.join(paths.hubDir, 'skills', 'notes', 'SKILL.md'), 'How to take notes');
	const withBridge = {...io, commandBridge: fakeBridge(() => ({status: 'ok', output: ''}))};
	const tools = async (req: object): Promise<string[]> => {
		const opened = (await provider.open({origin: 'user', fresh: true, ...req}, withBridge))!;
		const [entry] = agents.at(-1)!.received.find(m => m.method === 'session/new')!.params.mcpServers;
		const names = (await mcp(entry, 'tools/list', {})).result.tools.map((t: {name: string}) => t.name);
		opened.close();
		await opened.flush();
		return names;
	};
	assert.ok((await tools({})).includes('edit_instructions'));
	const rules = () => agents.at(-1)!.received.find(m => m.method === 'initialize')!.params._meta?.rules ?? '';
	assert.ok((await tools({})).includes('skill'));
	assert.match(rules(), /\n- notes$/);
	assert.ok(!(await tools({profile: clan})).includes('edit_instructions'));
	assert.ok(!(await tools({profile: clan})).includes('skill'));
	assert.doesNotMatch(rules(), /- notes/);
	assert.ok(!(await tools({origin: 'assistant', workspace: {write: []}})).includes('edit_instructions'));
});

test('a chat with the phantom module gets its hooks, its hint and folders that go with it; a module chat and an ask do not', async () => {
	const notes = {view: async () => undefined, take: async (_f: string, text: string) => ({text, taken: []}), place: async () => []};
	const {provider, paths, agents, spawns} = setup({login: true, phantom: {notes, mark: '\u{1F47B}', hint: 'PHANTOM HINT'}});
	const opened = (await provider.open({origin: 'user', fresh: true}, io))!;
	const env = spawns[0]!.env;
	assert.ok(existsSync(env['YENA_HOOK_IN']!) && env['YENA_HOOK_OUT']!.startsWith(path.join(paths.dataDir, 'hooks')));
	assert.match(agents[0]!.received[0]!.params._meta.rules, /PHANTOM HINT/);
	const config = () => readFileSync(path.join(paths.grokHome, 'config.toml'), 'utf8');
	assert.match(config(), /\[\[hooks\.PreToolUse\]\]/);
	assert.ok(existsSync(path.join(paths.grokHome, 'phantom-hook.sh')));
	await provider.ask!({text: 'q', fresh: true, origin: 'user'}, io);
	assert.equal(spawns.at(-1)!.env['YENA_HOOK_IN'], undefined);
	assert.match(config(), /\[\[hooks\.PreToolUse\]\]/, 'the hooks of the open chat stay');
	opened.close();
	await opened.flush();
	assert.equal(existsSync(env['YENA_HOOK_IN']!) || existsSync(env['YENA_HOOK_OUT']!), false);
});

test('a subchat sees only what was opened to it: the rest of the projects and the hub is closed in its sandbox', async () => {
	const {provider, paths} = setup({key: true, login: true});
	const data = path.dirname(paths.dataDir);
	const workplace = path.join(path.dirname(data), 'workplace');
	const [app, shop, guides, skills] = [path.join(workplace, 'app'), path.join(workplace, 'shop'), path.join(paths.hubDir, 'guides'), path.join(paths.hubDir, 'skills')];
	for (const d of [app, shop, guides, skills, path.join(data, 'project')]) mkdirSync(d, {recursive: true});
	writeFileSync(path.join(data, 'project', 'state.json'), JSON.stringify({v: 1, workplace, stage: path.join(path.dirname(data), 'stage'), session: {isolated: ['app'], stages: []}}));
	const closed = async (read?: string[]): Promise<boolean[]> => {
		const opened = (await provider.open({origin: 'assistant', fresh: true, workspace: {write: [], ...(read && {read})}}, io))!;
		const text = readFileSync(path.join(paths.grokHome, 'sandbox.toml'), 'utf8').replaceAll('\\', '');
		opened.close();
		await opened.flush();
		return [app, shop, guides, skills].map(d => text.includes(d));
	};
	assert.deepEqual(await closed(), [false, false, false, false]);
	assert.deepEqual(await closed([app]), [false, true, true, false]);
	assert.deepEqual(await closed([shop, guides]), [true, false, false, false]);
});
