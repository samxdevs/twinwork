# How twinwork is put together

One project folder, any number of AIs. They share one append-only log
(`.twinwork/log.jsonl`) through `Store`. Everything else is a way for an AI, or
a person, to reach that log.

| Kind | What it is | Code |
|---|---|---|
| `app` | A program on this computer that the user has signed in to: Claude Code, ChatGPT/Codex, Gemini CLI, Copilot, Cursor... | `src/apps/*.js`, `src/acp.js` |
| `api` | An API key and a model | `src/api.js`, `src/chat.js`, `src/tools.js` |
| `web` | A chat website in a browser tab | `extension/`, `src/web.js` |

## Rules

- **No dependencies and no build step.** Node 18+, ES modules. The extension and the control panel are plain browser JavaScript.
- **Names.** Every AI on a team has a unique name matching `[a-z0-9_-]{1,32}`: `claude`, `chatgpt`, `gemini`, `deepseek`, `gemini-web`. `human` and `twinwork` are reserved.
- **Never print, log, send to the browser or commit an API key.** Keys live only in `configDir()`, never in a project.
- **Nothing an AI or a web page says is trusted.** It never decides what is allowed.
- **Expected problems throw `UserError`** with a message that says what to do next. People see that text as is.
- **Words people see**: plain, short, sentence case. Say "AI", "team", "on" and "off". Don't say agent, provider, MCP, daemon or token unless there is no other way.
- Comments say why, not what. Look at `src/store.js` and `src/mcp.js` for the style.

## Core (exists)

```js
// src/store.js
new Store(root)                    // also .root (real path of the project)
store.send(from, text, { to, quiet })   // quiet = worth knowing, not worth waking anyone
store.peek(name) / store.take(name)     // unread messages; take() marks them read, each is delivered once
store.state()                           // { messages: [{id, at, from, to, text, quiet}], tasks: Map, notes: Map, claims: [{path, by, auto, task}] }
store.touch(name) / store.lastSeen(name) / store.agents()   // presence
store.claimForEdit(name, files, cwd)    // null if the edit may go ahead (and the files are now claimed), else the reason it can't
store.releaseAuto(name)                 // end of turn
store.isOn(name) / store.setOn(name, on) / store.paused() / store.setPaused(bool)   // the user's switches
store.addTasks / updateTask / claim / release / note
UserError, HUMAN, DIR, findRoot

// src/mcp.js
TOOLS                                   // the 8 team tools: { name, description, inputSchema, ... }
callTool(store, me, name, args, signal) // -> Promise<string>

// src/format.js
instructions(me)   // how to behave on the team; goes in every AI's system prompt
inbox(messages)    // how new messages are shown to an AI
status(store, me)  // the board as text

// src/files.js
onPath(...names), firstExisting(...paths)      // find programs
jsonFile(path, { add(data), remove(data) })    // a reversible edit to a JSON settings file
CLI, serverCommand(name, base), hookCommand(name, base)

// src/proc.js
runTurn({ bin, args, cwd, env, input, onLine, log, signal })   // one process, one turn

// src/config.js   (per user, in configDir(): ~/.config/twinwork or %APPDATA%\twinwork, files are 0600)
configDir()
savedAIs()                 // [{ name, kind: 'api', provider, model, key, baseUrl } | { name, kind: 'app', command }]
saveAI(ai) / removeAI(name)
secret(name)               // a random token, created once and kept

// src/team.js
roster(store)              // -> Promise<Member[]>
// Member: { name, label, kind: 'app'|'api', detail, found, on, install, start(ctx) -> Worker }

// src/run.js
startRun(store, goal, { ais: Member[], lead, maxTurns, ask, interactive, quietMs, idleMs })
// -> { members: Map<name, { state: 'working'|'idle'|'failed', text }>, done: Promise<[{ name, ok, text }]>, stop() }
```

App turns, ACP and sign-in use `launchGroup` in `src/process-group.js`.
On Stop it asks the group to exit, then forces remaining programs to quit
after a second. On Windows it uses `taskkill /T`. An exit handler makes a
last attempt if twinwork exits early. A hard system kill skips exit handlers.
A program that detaches and outlives its parent can escape cleanup.

### Work left behind

`Store.withWorkers` records the run ID, names and process ID before work starts.
Async calls carry the ID through `AsyncLocalStorage`, apps and hooks through
`TWINWORK_RUN`, and tool servers also through `--run`. A single `free` event
releases matching claims and clears unfinished owners. Blocked tasks keep
their reason. Old logs and independently opened windows have no run ID.
On startup `recover()` only closes runs whose process no longer exists.
Worker shutdown precedes handoff. A turn that ignores cancellation gets
five seconds to settle before the runner closes its worker. Late tool calls
cannot take new tasks or file claims after the run ends.
The project lock also protects changes to the switches in `team.json`.

## Worker: an AI that can be given a turn

Everything `run` can start looks like this, whatever is behind it.

```js
start({ root, name, bin, extra, store, ask, log, activity, signal }) -> {
  turn(prompt, { signal }) -> Promise<{ text }>   // text: its closing words. Rejects only if this AI can't continue.
  close()                                         // free everything; safe to call twice
}
```

- `ask({ from, title, detail }) -> Promise<boolean>` asks the person. It resolves to `false` when nobody is there to answer. Example: `{ from: 'gemini', title: 'wants to run a command', detail: 'npm test' }`.
- `watchSilence` in `src/silence.js` counts app output, tool activity and API stream chunks. It ignores the API worker's own heartbeat. A question pauses the clock. The second argument to `ask` is an optional cancellation signal. A silence question (`kind: 'silence'`) disappears if the AI resumes. The default warning is at 10 minutes, or a stop at 30 minutes without an interactive terminal.
- `log(text)` appends to `.twinwork/run/<name>.log`.
- The same worker gets several turns and must remember the earlier ones.

### Interrupted turns

`attemptTurn` in `src/retry.js` classifies failures as temporary, usage limit,
signed out or permanent. Only temporary app errors get automatic retries,
with cancellable waits of 2, 5 and 10 seconds. The same worker keeps its
Claude session, Codex thread or live ACP session. A lost ACP process can
only start fresh. Each retry gets the current board and goal. API
requests keep the retry policy in `chat.js`.

The `signin` question starts the app's own login only after approval. The
panel shares its existing sign-in job and checks the account afterward.
For an app without a login command, `manual` asks the person to sign in
inside the app. One sign-in attempt is allowed per interrupted turn.

## Apps: `src/apps/*.js`

Each file default-exports one app, or an array of them. Adding an AI means adding a file.

```js
export default {
  name: 'gemini',
  label: 'Gemini CLI',
  detail: 'Your Google account',               // what the user signs in with
  install: 'npm i -g @google/gemini-cli',      // shown when it isn't found
  find: () => string | null,                   // full path to the program
  start: (ctx) => Worker,                      // most apps: (ctx) => acpWorker({ ...ctx, args: ['--acp'] })

  // For people who use the app themselves, with its own window open. Optional.
  files: [jsonFile('.gemini/settings.json', { add, remove })],   // or { path, add(text|null) -> text, remove(text) -> text|null }
  after: 'Approve the twinwork server when Gemini CLI asks.',    // the one thing the user must still do
  hook: { in, out },                                             // see below
}
```

`files`: `add` keeps everything already there and can run twice with the same
result. `remove` gives back what was there before (`null` = delete the file).
Commit-friendly: use the app's own project-folder variable or a relative path,
never an absolute one.

### Hooks

An app's hook runs `node .twinwork/runtime/cli.js hook --as <name>` with the
app's JSON on stdin. `hook.in` and `hook.out` translate between that app and us.

```js
in(payload) -> null | {
  event: 'session' | 'prompt' | 'before-edit' | 'after-tool' | 'stop',
  files: [],          // before-edit only: every file about to change
  cwd,
  subagent: false,    // true inside a subagent, which must not take the main chat's messages
}
out(result, payload) -> { stdout?: object, stderr?: string, exit?: number }
// result: { context: string }  add this to what the AI sees
//         { deny: string }     stop this edit, with the reason
//         { resume: string }   don't stop yet: act on this first
```

`hook.js` decides, the app only translates. When there is nothing to say, `out` isn't called.

Codex requires [individual hook trust](https://developers.openai.com/codex/hooks).
The connector leaves trust alone. It also checks completed `file_change`
items from `codex exec --json` with `store.edited`. The store claims free
paths and sends both sides a message for each clash in one transaction.
This cannot prevent or undo an edit.

## ACP: `src/acp.js`

Dozens of apps speak the [Agent Client Protocol](https://agentclientprotocol.com).
One client covers all of them, and passes our tools in at session start, so no
settings files change.

```js
acpWorker({ bin, args, env, root, name, store, ask, log }) -> Worker
```

Permission requests: our own tools are allowed. Reading in the project is
allowed. An edit in the project is allowed if `store.claimForEdit` says so.
Everything else goes to `ask`.

## API AIs

```js
// src/providers.js
PROVIDERS  // [{ id, label, wire: 'openai'|'anthropic'|'responses', baseUrl, keyUrl, envKey, local: bool }]   last one: id 'custom'
provider(id)

// src/chat.js: one streaming request, whatever the service
chat({ provider, model, key, baseUrl, system, messages, tools, signal }) -> Promise<{ text, toolCalls: [{ id, name, args }], raw }>
listModels({ provider, key, baseUrl, signal }) -> Promise<string[]>
// messages: { role: 'user', text } | { role: 'assistant', text, toolCalls, raw } | { role: 'tool', id, name, text }
// raw: whatever the service needs echoed back next time (thinking signatures and so on). Opaque to everyone else.
// tools: [{ name, description, parameters }]   (JSON Schema)

// src/tools.js: what an AI without its own tools can do. Shared by api and web.
toolset(store, me, { ask }) -> {
  specs: [{ name, description, parameters }],      // team tools + list_files, read_file, write_file, edit_file, search_files, run_command
  call(name, args, { signal }) -> Promise<string>, // problems come back as text starting "Error:", so the AI can react
}

// src/sandbox.js
sandboxed(command, { root }) -> { bin, args, env } | null   // null: no sandbox on this system, so ask first

// src/api.js
apiWorker({ ai, root, name, store, ask, log, chat, toolset }) -> Worker   // chat and toolset default to the real ones
```

File tools never leave the project, never follow a symlink out of it, and never
write to `.git`, `.twinwork` or any app's settings folder: those run code later.
`run_command` can write in the project and temp folders only, can't use the
network, can't read the rest of the home folder, and never sees an API key.

## Websites

The extension is deliberately thin: it puts text in the message box and reads
the reply. `src/web.js` decides what the text means.

```js
// src/web.js
new WebTeam(store, { ask, toolset })
  .join({ site, label }) -> { name, text }            // name: 'gemini-web', then 'gemini-web-2'. text: the first message to put in the chat
  .next(name, { wait, signal }) -> Promise<string|null>  // next text for the chat, or null after `wait` seconds
  .reply(name, { text, blocks }) -> Promise<void>     // the AI's answer. blocks: the content of every code block in it
  .setState(name, state)                              // 'idle' | 'waiting' (for the person to press send) | 'working'
  .leave(name)
  .members() -> [{ name, label, state }]
```

A website AI has no tools, so it writes them out. A code block whose first line is

```
@twinwork <code> <tool> key=value key="value with spaces"
```

is a tool call; the lines after it are its body. `<code>` is random for each
session, so text the AI is only quoting, from a web page or a file, can't
trigger anything.

## Control panel: `src/hub.js` and `src/ui/`

`twinwork` with no arguments starts a server on `127.0.0.1` and opens the panel.

```js
startHub(store, { port = 4747, deps }) -> Promise<{ url, close() }>   // deps: { roster, startRun, WebTeam, config, providers, listModels, connect }, for tests
```

It can start programs, so it is locked down: it only listens on `127.0.0.1`,
refuses a `Host` that isn't `127.0.0.1:<port>` or `localhost:<port>` and any
foreign `Origin`, and needs `Authorization: Bearer <token>` on every `/api`
request. The panel gets its token from the address (`http://127.0.0.1:4747/#<token>`).
The extension gets a different one that only opens `/api/web/*`.

| Request | Body | Answer |
|---|---|---|
| `GET /api/state` | | snapshot, below |
| `GET /api/stream` | | `text/event-stream`: `data: <snapshot>` now and on every change |
| `POST /api/on` | `{ name, on }` | |
| `POST /api/pause` | `{ paused }` | |
| `POST /api/say` | `{ text, to? }` | |
| `POST /api/run` | `{ goal, lead? }` | starts everyone who is on |
| `POST /api/stop` | | |
| `POST /api/answer` | `{ id, allow }` | answers a question |
| `GET /api/providers` | | `[{ id, label, keyUrl, local }]` |
| `POST /api/models` | `{ provider, key?, baseUrl? }` | `{ models: [] }` |
| `POST /api/ais` | `{ provider, model, key?, baseUrl?, name? }` | `{ name }` |
| `DELETE /api/ais/<name>` | | |
| `POST /api/look` | | looks for apps and asks about their accounts again, then the snapshot |
| `POST /api/signin` | `{ name }` | opens the app's own sign-in page |
| `POST /api/signin/stop` | `{ name }` | |
| `POST /api/connect` | | connects apps the user has open: `{ files: [], after: [{ label, text }] }` |
| `POST /api/clear` | | |
| `GET /api/pair` | | `{ url, token, project }` for the extension |
| `POST /api/web/join` | `{ site, label }` | `{ name, text }` |
| `GET /api/web/next?name=&wait=20` | | `{ text }`, `null` if nothing yet |
| `POST /api/web/reply` | `{ name, text, blocks }` | |
| `POST /api/web/state` | `{ name, state }` | |
| `POST /api/web/leave` | `{ name }` | |
| `GET /api/web/status` | | `{ project, paused, team: [{ name, label, on }] }` |

Success without an answer is `{ "ok": true }`. A problem is a 4xx or 5xx with `{ "error": "what to do" }`.

```js
// snapshot
{
  project: { name, path, git: true },
  paused: false,
  team: [{ name, label, kind, detail, on, found, install,
           state: 'working'|'waiting'|'idle'|'failed'|'away', problem: null, saved: false,
           account: null | { state: 'checking'|'in'|'out'|'unknown'|'signing-in', plan, url, problem } }],   // saved: added by the user, so it can be removed
  tasks: [{ id, title, files, owner, status, note }],       // status: todo | doing | done | blocked
  files: [{ path, by }],                                    // in use right now
  notes: [{ title, text, by }],
  messages: [{ id, at, from, to, text, quiet }],            // the latest 300
  run: { active, goal, results: [{ name, ok, text }] },
  questions: [{ id, from, title, detail, kind? }],                 // waiting for the person
}
```

### Signing in: `src/signin.js`

Apps sign in by themselves, on their company's page. An app module can say how:

```js
account: {
  login: ['auth', 'login'],                    // arguments that open the sign-in page
  status: ['auth', 'status'],                  // optional: arguments that say whether someone is signed in
  read: ({ code, out }) => ({ in, plan }),     // null if the answer isn't clear
  env: () => ({ ... }),                        // optional: the environment the app gets when it works for us
}
```

twinwork never handles a password and never reads the files an app keeps its
login in. An answer it doesn't understand counts as unknown, not as signed out.

## Browser extension: `extension/`

| File | Job |
|---|---|
| `manifest.json` | Manifest V3 |
| `background.js` | The only part that talks to the panel's server |
| `pair.js` | Runs on the panel's page; receives the address and token |
| `sites.js`, `dom.js` | What each website's page looks like, and how to type into it and read it |
| `content.js` | Runs on a chat page: join, type, wait, read, repeat |
| `popup.html/js/css` | The on/off switch |

Pairing: the panel page posts `{ type: 'twinwork:hello' }` to itself and the
extension answers `{ type: 'twinwork:extension', version }`. To connect, the
page posts `{ type: 'twinwork:pair', url, token, project }` and the extension
answers `{ type: 'twinwork:paired' }`. Both sides check `event.source === window`
and the origin.

`sites.js` and `dom.js` are plain scripts that share globals with `content.js`:

```js
globalThis.twinworkSites = [{
  id: 'gemini', name: 'gemini-web', label: 'Gemini', hosts: ['gemini.google.com'],
  composer: () => Element | null,      // the message box
  busy: () => boolean,                 // the AI is still writing
  replies: () => Element[],            // the AI's messages, oldest first
}]
globalThis.twinworkSiteFor = (host) => site        // a best guess for sites not in the list
globalThis.twinworkDom = {
  setText(composer, text) -> boolean,  // false if the text didn't take
  getText(composer) -> string,
  read(replyElement) -> { text, blocks: [string] },
}
```

The person always presses send. The extension types and reads, and never sends,
because most sites' terms restrict automated use. It never tries to look human
or get around a site's limits.
Only answers to messages twinwork put in the chat are read, never the rest of the user's chats.
