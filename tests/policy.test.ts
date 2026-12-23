import assert from 'node:assert/strict';
import {mkdirSync, mkdtempSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import path from 'node:path';
import {test} from 'node:test';
import {bwrapArgs, configToml, isInside, literal, sandboxToml, userDecides, type PolicyInput} from '../src/policy.js';
import {editableIn} from '../src/runtime.js';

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

test('literal and isInside', () => {
	assert.equal(literal('/'), undefined);
	assert.equal(literal('/nope/nowhere'), undefined);
	assert.equal(literal('/tmp/../tmp'), '/tmp');
	assert.equal(isInside('/w/p/a.ts', ['/w/p']), true);
	assert.equal(isInside('/w/pp/a.ts', ['/w/p']), false);
	assert.equal(isInside('/w/p/../q/a.ts', ['/w/p']), false);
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

test('a path a rules file asks about is left to the user in every mode', () => {
	const asks = userDecides({askRead: ['/app/secret.txt'], askWrite: ['/app/deploy']}, '/app');
	assert.equal(asks({toolName: 'Edit', path: '/app/deploy/x.sh', input: {}}), true);
	assert.equal(asks({toolName: 'Edit', path: 'deploy/x.sh', input: {}}), true);
	assert.equal(asks({toolName: 'Edit', path: '/app/src/x.ts', input: {}}), false);
	assert.equal(asks({toolName: 'Bash', input: {command: 'cat ./secret.txt'}}), true);
	assert.equal(asks({toolName: 'Bash', input: {command: 'ls'}}), false);
	const editable = editableIn(['/app'], ['/app/deploy']);
	assert.equal(editable('/app/src/x.ts'), true);
	assert.equal(editable('/app/deploy/x.sh'), false);
	assert.equal(editable('/etc/passwd'), false);
});
