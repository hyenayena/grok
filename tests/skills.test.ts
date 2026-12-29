import assert from 'node:assert/strict';
import {test} from 'node:test';
import {skillRules} from '../src/adapter.js';

test('the system prompt names the skills, for grok shows a tool only after a search', () => {
	const skills = (list: string | undefined) => ({list: () => list, read: () => undefined});
	assert.match(skillRules(skills('- notes: How to take notes'))!, /yena's tool skill, .*\n\n- notes: How to take notes$/);
	assert.equal(skillRules(undefined), undefined);
	assert.equal(skillRules(skills(undefined)), undefined);
});
