import {randomBytes} from 'node:crypto';
import {constants, mkdirSync, readdirSync, rmSync, watch, type FSWatcher} from 'node:fs';
import {open, readdir, rename, rm, writeFile} from 'node:fs/promises';
import path from 'node:path';
import type {Logger} from '../../../src/api.js';

// The way of grok's hooks to yena (phantom-hook.sh is the other end). A hook runs inside grok's sandbox with no
// network, so an event comes as a file in a folder of /tmp, and the answer goes into a folder the sandbox can only read.
// The shell of the chat reaches the first folder too: an event is a claim, and whoever answers it applies the rules.

export type Answer = Record<string, unknown> | undefined;
export type HookBox = {env: {YENA_HOOK_IN: string; YENA_HOOK_OUT: string}; close(): void};

const EVENT = /^([0-9]{1,12}-[0-9]{1,14})\.in$/;
const EVENT_MAX = 2 * 1024 * 1024;
const AT_ONCE = 32;
// A lost notice of the file system costs this much.
const LOOK_MS = 250;
const LOOK_ALWAYS_MS = 25;
const BOX = /^hooks-([0-9]+)-[0-9a-f]{12}$/;

const mine = new Set<string>();

const alive = (pid: number): boolean => {
	try {
		process.kill(pid, 0);
		return true;
	} catch (err) {
		return (err as NodeJS.ErrnoException).code === 'EPERM';
	}
};

// Boxes of a yena that is gone. In a container the new one has the pid of the old.
function sweep(parent: string): void {
	for (const name of readdirSync(parent)) {
		const pid = Number(BOX.exec(name)?.[1] ?? Number.NaN);
		if (Number.isNaN(pid) || mine.has(name) || (pid !== process.pid && alive(pid))) continue;
		rmSync(path.join(parent, name), {recursive: true, force: true});
	}
}

async function readEvent(file: string): Promise<unknown> {
	const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const st = await handle.stat();
		if (!st.isFile() || st.size > EVENT_MAX) throw new Error('not an event');
		return JSON.parse(await handle.readFile('utf8')) as unknown;
	} finally {
		await handle.close();
	}
}

// requests: a private folder the sandbox may write; answers: one it may not.
export function openHookBox(opts: {requests: string; answers: string; answer: (event: unknown) => Promise<Answer>; log: Logger}): HookBox {
	const {log} = opts;
	const name = `hooks-${process.pid}-${randomBytes(6).toString('hex')}`;
	mine.add(name);
	for (const parent of [opts.requests, opts.answers]) sweep(parent);
	const inbox = path.join(opts.requests, name);
	const outbox = path.join(opts.answers, name);
	for (const dir of [inbox, outbox]) mkdirSync(dir, {mode: 0o700});
	const taken = new Set<string>();
	let running = 0;
	let closed = false;

	const serve = async (id: string): Promise<void> => {
		let answer: Answer;
		try {
			answer = await opts.answer(await readEvent(path.join(inbox, `${id}.in`)));
		} catch (err) {
			// No answer: the hook gives up in its time, and refuses what it could not have checked.
			log.warn('hook event not answered', {errClass: err instanceof Error ? err.name : typeof err});
			return;
		}
		if (closed) return;
		const file = path.join(outbox, `${id}.out`);
		await writeFile(`${file}.new`, answer === undefined ? '' : JSON.stringify(answer), {mode: 0o600, flag: 'wx'});
		await rename(`${file}.new`, file);
	};

	const look = async (): Promise<void> => {
		const here = new Set((await readdir(inbox)).flatMap(n => EVENT.exec(n)?.[1] ?? []));
		for (const id of taken) {
			if (here.has(id)) continue;
			taken.delete(id);
			await rm(path.join(outbox, `${id}.out`), {force: true});
		}
		for (const id of here) {
			if (taken.has(id) || running >= AT_ONCE) continue;
			taken.add(id);
			running++;
			void serve(id)
				.catch(err => log.warn('hook answer not written', {errClass: err instanceof Error ? err.name : typeof err}))
				.finally(() => {
					running--;
				});
		}
	};
	let looking = false;
	let again = false;
	const wake = (): void => {
		if (closed) return;
		if (looking) {
			again = true;
			return;
		}
		looking = true;
		look()
			.catch(err => {
				if (!closed) log.warn('hook folder not read', {errClass: err instanceof Error ? err.name : typeof err});
			})
			.finally(() => {
				looking = false;
				if (again) {
					again = false;
					wake();
				}
			});
	};

	let watcher: FSWatcher | undefined;
	try {
		watcher = watch(inbox, {persistent: false}, wake);
		watcher.on('error', () => undefined);
	} catch {
		log.info('hook folder is looked at, not watched');
	}
	const timer = setInterval(wake, watcher ? LOOK_MS : LOOK_ALWAYS_MS);
	timer.unref();

	return {
		env: {YENA_HOOK_IN: inbox, YENA_HOOK_OUT: outbox},
		close: () => {
			if (closed) return;
			closed = true;
			watcher?.close();
			clearInterval(timer);
			mine.delete(name);
			for (const dir of [inbox, outbox]) rmSync(dir, {recursive: true, force: true});
		},
	};
}
