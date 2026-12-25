import assert from 'node:assert/strict';
import {chmodSync, mkdirSync, mkdtempSync, readdirSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {clearTheWay, createSweeper, ownerOf, sweepPlaceholders, unreadableFolders} from '../src/placeholders.js';

const home = (...pids: number[]): string => {
	const dir = mkdtempSync(path.join(tmpdir(), 'grok-home-'));
	for (const pid of pids) {
		mkdirSync(path.join(dir, `sandbox-blocked-dir.${pid}`));
		chmodSync(path.join(dir, `sandbox-blocked-dir.${pid}`), 0);
		writeFileSync(path.join(dir, `sandbox-blocked.${pid}`), '', {mode: 0});
	}
	return dir;
};
const left = (dir: string): string[] => readdirSync(dir).sort();
const both = (pid: number): string[] => [`sandbox-blocked-dir.${pid}`, `sandbox-blocked.${pid}`];

test('the placeholders of a Grok that is gone, or has run for a while, are removed; those of one that starts stay', () => {
	const dir = home(11, 12, 13, 14);
	const look = (pid: number) =>
		({
			12: {parent: 2, command: 'bwrap', ageMs: 60_000},
			13: {parent: 3, command: 'bwrap', ageMs: 200},
			14: {parent: 4, command: 'node', ageMs: 200},
		})[pid];
	sweepPlaceholders(dir, undefined, look);
	assert.deepEqual(left(dir), both(13));
});

test('the one that has just answered loses its own at once; another that starts beside it does not', () => {
	const dir = home(21, 31);
	const look = (pid: number) =>
		({
			20: {parent: 1, command: 'bwrap', ageMs: 300},
			21: {parent: 20, command: 'bwrap', ageMs: 250},
			30: {parent: 1, command: 'bwrap', ageMs: 100},
			31: {parent: 30, command: 'grok', ageMs: 50},
		})[pid];
	sweepPlaceholders(dir, 20, look);
	assert.deepEqual(left(dir), both(31));
});

test('nothing else in the home is touched, nor a folder with something in it', () => {
	const dir = home();
	for (const n of ['sessions', 'sandbox-bwrap-sentinel', 'sandbox-blocked-dir.x', 'sandbox-blocked-dir.9']) mkdirSync(path.join(dir, n));
	writeFileSync(path.join(dir, 'sandbox-blocked-dir.9', 'kept'), '');
	writeFileSync(path.join(dir, 'auth.json'), '{}');
	const before = left(dir);
	sweepPlaceholders(dir, undefined, () => undefined);
	assert.deepEqual(left(dir), before);
	sweepPlaceholders(path.join(dir, 'missing'));
});

test('a folder nobody may open is told, a placeholder that can be looked at is not', {skip: process.getuid?.() === 0}, () => {
	const dir = home(41);
	mkdirSync(path.join(dir, 'sessions'));
	mkdirSync(path.join(dir, 'locked'));
	chmodSync(path.join(dir, 'locked'), 0);
	assert.deepEqual(unreadableFolders(dir), ['locked']);
	assert.deepEqual(unreadableFolders(path.join(dir, 'missing')), []);
});

test('the owner of a process is read from /proc', {skip: process.platform !== 'linux'}, () => {
	const me = ownerOf(process.pid);
	assert.equal(me?.parent, process.ppid);
	assert.ok(me.ageMs > 0 && me.ageMs < 600_000);
	assert.equal(ownerOf(2 ** 30), undefined);
});

test('a sweep the disk refuses is tried again, before a start and after one', {skip: process.getuid?.() === 0}, async () => {
	const later = async (use: (dir: string) => Promise<void> | void): Promise<string> => {
		const dir = home();
		mkdirSync(path.join(dir, 'sandbox-blocked-dir.1073741824'));
		// A folder that lets nothing in it be removed or looked at stands in for the disk; readable, so its names show.
		chmodSync(dir, 0o400);
		setTimeout(() => chmodSync(dir, 0o700), 30);
		await use(dir);
		return dir;
	};
	const before = await later(async dir => assert.deepEqual(await clearTheWay(dir, [10, 10, 60, 60]), []));
	assert.deepEqual(left(before), []);
	const after = await later(dir => {
		const sweep = createSweeper(dir, [10, 60, 60]);
		sweep();
		sweep();
	});
	await new Promise(r => setTimeout(r, 200));
	assert.deepEqual(left(after), []);
});

test('a folder that stays in the way is told after the last try', {skip: process.getuid?.() === 0}, async () => {
	const dir = home();
	mkdirSync(path.join(dir, 'locked'));
	chmodSync(path.join(dir, 'locked'), 0);
	assert.deepEqual(await clearTheWay(dir, [1, 1]), ['locked']);
});
