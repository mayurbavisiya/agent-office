# Hook notes (recorded against Claude Code 2.1.328, 2026-11-23)

Recorded headless (`claude -p ... --plugin-dir ./plugin --model haiku`) in a scratch folder.
Fixtures: `tests/fixtures/hooks/*.jsonl` (one hook payload per line, sanitized paths) and
`tests/fixtures/logs/<scenario>/` (sanitized copy of `~/.claude/projects/<slug>/`; main log
`<sid>.jsonl`, subagents in `<sid>/subagents/agent-<id>.jsonl` + `.meta.json`).
Paths: `/scratch/ao` = cwd, `/home/user` = home. Session ids/agent ids are real.

## 1. Agent tool name and `tool_input` fields

`tool_name` is **`Agent`** (not `Task`). Keys of `tool_input`: `description`, `prompt`,
`subagent_type`, `run_in_background` (the last two optional; `model` and `name` appear when the model
sets them). Name-tag text = `tool_input.description`.

`single-subagent.jsonl`:
```
{"hook_event_name":"PreToolUse","tool_name":"Agent","tool_input":{"description":"List files in ao folder","prompt":"List the files ...","subagent_type":"Explore","run_in_background":false},"tool_use_id":"toolu_017vHtXUyMcZpErpSwmsvLmW", ...}
```
Hooks also fire for an internal tool `SubagentHandback` (used by subagents to return their report):
ignore it for tool activity. After a subagent finishes, the parent receives a synthetic
`UserPromptSubmit` whose prompt starts with `<agent-message from="<agent_id>">` (so UserPromptSubmit is
NOT always a human prompt; do not treat it as the user starting a task).

## 2. Parent `tool_use_id` vs child `agent_id`

- `SubagentStart` carries only `agent_id` and `agent_type` (no tool_use_id, no description).
  `{"agent_id":"a1c6ea8b5593d9948","agent_type":"Explore","hook_event_name":"SubagentStart"}`
- Link, in order of reliability:
  1. `PostToolUse` of the `Agent` tool: `tool_response.agentId` == child `agent_id`, same `tool_use_id`
     as the PreToolUse. For foreground runs this arrives only AFTER the child finishes
     (`tool_response` keys: status, agentId, agentType, content, usage, totalTokens, ...). For
     background runs it arrives immediately: `{"isAsync":true,"status":"async_launched","agentId":"a22a3e7a7ad2a9925",...}`.
  2. Child's `agent-<id>.meta.json` on disk: `"toolUseId":"toolu_017v..."`, `description`, `agentType`,
     `spawnDepth`, `requestShape` (`foreground`/`background`), and `parentAgentId` for nested ones.
  3. Ordering heuristic (live, before 1/2 are available): the PreToolUse(Agent) events precede their
     SubagentStart events. Parallel case: 2 PreToolUse(Agent) then 2 SubagentStart, in the same order
     in the fixture, but do not rely on it; match the child's meta.json (may lag the start slightly) or
     pair via `prompt_id` + description order.
- All events of one user turn share `prompt_id`.

## 3. Nested SubagentStart and the parent

A nested `SubagentStart` does NOT carry the parent's id: it looks identical to a top-level one
(`nested-subagent.jsonl`: `{"agent_id":"a77d3c6b5b7d26195","agent_type":"Explore","hook_event_name":"SubagentStart"}`).
The parent is identifiable from:
- the `PreToolUse` (and `PostToolUse`) of the `Agent` tool fired INSIDE the parent subagent, which
  has `agent_id` = parent: `{"agent_id":"a9f22c4a50884571c","agent_type":"general-purpose","hook_event_name":"PreToolUse","tool_name":"Agent",...,"tool_use_id":"toolu_01EpcGxktHBWeXedkF2WLtDu"}`; the child's meta.json then has that `toolUseId`;
- child `meta.json`: `"parentAgentId":"a9f22c4a50884571c","spawnDepth":2`.
So: build `tool_use_id -> parent agent_id` from PreToolUse(Agent) events (agent_id absent = main
session), then resolve each child via PostToolUse.agentId or meta.json.toolUseId.
Subagents CAN spawn subagents (max_depth 2 observed). When the main agent's Agent call is made
without `run_in_background`, Claude Code may still auto-background it (`status: async_launched`,
meta `requestShape:"background"`) - seen in the nested run.

## 4. Teammates and their lead

Not captured as a true team (see "Not captured" below). In headless `-p` with `CLAUDE_CODE_EXPERIMENTAL_AGENT_TEAMS=1` there was no
TeamCreate tool, and the model fell back to an ordinary `Agent` call with `name:"helper"` (see
`named-agent.jsonl`; `tool_input` keys: description, prompt, model, run_in_background, name). The
subagent behaves like a normal one (SubagentStart/Stop with agent_id; meta.json has `"name":"helper"`),
and the parent gets `<agent-message from="helper">`. Linking a real teammate to a lead is therefore
UNVERIFIED; plan: treat named agents as ordinary children (the `name` is a good label), and verify
real agent-team events in the final end-to-end task in an interactive session.

## 5. `SessionStart.source`

Captured (`clear-resume.jsonl`, via headless `--resume <id>` and `--continue`): same `session_id`, and
```
{"hook_event_name":"SessionStart","source":"resume","seconds_since_last_response":4,"context_tokens":24804,"prompt_cache_likely_expired":false,"estimated_cache_write_usd":0.005}
```
Fresh: `"source":"startup"`. Each headless run ends with `SessionEnd` `"reason":"other"`, so a resumed
session sees SessionEnd then SessionStart(resume) with the same session_id; the session must be
revived, not duplicated.
`/clear`: not captured, see "Not captured" below.

## 6. Real event order

Single foreground subagent (`single-subagent.jsonl`):
```
SessionStart(startup) -> UserPromptSubmit -> PreToolUse(Agent, main) -> SubagentStart
 -> [PreToolUse/PostToolUse of child tools, agent_id set]* -> PreToolUse/PostToolUse(SubagentHandback)
 -> SubagentStop -> PostToolUse(Agent, main, tool_response.agentId)
 -> UserPromptSubmit(<agent-message from=..>) -> Stop -> SessionEnd(other)
```
Parallel: both PreToolUse(Agent) first, both SubagentStart, interleaved child events, each SubagentStop
followed by its PostToolUse(Agent). Background/auto-async: `PostToolUse(Agent, async_launched)` fires
immediately, then `Stop` for the main agent fires while the child is still running
(`Stop.background_tasks` lists it: `[{"id":"a22a...","type":"subagent","status":"running","description":...,"agent_type":"general-purpose"}]`);
the child finishes later (SubagentStop; its `background_tasks` still lists itself as running), then a
synthetic `UserPromptSubmit` hand-back and a second `Stop` (empty `background_tasks`).
=> `Stop` does NOT mean all work is done; check `background_tasks`.

## 7. Other facts

- Common fields on every event: `session_id`, `transcript_path`, `cwd`, `prompt_id`, `hook_event_name`;
  most also `permission_mode`, `effort:{level}`. Events inside a subagent add `agent_id`, `agent_type`.
- `SubagentStop`: `agent_id`, `agent_type`, `agent_transcript_path`, `stop_hook_active`, `background_tasks`
  (spec said also `last_assistant_message`: not present in these runs). `Stop` has `last_assistant_message`.
- `PostToolUse` also has `tool_response` and `duration_ms`.
- `Notification`: NOT captured (no permission prompts in headless allow-listed runs); verify later.
- Hooks work from the plugin with `async:true`; forward.sh delivered all events with `--max-time 1`.
- `--dangerously-skip-permissions` was refused by this environment's classifier; runs used
  `--allowedTools "Agent Read Glob Grep LS"` instead.

## 8. Log format facts (for the log reader)

- Line `type`s in main logs: user, assistant, system, attachment, queue-operation, api-request(+blob/shape),
  last-prompt, session-owner, atis-latch, tools-used, cost-state. Fixtures drop api-request*, session-owner,
  atis-latch, queue-operation and redact attachment/system-reminder contents (personal data); unknown
  types must be tolerated.
- One API message is written as SEVERAL assistant lines (one per content block: thinking, text, tool_use)
  that share the same `message.id` and an identical `message.usage`. Dedupe by `message.id` when
  summing tokens, or tokens are overcounted.
- `message.model` (e.g. `claude-haiku-5-5`) and `message.usage` have `input_tokens`, `output_tokens`,
  `cache_read_input_tokens`, `cache_creation_input_tokens` (plus `iterations`, nested `cache_creation`).
- Main log contains the `tool_use` block for `Agent` (`name":"Agent","input":{description,subagent_type,prompt,run_in_background}`,
  `id` = hook `tool_use_id`).
- Subagent logs have `isSidechain: true`; their meta.json fields are listed in section 2.

## Not captured — verify in E2E (Task 13)

Headless mode cannot produce these; check them in an interactive session in the final end-to-end task:
1. `/clear`: expected (per docs) `SessionStart` `source:"clear"`, probably with a NEW `session_id` and a
   `SessionEnd` `reason:"clear"` for the old one. Unverified.
2. `Notification` events (`message`, `notification_type`, e.g. permission prompts): none fired in headless runs.
3. Teammate -> lead link for real agent teams: headless fell back to a plain named `Agent` call (section 4).
   Unverified how a teammate's events reference the lead.

## Subagent `meta.json` (discovery)
`agent-<id>.meta.json` always carried `finished` (true) in every fixture, so discovery uses it alone: `finished === true` skips the log;
a missing or unreadable file or field means assume running. `tool_result` in the main log is not parsed for this.

## Session registry (internal, undocumented; verified on Claude Code 2.1.323–2.1.327)

Like the logs, this is Claude Code's private on-disk state and may change without notice; parse
every field as optional and tolerate garbage.

- `$CLAUDE_DIR/sessions/<pid>.json` exists for every running interactive session. Next to it is a
  `<pid>.<hash>.key` file: never read it.
- Fields used: `pid`, `sessionId` (the CURRENT id; after `/clear` it changes and
  `formerNames[].sessionId` keeps the old ones), `cwd`, `name` (shown as the room title), `status`
  (`busy`/`idle`, may be missing), `kind` (only `interactive` or missing counts), `procStart`.
- Files of exited processes can linger: the pid must be alive (`kill(pid, 0)`; EPERM = alive).
- `procStart` is `ps -o lstart` format **in UTC** (e.g. `Fri Nov 13 06:40:01 2026`), not local time:
  compare with `TZ=UTC ps -o lstart= -p <pid>` (local time is also accepted). A mismatch = reused pid.
- The main log is `$CLAUDE_DIR/projects/<slug>/<sessionId>.jsonl`; the slug is normally the cwd with
  every non-alphanumeric char replaced by `-`, but the app searches all project dirs as a fallback.
- The app (src/core/discovery.ts, app.ts) shows every live entry and rescans every 3 s: new
  sessions, `/clear` (same pid, new id → SessionEnd(clear) then SessionStart(clear) = shift change),
  exited pids, new/finished subagents (from `subagents/` + `meta.json`), and, for sessions that never
  sent a hook, `status` idle↔busy as Stop/UserPromptSubmit. Without the dir it falls back to the
  10-minute log mtime window.

## The `/office` mod: classic hooks and a hooks module in one plugin (verified on Claude Code 2.1.331)

- One `plugin/hooks/hooks.json` holds both: `"modules": ["./register.tsx"]` beside the classic
  `"hooks"` map. `claude plugin validate plugin` lists the module and all nine `forward.sh` command
  hooks under "Provides" and passes; `claude plugin test plugin` loads the module. So `forward.sh`
  keeps forwarding every session's events, and the mod forwards nothing itself.
- The module imports the pure helpers from `../mod/office` (no extension). Extensionless, `.js` and
  `.ts` all load under `claude plugin test`; validate warns TS5097 on `.ts`, so the module uses the
  extensionless form, which a headless `claude -p "/office" --plugin-dir` run also loaded. vitest
  imports the same file as `../plugin/mod/office.js` (NodeNext). The helper file has no imports.
- Mod gotchas met: `$` may only be spelled `$.noun.event(...)` (a `typeof $.process?.run` check
  stops the module loading), so "no process noun here" is a rejected `$.process.run`, caught.
  `$.process.run` waits for the child's pipes to close, so the launcher redirects the tracker's
  stdio to /dev/null before `&`.
- `/office` replies with `isTextDisplayOnly` and no `context`: the person sees the reply and the link,
  the model reads nothing, so `/office` costs no tokens. The transcript row still holds the link.
- `isTextDisplayOnly` is ignored when `/office` is queued mid-turn, so the model may then see the link
  in that turn. Since 0.1.10 the link carries a one-time ticket (`POST /ticket`, good once for 2
  minutes), never the token: the page trades it at `POST /redeem` for a read-only key kept in that
  tab's sessionStorage and drops it from the address bar, so a copy in the transcript is worthless.
- Since 0.1.11 the tracker also listens on `tracker.sock` (Unix socket, 0600, in the 0700 office
  folder). forward.sh uses `curl --unix-socket` and the mod passes `socketPath` to `$.http.fetch`
  whenever the file exists ("redirects stay on it; no proxy" per the engine docs). With a socket file
  present the forwarder never falls back to the TCP port; the mod falls back only behind /hello.
- Before sending the token, the mod and the desktop app call `GET /hello?nonce=…`: the tracker answers
  sha256("agent-office-proof:<token>:<nonce>"), so a stranger holding the port gets nothing. A tracker
  from before /hello is trusted only when `tracker.pid` names a live process of this user (`kill -0`).

## PermissionRequest and Notification (verified on Claude Code 2.1.332)

A subagent's permission prompt sends `PermissionRequest` first, with that subagent's `agent_id`, `agent_type` and `tool_name`, then a `Notification` (`notification_type: "permission_prompt"`) with **no** `agent_id`. So the tracker takes the asker from `PermissionRequest` and does not let the unnamed `Notification` replace it. The plugin registers `PermissionRequest` as an async command hook that prints nothing, so it never decides the prompt: the dialog shows as usual. A main-agent question (AskUserQuestion) raises a `Notification` too, and the room goes to "needs you" a few seconds after the question appears.

## Busy, stuck or looping

Each `PreToolUse` opens a call and its `PostToolUse` (or `PostToolUseFailure`, registered for this) closes it, matched by `tool_use_id`. An agent with a call still open is busy: it is not flagged "maybe stuck" until that one call has been open for 20 minutes. Calls that only wait on another agent (`Agent`, `Task`) and polling tools are not shown as "running". Loops: the tracker hashes `tool_name` + `tool_input` per agent; the same hash 3 times in a row sets `looping`, any other call clears it.
