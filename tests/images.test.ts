import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import type {ChatEvent} from '../src/deps/testing.js';
import {dialect} from '../src/dialect.js';
import {AcpSession, createImageStore, FakeAgent, noopLog, tick} from './helpers.js';

const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC', 'base64');

function rig() {
	const root = mkdtempSync(path.join(tmpdir(), 'grok-images-'));
	const home = path.join(root, '.grok');
	const session = path.join(home, 'sessions', 's1', 'images');
	mkdirSync(session, {recursive: true});
	const made = path.join(session, '1.jpg');
	writeFileSync(made, PNG);
	const store = createImageStore({dir: path.join(root, 'images'), from: home, name: 'grok', now: () => new Date('2026-12-23T10:11:12Z')});
	return {root, home, session, made, store, done: () => rmSync(root, {recursive: true, force: true})};
}

test('a made picture is copied out of the session folder and can be read back', () => {
	const r = rig();
	try {
		const file = r.store.keep(r.made)!;
		assert.match(file.name, /^grok-20261223-101112-[0-9a-f]{8}\.png$/, 'the extension follows the bytes');
		assert.equal(file.path, path.join(r.root, 'images', file.name));
		assert.deepEqual([file.mediaType, file.size], ['image/png', PNG.length]);
		rmSync(r.home, {recursive: true});
		assert.deepEqual(readFileSync(file.path), PNG);
		assert.deepEqual(r.store.read(file.id), {mediaType: 'image/png', data: PNG.toString('base64')});
		assert.equal(r.store.read('nope'), undefined);
	} finally {
		r.done();
	}
});

test('a path outside grok\'s home, a link out of it and a file that is no picture are refused', () => {
	const r = rig();
	try {
		const outside = path.join(r.root, 'private.png');
		writeFileSync(outside, PNG);
		assert.equal(r.store.keep(outside), undefined);
		symlinkSync(outside, path.join(r.session, '2.jpg'));
		assert.equal(r.store.keep(path.join(r.session, '2.jpg')), undefined);
		writeFileSync(path.join(r.session, '3.jpg'), 'text');
		assert.equal(r.store.keep(path.join(r.session, '3.jpg')), undefined);
	} finally {
		r.done();
	}
});

test('a finished image_gen call gives the chat a file; a failed one or a missing file does not', async () => {
	const r = rig();
	try {
		const agent = new FakeAgent();
		agent.handlers['session/prompt'] = () => {
			const done = (id: string, status: string, file: string) => {
				agent.update({sessionUpdate: 'tool_call', toolCallId: id, title: 'image_gen', kind: 'other', status: 'pending', rawInput: {prompt: 'a hyena'}});
				agent.update({sessionUpdate: 'tool_call_update', toolCallId: id, status, rawOutput: {type: 'ImageGen', path: file, filename: '1.jpg', session_folder: r.session}});
			};
			done('t1', 'completed', r.made);
			done('t2', 'failed', r.made);
			done('t3', 'completed', path.join(r.session, 'missing.jpg'));
			return new Promise(resolve => setTimeout(() => resolve({stopReason: 'end_turn'}), 10));
		};
		const events: ChatEvent[] = [];
		const session = new AcpSession({id: 'grok', name: 'Grok', dialect, spawn: () => agent.process(), cwd: '/app', auth: {methodId: 'cached_token'}, redact: s => s, log: noopLog, images: r.store});
		session.subscribe(e => events.push(e));
		session.send('/imagine a hyena');
		for (let i = 0; i < 200 && !events.some(e => e.type === 'turn-end'); i++) await tick(5);
		const files = events.flatMap(e => (e.type === 'ui' && e.event.kind === 'file' ? [e.event.file] : []));
		assert.equal(files.length, 1);
		assert.equal((await session.file!(files[0]!.id))?.mediaType, 'image/png');
		const prompt = agent.received.find(m => m.method === 'session/prompt')!.params.prompt;
		assert.match(prompt[0].text, /image_gen[\s\S]*Prompt: a hyena$/);
		assert.ok(events.some(e => e.type === 'sent' && e.text === '/imagine a hyena'));
		session.close();
	} finally {
		r.done();
	}
});

test('/imagine needs a prompt; other lines go as they are', () => {
	assert.equal(dialect.prompt!('/imagine'), undefined);
	assert.equal(dialect.prompt!('/imagined x'), undefined);
	assert.equal(dialect.prompt!('draw /imagine x'), undefined);
	assert.ok(dialect.prompt!('/imagine a\nb')!.endsWith('Prompt: a\nb'));
});
