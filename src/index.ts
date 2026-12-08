import type {ModulePlugin} from '../../../src/api.js';
import {createGrokCommand} from './commands.js';
import {registerChatProvider} from './deps/chat.js';
import {createGrokProvider, type Hub} from './provider.js';
import {resolvePaths} from './runtime.js';
import {Store} from './store.js';

const plugin: ModulePlugin = host => {
	const log = host.log;
	const paths = resolvePaths(host.dataDir);
	const store = new Store(paths.stateFile, paths.historyDir);
	const hub: Hub = {open: undefined, asking: undefined};
	const base = {paths, store, log, env: process.env, ...(host.credentials && {credentials: host.credentials})};
	const provider = createGrokProvider(base, hub);
	if (!registerChatProvider(provider)) log.warn('chat provider not registered');
	process.once('exit', () => hub.open?.session.close());
	return [createGrokCommand({...base, hub})];
};

export default plugin;
