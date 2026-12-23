# grok

Grok Build integration for yena: the chat provider `grok` (label `Grok Build`). It drives xAI's official, unmodified `grok` CLI over the Agent Client Protocol (`grok agent stdio`, JSON-RPC on stdin and stdout), the way xAI documents it for "integration into other apps". It never calls the xAI API itself and never reads grok's login tokens.

It is a yena plugin (`runtime: "node"`, `entry: src/index.ts`, `install: bin/install`, version 0.1.10). It depends on core (the console tools' texts), chat `^0.7.54` (the contract and `registerChatProvider`) and md; rules (`^0.2.0`, what the chat may touch), account (`^0.9.3`, the `xai-key` kind) and project are optional and loaded at runtime. Without rules the chat only talks: `[permission] deny = ["*"]` refuses every tool (read-only ones included), nothing is writable, and the chat says so. `src/public.ts` gives `deniedPathsFor` (grok's home with its login), which the rules module closes to every other chat. It loads no UI: the views are chat's.

## Use

- `grok login` (deny for assistants): signs in with a device code (a SuperGrok or X subscription), in the terminal. The login lives in `<dataDir>/home/.grok/auth.json`.
- `grok logout` (confirm), `grok status` (safe), `grok model [<model> | default]` (confirm; the model of new and open chats, or `default` for new ones).
- Chats: `chat new --provider grok`, or make Grok Build the default provider in the `Chat` settings tab. `chat ask`, `chat resume`, `chat sessions`, `chat stop` work as for Claude.
- An xAI API key: `account add <name> xai-key`, `account secret <name> key`, `account grant grok`. `XAI_API_KEY` in yena's environment works too.

## Credentials and origin

The user's and the assistant's chats run on the login; without a login they fall back to the API key. Everything else (unattended runs, module sessions, any unknown origin) runs on an API key only (`admit` refuses without one), the same rule as claude.

Grok names the saved login at its start only while xAI accepts it. When it does not, the chat does not open and says to run `grok login`: asked to sign in all the same, grok would wait for a browser that nobody sees. Every other request of a start has 90 seconds; then grok is stopped and the chat says what it did not answer.

A key run gets a home of its own in `/tmp/yena-grok-<uid>/key-<hex>` (0700), removed when the chat is flushed: grok writes the key into its `auth.json`, and a key next to the login would also change which one grok uses. A key run starts a new session every time (the login's sessions are not in its home) and is not recorded.

The key is redacted from logs and from everything shown (`[xai key]`).

## Policy

Before every start the provider writes into grok's home:

- `sandbox.toml`, the custom profile `yena`, which extends `read-only`, and `yena-ask`, the same with nothing writable; `GROK_SANDBOX` names the one of this start. It can write only the isolated projects with their docs and stages, plus grok's home and `/tmp`. Rules files and deny-write paths are `read_only`. `deny` lists the rules module's `resolvePolicy` denies: its shared denies (other modules' secrets, `<checkout>/.yena`, `~/.ssh`, the other chats' private run folders in `/tmp`), the `.yenarules` deny-read paths and this module's `state.json`. Only existing, literal paths go in; a path with glob characters is covered by its nearest clean parent.
- `config.toml`:
  - `[sandbox] profile = "yena"`;
  - `[shell_environment_policy] inherit = "core"` (commands get no keys or tokens from the environment);
  - Claude, Cursor and Codex hooks and MCP servers off;
  - `[permission]` deny rules for the same paths, and ask rules for the `.yenarules` ask paths.

On Linux grok starts in bubblewrap (`bwrapArgs` in `src/policy.ts`), which closes three gaps of its own sandbox (Landlock):
- it opens `/dev/tty`, and in a process with no terminal (yena's service) it fails and grok goes on with no sandbox: `/dev/tty` is `/dev/null` there;
- it gives up over a file in `read_only`, so files (the rules files) are mounted read-only instead and only folders are listed;
- it does not keep a command from reading a denied path, so denied folders are empty and denied files are an empty file of grok's home (not `/dev/null`: grok shuts every name of a file it denies, `/dev/tty` included).

Grok tells `sandbox-events.jsonl` whether its sandbox holds (in `sessions/` since 1.0; 1.0 also refuses to start when it does not). So before the first chat with a policy it is started once with nothing to do (`sandboxProblem`), and the log is read. When the sandbox does not hold, grok runs with `GROK_SANDBOX=off` and the shell is off (`Bash(*)` denied) and the chat says so. The profile also closes the network to commands (`restrict_network` of `read-only`); grok's own web tools keep it.

grok gets a small environment of its own (`PATH`, locale, `TZ`, proxies, `HOME`, `GROK_HOME`, `GROK_DISABLE_AUTOUPDATER=1`); yena's other variables, credentials included, are not passed.

Permission prompts come over ACP (`session/request_permission`) and are shown by chat's prompt. Allow picks grok's `allow_once` option and "always" its `allow_always`; deny picks `reject_once`. A cancel, an interrupt or a closed chat answers `cancelled`. In `acceptEdits` mode an edit inside a writable folder is accepted without asking. `ask` and a run that shows no prompts refuse every request (`denied-by-policy`). Requests the client did not offer (`fs/*`, `terminal/*`) are answered "method not found".

Residual risks:
- In auto mode a model decides what runs without a question, and it can be wrong or misled by text in the action.
- grok's own built-in read-only tools and commands run without a prompt; reads are bounded only by the denied paths.
- A deny glob on Linux covers only files that exist at launch, and a denied file that is replaced while grok runs shows again.
- A `.grok/sandbox.toml` in the checkout could define the same profile name.
- grok's `auth.json` stays readable to the model (grok needs it).
- The sandbox profile is fixed per session by name: a resumed session gets the profile as written at that start.

## Chat

`src/session.ts` (`GrokChatSession`, the chat module's `ChatSession`) starts grok on the first need and sends:
- `initialize` (no client fs or terminal);
- `authenticate` (`cached_token` or `xai.api_key`);
- `session/new` (cwd: yena's checkout; the only MCP server is yena's console, below) or `session/load`, which drops the history grok replays.

Mapping:
- **Messages.** A message becomes `session/prompt` with the time and shell context as their own text blocks first.
- **Pictures** (grok 0.1.4). Each one is an ACP `image` block before the text.
- **Made pictures** (grok 0.1.4, `src/images.ts`). Ask for a picture, or `/imagine <what>` (sent as what grok's own command asks for). When grok's `image_gen` or `image_edit` finishes, the picture is copied from grok's session folder to `<dataDir>/images/grok-<time>-<id>.<ext>` (only a real picture inside grok's home, at most 20 MB) and given to the chat as a file, which the yena app saves on the user's computer. Grok makes pictures with an API key or a SuperGrok login; other logins get grok's own message about it.
- **Updates.**
  - Text chunks become `text-delta` events, then one `text` event per block.
  - Thoughts become `thinking` and `thinking-text`.
  - Tool calls show under Claude Code's names (`Bash`, `Read`, `Edit`, `Write`, `Grep`, `WebFetch`, `src/map.ts`), so the chat draws them as file cards and command boxes.
  - Plans, `usage_update` and `available_commands_update` feed the plan widget, the context meter and the command hints.
- **Modes.** Plan mode is grok's `plan` session mode; in a chat without tools and in a module chat there is no auto mode.
- **Auto mode** (`src/auto.ts`). Every action that would ask you goes first to a second grok, which has no tools: it gets your last six messages and the action, and answers `allow` or `ask`. Only a clear `allow` runs; a refusal, an error, a timeout (60 s) or an action over 16,000 characters is asked, with the reason shown. It never refuses by itself. Edits inside a writable folder run without the check, as in `acceptEdits`; the `.yenarules` ask paths and the console commands that are asked every time always go to you. The policy above holds as in every mode. It takes the chat's model, so each check costs one short request. Grok 1.0 has a check of its own (Auto-review); yena does not use it, because older versions have none and an account can have it switched off.
- **CLAUDE.md** (grok 0.1.10, `src/instructions.ts`). The `CLAUDE.md` of the md hub (`<YENA_DATA>/md/CLAUDE.md`), the one claude's chats load, goes into every start of a chat and of `chat ask`: sent as `rules` in `initialize`, which grok adds to its system prompt. Grok keeps the system prompt a chat began with, so when the file has changed since (or the chat is older than this), the new text goes once with the next message; the chat's record names the version it has (a hash). So its text goes to xAI (the user's decision). Only that file: what it imports with `@` and `SOUL.md` are not read, a link is not followed, the first 64 KB count, and a `.yenarules` deny-read keeps it out. The check of auto mode, the characters of a module chat and a profile with `loadInstructions: false` (clan) do not get it.
- **Interrupt.** It sends `session/cancel`; when grok does not end the prompt within 8 s it is stopped, and the next message loads the session again.
- **Timeout.** A turn times out after 10 minutes of silence; waiting for the user's answer or for a console command does not count.
- **Fork and rewind.** Grok copies the session itself (`_x.ai/session/fork`); a rewind then cuts the copy before the chosen message (`_x.ai/rewind/execute`, `conversation_only`), after checking that grok counts as many messages as yena's record. `rewindFiles` puts the files grok changed since that message back (`files_only`), unless something else changed one of them later: then none is touched and the chat says which.
- **Model.** `grok model <model>` also reaches the open chats (`session/set_model`): at once, or with the next message while a chat answers.

Chats run side by side: at most 8 open and 4 at work, each with its own CLI process. `chat ask` runs beside them, but does not continue a chat that is open. They run in yena's process (its service holds them for the windows); there is no background runner of the module's own.

**Module chats** (chat profiles, for example `clan`; `src/table.ts`, `src/aside.ts`). The chat's grok is the moderator: grok's own system prompt is replaced by the profile's (`_meta.agentProfile` of `session/new` and `session/load`) and its only tools are the two that call MCP servers, `Agent` and `SendMessage` of a small MCP server of yena's (`yenatable`). Each character is another grok process started the same way, with no tools, in the chat's model; it remembers the conversation while the chat is open, stops after the profile's idle time and loads it again when called. The limit of calls per message, one call per character and what a character is told hold in the server, not in the prompt. A profile that needs any other tool is refused. `chat continue` does not go back to a module chat; after a resume the moderator remembers the conversation and the characters start anew.

yena keeps its own record of the login chats in `<dataDir>/history/<session>.jsonl` (messages, titles) and `state.json` (`{v: 1, lastSessionId, chatModel, lastModel}`), because grok's sessions live in its SQLite store.

## Console

With `commandBridge` (a chat of the service or a window) the chat gets yena's console as three tools, `list_commands`, `run_command` and `read_output`, the same as in the claude module (`src/console.ts`). They are an MCP server on `127.0.0.1`, one for every start of the CLI, with a random port, a random bearer token and a random name (`yena` and 8 hex digits: a project's own config could name a server too, and must not pass for this one). It refuses a request with an `Origin` or another `Host`, and closes with the CLI. A read-only chat (`chat ask`) and a chat without rules have none.

A `safe` command runs, a `confirm` one asks the user (a `Command` prompt), a `deny` one is refused, as the console decides. "Always" holds for that command until the chat closes; `chat start`, `chat send`, `claude tier`, `claude auth` and `export` are asked every time, and so is everything in plan mode. An interrupt takes the question back and ends the command. A call may take 590 s; comments in the answer's stream keep it alive meanwhile. Grok's own question about these tools is answered for the user, since the console asks itself.

## Install

`bin/install` downloads the official binary for the platform from `https://x.ai/cli/grok-<version>-<os>-<arch>` into `.runtime/grok` (the latest stable version, or `GROK_VERSION`), checks that it runs and writes `.runtime/version`. The Linux builds need glibc 2.28+: on the Alpine image they run only with `gcompat` (or a glibc layer). Until then the install fails with that message.

## Development

`./yena dev check grok`. The tests drive a fake `grok agent stdio` (`tests/helpers.ts`) and check the config against the rules module's conformance kit (`tests/conformance.test.ts`); nothing in them runs the real CLI.

## Terms

xAI's documentation supports headless and ACP use "in scripts or bots, or … in other apps"; this module drives only the official CLI with the user's own login or key. Unattended runs stay on an API key.
