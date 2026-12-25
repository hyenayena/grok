import {lstatSync, readdirSync, readFileSync, rmdirSync, unlinkSync} from 'node:fs';
import path from 'node:path';

// Grok covers every folder and file its sandbox denies with an empty one nobody may open, kept in its home under the
// number of the process that made it, and never removes it. Before each command it looks through its home, and one of
// these it cannot look at makes it refuse the command ("spawn shell …: Operation not permitted"). A disk shared from a
// Mac sometimes refuses exactly that. The mounts hold without the names, so the names go once their Grok has started.

const NAME = /^sandbox-blocked(-dir)?\.(\d{1,10})$/;
const STARTING_MS = 10_000;
const TICKS_PER_SECOND = 100;

type Owner = {parent: number; command: string; ageMs: number};

export function ownerOf(pid: number): Owner | undefined {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
		// The command is in brackets and may hold spaces and brackets itself.
		const rest = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
		const uptime = Number(readFileSync('/proc/uptime', 'utf8').split(' ')[0]);
		return {
			parent: Number(rest[1]),
			command: stat.slice(stat.indexOf('(') + 1, stat.lastIndexOf(')')),
			ageMs: (uptime - Number(rest[19]) / TICKS_PER_SECOND) * 1000,
		};
	} catch {
		return undefined;
	}
}

type Look = (pid: number) => Owner | undefined;

function startedBy(pid: number, root: number, look: Look): boolean {
	for (let p = pid, i = 0; p > 1 && i < 8; i++) {
		if (p === root) return true;
		p = look(p)?.parent ?? 0;
	}
	return false;
}

// Removes the names whose Grok is gone, or has its mounts: the one started as `ready`, and any that has run for a while.
export function sweepPlaceholders(grokHome: string, ready?: number, look: Look = ownerOf): void {
	let names: string[];
	try {
		names = readdirSync(grokHome);
	} catch {
		return;
	}
	for (const name of names) {
		const m = NAME.exec(name);
		if (!m) continue;
		const pid = Number(m[2]);
		const owner = look(pid);
		const starting = owner !== undefined && /^(bwrap|grok)/.test(owner.command) && owner.ageMs < STARTING_MS;
		if (starting && !(ready !== undefined && startedBy(pid, ready, look))) continue;
		try {
			const file = path.join(grokHome, name);
			// Neither follows a link nor takes a folder with something in it.
			if (m[1]) rmdirSync(file);
			else unlinkSync(file);
		} catch {
			// unreadableFolders tells of one that stays in the way
		}
	}
}

// Folders in Grok's home that make it refuse every command. Its own placeholders are fine as long as it can look at them.
export function unreadableFolders(grokHome: string): string[] {
	let entries;
	try {
		entries = readdirSync(grokHome, {withFileTypes: true});
	} catch {
		return [];
	}
	return entries
		.filter(e => {
			if (!e.isDirectory()) return false;
			const dir = path.join(grokHome, e.name);
			try {
				readdirSync(dir);
				return false;
			} catch (err) {
				if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false;
			}
			if (!NAME.test(e.name)) return true;
			try {
				lstatSync(dir);
				return false;
			} catch {
				return true;
			}
		})
		.map(e => e.name)
		.sort();
}
