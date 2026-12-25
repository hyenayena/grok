import {listSkills, readSkill, type SkillSources} from './deps/md.js';

// The skills every model of yena shares: of the installed modules and of the md hub. Grok reads them through a tool of
// yena's console, under the name its own ecosystem has for that.
export const SKILL_TOOL = 'skill';

export type Skills = {
	// One line for each skill, or undefined when there is none.
	list(): string | undefined;
	read(name: string, file?: string): string | undefined;
};

export const createSkills = (sources: SkillSources): Skills => ({
	list: () => {
		const lines = listSkills(sources).map(s => `- ${s.name}${s.description === '' ? '' : `: ${s.description}`}`);
		return lines.length === 0 ? undefined : lines.join('\n');
	},
	read: (name, file) => readSkill(sources, name, file),
});

// Grok sees the tools of an MCP server only when it searches for them, so the list is in its system prompt too.
export const skillRules = (skills: Skills | undefined): string | undefined => {
	const list = skills?.list();
	return list && `Yena's skills: instructions for particular tasks. When a task fits one, first read it with yena's tool ${SKILL_TOOL}, then follow it: call use_tool with tool_name "<yena's server>__${SKILL_TOOL}" and tool_input {"name": "<skill>"}, no search_tool needed. They are shared by all of yena's assistants; there is no file to look for.\n\n${list}`;
};
