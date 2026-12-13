import assert from 'node:assert/strict';
import {existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import type {CredentialAccount, Credentials} from '../../../src/api.js';
import {createGrokProvider, type Hub} from '../src/provider.js';
import {resolvePaths} from '../src/runtime.js';
import {Store} from '../src/store.js';
import {FakeAgent, noopLog} from './helpers.js';

const KEY = 'xai-' + 'K3y'.repeat(10);

const setup = (opts: {login?: boolean; key?: boolean; noRules?: boolean; onPrompt?: (agent: FakeAgent) => void} = {}) => {
	const root = mkdtempSync(path.join(tmpdir(), 'grok-provider-'));
	const moduleDir = path.join(root, 'modules', 'grok');
	mkdirSync(path.join(moduleDir, '.runtime'), {recursive: true});
	writeFileSync(path.join(moduleDir, '.runtime', 'grok'), '');
	const dataDir = path.join(root, 'data', 'grok');
	mkdirSync(dataDir, {recursive: true});
	const paths = resolvePaths(dataDir, moduleDir);
	if (opts.login) {
		mkdirSync(paths.grokHome, {recursive: true});
		writeFileSync(path.join(paths.grokHome, 'auth.json'), JSON.stringify({session: 'x'}));
	}
	const accounts: CredentialAccount[] = opts.key ? [{name: 'mykey', kind: 'xai-key', fields: {}, secrets: ['key'], disabled: false, missing: []}] : [];
	const credentials: Credentials = {
		available: () => true,
		grants: async () => [],
		list: async () => accounts,
		read: async () => KEY,
		write: async () => undefined,
		create: async () => accounts[0]!,
		remove: async () => undefined,
	};
	const store = new Store(paths.stateFile, paths.historyDir);
	const agents: FakeAgent[] = [];
	const spawns: {env: NodeJS.ProcessEnv; model?: string}[] = [];
	const hub: Hub = {open: undefined, asking: undefined};
	const provider = createGrokProvider(
		{
			paths,
			store,
			log: noopLog,
			credentials,
			env: {PATH: '/bin', ANTHROPIC_API_KEY: 'sk-ant-secret'},
			...(opts.noRules && {rules: async () => undefined}),
			spawn: spec => {
				spawns.push({env: spec.env, ...(spec.model && {model: spec.model})});
				const agent = new FakeAgent();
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
		hub,
	);
	return {provider, paths, store, agents, spawns, hub};
};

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
	assert.equal(store.read().lastSessionId, 'sess-1');
	await assert.rejects(provider.open({origin: 'user', fresh: true}, io), /A chat is already open/);
	assert.throws(() => opened.admitSend('unattended'), /does not take messages from unattended runs/);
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
	const {provider, paths, store} = setup({login: true});
	const lines: string[] = [];
	await provider.ask({origin: 'user', text: 'what is up', fresh: true}, {print: t => lines.push(t)});
	assert.ok(lines.includes('answer to what is up'));
	assert.match(lines.at(-1)!, /^\[session sess-1 · model grok-4.6 · Grok login\]$/);
	assert.match(readFileSync(path.join(paths.grokHome, 'sandbox.toml'), 'utf8'), /read_write = \[\]/);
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
