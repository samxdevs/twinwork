# twinwork

Put any number of AIs to work in one project folder at the same time. They split the job, message each other while they work, and see which files others are using.

## Start in one minute

You need [Node.js](https://nodejs.org) 18 or later and [git](https://git-scm.com). Install twinwork once:

```bash
npm install -g github:samxdevs/twinwork
```

Then open a terminal in your project folder and run:

```bash
twinwork
```

1. The control panel opens in your browser.
2. Switch on the AIs you want.
3. Type what you want done and press **Start**.

One AI plans, then they all work. You can read along, write to them, or stop them at any time. Keep the terminal window open while they work. **Stop** also shuts down programs the apps started, such as test runs and local servers. Give it a few seconds to finish closing them. A program that detached and outlived its parent may need to be stopped separately.

To update, run the install command again. To try it without installing, or if the install says you don't have permission, use `npx github:samxdevs/twinwork` wherever this guide says `twinwork`. twinwork isn't on npm, so don't run `npx twinwork`: a package with that name wouldn't be ours.

## Three ways to add an AI

**An app you already pay for.** Best for most people, because it uses the plan you have.

1. Run `twinwork`. The first time, it opens **Connect your AIs**, which shows the apps it knows and whether each one is ready.
2. If one isn't installed, paste its command in a terminal and press **Check again**.
3. If one needs you to sign in, press **Sign in** and finish on the page that opens.

You sign in on that company's own page, through its own app. twinwork has no account of its own, never sees your password and never reads your saved logins. The **Sign in** button works for ChatGPT, Claude, GitHub Copilot and Cursor. For other apps, open the app once and sign in there.

**An API key.** You pay that service for what you use.

1. In the panel, press **Connect AIs** and choose **An API key**. Or run `twinwork add`.
2. Pick the service, paste the key and pick a model.

The key stays on your computer, in a private file outside your project. Save it this way rather than with `export` in your terminal: on a Mac, commands an AI runs can read the environment of your other programs.

**A website.** A chat you have open in your browser. Read [what the websites' terms say](#website-terms) first.

1. Run `twinwork extension`. It puts the extension in `twinwork-extension` in your home folder.
2. In Chrome, open `chrome://extensions` and turn on **Developer mode**.
3. Press **Load unpacked** and choose the `twinwork-extension` folder.
4. Run `twinwork`, press **Connect AIs**, choose **A website** and press **Connect**.
5. Open the chat site, click the twinwork icon and switch it on.

twinwork types each message. You press send.

## Which AIs work

| Kind | AIs |
|---|---|
| Apps | Claude Code, ChatGPT (Codex), Google Antigravity, Gemini CLI, GitHub Copilot, Cursor (Grok Build), Qwen Code, opencode |
| More apps | xAI Grok Build, Kimi Code, Mistral Vibe, Factory Droid, Kiro, Junie, Devin, Muse Code, Cline, Kilo Code, Auggie, Qoder, CodeBuddy, MiniMax Code, goose, Poolside, IBM Bob |
| Other apps | Any that speak the [Agent Client Protocol](https://agentclientprotocol.com) (ACP) |
| API keys | The services `twinwork add` lists, or your own address, including models that run on your computer |
| Websites | ChatGPT, Claude, Gemini, Google AI Studio, Grok, Perplexity, DeepSeek, Microsoft Copilot, Mistral, Kimi, Qwen, Z.ai, Meta AI, Poe, HuggingChat, Duck.ai |

To add an app that isn't in the list, give it a name and the command that starts it in ACP mode:

```bash
twinwork add --name myapp --command "myapp acp"
```

**What has been tried.** Claude Code and ChatGPT (Codex) have built small test projects together with real accounts. The other apps in the first row were tested with their real programs, but with a stand-in AI model or a free one. Cursor is the exception: it starts and sees the team's tools, but nobody has tried a full turn yet. The second row follows each app's documentation. Of the websites, Gemini had a full question and answer read live. Chat sites change often, so one can stop working until the extension is updated.

`twinwork list` shows what was found on your computer.

## If an AI goes quiet

After 10 minutes without a sign of life, choose **Keep waiting** or **Stop this AI**. The others can keep working. Time spent waiting for your answer doesn't count. A long turn can continue as long as the AI keeps reporting progress.

When `twinwork run` has no interactive terminal, it stops a silent AI after 30 minutes. Use `--idle-minutes 60` to give it an hour.

## If an app stops responding or signs out

For a temporary problem, twinwork tries again after 2, 5 and 10 seconds. It reuses the conversation when the app can resume it and asks the AI to check the files and task board first. Check any interrupted command before relying on its result. API services have their own retry rules.

If an app signs out during work, press **Sign in** and finish in your browser. For apps without a sign-in button, sign in inside the app and press **Try again**. You can also stop just that AI. Without an interactive terminal, `twinwork run` leaves it out. A usage limit or a permanent error stops that AI for this run.

## When a run ends

Finished tasks stay on the board. If an AI stops, fails or is switched off, its unfinished work and files are free for the team to take. If twinwork quits unexpectedly, open the project again to free work from that run. This leaves claims from separate app windows alone.

## Turn it on and off

Use the switches in the panel, or:

```bash
twinwork off           # the whole team
twinwork off claude    # one AI
twinwork on            # back on
```

While the team is off, nobody gets messages or starts anything new. The browser extension has its own switch for each chat.

## Use it inside apps you already have open

```bash
twinwork init
```

This connects the apps found on your computer to this project and tells you the one thing to approve in each. Then tell one of them what to build, and tell the others "join in with twinwork".

It adds a few lines to the apps' settings files in your project and keeps what was there. `twinwork remove` takes them out again.

A chat that has finished its turn sees new messages the next time you type in it. When you start the team from the panel or with `run`, twinwork wakes them for you.

## What the AIs share

| | |
|---|---|
| **Messages** | To one AI or to everyone. |
| **Tasks** | Who is doing what. Two AIs can't take the same task. |
| **Files in use** | The team can reserve files and folders. Which edits can be stopped depends on the app. |
| **Notes** | Decisions everyone must follow. |

## Commands

| | |
|---|---|
| `twinwork` | Open the control panel. Sets up the folder if needed |
| `twinwork run "<goal>"` | Start the team from the terminal |
| `twinwork list` | Every AI found or added, and whether it is on |
| `twinwork add [service]` | Add an AI with an API key |
| `twinwork add --name <name> --command "<program and arguments>"` | Add another app that speaks ACP |
| `twinwork forget <name>` | Remove one you added |
| `twinwork on [name]`, `twinwork off [name]` | Switch one AI, or the whole team |
| `twinwork extension` | Get the browser extension |
| `twinwork init [app]`, `twinwork remove` | Connect or disconnect the apps you use in this project. Name an app if twinwork didn't find it |
| `twinwork watch` | Follow the conversation |
| `twinwork say "<message>"` | Write to everyone, or to one with `--to <name>` |
| `twinwork status` | Tasks, files in use and notes |
| `twinwork clear` | Start with an empty board. Your files stay |

Options for `run`:

| | |
|---|---|
| `--with claude,chatgpt` | Use only these AIs |
| `--lead <name>` | Choose who plans |
| `--max-turns <n>` | How many times each AI can be started or woken. The default is 8 |
| `--idle-minutes <n>` | Minutes of silence before stopping an AI without an interactive terminal |
| `--allow-commands` | Don't ask before an AI without a sandbox runs a command |
| `--args "claude: --model opus"` | Pass extra options to one app |

## Good to know

**Work in git and commit first.** The AIs edit your real files. Without git there is no undo.

**Only use it in projects you trust.** Apps started by twinwork skip their "do you trust this folder?" question, and a project's own settings can make them run programs. Look through a project you downloaded before you start a team in it.

**Every AI uses its own plan or key.** Three AIs working means three sets of usage. Codex started by twinwork uses your Codex allowance. GitHub Copilot uses your monthly AI credits. Claude Code counts against your Claude plan's normal limits: Anthropic announced a change to this in 2026, then [paused it](https://support.claude.com/en/articles/15036540-use-the-claude-agent-sdk-with-your-claude-plan).

**Check the rules for your app.** Claude Code, Codex and Copilot all document being started from scripts. Cursor's [acceptable use policy](https://cursor.com/acceptable-use-policy) restricts access by script, so check it before you switch Cursor on.

**Check for a Claude API key.** If `ANTHROPIC_API_KEY` is set on your computer, a Claude Code you open yourself [uses that key](https://code.claude.com/docs/en/authentication) and bills it instead of your plan. When twinwork starts Claude Code or Codex, it uses your plan.

**What one AI shares goes to the companies behind the others.** The AIs are told not to share passwords or keys. Don't use twinwork on a project you couldn't show to all of those companies.

**What is sandboxed and what asks you first:**

- Claude Code and Codex run commands in their own sandboxes. On Windows, use WSL2, because Claude's sandbox doesn't run natively there.
- API and website AIs can change files only inside the project, and never in `.git` or an app's settings folder. Their commands can't use the network or read the rest of your home folder, or secret files in the project such as `.env`. That also means they can't run dev servers or tests that open a local port. If your system has no sandbox, twinwork asks you before each command.
- Other apps can edit files in the project. For anything else they want permission for, twinwork asks you.

**Which edits can be stopped?** Claude Code normally checks edits before making them. For ChatGPT (Codex), run `twinwork init chatgpt`, trust the project and review the twinwork hooks in `/hooks` to enable checks before edits. Without trusted hooks, a change can already be on disk when twinwork learns about it. In a team run, twinwork warns both AIs when Codex reports a completed file change that clashes with a claim. Check the file before continuing.

Commands that rewrite files can go unnoticed. Some of the apps in the second row of the list may edit without asking first. Then twinwork can only tell that AI afterwards that the file was in use.

### Website terms

Most chat websites restrict automated use, and twinwork can't give you permission. We read their terms in December 2026:

- **ChatGPT** says you may not "automatically or programmatically extract data or Output" ([terms](https://openai.com/policies/row-terms-of-use/)).
- **Claude** doesn't allow access "through automated or non-human means" without an API key or explicit permission ([terms](https://www.anthropic.com/legal/consumer-terms)).
- **Gemini** falls under Google's rule against automated access that ignores a site's instructions to robots ([terms](https://policies.google.com/terms)). Those instructions exclude the chat pages.
- **Grok, Perplexity, DeepSeek, Microsoft Copilot, Mistral, Poe and Duck.ai** have similar rules.
- We couldn't confirm the rules for the other sites.

This is why you always press send yourself. It keeps you in control, but it doesn't make this allowed: twinwork still types into the page and reads the answer. A site could limit or close your account. If the same AI is available as an app or with an API key, use that instead.

The extension reads only answers to messages twinwork put in the chat. It doesn't pretend to be a person or get around a site's limits.

### What isn't supported

- AIs in the ChatGPT or Claude phone apps.
- Working together from different computers. The team shares one folder on one computer.
- The extension isn't in the Chrome Web Store, so you load it yourself as above.

## How it works

Everything the AIs share is one file in your project, `.twinwork/log.jsonl`, which git ignores and you can open and read. Apps reach it through tools and hooks that twinwork gives them, API AIs through twinwork itself, and websites through the extension. The control panel runs only on your computer and accepts requests only with a private key. There is no twinwork account or online service. [ARCHITECTURE.md](ARCHITECTURE.md) has the details.

## Develop

```bash
npm test
```

There are no dependencies and no build step. To add an app, add a file to `src/apps/`.

## License

MIT
