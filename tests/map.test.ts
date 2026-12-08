import assert from 'node:assert/strict';
import {test} from 'node:test';
import {canonicalTool, readCommands, readModel, readPlan, readToolCall, toolResultText} from '../src/map.js';

const call = (v: Record<string, unknown>) => readToolCall({toolCallId: 'c', title: 't', ...v})!;

test('tools show under the chat names: Bash, Read, Edit, Write, Grep, WebFetch', () => {
	assert.deepEqual(canonicalTool(call({kind: 'execute', rawInput: {command: 'ls', description: 'list'}})), {name: 'Bash', input: {command: 'ls', description: 'list'}});
	assert.deepEqual(canonicalTool(call({kind: 'read', rawInput: {target_file: '/a'}})), {name: 'Read', input: {file_path: '/a'}});
	assert.deepEqual(canonicalTool(call({kind: 'edit', rawInput: {file_path: '/a', old_string: 'x', new_string: 'y'}})), {
		name: 'Edit',
		input: {file_path: '/a', old_string: 'x', new_string: 'y'},
	});
	assert.deepEqual(canonicalTool(call({kind: 'edit', content: [{type: 'diff', path: '/n', oldText: null, newText: 'new'}]})), {name: 'Write', input: {file_path: '/n', content: 'new'}});
	assert.deepEqual(canonicalTool(call({kind: 'search', rawInput: {pattern: 'foo'}, locations: [{path: '/src'}]})), {name: 'Grep', input: {pattern: 'foo', path: '/src'}});
	assert.deepEqual(canonicalTool(call({kind: 'fetch', rawInput: {url: 'https://x.ai'}})), {name: 'WebFetch', input: {url: 'https://x.ai'}});
	assert.deepEqual(canonicalTool(call({kind: 'other', title: 'web_search', rawInput: {query: 'q'}})), {name: 'web_search', input: {query: 'q'}});
});

test('an update keeps what the first call said', () => {
	const first = call({kind: 'execute', rawInput: {command: 'ls'}, status: 'pending'});
	const next = readToolCall({toolCallId: 'c', status: 'completed', content: [{type: 'content', content: {type: 'text', text: 'out'}}]}, first)!;
	assert.equal(next.kind, 'execute');
	assert.deepEqual(next.rawInput, {command: 'ls'});
	assert.equal(next.status, 'completed');
	assert.equal(toolResultText(next), 'out');
	assert.equal(readToolCall({toolCallId: ''}), undefined);
	assert.equal(readToolCall('x'), undefined);
});

test('tool output: content blocks, else the raw output, cut at 64 KiB', () => {
	assert.equal(toolResultText(call({rawOutput: {stdout: 'hi'}})), 'hi');
	assert.equal(toolResultText(call({content: [{type: 'diff', path: '/a', newText: ''}]})), 'Updated /a');
	assert.match(toolResultText(call({rawOutput: 'x'.repeat(70_000)})), /\[output cut at 64 KiB\]$/);
});

test('plan, commands and model are read loosely', () => {
	assert.deepEqual(readPlan([{content: 'a', status: 'in_progress'}, {content: ' '}, 'x', {content: 'b', status: 'weird'}]), [
		{content: 'a', status: 'in_progress'},
		{content: 'b', status: 'pending'},
	]);
	assert.deepEqual(readCommands([{name: 'compact', description: 'Compact'}, {name: 'bad name'}, {}]), [{name: 'compact', description: 'Compact'}]);
	assert.equal(readModel({configOptions: [{id: 'model', currentValue: 'grok-4.6'}]}), 'grok-4.6');
	assert.equal(readModel({models: {currentModelId: 'grok-4.5'}}), 'grok-4.5');
	assert.equal(readModel({}), undefined);
});
