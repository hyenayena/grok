import type {Logger} from '../../../../src/api.js';

// Structural copies of the types of the phantom module's public entry: it may not be installed.
export type Taken = {id?: string; text?: string; line: number};
export type PhantomNotes = {
	view: (file: string, content: string, startLine: number) => Promise<string | undefined>;
	take: (file: string, text: string) => Promise<{text: string; taken: Taken[]; problem?: string}>;
	place: (file: string, written: {text: string; taken: Taken[]; old?: string; original?: string; at?: number; by?: string}) => Promise<Array<{id: string; line: number}>>;
};

export type Phantom = {notes: PhantomNotes; mark: string; hint: string};

// Grok's names of its file tools.
const NAMES = {edit: 'search_replace', write: 'write', shell: 'run_terminal_command', search: 'grep'};

const ENTRY = new URL('../../../phantom/src/public.ts', import.meta.url);

// By the failed import and not by a look at the disk: the module may be installed in the overlay, where only the
// host's resolver finds it.
const notInstalled = (err: unknown): boolean => {
	const {code, url} = err as {code?: unknown; url?: unknown};
	return code === 'ERR_MODULE_NOT_FOUND' && typeof url === 'string' && url.split('?')[0] === ENTRY.href;
};

// Optional: without the phantom module (or with a broken one) the chat reads and writes files as they are.
export async function loadPhantom(moduleDataDir: string, log: Logger): Promise<Phantom | undefined> {
	try {
		const mod = (await import(ENTRY.href)) as {phantomNotes?: (dir: string, log?: Logger) => PhantomNotes; MARK?: unknown; phantomHint?: (names: typeof NAMES) => string};
		if (typeof mod.phantomNotes === 'function' && typeof mod.MARK === 'string' && typeof mod.phantomHint === 'function') {
			return {notes: mod.phantomNotes(moduleDataDir, log), mark: mod.MARK, hint: mod.phantomHint(NAMES)};
		}
		log.warn('phantom module has no notes for a chat');
	} catch (err) {
		if (!notInstalled(err)) log.warn('phantom module not loaded', {err});
	}
	return undefined;
}
