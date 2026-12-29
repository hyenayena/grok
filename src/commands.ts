import {spawnSync} from 'node:child_process';
import type {CommandContext} from '../../../src/api.js';
import {NOT_INSTALLED, type createGrok} from './adapter.js';
import {ensurePrivateDir, runtimeVersion, type CommandParts, type ModelEnv} from './deps/connector.js';
import {buildEnv, isInstalled, loginPresent} from './runtime.js';

export function grokCommand({env, log, busy}: Pick<ModelEnv, 'env' | 'log' | 'busy'>, {paths, keys}: ReturnType<typeof createGrok>): CommandParts {
	// Grok's own sign-in, in the terminal: a device code, since the container has no browser.
	const runGrok = async (args: string[], ctx: CommandContext, what: string): Promise<boolean> => {
		if (!isInstalled(paths)) throw new Error(NOT_INSTALLED);
		if (!ctx.suspend && !ctx.terminal) throw new Error(`"grok ${what}" needs an interface that can hand over the terminal`);
		if (busy()) throw new Error('A Grok chat or ask is open; close it first');
		ensurePrivateDir(paths.home);
		ensurePrivateDir(paths.grokHome);
		const own = buildEnv(env, paths.home, paths.grokHome);
		// The yena app: Grok runs in a terminal on the server that the app shows.
		if (!ctx.suspend) return (await ctx.terminal!({command: paths.binary, args, cwd: paths.home, env: own})).code === 0;
		return ctx.suspend(() => spawnSync(paths.binary, args, {cwd: paths.home, env: own, stdio: 'inherit'}).status === 0);
	};

	return {
		description: 'Grok Build: sign-in, model and status (chats open with chat new --provider grok)',
		modelHint: 'grok models lists them',
		status: async () => {
			const key = await keys.find().then(
				k => k?.account ?? 'none',
				(err: unknown) => (err instanceof Error ? err.message : String(err)),
			);
			return [
				`Grok Build: ${isInstalled(paths) ? (runtimeVersion(paths.moduleDir) ?? 'installed') : 'not installed (modules/grok/bin/install)'}`,
				`Signed in: ${loginPresent(paths) ? 'yes (your chats use the login)' : 'no (grok login)'}`,
				`API key: ${key} (unattended runs use only a key)`,
			];
		},
		subcommands: [
			{
				name: 'login',
				usage: 'grok login',
				description: 'Sign in to Grok with a device code (your SuperGrok or X subscription)',
				agent: 'deny',
				run: async (_args, ctx) => {
					const ok = await runGrok(['login', '--device-auth'], ctx, 'login');
					log.info('grok login finished', {ok, signedIn: loginPresent(paths)});
					if (!ok) throw new Error('Grok sign-in did not finish');
					ctx.print('Signed in to Grok.');
				},
			},
			{
				name: 'logout',
				usage: 'grok logout',
				description: 'Sign out of Grok (stored API keys stay)',
				agent: 'confirm',
				run: async (_args, ctx) => {
					const ok = await runGrok(['logout'], ctx, 'logout');
					log.info('grok logout finished', {ok});
					if (!ok) throw new Error('Grok sign-out failed');
					ctx.print('Signed out of Grok.');
				},
			},
		],
	};
}
