# grok

Grok Build integration for yena: the chat provider `grok` (label `Grok Build`). It drives xAI's official, unmodified `grok` CLI over the Agent Client Protocol (`grok agent stdio`, JSON-RPC on stdin and stdout), the way xAI documents it for "integration into other apps". It never calls the xAI API itself and never reads grok's login tokens.

It is a yena plugin (`runtime: "node"`, `entry: src/index.ts`, `install: bin/install`, version 0.1.0). It depends on chat `^0.7.39` (the contract and `registerChatProvider`) and md; rules (`^0.2.0`, what the chat may touch), account (`^0.9.3`, the `xai-key` kind) and project are optional and loaded at runtime. Without rules the chat only talks: `[permission] deny = ["*"]` refuses every tool (read-only ones included), nothing is writable, and the chat says so. `src/public.ts` gives `deniedPathsFor` (grok's home with its login), which the rules module closes to every other chat. It loads no UI: the views are chat's.

## Use

- `grok login` (deny for assistants): signs in with a device code (a SuperGrok or X subscription), in the terminal. The login lives in `<dataDir>/home/.grok/auth.json`.
- `grok logout` (confirm), `grok status` (safe), `grok model [<model> | default]` (confirm; the model of new chats).
- Chats: `chat new --provider grok`, or make Grok Build the default provider in the `Chat` settings tab. `chat ask`, `chat resume`, `chat sessions`, `chat stop` work as for Claude.
- An xAI API key: `account add <name> xai-key`, `account secret <name> key`, `account grant grok`. `XAI_API_KEY` in yena's environment works too.

## Credentials and origin

The user's and the assistant's chats run on the login; without a login they fall back to the API key. Everything else (unattended runs, module sessions, any unknown origin) runs on an API key only (`admit` refuses without one), the same rule as claude.

A key run gets a home of its own in `/tmp/yena-grok-<uid>/key-<hex>` (0700), removed when the chat is flushed: grok writes the key into its `auth.json`, and a key next to the login would also change which one grok uses. A key run starts a new session every time (the login's sessions are not in its home) and is not recorded.

The key is redacted from logs and from everything shown (`[xai key]`).

## Policy

Before every start the provider writes into grok's home:

- `sandbox.toml`, the custom profile `yena`, which extends `read-only`. It can write only the isolated projects with their docs and stages, plus grok's home and `/tmp`. Rules files and deny-write paths are `read_only`. `deny` (kernel-enforced, grok refuses to start when it cannot apply it) lists the rules module's `resolvePolicy` denies: its shared denies (other modules' secrets, `<checkout>/.yena`, `~/.ssh`, the other chats' private run folders in `/tmp`), the `.yenarules` deny-read paths and this module's `state.json`. Only existing, literal paths go in; a path with glob characters is covered by its nearest clean parent.
- `config.toml`:
  - `[sandbox] profile = "yena"`;
  - `[shell_environment_policy] inherit = "core"` (commands get no keys or tokens from the environment);
  - Claude, Cursor and Codex hooks and MCP servers off;
  - `[permission]` deny rules for the same paths, and ask rules for the `.yenarules` ask paths.

grok gets a small environment of its own (`PATH`, locale, `TZ`, proxies, `HOME`, `GROK_HOME`, `GROK_DISABLE_AUTOUPDATER=1`); yena's other variables, credentials included, are not passed.

Permission prompts come over ACP (`session/request_permission`) and are shown by chat's prompt. Allow picks grok's `allow_once` option and "always" its `allow_always`; deny picks `reject_once`. A cancel, an interrupt or a closed chat answers `cancelled`. In `acceptEdits` mode an edit inside a writable folder is accepted without asking. `ask` and a run that shows no prompts refuse every request (`denied-by-policy`). Requests the client did not offer (`fs/*`, `terminal/*`) are answered "method not found".

Residual risks:
- grok's own built-in read-only tools and commands run without a prompt; reads are bounded only by the sandbox's deny list.
- A deny glob on Linux covers only files that exist at launch.
- grok's `auth.json` stays readable to the model (grok needs it).
- The sandbox profile is fixed per session by name: a resumed session gets the profile as written at that start.

## Chat

`src/session.ts` (`GrokChatSession`, the chat module's `ChatSession`) starts grok on the first need and sends:
- `initialize` (no client fs or terminal);
- `authenticate` (`cached_token` or `xai.api_key`);
- `session/new` (cwd: yena's checkout, no MCP servers) or `session/load`, which drops the history grok replays.

Mapping:
- **Messages.** A message becomes `session/prompt` with the time and shell context as their own text blocks first.
- **Pictures** (grok 0.1.4). Each one is an ACP `image` block before the text.
- **Made pictures** (grok 0.1.4, `src/images.ts`). Ask for a picture, or `/imagine <what>` (sent as what grok's own command asks for). When grok's `image_gen` or `image_edit` finishes, the picture is copied from grok's session folder to `<dataDir>/images/grok-<time>-<id>.<ext>` (only a real picture inside grok's home, at most 20 MB) and given to the chat as a file, which the yena app saves on the user's computer. Grok makes pictures with an API key or a SuperGrok login; other logins get grok's own message about it.
- **Updates.**
  - Text chunks become `text-delta` events, then one `text` event per block.
  - Thoughts become `thinking` and `thinking-text`.
  - Tool calls show under Claude Code's names (`Bash`, `Read`, `Edit`, `Write`, `Grep`, `WebFetch`, `src/map.ts`), so the chat draws them as file cards and command boxes.
  - Plans, `usage_update` and `available_commands_update` feed the plan widget, the context meter and the command hints.
- **Modes.** Plan mode is grok's `plan` session mode; there is no auto mode.
- **Interrupt.** It sends `session/cancel`; when grok does not end the prompt within 8 s it is stopped, and the next message loads the session again.
- **Timeout.** A turn times out after 10 minutes of silence.

Chats are one at a time, local only (no background runner, no hosted chat, no module profiles yet). yena keeps its own record of the login chats in `<dataDir>/history/<session>.jsonl` (messages, titles) and `state.json` (`{v: 1, lastSessionId, chatModel, lastModel}`), because grok's sessions live in its SQLite store.

## Install

`bin/install` downloads the official binary for the platform from `https://x.ai/cli/grok-<version>-<os>-<arch>` into `.runtime/grok` (the latest stable version, or `GROK_VERSION`), checks that it runs and writes `.runtime/version`. The Linux builds need glibc 2.28+: on the Alpine image they run only with `gcompat` (or a glibc layer). Until then the install fails with that message.

## Development

`./yena dev check grok`. The tests drive a fake `grok agent stdio` (`tests/helpers.ts`) and check the config against the rules module's conformance kit (`tests/conformance.test.ts`); nothing in them runs the real CLI.

## Terms

xAI's documentation supports headless and ACP use "in scripts or bots, or … in other apps"; this module drives only the official CLI with the user's own login or key. Unattended runs stay on an API key.
