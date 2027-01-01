import assert from 'node:assert/strict';
import {statSync} from 'node:fs';
import path from 'node:path';
import {after, test} from 'node:test';
import {literal} from '../src/deps/connector.js';
import {bwrapArgs, configToml, sandboxToml} from '../src/policy.js';
import {createGrok} from '../src/adapter.js';
import {modelPaths, type PathPolicy, type PolicyRequest, type Verdict} from '../src/deps/testing.js';
import {gatherPolicy, loadRulesKit, loadRulesPolicy, noopLog} from './helpers.js';

const {checkConformance, conformanceFixture} = await loadRulesKit();
const fx = conformanceFixture('grok');
after(fx.remove);

const projects = {dataDir: '', read: () => fx.request.projects!.read(), readSync: () => undefined};
const base = {...modelPaths(fx.request.dataDir, '/app/modules/grok'), projectDir: fx.request.projectDir};
const {adapter, paths} = createGrok({paths: base, log: noopLog, env: {}});

// A TOML list as yena writes it (JSON strings), after `key = `.
const listOf = (text: string, key: string): string[] => {
	const line = text.split('\n').find(l => l.startsWith(`${key} = `));
	return line === undefined ? [] : (JSON.parse(line.slice(key.length + 3)) as string[]);
};

// grok's permission rules on a file: `*` matches every tool, `Tool(p)` the path, `Tool(p/**)` everything under it.
const matches = (rules: string[], tool: string, p: string): boolean =>
	rules.some(r => {
		if (r === '*' || r === tool) return true;
		if (!r.startsWith(`${tool}(`) || !r.endsWith(')')) return false;
		const arg = r.slice(tool.length + 1, -1);
		return arg.endsWith('/**') ? p.startsWith(arg.slice(0, -2)) : p === arg;
	});

const judgeOf = (config: string) => (p: string, access: 'read' | 'write'): Verdict => {
	const tool = access === 'read' ? 'Read' : 'Edit';
	if (matches(listOf(config, 'deny'), tool, p)) return 'deny';
	if (matches(listOf(config, 'ask'), tool, p)) return 'ask';
	return 'allow';
};

const spied = async () => {
	const rules = await loadRulesPolicy();
	assert.ok(rules);
	const seen: {req?: PolicyRequest; policy?: PathPolicy} = {};
	const spy = {
		resolvePolicy: async (req: PolicyRequest) => {
			seen.req = req;
			seen.policy = await rules.resolvePolicy({...req, home: fx.paths.home, tmp: fx.paths.tmp});
			return seen.policy;
		},
	};
	return {spy, seen};
};

test('the permission rules grok is given are at least as strict as the rules module\'s', async () => {
	const {spy, seen} = await spied();
	const input = await gatherPolicy(adapter, {kind: 'chat', log: noopLog, projects, rules: spy});
	assert.ok(seen.policy);
	assert.deepEqual(await checkConformance(seen.policy, judgeOf(configToml(input))), []);
	assert.deepEqual(seen.req?.ownDenied, [paths.stateFile]);
});

test('the sandbox profile denies every existing denied path and keeps read-only ones read-only', async () => {
	const {spy, seen} = await spied();
	const input = await gatherPolicy(adapter, {kind: 'chat', log: noopLog, projects, rules: spy});
	const profile = sandboxToml(input);
	const deny = listOf(profile, 'deny');
	const readOnly = listOf(profile, 'read_only');
	const mounts = bwrapArgs(input, '/empty').join(' ');
	for (const p of seen.policy!.deny) {
		const lit = literal(p);
		if (lit !== undefined) assert.ok(deny.some(d => lit === d || lit.startsWith(`${d}/`)), p);
	}
	for (const p of seen.policy!.readOnly) {
		const lit = literal(p);
		if (lit !== undefined) assert.ok(statSync(lit).isDirectory() ? readOnly.includes(lit) : mounts.includes(`--ro-bind ${lit} ${lit}`), p);
	}
	for (const name of ['claude', 'serve', 'gemini']) assert.ok(deny.some(d => path.basename(d).startsWith(`yena-${name}-`)), name);
	assert.deepEqual(listOf(profile, 'read_write'), [fx.paths.writable]);
});

test('a read-only chat writes nothing, whatever the rules allow', async () => {
	const {spy} = await spied();
	const input = await gatherPolicy({...adapter, own: {asksReadOnly: true}}, {kind: 'ask', log: noopLog, projects, rules: spy});
	assert.deepEqual(listOf(sandboxToml(input), 'read_write'), []);
});

test('without the rules module every tool is refused', async () => {
	const input = await gatherPolicy(adapter, {kind: 'chat', log: noopLog, projects});
	assert.equal(input.toolsOff, true);
	const config = configToml(input);
	assert.deepEqual(listOf(config, 'deny'), ['*']);
	assert.deepEqual(listOf(config, 'ask'), []);
	assert.deepEqual(listOf(sandboxToml(input), 'read_write'), []);
});
