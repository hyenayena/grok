import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {ChatEvent} from '../src/deps/testing.js';
import {SHELL_REFUSED} from '../src/adapter.js';
import {dialect} from '../src/dialect.js';
import {AcpSession, FakeAgent, fakeBridge, mcp, noopLog, tick, type AcpSessionOptions} from './helpers.js';

const make = (agent: FakeAgent, extra: Partial<AcpSessionOptions> = {}) => {
	const events: ChatEvent[] = [];
	const session = new AcpSession({id: 'grok', name: 'Grok', dialect, spawn: () => agent.process(), cwd: '/app', auth: {methodId: 'cached_token'}, redact: s => s, log: noopLog, ...extra});
	session.subscribe(e => events.push(e));
	return {session, events};
};

const turnEnd = (events: ChatEvent[]) =>
	new Promise<Extract<ChatEvent, {type: 'turn-end'}>>(resolve => {
		const check = () => {
			const e = events.find(x => x.type === 'turn-end');
			if (e && e.type === 'turn-end') resolve(e);
			else setTimeout(check, 2);
		};
		check();
	});

test('start: initialize, sign in with the login, open a session', async () => {
	const agent = new FakeAgent();
	const {session, events} = make(agent);
	await session.start();
	const methods = agent.received.map(m => m.method);
	assert.deepEqual(methods, ['initialize', 'authenticate', 'session/new']);
	assert.equal(agent.received[1]!.params.methodId, 'cached_token');
	assert.deepEqual(agent.received[2]!.params.mcpServers, []);
	assert.equal(session.sessionId, 'sess-1');
	assert.equal(session.model, 'grok-4.6');
	assert.ok(events.some(e => e.type === 'ui' && e.event.kind === 'session'));
	session.close();
});

test('a failed start says what is missing', async () => {
	const agent = new FakeAgent();
	agent.handlers['authenticate'] = () => Promise.reject(new Error('Authentication required'));
	const {session} = make(agent);
	await assert.rejects(session.start(), /Grok is not signed in/);
	session.close();
});

test('a login xAI no longer accepts is an error at once, with no sign-in nobody sees; a start that hangs ends', async () => {
	const out = new FakeAgent();
	out.handlers['initialize'] = () => ({protocolVersion: 1, authMethods: [{id: 'grok.com', name: 'Grok'}]});
	const {session} = make(out);
	await assert.rejects(session.start(), /^Error: Grok is not signed in: .* Run grok login\.$/);
	assert.ok(!out.received.some(m => m.method === 'authenticate'));
	assert.equal(out.killed.length, 1);
	session.close();

	const stuck = new FakeAgent();
	stuck.handlers['authenticate'] = () => undefined;
	const second = make(stuck, {startLimitMs: 30}).session;
	await assert.rejects(second.start(), /did not answer authenticate in time/);
	assert.equal(stuck.killed.length, 1);
	second.close();
});

// A turn in which the model runs one console command, as the real CLI reports it.
const consoleTurn = (agent: FakeAgent, command: string) => async (_params: unknown, msg: {id?: number | string}): Promise<void> => {
	const [entry] = agent.received.find(m => m.method === 'session/new')!.params.mcpServers;
	const name: string = entry.name;
	agent.update({sessionUpdate: 'tool_call', toolCallId: 'c1', title: 'use_tool', status: 'pending', rawInput: {tool_name: `${name}__run_command`, tool_input: {command}}});
	const {result} = await mcp(entry, 'tools/call', {name: 'run_command', arguments: {command}}).catch(() => ({result: {content: [{text: 'gone'}]}}));
	const text = result.content[0].text;
	agent.update({sessionUpdate: 'tool_call_update', toolCallId: 'c1', status: 'completed', rawOutput: {type: 'MCP', output: {OkayOutput: text}}});
	agent.reply(msg.id!, {stopReason: 'end_turn'});
};

const startTurn = (agent: FakeAgent, command: string): void => {
	agent.handlers['session/prompt'] = (p, msg) => void consoleTurn(agent, command)(p, msg);
};

const shownTools = (events: ChatEvent[]) => events.flatMap(e => (e.type === 'ui' && (e.event.kind === 'tool-use' || e.event.kind === 'tool-result') ? [e.event] : []));

test('a console command: shown under its name with its line, run, its output given back', async () => {
	const agent = new FakeAgent();
	const {session, events} = make(agent, {commandBridge: fakeBridge(req => ({status: 'ok', output: `ran ${req.line} for ${req.caller}`}))});
	startTurn(agent, 'project list');
	session.send('go');
	await turnEnd(events);
	const [use, result] = shownTools(events);
	assert.ok(use?.kind === 'tool-use' && use.name === 'mcp__yena__run_command');
	assert.deepEqual(use.input, {command: 'project list'});
	assert.ok(result?.kind === 'tool-result' && result.text === 'ran project list for yena');
	assert.ok(!events.some(e => e.type === 'permission-requested'));
	session.close();
});

test("grok's own question about a console tool is answered for the user; one about another server's is not", async () => {
	const agent = new FakeAgent();
	const answers: unknown[] = [];
	agent.handlers['session/prompt'] = (_p, msg) => {
		void (async () => {
			const name = agent.received.find(m => m.method === 'session/new')!.params.mcpServers[0].name;
			for (const tool of [`${name}__run_command`, 'yena__run_command']) {
				const r = await agent.ask('session/request_permission', {
					sessionId: 'sess-1',
					toolCall: {toolCallId: tool, title: tool, kind: 'other', rawInput: {variant: 'UseTool', tool_name: tool, tool_input: {command: 'x'}}},
					options: [
						{optionId: 'once', name: 'allow once', kind: 'allow_once'},
						{optionId: 'no', name: 'reject once', kind: 'reject_once'},
					],
				});
				answers.push(r.result.outcome.optionId);
			}
			agent.reply(msg.id!, {stopReason: 'end_turn'});
		})();
	};
	const {session, events} = make(agent, {commandBridge: fakeBridge(() => ({status: 'ok', output: ''}))});
	session.send('go');
	while (session.pendingPermissions.length === 0) await tick(2);
	assert.deepEqual(answers, ['once']);
	session.answerPermission(session.pendingPermissions[0]!.id, {kind: 'deny'});
	await turnEnd(events);
	assert.deepEqual(answers, ['once', 'no']);
	session.close();
});

test('a tool call is shown once its kind is known', async () => {
	const agent = new FakeAgent();
	const {session, events} = make(agent);
	await session.start();
	session.send('run it');
	const {msg} = await agent.nextRequest('session/prompt');
	agent.update({sessionUpdate: 'tool_call', toolCallId: 't1', title: 'run_terminal_command', rawInput: {command: 'ls'}});
	agent.update({sessionUpdate: 'tool_call_update', toolCallId: 't1', title: 'ls', kind: 'execute', rawInput: {command: 'ls'}});
	agent.update({sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed'});
	await tick(5);
	agent.reply(msg.id!, {stopReason: 'end_turn'});
	await turnEnd(events);
	const uses = events.flatMap(e => (e.type === 'ui' && e.event.kind === 'tool-use' ? [e.event.name] : []));
	assert.deepEqual(uses, ['Bash']);
	session.close();
});

const editCall = {name: 'edit_instructions', arguments: {old_string: 'old', new_string: 'new'}};

// A turn in which the agent calls edit_instructions; what came back.
const editTurn = async (extra: object, answer?: 'allow' | 'deny', fails = false) => {
	const agent = new FakeAgent();
	const writes: string[] = [];
	const edit = (from: string, to: string, dry: boolean) => (fails ? 'not there' : (dry || writes.push(`${from}>${to}`), undefined));
	const {session, events} = make(agent, {commandBridge: fakeBridge(() => ({status: 'ok', output: ''})), instructionsFile: {path: '/hub/YENA.md', edit}, ...extra});
	let result: any;
	agent.handlers['session/prompt'] = (_p, msg) => {
		const [entry] = agent.received.find(m => m.method === 'session/new')!.params.mcpServers;
		void mcp(entry, 'tools/list', {})
			.then(() => mcp(entry, 'tools/call', editCall))
			.then(r => {
				result = r.result;
				agent.reply(msg.id!, {stopReason: 'end_turn'});
			});
		return undefined;
	};
	session.send('go');
	let asked: any;
	if (answer) {
		while (session.pendingPermissions.length === 0) await tick(2);
		asked = session.pendingPermissions[0];
		assert.deepEqual(writes, [], 'nothing is written before the answer');
		session.answerPermission(asked.id, {kind: answer});
	}
	await turnEnd(events);
	const questions = events.filter(e => e.type === 'permission-requested').length;
	session.close();
	return {result, writes, asked, questions};
};

test('a command Grok refused to start is told, any other failure is not', async () => {
	const agent = new FakeAgent();
	const said = (id: string, text: string): void => {
		agent.update({sessionUpdate: 'tool_call', toolCallId: id, title: 'ls', kind: 'execute', status: 'pending', rawInput: {command: 'ls'}});
		agent.update({sessionUpdate: 'tool_call_update', toolCallId: id, status: 'failed', content: [{type: 'content', content: {type: 'text', text}}]});
	};
	agent.handlers['session/prompt'] = (_params, msg) => {
		said('t1', 'ls: x: Operation not permitted');
		said('t2', 'Terminal error: IO Error: spawn shell in /app: Operation not permitted (os error 1)');
		setTimeout(() => agent.reply(msg.id!, {stopReason: 'end_turn'}), 5);
		return undefined;
	};
	let refused = 0;
	const {session, events} = make(agent, {toolText: t => void (refused += SHELL_REFUSED.test(t) ? 1 : 0)});
	session.send('hi');
	await turnEnd(events);
	assert.equal(refused, 1);
	session.close();
});
