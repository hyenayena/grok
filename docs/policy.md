# What the model may touch

The sandbox, bubblewrap, permission prompts and the residual risks. Back to the [README](../README.md).

What is allowed comes from the rules module's `resolvePolicy`; before every start this module translates it into two files in grok's home.

## `sandbox.toml`

Two custom profiles; `GROK_SANDBOX` names the one of this start.

| Profile | What it is |
|---|---|
| `yena` | Extends `read-only`. Can write only the isolated projects with their docs and stages, plus grok's home and `/tmp` |
| `yena-ask` | The same with nothing writable |

- **`read_only`:** the rules files and deny-write paths.
- **`deny`:** the denies of `resolvePolicy`: its shared ones (other modules' secrets, `<checkout>/.yena`, `~/.ssh`, the other chats' private run folders in `/tmp`), the `.yenarules` deny-read paths and this module's `state.json`.
- **Globs:** only existing, literal paths go in; a path with glob characters is covered by its nearest clean parent.
- **Network:** the profile closes it to commands (`restrict_network` of `read-only`); grok's own web tools keep it.

## `config.toml`

- `[sandbox] profile = "yena"`.
- `[shell_environment_policy] inherit = "core"`: commands get no keys or tokens from the environment.
- Claude, Cursor and Codex hooks and MCP servers are off.
- With the `phantom` module: `[[hooks.PreToolUse]]` and `[[hooks.PostToolUse]]` that run `phantom-hook.sh` of grok's home, see [Phantom comments](chat.md#phantom-comments). They clean an edit or refuse it, and never allow one.
- `[permission]`: deny rules for the same paths, and ask rules for the `.yenarules` ask paths.

## Bubblewrap around grok's own sandbox

On Linux grok starts in bubblewrap (`bwrapArgs` in `src/policy.ts`), which closes three gaps of its own sandbox (Landlock):

| Gap | What bubblewrap does |
|---|---|
| It opens `/dev/tty`; in a process with no terminal (yena's service) that fails, and grok goes on with no sandbox | `/dev/tty` is `/dev/null` there |
| It gives up over a file in `read_only` | Files (the rules files) are mounted read-only instead, and only folders are listed |
| It does not keep a command from reading a denied path | Denied folders are empty, and denied files are an empty file of grok's home. Not `/dev/null`: grok shuts every name of a file it denies, `/dev/tty` included |

**Checking that the sandbox holds.** Grok tells `sandbox-events.jsonl` whether it does (in `sessions/` since 1.0; 1.0 also refuses to start when it does not). So before the first chat with a policy grok is started once with nothing to do (`sandboxProblem`), and the log is read. When the sandbox does not hold, grok runs with `GROK_SANDBOX=off`, the shell is off (`Bash(*)` denied) and the chat says so.

**Grok's own program.** Yena installs its modules in the data root, which is closed to every chat, and grok starts itself once more inside its own sandbox, which shuts that folder again. So the program is mounted read-only as `grok-program` in grok's home and started from there (`mountsFor`), and its folder stays masked whole.

**Grok's placeholders.** Grok 1.0 covers every denied folder and file with an empty one that nobody may open. It keeps them in its home (`sandbox-blocked-dir.<pid>`, `sandbox-blocked.<pid>`) and never removes them. Before each command it looks through its home, and refuses the command (`spawn shell …: Operation not permitted`) when it cannot look at a folder there. A disk shared from a Mac refuses that for such folders at times. So the module removes them (`src/placeholders.ts`): those of a Grok that is gone before every start, and those of a started one once it has answered, for its mounts hold without the names. Such a disk may refuse this too and allow it a moment later, so it is tried again: before a start for up to 1.5 s, after one for about a minute, and when a command was refused. A folder that stays unreadable is named in the chat when it opens.

## The environment

grok gets a small one of its own: `PATH`, locale, `TZ`, proxies, `HOME`, `GROK_HOME`, `GROK_DISABLE_AUTOUPDATER=1`. yena's other variables, credentials included, are not passed.

## Permission prompts

They come over ACP (`session/request_permission`) and are shown by chat's prompt.

| Your answer | grok's option |
|---|---|
| Allow | `allow_once` |
| Always | `allow_always` |
| Deny | `reject_once` |
| A cancel, an interrupt or a closed chat | `cancelled` |

- In `acceptEdits` mode an edit inside a writable folder is accepted without asking.
- `ask` and a run that shows no prompts refuse every request (`denied-by-policy`).
- Requests the client did not offer (`fs/*`, `terminal/*`) are answered "method not found".

## Residual risks

- **Auto mode:** a model decides what runs without a question, and it can be wrong or misled by text in the action.
- **Reads:** grok's own built-in read-only tools and commands run without a prompt; reads are bounded only by the denied paths.
- **Deny globs:** on Linux one covers only files that exist at launch, and a denied file that is replaced while grok runs shows again.
- **The profile name:** a `.grok/sandbox.toml` in the checkout could define the same one.
- **The login:** grok's `auth.json` stays readable to the model (grok needs it).
- **Resumed sessions:** the sandbox profile is fixed per session by name, so a resumed session gets the profile as written at that start.
