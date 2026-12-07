# Security policy

Agent Office runs on your own machine and sees Claude Code's hook events, so security reports are taken seriously.

## Supported versions

Only the latest release gets security fixes. Update with:

```
/plugin marketplace update agent-office
/plugin update agent-office
```

## Reporting a problem

Please do not open a public issue for a security problem.

Report it privately through GitHub: open the repository's **Security** tab and choose **Report a vulnerability** ([direct link](https://github.com/mayurbavisiya/agent-office/security/advisories/new)).

Include what you found, how to reproduce it, and the version you tested. You should get a first reply within a week. Once a fix is released, the report is credited in the changelog unless you ask otherwise.

## What Agent Office does to protect you

- No telemetry, analytics or crash reporting. Every network call goes to `127.0.0.1`.
- The server listens on `127.0.0.1` only. Reading state or sending events needs a token kept in an owner-only file (`~/.agent-office/config.json`).
- Hook events travel over an owner-only Unix socket, so proxy settings do not apply to them.
- The link `/office` prints carries a one-time ticket, not the token. The browser tab gets a read-only key that expires after 12 hours.
- The plugin and the desktop app send the token only to a tracker that first proves it already knows it.

The README's [Privacy](README.md#privacy) section has the details.

## What is out of scope

- Another program already running as your own user can read `~/.agent-office/config.json`. Agent Office does not defend against that.
- Problems in Claude Code itself: report those to Anthropic.
