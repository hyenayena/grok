import {spawnSync} from 'node:child_process';
import type {Command, CommandContext, Credentials, Logger} from '../../../src/api.js';
import {findApiKey} from './credentials.js';
import {openSessions, type Hub} from './provider.js';
import {buildEnv, ensurePrivateDir, isInstalled, loginPresent, runtimeVersion, type Paths} from './runtime.js';
import {isModelId, type Store} from './store.js';

export type CommandDeps = {paths: Paths; store: Store; log: Logger; credentials?: Credentials; env: NodeJS.ProcessEnv; hub: Hub};

const NOT_INSTALLED = 'Grok Build is not installed. Run modules/grok/bin/install.';

export function createGrokCommand(deps: CommandDeps): Command {
	const {paths, store, log, hub} = deps;

	const busy = (): boolean => hub.asking !== undefined || hub.opening.size > 0 || openSessions(hub).length > 0;

	// Grok's own sign-in, in the terminal: a device code, since the container has no browser.
	const runGrok = async (args: string[], ctx: CommandContext, what: string): Promise<boolean> => {
		if (!isInstalled(paths)) throw new Error(NOT_INSTALLED);
		if (!ctx.suspend && !ctx.terminal) throw new Error(`"grok ${what}" needs an interface that can hand over the terminal`);
		if (busy()) throw new Error('A Grok chat or ask is open; close it first');
		ensurePrivateDir(paths.home);
		ensurePrivateDir(paths.grokHome);
		const env = buildEnv(deps.env, paths.home, paths.grokHome);
		// The yena app: Grok runs in a terminal on the server that the app shows.
		if (!ctx.suspend) return (await ctx.terminal!({command: paths.binary, args, cwd: paths.home, env})).code === 0;
		return ctx.suspend(() => {
			const r = spawnSync(paths.binary, args, {cwd: paths.home, env, stdio: 'inherit'});
			return r.status === 0;
		});
	};

	const status = async (ctx: CommandContext): Promise<void> => {
		const state = store.read();
		let key = 'none';
		try {
			const k = await findApiKey(deps.credentials, deps.env, log);
			if (k) key = k.account;
		} catch (err) {
			key = err instanceof Error ? err.message : String(err);
		}
		ctx.print(
			[
				`Grok Build: ${isInstalled(paths) ? (runtimeVersion(paths) ?? 'installed') : 'not installed (modules/grok/bin/install)'}`,
				`Signed in: ${loginPresent(paths) ? 'yes (your chats use the login)' : 'no (grok login)'}`,
				`API key: ${key} (unattended runs use only a key)`,
				`Chat model: ${state.chatModel ?? 'default'}`,
				`Last session: ${state.lastSessionId ?? '(none)'}`,
			].join('\n'),
		);
	};

	const switchOpen = async (model: string, ctx: CommandContext): Promise<void> => {
		const open = openSessions(hub);
		const failed: string[] = [];
		for (const session of open) {
			await session.setModel(model).catch((err: unknown) => failed.push(err instanceof Error ? err.message : String(err)));
		}
		const done = open.length - failed.length;
		if (done > 0) ctx.print(done === 1 ? 'The open chat uses it too.' : `The ${done} open chats use it too.`);
		if (failed.length > 0) throw new Error([...new Set(failed)].join('\n'));
	};

	return {
		name: 'grok',
		description: 'Grok Build: sign-in, model and status (chats open with chat new --provider grok)',
		usage: 'grok <subcommand>',
		args: [{name: 'subcommand', description: 'One of the subcommands below'}],
		agent: 'safe',
		subcommands: [
			{name: 'status', usage: 'grok status', description: 'Show the install, sign-in, key and model', agent: 'safe'},
			{name: 'login', usage: 'grok login', description: 'Sign in to Grok with a device code (your SuperGrok or X subscription)', agent: 'deny'},
			{name: 'logout', usage: 'grok logout', description: "Sign out of Grok (stored API keys stay)", agent: 'confirm'},
			{
				name: 'model',
				usage: 'grok model [model]',
				description: 'Show or set the model of the chats, open ones included',
				agent: 'confirm',
				args: [{name: 'model', description: 'A Grok model id (grok models lists them), or default', optional: true}],
			},
		],
		run: async (args, ctx) => {
			const [sub, ...rest] = args;
			switch (sub) {
				case undefined:
					ctx.showHelp?.(['grok']);
					return;
				case 'status':
					return status(ctx);
				case 'login': {
					const ok = await runGrok(['login', '--device-auth'], ctx, 'login');
					log.info('grok login finished', {ok, signedIn: loginPresent(paths)});
					if (!ok) throw new Error('Grok sign-in did not finish');
					ctx.print('Signed in to Grok.');
					return;
				}
				case 'logout': {
					const ok = await runGrok(['logout'], ctx, 'logout');
					log.info('grok logout finished', {ok});
					if (!ok) throw new Error('Grok sign-out failed');
					ctx.print('Signed out of Grok.');
					return;
				}
				case 'model': {
					const value = rest[0];
					if (value === undefined) {
						ctx.print(`Chat model: ${store.read().chatModel ?? 'default'}`);
						return;
					}
					if (rest.length > 1) throw new Error('Usage: grok model [<model> | default]');
					if (value === 'default') store.update({chatModel: undefined});
					else if (isModelId(value)) store.update({chatModel: value});
					else throw new Error(`Not a model id: "${String(value).slice(0, 64)}"`);
					ctx.print(`New chats use ${value === 'default' ? "Grok's default model" : value}.`);
					// The default model has no name to switch to, so open chats keep theirs.
					if (value !== 'default') await switchOpen(value, ctx);
					return;
				}
				default:
					throw new Error(`Unknown subcommand "${String(sub).slice(0, 40)}". See "grok help"`);
			}
		},
	};
}
