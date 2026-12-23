import {randomBytes} from 'node:crypto';
import {closeSync, fstatSync, openSync, readFileSync, realpathSync, writeFileSync, constants} from 'node:fs';
import path from 'node:path';
import {IMAGE_LIMITS, imageTypeOf, type ChatFile, type ChatImage} from './deps/chat.js';
import {isRecord, str, type ToolCall} from './map.js';
import {isInside} from './policy.js';
import {ensurePrivateDir} from './runtime.js';

// Pictures grok makes with its image_gen and image_edit tools. Grok leaves them in its session folder, which for an
// API key lasts one run, so each one is copied into the module's `images` folder and given to the chat as a file.

const MAX_BYTES = 20 * 1024 * 1024;
const MAX_KEPT = 256;
const EXT = {'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp'} as const;

export interface ImageStore {
	/** Copies the picture at `source` (a path grok gave) and describes it; undefined when it is not a picture of grok's own. */
	keep(source: string): ChatFile | undefined;
	read(id: string): ChatImage | undefined;
}

/** Where a finished call of grok's image tools left its picture. */
export function madeImage(call: ToolCall): string | undefined {
	const out = call.rawOutput;
	if (call.status !== 'completed' || !isRecord(out) || (out['type'] !== 'ImageGen' && out['type'] !== 'ImageEdit')) return undefined;
	return str(out['path']);
}

function readRegular(file: string): Buffer | undefined {
	const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	try {
		const st = fstatSync(fd);
		return st.isFile() && st.size <= MAX_BYTES ? readFileSync(fd) : undefined;
	} finally {
		closeSync(fd);
	}
}

export function createImageStore(dir: string, grokHome: string, now: () => Date = () => new Date()): ImageStore {
	const kept = new Map<string, string>();
	return {
		keep(source) {
			const real = realpathSync(source);
			if (!isInside(real, [realpathSync(grokHome)])) return undefined;
			const bytes = readRegular(real);
			const mediaType = bytes && imageTypeOf(bytes);
			if (!bytes || !mediaType) return undefined;
			ensurePrivateDir(dir);
			const id = randomBytes(4).toString('hex');
			const name = `grok-${now().toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-')}-${id}.${EXT[mediaType]}`;
			const file = path.join(dir, name);
			writeFileSync(file, bytes, {mode: 0o600, flag: 'wx'});
			kept.set(id, file);
			if (kept.size > MAX_KEPT) kept.delete(kept.keys().next().value!);
			return {id, name, path: file, mediaType, size: bytes.length};
		},
		read(id) {
			const file = kept.get(id);
			const bytes = file === undefined ? undefined : readRegular(file);
			const mediaType = bytes && imageTypeOf(bytes);
			if (!bytes || !mediaType) return undefined;
			if (bytes.length > IMAGE_LIMITS.fileBytes) throw new Error('The file is too large to send here');
			return {mediaType, data: bytes.toString('base64')};
		},
	};
}

/** `/imagine <prompt>` is a command of grok's own terminal, not of its agent: sent as what that command asks for. */
export function imaginePrompt(text: string): string | undefined {
	const m = /^\/imagine\s+(\S[\s\S]*)$/.exec(text);
	return m
		? `Call the image_gen tool immediately, passing the user's prompt below verbatim: do not rewrite, embellish, or expand it. After the tool completes, briefly acknowledge it.\n\nPrompt: ${m[1]!.trim()}`
		: undefined;
}
