<div align="center">

# Agent Office

<p align="center">
<strong>See what every Claude Code session and subagent is doing, and what it costs, at a glance.</strong><br>
A plugin for Claude Code
</p>

[![Version](https://img.shields.io/github/package-json/v/mayurbavisiya/agent-office)](CHANGELOG.md)
[![License: MIT](https://img.shields.io/badge/license-MIT-blue)](LICENSE)
[![Stars](https://img.shields.io/github/stars/mayurbavisiya/agent-office?style=flat)](https://github.com/mayurbavisiya/agent-office/stargazers)
[![No telemetry](https://img.shields.io/badge/telemetry-none-brightgreen)](#privacy)

</div>

[![Four Claude Code sessions shown as rooms in a pixel office, with subagents walking in, working and handing off](docs/media/office.gif)](docs/media/office.gif)

<p align="center"><em>The office running the built-in demo sessions.</em></p>

When you run several Claude Code sessions at once, you can't tell which one is working, which one is stuck, and which one is waiting for you without clicking through every terminal. And nothing shows what all of it is costing. Agent Office puts every session on one screen: each session is a room, the main agent sits at the lead desk, and each subagent is a pixel person who walks in, works and hands off.

- **One room per session.** Every running Claude Code session, with a person for each subagent and the task it was given.
- **"Your turn" alerts.** A session waiting on a permission prompt, a question or your reply lights up, and the browser tab counts them.
- **Slow, stuck or looping.** A long test run shows as running, not stuck. An agent that has gone quiet, or keeps repeating the same tool call, is flagged.
- **Tokens and estimated cost.** Totals for today, this week, this month or any date range, with a per-day, per-model table.
- **One command.** Type `/office` in Claude Code. It opens a panel beside the chat and prints a link to the animated office in your browser.
- **Stays on your machine.** No telemetry, no account. Everything runs on `127.0.0.1`.

It runs as a Claude Code plugin. There is an optional desktop app too.

## Quick start

1. Install the plugin. Type this inside Claude Code:

   ```
   /plugin install agent-office --marketplace mayurbavisiya/agent-office
   ```

   Type `y` to add the marketplace, then pick a scope. Or, from a shell:

   ```sh
   claude plugin install agent-office --marketplace mayurbavisiya/agent-office
   ```

2. Restart Claude Code, then type `/office`.

A panel opens beside the chat. You need Node 20 or newer on your PATH. Tested on macOS so far.

## What the panel shows

- One room per Claude Code session, with a pixel person for each agent.
- A usage bar across the top of the browser office: tokens and estimated cost across all your Claude Code sessions for today, this week (from Monday), this month, or a custom date range. "Details" opens a table with a row per day and per model (input, output, cache write, cache read, total, cost), like `ccusage`. The panel in Claude shows a "today" line.
- Plan limits under the usage bar: how much of your Claude plan's 5-hour and weekly windows (and any other window Claude Code reports, such as a per-model weekly one) is used, and when each resets, with how long ago a session last reported it. The row turns amber from 75% and red from 90%, and says "limit reached" at 100%. It appears once a session with the plugin has had a reply from Claude, and only on a subscription plan. The panel in Claude shows the same on one line, e.g. "limits · 5-hour 34% (resets in 2h 14m) · week 61% (resets Thu 9:00 AM)".
- A visitor chair at the main agent's desk: it lights up amber with "your turn" when the session is waiting on you (a permission prompt, a question, or your reply). The browser tab title counts those rooms, e.g. "(2) Agent Office", and the panel in Claude marks them "▶ your turn".
- When a subagent finishes, it walks its work over to the lead and heads out the door. When the whole task is done, the lead stands up, the subagents that worked on it walk back in, and they all dance in the middle of the room under a disco ball.
- A subagent blocked on a permission prompt is flagged too: it raises its hand, its tag reads "waiting on you" in amber, and its details say its prompt is open. It never shows as "maybe stuck" while it waits. (The plugin registers Claude Code's `PermissionRequest` hook for this; it only watches, it never answers a prompt.)
- Slow is not stuck: an agent in the middle of a long tool call (a test run, a build) shows "⏳ running Bash · 4:12" in blue and is not flagged. "Maybe stuck" means 3 minutes with no activity and no tool call under way (or one tool call running for over 20 minutes).
- An agent that keeps making the same tool call with the same input (3 times in a row) gets a red ↻ and "looping? Read ×4". Tools meant to be polled, like `TaskOutput`, are left out.
- Name chips under the rooms. Press a chip to open that agent's details (type, task, status, tokens, estimated cost, running time and last activity). Press close to go back.
- "+N more" in the room view when there are more rooms than fit, and "+N" at the end of the chip row when there are more chips than fit.
- `/office` also prints the full office link. Open it in a browser to see the animated office.
- On the desktop app or VS Code, the panel is a text list of rooms and agents with their status, plus the chips.

Type `/office stop` to stop the tracker.

## The tracker

`/office` starts a small background tracker if none is running. It needs Node 20+. It exits on its own after 30 minutes with no busy session. Its log is `~/.agent-office/tracker.log`. If the desktop app is already running, `/office` uses it and leaves it alone.

With no tracker answering, the panel shows "office tracker not running — run /office". On a surface that cannot start processes, `/office` says to run it once in terminal Claude, or open the Agent Office app. If something that can't prove it knows the token holds the port (another program, or an older Agent Office app), `/office` sends it nothing and says to change the port or rebuild or quit that app; if the tracker on the port uses another token, it says so. If the desktop app finds a tracker that `/office` started on its port, it stops that tracker and takes the port over.

The plugin also forwards hook events (`SessionStart`, `SessionEnd`, `UserPromptSubmit`, `Stop`, `Notification`, `SubagentStart`, `SubagentStop`, `PreToolUse`, `PostToolUse`) with `plugin/scripts/forward.sh`. The hooks are `async: true` and the script uses `curl --max-time 1`. With nothing listening, a hook run took about 14 ms, exited 0 and printed nothing, so Claude Code is unaffected. Without hooks, sessions are still found by rescanning `~/.claude/sessions/*.json` (or `$CLAUDE_CONFIG_DIR`) every 3 seconds.

## Desktop app (optional)

The desktop app is a floating window with the same office. You need Node and npm. The project is developed on Node 26 and Electron 45.

```sh
npm install
npm approve-scripts electron   # a fresh install blocks install scripts until approved
npm approve-scripts esbuild
npm rebuild electron           # fetches the Electron binary if it is missing
npm run build
npm start
```

A second `npm start` does not open another copy. It brings the existing window forward.

### Using the window

- Click a character to open a panel with tokens, estimated cost, context window, tools, files and recent activity.
- Click a room to zoom into it.
- Use the menu-bar tray icon to show or hide the window, set opacity (30%, 50%, 75% or 100%), switch to a compact strip, toggle always-on-top, toggle launch at login, or quit.
- Closing the window only hides it. The app keeps running in the tray until you choose Quit.

## Demo mode

To see the office without real sessions, start the app and run:

```sh
npm run demo -- --sessions 3
```

It replays recorded hook events as fake sessions until you press Ctrl-C. Other flags are `--speed <n>` (for example `--speed 2`), and `--port` and `--token` to override the config. It reads the config from `AGENT_OFFICE_DIR` (or `~/.agent-office`). Point it only at a tracker or app you started for this.

## Configuration

Everything lives in `~/.agent-office/` (override the folder with the `AGENT_OFFICE_DIR` environment variable).

- `config.json` holds the server port (default 47821) and a random token. It is created on first run with mode 0600. If the port is taken, edit it here.
- `window.json` remembers the window position, size, opacity, always-on-top and compact settings.
- `usage.json` keeps daily token and cost totals per model (no prompts or file names). Claude Code deletes its own logs after 30 days by default, so this file is what lets the usage bar show older ranges.

## Privacy

Everything stays on your machine and nothing is sent anywhere. The local server binds to 127.0.0.1 only. The hook event endpoint, the `/state`, `/usage` and `/limits` endpoints and the live connection the office window uses all require the token from `config.json` (the plugin sends it in a header, never on the command line); the office page's static files are served without it. The `.key` files in the session registry are never read.

- **Hook events only reach Agent Office's own tracker.** The hooks pass Claude Code's full hook payloads (prompts, tool inputs and outputs) to the tracker. They travel over a Unix socket (`tracker.sock`) inside the owner-only `~/.agent-office` folder, so no proxy setting applies and no other program on the port can receive them. The plugin's own requests use the same socket. The forwarder sends only while the tracker's `tracker.pid` names a live process of yours, ignores `http_proxy`/`ALL_PROXY` and `~/.curlrc`, and never follows a redirect. The tracker keeps task descriptions, tool names, file paths and search patterns in memory, never prompts or tool output.
- **The `/office` link never contains the token.** It carries a one-time ticket that works once, within 2 minutes. Opening it trades the ticket for a read-only key that only that browser tab keeps (it can watch the office but not send events or stop the tracker) and removes the ticket from the address bar. The copy left in the transcript is useless after that. The key stops working after 12 hours or a tracker restart: open a fresh link with `/office`. The page's live connection sends the key as a WebSocket subprotocol, not in the URL, and the tracker refuses that connection from any other web origin. The `/office` reply is shown to you only, so `/office` uses no tokens.
- **Plan limits come from Claude Code itself:** the plugin passes the tracker only each window's percent used and reset time, which the tracker keeps in memory, and no login or credential is read and nothing is requested from Anthropic.
- **The token is only sent to a tracker that proves it knows it.** Before sending the token, the plugin and the desktop app ask whatever holds the port to prove (with a hash of the token and a fresh random value) that it knows the token. Their requests never follow redirects.

## Known limits

- The panel details and session discovery rely on Claude Code's internal, undocumented files (the logs under `projects/` and the session registry). A Claude Code update could change them. Hooks keep working, but some details might go blank.
- Cost is an estimate, not a bill: it uses Anthropic's API prices (5-minute and 1-hour cache writes priced separately). On a Pro or Max plan you pay a flat subscription, so read it as what the same usage would cost pay-per-token. Tokens from a model without a price are counted but left out of the cost.
- Usage history starts with what Claude Code's logs still hold (30 days by default) and grows from there.
- The tracker needs Node 20+. Without it, `/office` cannot start one.
- A signed, notarized app with auto-update is planned. For now you run it from source.

## Development

```sh
npm test            # vitest run
npm run build       # type-check, then bundle the scene and the Electron main process
npm run build:scene # bundle only the scene
npm run build:main  # bundle only the Electron main process
npm run serve       # run the server alone and print a browser URL with the token
npm run demo        # fake sessions (see Demo mode)
```

Set `AGENT_OFFICE_DEBUG=1` to log to stdout. Toolchain notes are in `docs/dev-notes.md`, and notes on Claude Code's hooks, logs and session registry are in `docs/hook-notes.md`.

## Contributing

Bug reports, ideas and pull requests are welcome.

- **Report a bug or ask for a feature:** [open an issue](https://github.com/mayurbavisiya/agent-office/issues/new/choose).
- **Send a change:** read the [contribution guide](CONTRIBUTING.md) first. It covers setup, tests and how releases are built.
- **Report a security problem:** follow the [security policy](SECURITY.md). Please don't open a public issue for it.

If Agent Office is useful to you, [star the repository](https://github.com/mayurbavisiya/agent-office) to help other developers find it.

## Documentation

[Changelog](CHANGELOG.md) · [Contribution guide](CONTRIBUTING.md) · [Security policy](SECURITY.md) · [Code of conduct](CODE_OF_CONDUCT.md) · [Development notes](docs/dev-notes.md) · [Notes on Claude Code's hooks and logs](docs/hook-notes.md)

## License

[MIT](LICENSE) © Mayur Bavisia
