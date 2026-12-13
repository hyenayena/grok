import path from 'node:path';

// grok's home (its login in .grok/auth.json, its sessions) for every other chat to keep its model away from. The
// API-key runs' homes are in grok's private run folder in /tmp, which the rules module closes on its own.
export const deniedPathsFor = (moduleDataDir: string): string[] => [path.join(path.dirname(moduleDataDir), 'grok', 'home')];
