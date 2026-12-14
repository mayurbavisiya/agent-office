# Changelog

Notable changes to Agent Office, newest first.

## 0.1.12 (2026-12-14)

- Plan limits: the browser office shows how much of your Claude plan's 5-hour and weekly windows is used, and when each resets, in a row under the usage bar. The panel in Claude shows the same on one line, marked with ▲ once a window reaches 90%.
- Each Claude Code session with the plugin reports its readings to the local tracker, which keeps them in memory only.

## 0.1.11 (2026-11-29)

Security

- Hook events and the plugin's own requests now travel over an owner-only Unix socket, so proxy settings never apply to them.
- The read-only key a browser tab holds expires after 12 hours.
- The page's live connection no longer carries the key in its URL, and the tracker refuses that connection from any other web origin.
- The desktop app's `window.json` is written owner-only.

## 0.1.10 (2026-11-25)

Security

- The hook forwarder ignores proxy settings and `~/.curlrc`, never follows redirects, and sends only while the tracker is running.
- The `/office` link carries a one-time ticket instead of the token.
- The plugin and the desktop app send the token only to a tracker that proves it knows it.

## 0.1.0 to 0.1.9 (2026-11-23 to 2026-11-25)

- The pixel office: one room per Claude Code session, a person for each subagent, with walk, hand-off and end-of-task party animations.
- The `/office` command and the panel beside the chat. `/office` uses no model tokens.
- "Your turn" alerts: a visitor chair at the lead's desk, and a flag on a subagent waiting on a permission prompt.
- Slow is told apart from stuck, and repeated identical tool calls are flagged as looping.
- Usage bar: tokens and estimated cost for today, this week, this month or a custom range, with a per-day, per-model table.
- Session discovery from Claude Code's session registry, so sessions started before the tracker still appear.
- Optional Electron desktop app with a tray icon.
- Demo mode that replays recorded sessions.
