# Plan limits line (0.1.12)

## Why

The person checks `/status` again and again to see how much of their Claude plan is left. The office should show it on its main screen so they don't have to.

## What it shows

Claude plans have no daily or monthly limit. They have a 5-hour window and a weekly window. Claude Code hands plugins these readings: `$.session.usage()` returns `rateLimits: SessionRateLimit[]`, each `{ kind: string; percentUsed: number; resetsAt?: string }`, and the `session.measure` event fires when one moves (`e.rateLimits`, `e.changed` includes `'rateLimits'`). Documented kinds are `five_hour`, `seven_day` and a gateway's `spend_limit`; `kind` is a free string, so other kinds (for example a per-model weekly window) may arrive and must be shown, not dropped. Types: `plugin/.claude-plugin/types/claude-code/index.d.ts` (grep `SessionRateLimit`, `session.measure`, `SessionUsage`).

Browser office, a second row directly under the usage bar:

```
Plan limits   5-hour [▓▓▓░░░░░] 34% · resets in 2h 14m     Week [▓▓▓▓▓░░░] 61% · resets Thu 9:00 AM     updated 2 min ago
```

Panel inside Claude Code, one dim text line under the "today" line:

```
limits · 5-hour 34% (resets in 2h 14m) · week 61% (resets Thu 9:00 AM)
```

## Goals

- Percent used and reset time for every window Claude Code reports, visible without a click.
- Readable at a glance and accessible: see "UI rules".
- Nothing leaves the machine. No reading of credentials, no call to any host but the local tracker.

## Non-goals

- Fetching limits from Anthropic's API. Only what `$.session.usage()` / `session.measure` give.
- Persisting limits to disk. Memory only; gone on tracker restart.
- Predicting when the limit will be hit.

## Approaches

1. **Mod pushes readings to the tracker; tracker serves them (chosen).** Every session with the plugin reports its latest reading; the tracker keeps the newest per window; the page and panel read it. Works across sessions and in the browser.
2. Mod shows only its own session's reading in the panel. No browser view, which is where the person asked for it.
3. Tracker calls Anthropic's usage API with the person's login. Breaks the "nothing leaves the machine" promise and needs their credentials. Rejected.

## Design

### Mod (`plugin/hooks/register.tsx`, pure helpers in `plugin/mod/office.ts` or `plugin/mod/pixels.ts`)

- On `session.measure`, when `e.changed` includes `'rateLimits'` and `e.rateLimits` is non-empty, send them. Always `return next(e)`; a failed send must never throw into the hook.
- Also send once after `session.start` and when `/office` runs, from `await $.session.usage()`, so a fresh tracker gets a reading without waiting for a change. Guard with try/catch: an older engine may lack `$.session.usage`.
- Send = `POST /limits` with the full token through the existing `trusted()` check and `call()` helper (socket first), body `{ "limits": [{ kind, percentUsed, resetsAt? }] }`. Never start a tracker for this: if none is reachable, skip silently.
- A pure helper `cleanLimits(raw: unknown): Limit[]` shapes and bounds what is sent (same rules as the server's validation below).

### Tracker (`src/server/eventServer.ts`, state kept in `src/core/app.ts` or a small new `src/core/limits.ts`)

- `POST /limits`: full token only (same check as `/event`; a read-only key gets 401/403 like `/event`). Body cap 4 KB. Accepts `{ limits: [...] }` with at most 8 items; each item needs `kind` matching `/^[a-z0-9_]{1,40}$/`, `percentUsed` a finite number from 0 to 1000, and optional `resetsAt` that `Date.parse` accepts (stored re-serialised with `toISOString()`). Bad items are dropped; a body with no valid item answers 400. Valid → 204.
- Stored per kind as `{ kind, percentUsed, resetsAt?, at }` where `at` is the tracker's clock (ms). A newer post for a kind replaces the older one.
- `GET /limits`: token or read-only key (`readOk`). Answers `{ limits: Limit[], now: number }`, ordered `five_hour`, `seven_day`, then other kinds alphabetically. Entries whose `resetsAt` is in the past are left out (the window has reset and the old percent is wrong), and entries older than 24 hours with no `resetsAt` are left out.
- `/state` gains the same `limits` array beside its existing `usage` field, so the panel needs no second request.

### Browser page (`src/scene/index.html`, `src/scene/styles.css`, new `src/scene/limitsBar.ts`, wired in `src/scene/main.ts`)

- `<section id="limits" aria-label="Claude plan limits" hidden>` directly after the usage header. Hidden when there are no entries; when shown, the floor, the empty state, the side panel, the connection badge and the usage details popover all move down by its height (follow how `--usage-h` is used today; add `--limits-h`).
- Fetch `/limits` on load and every 30 s with the same token/key header the usage bar uses, and refresh the relative texts ("resets in…", "updated…") every 30 s without a request.
- Pure, exported, unit-tested helpers:
  - `limitLabel(kind)`: `five_hour` → `5-hour`, `seven_day` → `Week`, `spend_limit` → `Spend limit`, `seven_day_opus` → `Week · Opus` (any `seven_day_<x>` / `five_hour_<x>` → base label + ` · ` + capitalised x), anything else → the kind with underscores as spaces, first letter capitalised.
  - `limitTone(percent)`: `'ok'` below 75, `'warn'` from 75, `'high'` from 90, `'over'` from 100.
  - `resetText(resetsAt, now)`: under 24 h away → `resets in 2h 14m` (or `resets in 9m`, never `0m`: use `resets in under a minute`); further → `resets Thu 9:00 AM` in local time; missing → `''`.
  - `ageText(at, now)`: `updated just now` under 1 min, `updated 5 min ago`, `updated 3 h ago`.
- All text reaches the DOM through `textContent`. No `innerHTML` with these values.

### UI rules ("proper UI visibility")

- Each window is a group: label, a meter, the percent as text, the reset text. The percent text is always visible; colour is never the only signal.
- The meter is a `div role="meter"` with `aria-valuemin="0"`, `aria-valuemax="100"`, `aria-valuenow` (clamped to 100) and `aria-label` like `5-hour limit, 34% used`. Track at least 80 px wide and 8 px tall, rounded; fill width = percent clamped to 0..100.
- Tones on the fill and the percent text: ok = the page's existing calm accent; warn = amber; high and over = red. At `over`, the percent text reads `limit reached` instead of a number above 100, and the group gets a small `!` before the label. Text must keep at least 4.5:1 contrast on the bar's background in each tone.
- The row uses the usage bar's background, font and height rhythm so the two read as one header; a 1 px divider separates them. Font size no smaller than the usage bar's smallest text.
- Narrow windows: the row wraps instead of clipping (`flex-wrap`), `--limits-h` follows the real height (measure with `ResizeObserver` and set the variable), and `updated …` drops to a `title` on the row below 700 px wide.
- A reading older than 15 minutes shows `updated …` in amber with the title "No session has replied recently, so this may be out of date".
- `prefers-reduced-motion`: no width transition on the fill.

### Panel in Claude Code (`plugin/mod/pixels.ts`, `plugin/hooks/register.tsx`, `plugin/types/index.d.ts`)

- `Snapshot` and the `$.state` contract gain `limits?: { kind: string; percentUsed: number; resetsAt?: string; at: number }[]`.
- `limitsLine(limits, now)` → the one-line text above, or `''` with none. It takes one row of the pane, accounted for exactly as the "today" line is (`rowsGiven`). When any window is at 90% or more, the line is not dim and starts with `▲ `.
- The redraw key that includes `today` must include the limits too, so the line updates.

## Constraints

- No new dependency. No network call except to the local tracker.
- Only `kind`, `percentUsed`, `resetsAt` and the tracker's own timestamp are stored. Nothing about the account.
- Version 0.1.12 in `package.json`, `package-lock.json` (both places) and `plugin/.claude-plugin/plugin.json`; `npm run build` regenerates `plugin/tracker/`; add a `CHANGELOG.md` entry and README text ("What the panel shows" and one sentence in "Privacy").

## Left to the builder

Exact colours (reuse existing CSS variables where there are any), file split inside the mod, test file names.
