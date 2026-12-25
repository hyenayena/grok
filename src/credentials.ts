import type {Credentials, Logger} from '../../../src/api.js';

export const KEY_KIND = 'xai-key';
const KEY_FIELD = 'key';

export const API_KEY_ONLY = 'This run may use only an xAI API key, and none is stored. Add one: account add <name> --kind xai-key, then account secret <name> key';

export type ApiKey = {account: string; value: string};

// The stored keys are closed to this module until the user grants them.
export class NoGrant extends Error {
	constructor() {
		super('grok may not use stored credentials yet. Allow it (only you can): account grant grok');
	}
}

const isAccessError = (err: unknown): boolean => (err as {code?: unknown} | null)?.code === 'CREDENTIAL_ACCESS';

const redactors = new Set<string>();

export const registerKeyRedaction = (log: Logger, value: string): void => {
	if (redactors.has(value)) return;
	redactors.add(value);
	log.addRedactor(text => text.split(value).join('[xai key]'));
};

export const redactKeys = (text: string): string => {
	let out = text;
	for (const v of redactors) out = out.split(v).join('[xai key]');
	return out.replace(/xai-[A-Za-z0-9]{20,}/g, '[xai key]');
};

// The first usable xAI key of the account module, else XAI_API_KEY from yena's environment.
export async function findApiKey(credentials: Credentials | undefined, env: NodeJS.ProcessEnv, log: Logger): Promise<ApiKey | undefined> {
	if (credentials?.available()) {
		try {
			const accounts = await credentials.list(KEY_KIND);
			for (const a of accounts) {
				if (a.disabled || a.missing.length > 0) continue;
				const value = await credentials.read(a.name, KEY_FIELD);
				if (value === undefined || value === '') continue;
				registerKeyRedaction(log, value);
				return {account: a.name, value};
			}
		} catch (err) {
			if (isAccessError(err)) throw new NoGrant();
			throw err;
		}
	}
	const value = env['XAI_API_KEY'];
	if (typeof value === 'string' && value !== '') {
		registerKeyRedaction(log, value);
		return {account: 'XAI_API_KEY', value};
	}
	return undefined;
}
