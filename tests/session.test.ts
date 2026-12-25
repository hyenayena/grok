import assert from 'node:assert/strict';
import {test} from 'node:test';
import type {ChatEvent} from '../src/deps/chat.js';
import {GrokChatSession, type GrokSessionOptions} from '../src/session.js';
import {FakeAgent, fakeBridge, mcp, noopLog, tick} from './helpers.js';

const make = (agent: FakeAgent, extra: Partial<GrokSessionOptions> = {}) => {
	const events: ChatEvent[] = [];
	const session = new GrokChatSession({spawn: () => agent.process(), cwd: '/app', auth: 'cached_token', redact: s => s, log: noopLog, ...extra});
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

test('a resumed chat loads the session and drops the replayed history', async () => {
	const agent = new FakeAgent();
	agent.handlers['session/load'] = () => {
		agent.update({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'old answer'}}, 'old-1');
		return {};
	};
	const {session, events} = make(agent, {resume: 'old-1'});
	await session.start();
	assert.equal(agent.received[2]!.method, 'session/load');
	assert.equal(agent.received[2]!.params.sessionId, 'old-1');
	await tick(5);
	assert.ok(!events.some(e => e.type === 'ui' && e.event.kind === 'text-delta'));
	session.close();
});

test('a turn: text, thinking, a tool call, the end', async () => {
	const agent = new FakeAgent();
	agent.handlers['session/prompt'] = (params, msg) => {
		assert.deepEqual(params.prompt, [{type: 'text', text: 'hi'}]);
		agent.update({sessionUpdate: 'agent_thought_chunk', content: {type: 'text', text: 'hmm'}});
		agent.update({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'Hello '}});
		agent.update({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'there'}});
		agent.update({sessionUpdate: 'tool_call', toolCallId: 't1', title: 'ls', kind: 'execute', status: 'pending', rawInput: {command: 'ls'}});
		agent.update({sessionUpdate: 'tool_call_update', toolCallId: 't1', status: 'completed', content: [{type: 'content', content: {type: 'text', text: 'a\nb'}}]});
		agent.update({sessionUpdate: 'plan', entries: [{content: 'Look', status: 'completed', priority: 'high'}]});
		setTimeout(() => agent.reply(msg.id!, {stopReason: 'end_turn'}), 5);
		return undefined;
	};
	const {session, events} = make(agent);
	session.send('hi');
	assert.equal(session.state, 'running');
	const end = await turnEnd(events);
	assert.equal(end.outcome, 'ok');
	assert.equal(end.summary?.tools, 1);
	const ui = events.flatMap(e => (e.type === 'ui' ? [e.event] : []));
	const kinds = ui.map(e => e.kind);
	assert.deepEqual(kinds.filter(k => k !== 'session'), ['thinking', 'thinking-text', 'text-delta', 'text-delta', 'text', 'tool-use', 'tool-result', 'plan', 'result']);
	const text = ui.find(e => e.kind === 'text');
	assert.equal(text?.kind === 'text' && text.text, 'Hello there');
	const use = ui.find(e => e.kind === 'tool-use');
	assert.equal(use?.kind === 'tool-use' && use.name, 'Bash');
	assert.deepEqual(use?.kind === 'tool-use' && use.input, {command: 'ls'});
	const result = ui.find(e => e.kind === 'tool-result');
	assert.equal(result?.kind === 'tool-result' && result.text, 'a\nb');
	assert.equal(session.state, 'idle');
	assert.deepEqual(session.plan, [{content: 'Look', status: 'completed'}]);
	session.close();
});

test('the time and shell context go first, as their own blocks', async () => {
	const agent = new FakeAgent();
	let prompt: unknown;
	agent.handlers['session/prompt'] = params => {
		prompt = params.prompt;
		return {stopReason: 'end_turn'};
	};
	const {session, events} = make(agent);
	const time = 'Current time: 2026-12-08 Tue 22:50 (Europe/Kyiv, UTC+02:00)';
	session.send('go', {time});
	await turnEnd(events);
	assert.deepEqual(prompt, [
		{type: 'text', text: time},
		{type: 'text', text: 'go'},
	]);
	assert.throws(() => session.send('x', {time: 'bad'}), /time context is invalid/);
	session.close();
});

test('a permission request waits for the user and answers with the chosen option', async () => {
	const agent = new FakeAgent();
	let answer: unknown;
	agent.handlers['session/prompt'] = (_params, msg) => {
		void agent
			.ask('session/request_permission', {
				sessionId: 'sess-1',
				toolCall: {toolCallId: 't2', title: 'Edit a.ts', kind: 'edit', rawInput: {file_path: '/workplace/p/a.ts', old_string: 'a', new_string: 'b'}},
				options: [
					{optionId: 'yes', name: 'Allow', kind: 'allow_once'},
					{optionId: 'always', name: 'Always allow edits', kind: 'allow_always'},
					{optionId: 'no', name: 'Reject', kind: 'reject_once'},
				],
			})
			.then(r => {
				answer = r.result;
				agent.reply(msg.id!, {stopReason: 'end_turn'});
			});
		return undefined;
	};
	const {session, events} = make(agent);
	session.send('edit');
	while (session.pendingPermissions.length === 0) await tick(2);
	const req = session.pendingPermissions[0]!;
	assert.equal(req.kind, 'tool');
	assert.equal(req.kind === 'tool' && req.toolName, 'Edit');
	assert.equal(req.kind === 'tool' && req.path, '/workplace/p/a.ts');
	assert.deepEqual(req.kind === 'tool' && req.always, {label: 'Always allow edits'});
	assert.ok(req.kind === 'tool' && req.preview && req.preview.added === 1);
	assert.equal(session.answerPermission(req.id, {kind: 'allow'}), true);
	await turnEnd(events);
	assert.deepEqual(answer, {outcome: {outcome: 'selected', optionId: 'yes'}});
	assert.ok(events.some(e => e.type === 'audit' && e.entry.outcome === 'allowed'));
	session.close();
});

test('a denial picks the reject option; an unknown request is refused', async () => {
	const agent = new FakeAgent();
	const answers: unknown[] = [];
	agent.handlers['session/prompt'] = (_params, msg) => {
		void (async () => {
			const r = await agent.ask('session/request_permission', {
				sessionId: 'sess-1',
				toolCall: {toolCallId: 't3', title: 'rm', kind: 'execute', rawInput: {command: 'rm -rf x'}},
				options: [
					{optionId: 'ok', name: 'Allow', kind: 'allow_once'},
					{optionId: 'nope', name: 'Reject', kind: 'reject_once'},
				],
			});
			answers.push(r.result);
			const f = await agent.ask('fs/read_text_file', {sessionId: 'sess-1', path: '/etc/passwd'});
			answers.push(f.error?.code);
			agent.reply(msg.id!, {stopReason: 'end_turn'});
		})();
		return undefined;
	};
	const {session, events} = make(agent);
	session.send('clean');
	while (session.pendingPermissions.length === 0) await tick(2);
	session.answerPermission(session.pendingPermissions[0]!.id, {kind: 'deny'});
	await turnEnd(events);
	assert.deepEqual(answers, [{outcome: {outcome: 'selected', optionId: 'nope'}}, -32601]);
	session.close();
});

test('acceptEdits allows an edit inside a writable folder without asking, not one outside', async () => {
	const agent = new FakeAgent();
	const answers: unknown[] = [];
	const edit = (id: string, path: string) =>
		agent.ask('session/request_permission', {
			sessionId: 'sess-1',
			toolCall: {toolCallId: id, title: 'edit', kind: 'edit', rawInput: {file_path: path, old_string: 'a', new_string: 'b'}},
			options: [
				{optionId: 'y', name: 'Allow', kind: 'allow_once'},
				{optionId: 'n', name: 'Reject', kind: 'reject_once'},
			],
		});
	agent.handlers['session/prompt'] = (_params, msg) => {
		void (async () => {
			answers.push((await edit('e1', '/workplace/p/a.ts')).result);
			answers.push((await edit('e2', '/app/src/x.ts')).result);
			agent.reply(msg.id!, {stopReason: 'end_turn'});
		})();
		return undefined;
	};
	const {session, events} = make(agent, {mode: 'acceptEdits', editable: p => p.startsWith('/workplace/p/')});
	session.send('edit');
	while (session.pendingPermissions.length === 0) await tick(2);
	assert.equal(session.pendingPermissions[0]!.kind === 'tool' && session.pendingPermissions[0]!.path, '/app/src/x.ts');
	session.answerPermission(session.pendingPermissions[0]!.id, {kind: 'deny'});
	await turnEnd(events);
	assert.deepEqual(answers, [{outcome: {outcome: 'selected', optionId: 'y'}}, {outcome: {outcome: 'selected', optionId: 'n'}}]);
	assert.ok(events.some(e => e.type === 'audit' && e.entry.outcome === 'auto-accepted'));
	session.close();
});

test('denyAll refuses every request at once', async () => {
	const agent = new FakeAgent();
	let answer: unknown;
	agent.handlers['session/prompt'] = (_params, msg) => {
		void agent
			.ask('session/request_permission', {
				sessionId: 'sess-1',
				toolCall: {toolCallId: 'x', title: 'touch', kind: 'execute', rawInput: {command: 'touch a'}},
				options: [
					{optionId: 'y', name: 'Allow', kind: 'allow_once'},
					{optionId: 'n', name: 'Reject', kind: 'reject_once'},
				],
			})
			.then(r => {
				answer = r.result;
				agent.reply(msg.id!, {stopReason: 'end_turn'});
			});
		return undefined;
	};
	const {session, events} = make(agent, {denyAll: true});
	session.send('do');
	await turnEnd(events);
	assert.deepEqual(answer, {outcome: {outcome: 'selected', optionId: 'n'}});
	assert.ok(events.some(e => e.type === 'audit' && e.entry.outcome === 'denied-by-policy'));
	session.close();
});

test('interrupt cancels the prompt and its pending request', async () => {
	const agent = new FakeAgent();
	let promptId: number | string | undefined;
	let permission: unknown;
	agent.handlers['session/prompt'] = (_params, msg) => {
		promptId = msg.id;
		agent.update({sessionUpdate: 'agent_message_chunk', content: {type: 'text', text: 'part'}});
		void agent
			.ask('session/request_permission', {
				sessionId: 'sess-1',
				toolCall: {toolCallId: 'k', title: 'x', kind: 'execute', rawInput: {command: 'x'}},
				options: [{optionId: 'y', name: 'Allow', kind: 'allow_once'}],
			})
			.then(r => (permission = r.result));
		return undefined;
	};
	agent.events.on('session/cancel', () => agent.reply(promptId!, {stopReason: 'cancelled'}));
	const {session, events} = make(agent);
	session.send('long');
	while (session.pendingPermissions.length === 0) await tick(2);
	await session.interrupt();
	const end = await turnEnd(events);
	assert.equal(end.outcome, 'interrupted');
	await tick(5);
	assert.deepEqual(permission, {outcome: {outcome: 'cancelled'}});
	const text = events.find(e => e.type === 'ui' && e.event.kind === 'text');
	assert.ok(text && text.type === 'ui' && text.event.kind === 'text' && text.event.aborted === true);
	session.close();
});

test('a cancel grok does not answer stops it; the next message loads the session again', async () => {
	const agent = new FakeAgent();
	agent.handlers['session/prompt'] = () => undefined;
	const {session, events} = make(agent, {cancelGraceMs: 20});
	session.send('hang');
	await tick(10);
	await session.interrupt();
	const end = await turnEnd(events);
	assert.equal(end.outcome, 'interrupted');
	assert.ok(agent.killed.length > 0);

	const second = new FakeAgent();
	second.handlers['session/prompt'] = () => ({stopReason: 'end_turn'});
	(session as unknown as {opts: GrokSessionOptions}).opts.spawn = () => second.process();
	events.length = 0;
	session.send('again');
	await turnEnd(events);
	assert.equal(second.received[2]!.method, 'session/load');
	assert.equal(second.received[2]!.params.sessionId, 'sess-1');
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

test('a chat closed while grok starts takes grok with it', async () => {
	const agent = new FakeAgent();
	agent.handlers['authenticate'] = () => undefined;
	const {session} = make(agent);
	const started = session.start();
	while (!agent.received.some(m => m.method === 'authenticate')) await tick(2);
	session.close();
	await assert.rejects(started);
	assert.ok(agent.killed.length > 0);
});

test('plan mode switches grok to its plan mode', async () => {
	const agent = new FakeAgent();
	const {session, events} = make(agent);
	await session.start();
	session.setMode('plan');
	await tick(5);
	const call = agent.received.find(m => m.method === 'session/set_mode');
	assert.deepEqual(call?.params, {sessionId: 'sess-1', modeId: 'plan'});
	assert.equal(session.mode, 'plan');
	session.setMode('sandbox');
	assert.notEqual(session.mode, 'sandbox');
	session.setMode('auto');
	assert.ok(events.some(e => e.type === 'mode' && e.error !== undefined));
	assert.equal(session.mode, 'plan');
	session.close();
});

test('pictures go before the text of their message', async () => {
	const agent = new FakeAgent();
	const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC';
	let prompt: unknown;
	agent.handlers['session/prompt'] = params => {
		prompt = params.prompt;
		return {stopReason: 'end_turn'};
	};
	const {session, events} = make(agent);
	assert.equal(session.takesImages, true);
	assert.throws(() => session.send('x', {images: [{mediaType: 'image/jpeg', data}]}), /not valid/);
	assert.equal(session.state, 'idle');
	session.send('what is [Image #1]', {images: [{mediaType: 'image/png', data}]});
	await turnEnd(events);
	assert.deepEqual(prompt, [{type: 'image', mimeType: 'image/png', data}, {type: 'text', text: 'what is [Image #1]'}]);
	session.close();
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

test('a command that needs the user waits past the silence limit; "always" holds for the chat', async () => {
	const agent = new FakeAgent();
	const {session, events} = make(agent, {silenceMs: 30, commandBridge: fakeBridge(() => ({status: 'ok', output: 'done'}))});
	startTurn(agent, 'ask project new');
	session.send('go');
	while (session.pendingPermissions.length === 0) await tick(2);
	const req = session.pendingPermissions[0]!;
	assert.ok(req.kind === 'tool' && req.toolName === 'Command');
	assert.deepEqual(req.input, {command: 'ask project new'});
	assert.deepEqual(req.always, {label: 'Yes, always for "project new"'});
	await tick(100);
	assert.equal(session.state, 'running', 'waiting for the user is not silence');
	session.answerPermission(req.id, {kind: 'allow', always: true});
	assert.equal((await turnEnd(events)).outcome, 'ok');
	events.length = 0;
	session.send('again');
	assert.equal((await turnEnd(events)).outcome, 'ok');
	assert.ok(!events.some(e => e.type === 'permission-requested'));
	assert.ok(events.some(e => e.type === 'audit' && e.entry.outcome === 'always-allowed'));
	session.close();
});

test('a refused command and one asked every time', async () => {
	const agent = new FakeAgent();
	const {session, events} = make(agent, {commandBridge: fakeBridge(() => assert.fail('it does not run'))});
	startTurn(agent, 'ask chat send');
	session.send('go');
	while (session.pendingPermissions.length === 0) await tick(2);
	const req = session.pendingPermissions[0]!;
	assert.ok(req.kind === 'tool' && req.always === false);
	session.answerPermission(req.id, {kind: 'deny'});
	await turnEnd(events);
	const result = shownTools(events).at(-1);
	assert.ok(result?.kind === 'tool-result' && result.text === 'Command declined');
	session.close();
});

test('an interrupt takes back the question of a console command and ends the command', async () => {
	const agent = new FakeAgent();
	const {session, events} = make(agent, {commandBridge: fakeBridge(() => assert.fail('it does not run'))});
	startTurn(agent, 'ask project new');
	session.send('go');
	while (session.pendingPermissions.length === 0) await tick(2);
	await session.interrupt();
	assert.equal(session.pendingPermissions.length, 0);
	assert.equal((await turnEnd(events)).outcome, 'interrupted');
	const [entry] = agent.received.find(m => m.method === 'session/new')!.params.mcpServers;
	const late = await mcp(entry, 'tools/call', {name: 'run_command', arguments: {command: 'x'}});
	assert.equal(late.result.isError, true, 'no command runs between turns');
	session.close();
	await assert.rejects(mcp(entry, 'ping', {}));
});

test('a chat that refuses every tool has no console', async () => {
	const agent = new FakeAgent();
	const {session} = make(agent, {denyAll: true, commandBridge: fakeBridge(() => ({status: 'ok', output: ''}))});
	await session.start();
	assert.deepEqual(agent.received[2]!.params.mcpServers, []);
	session.close();
});

test('a model set while the chat answers comes with the next message', async () => {
	const agent = new FakeAgent();
	let promptId: number | string | undefined;
	agent.handlers['session/prompt'] = (_p, msg) => void (promptId = msg.id);
	const {session, events} = make(agent);
	session.send('one');
	while (promptId === undefined) await tick(2);
	await session.setModel('model-x');
	assert.ok(!agent.received.some(m => m.method === 'session/set_model'));
	agent.reply(promptId, {stopReason: 'end_turn'});
	await turnEnd(events);
	agent.handlers['session/prompt'] = () => ({stopReason: 'end_turn'});
	events.length = 0;
	session.send('two');
	await turnEnd(events);
	assert.deepEqual(agent.received.slice(-2).map(m => m.method), ['session/set_model', 'session/prompt']);
	assert.equal(session.model, 'model-x');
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

test('a change of the instructions shows the user the edit and waits; auto mode asks too', async () => {
	const ok = await editTurn({}, 'allow');
	assert.deepEqual(ok.writes, ['old>new']);
	assert.equal(ok.asked.toolName, 'Edit');
	assert.equal(ok.asked.path, '/hub/YENA.md');
	assert.equal(ok.asked.always, false);
	assert.ok(ok.asked.preview);
	assert.ok(!ok.result.isError);
	const no = await editTurn({}, 'deny');
	assert.deepEqual(no.writes, []);
	assert.equal(no.result.isError, true);
	const judge = {judge: async () => ({allow: true, reason: ''}), close: () => undefined};
	assert.deepEqual((await editTurn({mode: 'auto', auto: {judge, userDecides: () => false}}, 'allow')).writes, ['old>new']);
});

test('acceptEdits changes the instructions at once; plan mode and a failed match change nothing', async () => {
	const done = await editTurn({mode: 'acceptEdits'});
	assert.deepEqual([done.writes, done.questions], [['old>new'], 0]);
	const plan = await editTurn({mode: 'plan'});
	assert.deepEqual([plan.writes, plan.questions, plan.result.isError], [[], 0, true]);
	const failed = await editTurn({}, undefined, true);
	assert.deepEqual([failed.writes, failed.questions, failed.result.content[0].text], [[], 0, 'not there']);
});

test('without a file to change the chat has no such tool', async () => {
	const none = await editTurn({instructionsFile: undefined});
	assert.equal(none.result, undefined);
	assert.deepEqual(none.writes, []);
});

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
	const {session, events} = make(agent, {shellRefused: () => void refused++});
	session.send('hi');
	await turnEnd(events);
	assert.equal(refused, 1);
	session.close();
});
