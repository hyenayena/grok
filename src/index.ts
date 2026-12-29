import {fileURLToPath} from 'node:url';
import {createGrok} from './adapter.js';
import {grokCommand} from './commands.js';
import {modelPlugin} from './deps/connector.js';

export default modelPlugin(fileURLToPath(new URL('..', import.meta.url)), env => {
	const grok = createGrok(env);
	return {adapter: grok.adapter, command: grokCommand(env, grok)};
});
