# How a chat works

The mapping between yena's chat and ACP. Back to the [README](../README.md).

What every model shares (the session, history, auto mode, module chats, the console tools, `YENA.md`, skills) is the [connector](../../connector/README.md)'s; this module holds only what is grok's own: `src/adapter.ts`, `src/runtime.ts` and `src/policy.ts`.

## Starting

grok starts on the first need, and the session sends:

1. `initialize` (no client fs or terminal);
2. `authenticate` (`cached_token` or `xai.api_key`);
3. `session/new` (cwd: yena's checkout; the only MCP server is [yena's console](#the-console-tools)) or `session/load`, which drops the history grok replays.

## Messages and updates

| In yena | In ACP |
|---|---|
| A message | `session/prompt`, with the time and shell context as their own text blocks first |
| A picture | An `image` block before the text |
| `text-delta` events, then one `text` event per block | Text chunks |
| `thinking` and `thinking-text` | Thoughts |
| File cards and command boxes | Tool calls, under Claude Code's names (the connector's `map.ts`): `Bash`, `Read`, `Edit`, `Write`, `Grep`, `WebFetch` |
| The plan widget, the context meter, the command hints | Plans, `usage_update`, `available_commands_update` |

## Pictures grok makes

The connector's `images.ts`. Ask for a picture, or `/imagine <what>` (sent as what grok's own command asks for).

- When grok's `image_gen` or `image_edit` finishes, the picture is copied from grok's session folder to `<dataDir>/images/grok-<time>-<id>.<ext>`: only a real picture inside grok's home, at most 20 MB.
- The chat gets it as a file, which the yena app saves on the user's computer.
- It needs an API key or a SuperGrok login; other logins get grok's own message about it.

## Modes

Plan mode is grok's `plan` session mode. A chat without tools and a module chat have no auto mode.

### Auto mode

The connector's `auto.ts`. Every action that would ask you goes first to a second grok, which has no tools. It gets your last six messages and the action, and answers `allow` or `ask`.

- **Only a clear `allow` runs.** A refusal, an error, a timeout (60 s) or an action over 16,000 characters is asked, with the reason shown. It never refuses by itself.
- **Not checked:** edits inside a writable folder run without the check, as in `acceptEdits`.
- **Always asked:** the `.yenarules` ask paths and the console commands that are asked every time.
- The [policy](policy.md) holds as in every mode.
- **Cost:** it takes the chat's model, so each check costs one short request.
- Grok 1.0 has a check of its own (Auto-review). yena does not use it, because older versions have none and an account can have it switched off.

## Instructions (`YENA.md`)

The connector's `instructions.ts`. The `YENA.md` of the md hub (`<YENA_DATA>/md/YENA.md`), the one every model of yena gets, goes into every start of a chat and of `chat ask`. So its text goes to xAI (the user's decision).

- **Its name:** the model sees it as `AGENTS.md`. That is only a name in the text it gets; no such file exists.
- **Changing it:** with the `edit_instructions` tool, see [The console tools](#the-console-tools).
- **How:** it is sent as `rules` in `initialize`, which grok adds to its system prompt.
- **When it changes:** grok keeps the system prompt a chat began with. So when the file has changed since (or the chat is older than this feature), the new text goes once with the next message. The chat's record names the version it has (a hash).
- **Only that file:** what it imports with `@` and `SOUL.md` are not read, a link is not followed, the first 64 KB count, and a `.yenarules` deny-read keeps it out.
- **Who does not get it:** the check of auto mode, the characters of a module chat, and a profile with `loadInstructions: false` (clan).

## During and after a turn

- **Interrupt** sends `session/cancel`. When grok does not end the prompt within 8 s it is stopped, and the next message loads the session again.
- **Timeout:** a turn times out after 10 minutes of silence. Waiting for your answer or for a console command does not count.
- **Fork and rewind:** grok copies the session itself (`_x.ai/session/fork`). A rewind then cuts the copy before the chosen message (`_x.ai/rewind/execute`, `conversation_only`), after checking that grok counts as many messages as yena's record.
- **Files on a rewind:** `rewindFiles` puts the files grok changed since that message back (`files_only`), unless something else changed one of them later: then none is touched and the chat says which.
- **Model:** `grok model <model>` also reaches the open chats (`session/set_model`): at once, or with the next message while a chat answers.

## Several chats

- At most 8 open and 4 at work, each with its own CLI process.
- `chat ask` runs beside them, but does not continue a chat that is open.
- They run in yena's process (its service holds them for the windows); there is no background runner of the module's own.

## Module chats

Chat profiles, for example `clan` (the connector's `table.ts`, the connector's `aside.ts`).

- **The moderator** is the chat's grok. The profile's system prompt replaces grok's own (`_meta.agentProfile` of `session/new` and `session/load`). Its only tools are the two that call MCP servers, `Agent` and `SendMessage` of a small MCP server of yena's (`yenatable`).
- **Each character** is another grok process started the same way, with no tools, in the chat's model. It remembers the conversation while the chat is open, stops after the profile's idle time and loads it again when called.
- **What it hears** is chat's (`createTableLog`): the message, the others' lines, and what it missed while it was silent. In a chat opened again it gets the whole talk.
- **The limits** hold in the server, not in the prompt: calls per message, one call per character, what a character is told.
- **A profile that needs any other tool** is refused.
- `chat continue` does not go back to a module chat. After a resume the moderator remembers the conversation and the characters start anew.

## The console tools

With `commandBridge` (a chat of the service or a window) the chat gets yena's console as three tools, `list_commands`, `run_command` and `read_output`, the same for every model (the connector's `console.ts`), `edit_instructions` as a fourth and `skill` as a fifth. A read-only chat (`chat ask`) and a chat without rules have none.

**The server** is an MCP server on `127.0.0.1`, one for every start of the CLI. It has a random port, a random bearer token and a random name (`yena` and 8 hex digits: a project's own config could name a server too, and must not pass for this one). It refuses a request with an `Origin` or another `Host`, and closes with the CLI.

**`edit_instructions`** changes your instructions (`YENA.md`, `AGENTS.md` for the model), because the CLI's own tools cannot write to the hub.

- It replaces one exact piece of that file and reaches nothing else in the hub.
- You confirm each change on a diff, in auto mode too. `acceptEdits` makes it at once, plan mode refuses it.
- Module chats and subchats do not have it, nor does a chat whose rules close the file to reading or writing.

**`skill`** (the connector's `skills.ts`) reads yena's skills, the same for every model: of the installed modules and of the md hub.

- Their names and descriptions are in the tool's description. Grok sees the tools of an MCP server only after a search, so the list is in `rules` too, after the instructions; a changed list reaches an open chat the way they do.
- Reading one asks nobody. Only the skill's own folder is read, and a `.yenarules` deny-read holds.
- Module chats do not have it. Without any skill there is no such tool.

**Permissions** of the other three are the console's: a `safe` command runs, a `confirm` one asks you (a `Command` prompt), a `deny` one is refused.

- "Always" holds for that command until the chat closes.
- Asked every time: `chat start`, `chat send`, `export`, the `model` and `tier` commands of any provider, and everything in plan mode.
- An interrupt takes the question back and ends the command.
- A call may take 590 s; comments in the answer's stream keep it alive meanwhile.
- Grok's own question about these tools is answered for you, since the console asks itself.

## Phantom comments

With the optional `phantom` module the model sees its own notes in the files it reads, and they never reach the disk. `src/phantom.ts` does it through grok's own hooks, so grok reads and writes the files itself, inside its sandbox. Only in a chat with tools: not in `ask`, not in a module chat.

| Hook | What happens |
|---|---|
| `PostToolUse` of `read_file` | The notes go into the text the model gets, each on a row of its own. Grok numbers only every tenth line, so the line after a row gets its number too |
| `PreToolUse` of `search_replace` and `write` | Phantom rows are taken out of the new text, and copied ones out of `old_string`. Grok's rules, your prompt and the mode see the cleaned edit; the answer never allows anything |
| `PostToolUse` of the same | The notes are saved, once grok says the edit was made |
| `PostToolUse` of `run_terminal_command` | A command that carried the mark is told that the shell writes files as they are |

- **A long read:** a hook gets at most 128 KB and may give back 64 K characters. Past that the notes of the lines come beside the text.
- **An edit that only adds a note** is refused by the hook, since it changes no code; the note is saved.
- **Fails closed for writes:** without an answer from yena an edit with a phantom comment is refused. A read just goes on without the notes.

**The way to yena** (`src/hookbox.ts`, `src/phantom-hook.sh`): a hook runs in grok's sandbox, which has no network. The event goes out as a file in `/tmp/yena-grok-<uid>/hooks-<pid>-<hex>`, and the answer comes back in `<dataDir>/hooks/hooks-<pid>-<hex>`, which the sandbox can only read. Both go when the chat closes. It costs about 30 ms for each read or edit. A command of the model could write an event of its own; so the notes are shown only for files the chat may read and saved only for files it may write.

## Data

yena keeps its own record of the login chats, because grok's sessions live in its SQLite store.

| Path | What it holds |
|---|---|
| `<dataDir>/history/<session>.jsonl` | Messages, titles |
| `<dataDir>/state.json` | `{v: 1, lastSessionId, chatModel, lastModel}` |
