# grok

Grok Build as a chat provider for yena: id `grok`, label `Grok Build`. It drives xAI's official, unmodified `grok` CLI over the Agent Client Protocol (`grok agent stdio`, JSON-RPC on stdin and stdout), the way xAI documents it for "integration into other apps". It never calls the xAI API itself, never reads grok's login tokens, and loads no UI: the views are chat's.

| | |
|---|---|
| Category | `integration` |
| Commands | `grok` |
| Depends on | [`connector`](../connector/README.md) (all that models share), `chat` (the contract) |
| Optional, loaded at runtime | `rules` (what the chat may touch), `account` (the `xai-key` kind), `phantom` (the model's own notes on code) |
| Credentials | `xai-key: read` |
| Not exported | everything (`@**`) |
| For other modules | `src/public.ts`: `deniedPathsFor` gives grok's home with its login, which the rules module closes to every other chat |

Without `rules` the chat only talks: `[permission] deny = ["*"]` refuses every tool (read-only ones included), nothing is writable, and the chat says so.

**More detail**

| Read | When you need |
|---|---|
| [docs/policy.md](docs/policy.md) | What the model may touch: the sandbox, bubblewrap, permission prompts, residual risks |
| [docs/chat.md](docs/chat.md) | How a chat maps onto ACP: messages, pictures, modes, auto mode, fork, module chats, the console tools |

## Setup

**With a subscription** (SuperGrok or X): `grok login` signs in with a device code, in the terminal.

**With an xAI API key:** `account add <name> --kind xai-key`, then `account secret <name> key`, then `account grant grok`. `XAI_API_KEY` in yena's environment works too.

Then `chat new --provider grok`, or make Grok Build the default provider in the `Chat` settings tab.

## Commands

| Command | Assistant | What it does |
|---|---|---|
| `grok login` | deny | Signs in. The login lives in `<dataDir>/home/.grok/auth.json` |
| `grok logout` | confirm | Signs out |
| `grok status` | safe | Shows the state |
| `grok model [<model> \| default]` | confirm | The model of new and open chats, or `default` for new ones |

`chat ask`, `chat resume`, `chat sessions` and `chat stop` work as for every model.

## Credentials and origin

| Origin | Runs on |
|---|---|
| The user, the assistant | The login; without one, the API key |
| Unattended runs, module sessions, any unknown origin | An API key only (`admit` refuses without one) |

**A login xAI no longer accepts.** Grok names the saved login at its start only while xAI accepts it. When it does not, the chat does not open and says to run `grok login`; asked to sign in all the same, grok would wait for a browser that nobody sees. Every other request of a start has 90 seconds; then grok is stopped and the chat says what it did not answer.

**A run on a key** gets a home of its own in `/tmp/yena-grok-<uid>/key-<hex>` (0700), removed when the chat is flushed. Grok writes the key into its `auth.json`, and a key next to the login would also change which one grok uses. Such a run starts a new session every time (the login's sessions are not in its home) and is not recorded.

**Redaction:** the key is replaced in logs and in everything shown (`[xai key]`).

## Install

`bin/install` installs the version named in `runtime/package-lock.json`: xAI's binary, from the package of the platform (`@xai-official/grok-<os>-<arch>`), checked by npm against the SHA-512 in that file. No script of the package runs. The binary lands in `.runtime/grok` and its version in `.runtime/version`, after it has run once.

A newer version: change it in `runtime/package.json`, run `npm install --prefix runtime --package-lock-only`, then the tests, and commit both files. Nothing updates it by itself.

## Development

`./yena dev check grok`. The tests drive a fake `grok agent stdio` (`tests/helpers.ts`) and check the config against the rules module's conformance kit (`tests/conformance.test.ts`). Nothing in them runs the real CLI.

## Terms

xAI's documentation supports headless and ACP use "in scripts or bots, or … in other apps"; this module drives only the official CLI with the user's own login or key. Unattended runs stay on an API key. Reports of subchats and events of monitors start a turn only in a chat on an API key; on the login they wait for the user's next message.
