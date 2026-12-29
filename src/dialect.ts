import {isRecord, SignInError, str, type Call, type Dialect} from './deps/connector.js';

// What grok does its own way within ACP: names, its login, `/imagine`, pictures, and its copy and rewind of chats.

/** A saved login is used through this method, a key through the other. */
export const LOGIN = 'cached_token';
export const API_KEY = 'xai.api_key';

const forkError = (what: string): Error => new Error(`Grok did not ${what} the chat`);

// File lists of grok's rewind answers: paths, or records with one.
const paths = (v: unknown): string[] =>
	Array.isArray(v) ? v.flatMap(f => (typeof f === 'string' ? f : isRecord(f) ? (str(f['path']) ?? str(f['file_path']) ?? '') : '') || []) : [];

// Grok counts prompts by position, so its list and yena's record must be as long as each other.
async function checkPoints(call: Call, sessionId: string, total: number): Promise<Record<string, unknown>[]> {
	const r = await call('_x.ai/rewind/points', {sessionId});
	const points = isRecord(r) && Array.isArray(r['rewind_points']) ? r['rewind_points'].filter(isRecord) : [];
	if (points.length !== total) throw new Error(`Grok keeps ${points.length} messages of this chat and yena ${total}, so it cannot be rewound safely`);
	return points;
}

export const dialect: Dialect = {
	// Grok names the saved login only while xAI accepts it. Asked for it all the same, it starts a sign-in in a browser
	// that nobody sees, and waits.
	checkHello: (hello, auth) => {
		const methods = isRecord(hello) ? hello['authMethods'] : undefined;
		if (auth['methodId'] !== LOGIN || !Array.isArray(methods) || methods.some(m => isRecord(m) && m['id'] === LOGIN)) return;
		throw new SignInError('Grok is not signed in: xAI no longer accepts the saved login. Run grok login.');
	},
	refused: auth => (auth['methodId'] === LOGIN ? 'Grok is not signed in (grok login)' : 'The xAI API key was refused'),
	// Grok calls every MCP tool through use_tool, as <server>__<tool>.
	serverCall: (call, server) => {
		const raw = isRecord(call.rawInput) ? call.rawInput : {};
		const name = str(raw['tool_name']) ?? '';
		if (!name.startsWith(`${server}__`)) return undefined;
		return {tool: name.slice(server.length + 2), args: isRecord(raw['tool_input']) ? raw['tool_input'] : {}};
	},
	// `/imagine <prompt>` is a command of grok's own terminal, not of its agent: sent as what that command asks for.
	prompt: text => {
		const m = /^\/imagine\s+(\S[\s\S]*)$/.exec(text);
		return m
			? `Call the image_gen tool immediately, passing the user's prompt below verbatim: do not rewrite, embellish, or expand it. After the tool completes, briefly acknowledge it.\n\nPrompt: ${m[1]!.trim()}`
			: undefined;
	},
	madeImage: call => {
		const out = call.rawOutput;
		if (call.status !== 'completed' || !isRecord(out) || (out['type'] !== 'ImageGen' && out['type'] !== 'ImageEdit')) return undefined;
		return str(out['path']);
	},
	copy: {
		open: async (call, source, cwd) => {
			const forked = await call('_x.ai/session/fork', {sourceSessionId: source, sourceCwd: cwd, newCwd: cwd});
			const id = isRecord(forked) ? str(forked['newSessionId']) : undefined;
			if (id === undefined || id === '' || id.length > 200) throw forkError('copy');
			return id;
		},
		cut: async (call, sessionId, keep, total) => {
			await checkPoints(call, sessionId, total);
			const cut = await call('_x.ai/rewind/execute', {sessionId, targetPromptIndex: keep, mode: 'conversation_only', force: true});
			if (!isRecord(cut) || cut['success'] !== true) throw forkError('rewind');
		},
	},
	// Files changed by something else after grok are left, with all the rest.
	rewindFiles: async (call, sessionId, at) => {
		const points = await checkPoints(call, sessionId, at.total);
		if (!points.slice(at.index).some(p => p['has_file_changes'] === true)) return {canRewind: true, filesChanged: []};
		const rewind = (force: boolean) => call('_x.ai/rewind/execute', {sessionId, targetPromptIndex: at.index, mode: 'files_only', force});
		const look = await rewind(false);
		const conflicts = isRecord(look) ? paths(look['conflicts']) : [];
		if (conflicts.length > 0) return {canRewind: false, error: `changed since by something else: ${conflicts.slice(0, 5).join(', ')}`};
		const done = await rewind(true);
		if (!isRecord(done) || done['success'] !== true) return {canRewind: false, error: (isRecord(done) ? str(done['error']) : undefined) ?? 'Grok did not restore the files'};
		return {canRewind: true, filesChanged: paths(done['reverted_files'])};
	},
	stopErrors: {refusal: 'Grok refused to answer'},
};
