import {EventEmitter} from 'node:events';
import {PassThrough} from 'node:stream';
import type {CommandBridge, CommandRunRequest, CommandRunStatus, Logger} from '../../../src/api.js';
import type {AgentProcess} from '../src/session.js';

export const noopLog: Logger = {
	error: () => undefined,
	warn: () => undefined,
	info: () => undefined,
	debug: () => undefined,
	child: () => noopLog,
	addRedactor: () => undefined,
};

type Msg = {id?: number | string; method?: string; params?: any; result?: any; error?: any};

// A stand-in for `grok agent stdio`: the test answers each request the client sends.
export class FakeAgent {
	readonly stdin = new PassThrough();
	readonly stdout = new PassThrough();
	readonly stderr = new PassThrough();
	readonly received: Msg[] = [];
	readonly events = new EventEmitter();
	killed: string[] = [];
	private nextId = 1000;
	private readonly waiters = new Map<number | string, (m: Msg) => void>();
	private buffer = '';
	handlers: Record<string, (params: any, msg: Msg) => unknown> = {
		initialize: () => ({protocolVersion: 1, agentCapabilities: {loadSession: true}, authMethods: [{id: 'cached_token'}, {id: 'grok.com'}]}),
		authenticate: () => ({}),
		'session/new': () => ({sessionId: this.id, modes: {currentModeId: 'default', availableModes: [{id: 'default'}, {id: 'plan'}]}, configOptions: [{id: 'model', currentValue: 'grok-4.6'}]}),
		'session/load': () => ({}),
		'session/set_mode': () => ({}),
		'session/set_model': () => ({}),
	};

	constructor(readonly id = 'sess-1') {
		this.stdin.setEncoding('utf8');
		this.stdin.on('data', (chunk: string) => {
			this.buffer += chunk;
			let nl: number;
			while ((nl = this.buffer.indexOf('\n')) >= 0) {
				const line = this.buffer.slice(0, nl);
				this.buffer = this.buffer.slice(nl + 1);
				if (line.trim() !== '') this.onMessage(JSON.parse(line) as Msg);
			}
		});
	}

	process(): AgentProcess {
		const emitter = this.events;
		return {
			stdin: this.stdin,
			stdout: this.stdout,
			stderr: this.stderr,
			kill: (signal?: NodeJS.Signals) => {
				this.killed.push(signal ?? 'SIGTERM');
				if (this.killed.length === 1) setImmediate(() => this.exit(null, signal ?? 'SIGTERM'));
			},
			once: (event: string, cb: (...a: any[]) => void) => {
				emitter.once(event, cb);
			},
		} as AgentProcess;
	}

	exit(code: number | null, signal: string | null = null): void {
		this.stdout.end();
		this.events.emit('exit', code, signal);
	}

	private onMessage(m: Msg): void {
		this.received.push(m);
		if (m.method === undefined) {
			const w = this.waiters.get(m.id!);
			if (w) {
				this.waiters.delete(m.id!);
				w(m);
			}
			return;
		}
		this.events.emit(m.method, m.params, m);
		if (m.id === undefined) return;
		const h = this.handlers[m.method];
		if (!h) {
			this.send({id: m.id, error: {code: -32601, message: 'Method not found'}});
			return;
		}
		const result = h(m.params, m);
		// As the real one, it asks the servers it is given for their tools.
		if (m.method === 'session/new' || m.method === 'session/load') for (const s of m.params.mcpServers ?? []) void mcp(s, 'tools/list', {}).catch(() => undefined);
		if (result instanceof Promise) result.then(r => this.send({id: m.id, result: r}), e => this.send({id: m.id, error: {code: -32000, message: String(e?.message ?? e)}}));
		else if (result !== undefined) this.send({id: m.id, result});
	}

	send(m: Msg): void {
		this.stdout.write(`${JSON.stringify({jsonrpc: '2.0', ...m})}\n`);
	}

	reply(id: number | string, result: unknown): void {
		this.send({id, result});
	}

	update(update: Record<string, unknown>, sessionId = this.id): void {
		this.send({method: 'session/update', params: {sessionId, update}});
	}

	// The agent asks the client; resolves with the client's answer.
	ask(method: string, params: unknown): Promise<Msg> {
		const id = this.nextId++;
		return new Promise(resolve => {
			this.waiters.set(id, resolve);
			this.send({id, method, params});
		});
	}

	nextRequest(method: string): Promise<{params: any; msg: Msg}> {
		return new Promise(resolve => this.events.once(method, (params, msg) => resolve({params, msg})));
	}
}

export const tick = (ms = 0): Promise<void> => new Promise(r => setTimeout(r, ms));

// Yena's console with a few commands; `run` answers a line. A line that starts with "ask" needs the user.
export const fakeBridge = (run: (req: CommandRunRequest) => {status: CommandRunStatus; output: string}): CommandBridge => ({
	list: () => [{name: 'project', usage: 'project', policy: 'safe', description: 'Projects', aliases: [], subcommands: []}] as unknown as ReturnType<CommandBridge['list']>,
	run: async req => {
		if (req.line.startsWith('ask')) {
			const [, command, subcommand] = req.line.split(' ');
			const ok = await req.confirm!({line: req.line, command: command!, ...(subcommand && {subcommand}), caller: req.caller});
			if (!ok) return {status: req.signal?.aborted ? 'aborted' : 'declined', output: '', truncated: false, ms: 1};
		}
		return {...run(req), truncated: false, ms: 1};
	},
});

type Entry = {url: string; headers: {name: string; value: string}[]};

// One MCP request, as the CLI sends it.
export async function mcp(entry: Entry, method: string, params: unknown, opts: {id?: number | null; signal?: AbortSignal} = {}): Promise<any> {
	const id = opts.id === undefined ? 1 : opts.id;
	const res = await fetch(entry.url, {
		method: 'POST',
		headers: {'content-type': 'application/json', accept: 'application/json, text/event-stream', ...Object.fromEntries(entry.headers.map(h => [h.name, h.value]))},
		body: JSON.stringify({jsonrpc: '2.0', ...(id !== null && {id}), method, params}),
		...(opts.signal && {signal: opts.signal}),
	});
	const text = await res.text();
	if (id === null) return undefined;
	if (!res.headers.get('content-type')?.includes('event-stream')) return JSON.parse(text);
	const data = text.split('\n').find(l => l.startsWith('data: '))!.slice(6);
	return {...JSON.parse(data), comments: text.split('\n').filter(l => l.startsWith(':')).length};
}
