# ArkPrompt

Build software together by prompting together. A coworker writes a prompt, you review it, and only the text you
approved runs, on your computer and with your tokens.

This is an early version. Try it on a machine you can afford to reset.

## How it works

1. You or a coworker opens a session for a piece of work, and the coworker writes a prompt.
2. An agent reads the prompt and says whether it looks risky. This is advice. It can never approve anything.
3. You approve the prompt, edit and approve it, or ask for changes. It goes back and forth until it is right.
4. The approved text runs and everyone in the session sees the result. The next prompt continues the conversation.

Each session handles one prompt at a time. Different sessions run side by side, up to `maxParallelRuns`.

## Start

You need Node.js 22.18 or newer and an agent command. The default is Claude Code with an Anthropic API key.

```sh
git clone https://github.com/m-deg/arkprompt && cd arkprompt && npm ci
node src/cli.ts init "Your name"       # prints your sign-in link
export ANTHROPIC_API_KEY=...
node src/cli.ts serve                  # http://127.0.0.1:4600
```

Open your link and choose an email and password. Then use **Coworkers** in the app to invite people. You get a link for
each person to send yourself, so ArkPrompt needs no email server. A link works once, within 7 days. Someone who forgets
their password needs a new link from you. If you forget yours, run `node src/cli.ts link "Your name"`.

ArkPrompt only listens on your own computer. To let coworkers in, put it behind a private network or an HTTPS proxy
that you trust. Do not expose the port directly. A proxy can also serve it from a folder such as `/arkprompt/`, as long as
it removes the folder from the address and limits cookies to it (in Nginx, `proxy_cookie_path / /arkprompt/`).

## Settings

`init` writes `arkprompt.config.json`:

| Setting | Meaning |
|---|---|
| `workdir` | The folder agents work in |
| `agentHome` | A separate home folder for agents, so they do not use your own sign-ins or settings |
| `startCommand`, `resumeCommand` | Commands for a session's first and later prompts. The prompt arrives on standard input and `{session}` becomes the conversation ID |
| `checkCommand` | The checking agent. It must answer with `{"verdict":"clear" or "concern","text":"..."}` |
| `passEnv` | The environment variables agents receive besides `PATH`, `HOME` and `LANG`. A run stops if one is not set |
| `timeoutMinutes`, `maxParallelRuns` | Limits for each run, and for runs and for checks at the same time |
| `port`, `database` | Where the app listens and keeps its data |
| `url` | The address people open, ending in `/`, for the links the commands print |
| `socket` | A socket file to listen on instead of the port, for a proxy on the same computer |

Your provider's terms decide which accounts may run other people's prompts. An API key is the safe choice for a team.

Claude Code also works with other providers that offer Anthropic's API, such as DeepSeek. Put that provider's key in
`ANTHROPIC_API_KEY`, set the other variables its guide for Claude Code lists, and add their names to `passEnv`. A run
then stops when one of them is missing, instead of sending the key to Anthropic.

By default Claude Code runs without permission to change files. Add the permissions you want to both commands, for
example `"--permission-mode", "acceptEdits"`.

## What it does not protect you from

- **ArkPrompt is not a sandbox.** An approved prompt runs with your user's rights and can read any file you can. Run
  ArkPrompt as a separate user, or in a container or virtual machine, when you work with people you do not fully trust.
- With the default local commands, agents receive the API key named in `passEnv`. ArkPrompt takes the value of
  every `passEnv` variable whose name ends in KEY, TOKEN, SECRET or PASSWORD out of what agents print. That stops
  accidents, not a prompt that disguises the key or sends it elsewhere. Use a key with a spending limit.
- Prompts, and the files an agent reads, go to the provider whose key you use.
- The checking agent can be wrong or be fooled. Read what you approve.
- All sessions share `workdir`, so parallel sessions can edit the same files.
- Contributors see everything in the sessions they start and in the ones you start, but not each other's. Reviewers see
  every session.
- Emails are not verified. Whoever opens a link first gets that person's access, so send links privately.

## This repository's own server

`website/` holds the pages of [arkprompt.ai](https://arkprompt.ai), and `deploy/` installs them and the hosted app on a
Debian server with Nginx, Node.js, Git and bubblewrap. Nothing else is needed. On the server, from a clone:

```sh
git pull && node deploy/install.ts     # installs or updates; puts the previous version back if the new one fails
deploy/set-key.sh                      # asks for the agents' Anthropic API key and restarts the app
deploy/set-key.sh deepseek             # or for a DeepSeek key: agents then use the models in deploy/deepseek.env
```

The hosted installer keeps the API key outside each agent sandbox. A private Unix socket accepts only model
messages and token counts for the configured provider. The agent can still spend credit through this socket during
its run. Use a dedicated key with a spending limit.

Hosted sessions remember their provider from creation. On a provider change, waiting checks and queued runs fail
without sending the prompt. Start a new session to use the new provider. Sessions from before this update have
no saved provider and remain available for reading. The default local commands do not use the hosted relay.

An update restarts the app, which stops runs in progress. Nginx must load `/etc/nginx/conf.d/*.project`.

The app runs as its own user. It cannot reach the server's other files, its private network or local services, and each
agent runs in a separate sandbox. To host it elsewhere, change the names in `deploy/`. The certificate goes in
`/datadrive/arkprompt/tls/`. The site that hosts the app includes `/etc/nginx/bigbetgroup.d/*.locations`.

## Development

`npm run typecheck` and `npm test`. The review rules are in `src/workflow.ts`, and the tests next to them in `test/`.

MIT licensed.
