import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {bwrapArgs, configToml, sandboxToml, type PolicyInput} from '../src/policy.js';

const dir = () => mkdtempSync(path.join(tmpdir(), 'grok-policy-'));

const input = (root: string, extra: Partial<PolicyInput> = {}): PolicyInput => ({
	writable: [],
	readOnly: [],
	deny: [],
	askRead: [],
	askWrite: [],
	...extra,
});

test('the sandbox lists only existing literal paths; a glob path falls back to its parent', () => {
	const root = dir();
	mkdirSync(path.join(root, 'proj'));
	mkdirSync(path.join(root, 'secret'));
	mkdirSync(path.join(root, 'zone', 'odd[1]'), {recursive: true});
	writeFileSync(path.join(root, 'proj', '.yenarules'), '');
	mkdirSync(path.join(root, 'proj', 'fixed'));
	const toml = sandboxToml(
		input(root, {
			writable: [path.join(root, 'proj'), path.join(root, 'gone')],
			readOnly: [path.join(root, 'proj', '.yenarules'), path.join(root, 'proj', 'fixed')],
			deny: [path.join(root, 'secret'), path.join(root, 'zone', 'odd[1]', 'x'), 'relative/path'],
		}),
	);
	assert.match(toml, /\[profiles\.yena\]\nextends = "read-only"/);
	assert.ok(toml.includes(`read_write = [${JSON.stringify(path.join(root, 'proj'))}]`));
	assert.ok(toml.includes(`read_only = [${JSON.stringify(path.join(root, 'proj', 'fixed'))}]`), 'grok drops its sandbox over a file here');
	assert.ok(toml.includes(JSON.stringify(path.join(root, 'secret'))));
	assert.ok(toml.includes(JSON.stringify(path.join(root, 'zone'))), 'the glob path is covered by its parent');
	assert.ok(!toml.includes('gone') && !toml.includes('relative'));
});

test('a writable folder inside a denied one is dropped; a read-only chat writes nothing', () => {
	const root = dir();
	mkdirSync(path.join(root, 'a', 'b'), {recursive: true});
	const both = input(root, {writable: [path.join(root, 'a', 'b')], deny: [path.join(root, 'a')]});
	assert.match(sandboxToml(both), /read_write = \[\]/);
	mkdirSync(path.join(root, 'w'));
	assert.match(sandboxToml(input(root, {writable: [path.join(root, 'w')], readOnlyChat: true})), /read_write = \[\]/);
});

test('the config names the profile, a core environment and the permission rules', () => {
	const toml = configToml(input('/', {deny: ['/data/account/vault'], readOnly: ['/w/.yenarules'], askRead: ['/w/notes'], askWrite: ['/w/x (1)']}));
	assert.match(toml, /\[sandbox\]\nprofile = "yena"/);
	assert.match(toml, /\[shell_environment_policy\]\ninherit = "core"/);
	assert.match(toml, /hooks = false/);
	assert.ok(toml.includes('"Read(/data/account/vault)", "Read(/data/account/vault/**)"'));
	assert.ok(toml.includes('"Edit(/w/.yenarules)"'));
	assert.ok(toml.includes('ask = ["Read(/w/notes)", "Read(/w/notes/**)"]'), 'a path with parentheses is left to the sandbox');
});

test('the mounts mask what is denied: a folder is empty, a file too, a missing path is left out', () => {
	const root = dir();
	mkdirSync(path.join(root, 'secret'));
	writeFileSync(path.join(root, 'state.json'), '{}');
	writeFileSync(path.join(root, 'rules'), '');
	const line = bwrapArgs({deny: [path.join(root, 'secret'), path.join(root, 'state.json'), path.join(root, 'gone')], readOnly: [path.join(root, 'rules')]}, '/empty').join(' ');
	assert.ok(line.includes(`--ro-bind ${root}/rules ${root}/rules`));
	assert.ok(line.includes(`--tmpfs ${root}/secret --remount-ro ${root}/secret`));
	assert.ok(line.includes(`--ro-bind /empty ${root}/state.json`));
	assert.ok(!line.includes('gone'));
});

test('grok is shown under another name too, so the folder it is installed in stays masked', () => {
	const root = dir();
	const modules = path.join(root, 'modules');
	const from = path.join(modules, 'grok');
	mkdirSync(modules);
	writeFileSync(from, '');
	const line = bwrapArgs({deny: [modules], readOnly: []}, '/empty', {from, to: '/home/grok-program'}).join(' ');
	const shown = line.indexOf(`--ro-bind ${from} /home/grok-program`);
	assert.ok(shown > 0 && shown < line.indexOf(`--tmpfs ${modules} --remount-ro ${modules}`), 'taken from its folder before that is masked');
});

test('what lies in a denied folder is not mounted or listed again, and its rules stay', () => {
	const root = dir();
	const modules = path.join(root, 'modules');
	const inner = path.join(modules, 'core');
	mkdirSync(inner, {recursive: true});
	mkdirSync(`${modules}-old`);
	const denied = input('/', {deny: [inner, modules, `${modules}-old`]});
	const line = bwrapArgs(denied, '/empty').join(' ');
	assert.ok(line.includes(`--tmpfs ${modules} `) && line.includes(`--tmpfs ${modules}-old `));
	assert.ok(!line.includes(inner));
	assert.ok(sandboxToml(denied).includes(`deny = ${JSON.stringify([modules, `${modules}-old`]).replace(',', ', ')}`));
	assert.ok(configToml(denied).includes(`"Read(${inner})"`));
});

test('tools a chat was not given are denied by kind', () => {
	const toml = configToml(input('/', {without: ['write', 'bash', 'web']}));
	for (const rule of ['Edit(*)', 'Bash(*)', 'WebFetch(*)', 'WebSearch(*)']) assert.ok(toml.includes(JSON.stringify(rule)), rule);
	assert.ok(!toml.includes('Read(*)'));
	assert.ok(!configToml(input('/')).includes('(*)'));
});
