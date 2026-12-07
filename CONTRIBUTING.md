# Contributing to Agent Office

Thanks for wanting to help. Bug reports, ideas and pull requests are all welcome.

## Before you start

- For a bug or a small fix, open an issue or a pull request directly.
- For a new feature or a change in behaviour, open an issue first so we can agree on the approach before you write code.
- For a security problem, follow [SECURITY.md](SECURITY.md) and do not open a public issue.

## Setup

You need Node 20 or newer (the project is developed on Node 26) and npm. Development happens on macOS.

```sh
git clone https://github.com/mayurbavisiya/agent-office.git
cd agent-office
npm install
npm approve-scripts electron
npm approve-scripts esbuild
npm test
```

To see the office without real sessions, run these in two terminals:

```sh
npm run serve                  # starts a tracker and prints the office link
npm run demo -- --sessions 3   # replays recorded sessions into it
```

Both use the config in `~/.agent-office`, the same one your own office uses. Stop your own office first with `/office stop` in Claude Code, so the two don't compete for the port.

## Where things live

| Path | What it is |
| --- | --- |
| `src/core/` | The tracker: session store, log watcher, usage totals |
| `src/server/` | The local HTTP and WebSocket server |
| `src/scene/` | The animated office page shown in the browser and the desktop app |
| `src/main/` | The optional Electron desktop app |
| `plugin/` | The Claude Code plugin: hooks, the `/office` command and the panel |
| `tests/` | Vitest tests and recorded hook fixtures |
| `tools/demo.ts` | The demo replay |

`plugin/tracker/` is build output. Do not edit it by hand: run `npm run build`.

## Making a change

1. Write a test that fails for the bug or the new behaviour.
2. Make it pass.
3. Run `npm test` and `npm run build`. Both must succeed.
4. If you changed anything under `src/`, commit the regenerated files in `plugin/tracker/` too. The plugin is installed straight from the repository, so the built tracker has to be in it.
5. Update the README if what users see or type has changed.

Commit messages follow [Conventional Commits](https://www.conventionalcommits.org/): `feat: ...`, `fix: ...`, `docs: ...`.

## Ground rules

- **Nothing leaves the machine.** No telemetry, analytics, crash reporting or network calls to anywhere but `127.0.0.1`. A change that adds one will not be merged.
- **Keep what the tracker stores small.** It holds task descriptions, tool names, file paths and search patterns in memory. It does not hold prompts or tool output. If your change needs more, say so in the issue first.
- **No new runtime dependencies without a reason.** There is one today (`ws`).
- **Hooks must never slow Claude Code down.** They are asynchronous and exit silently when no tracker is listening.

## Releases

Maintainers bump the version in `package.json`, `package-lock.json` and `plugin/.claude-plugin/plugin.json`, run `npm run build`, add an entry to [CHANGELOG.md](CHANGELOG.md) and push to `main`.

By contributing you agree that your work is released under the [MIT license](LICENSE), and to follow the [code of conduct](CODE_OF_CONDUCT.md).
