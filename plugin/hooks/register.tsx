// The Agent Office mod: the /office command (start or reuse the tracker, open the panel),
// /office stop, and the pixel pane that polls the tracker. Every $ call is wrapped: a failure
// becomes one quiet line, never a thrown hook.
import { atom, read, update } from 'claude-code'
import type { EngineInterface, Register, Timer } from 'claude-code'

import { MESSAGES, classifyHello, classifyProbe, cleanLimits, formatReply, needsEventCheck, newNonce, parseConfig, parseTicket, proofFor, type Hello } from '../mod/office'
import type { OfficeConfig, Probe } from '../mod/office'
import {
  chipsOf,
  clipLabel,
  detailsFor,
  diffStates,
  fitChips,
  isAnimLive,
  isMoving,
  layoutPanel,
  limitsLine,
  parseSnapshot,
  todayLine,
  renderFrame,
  startAnims,
  textRooms,
} from '../mod/pixels'
import type { ActiveAnim, Chip, PanelModel, PxState, Snapshot } from '../mod/pixels'
import type { AgentOfficeReach, AgentOfficeSelected, AgentOfficeSnapshot, AgentOfficeStatus } from '../types'

type Engine = EngineInterface
type StateInfo = { version: string; startedBy?: string }
type ProbeResult = { kind: Probe; info?: StateInfo }

const PANE = 'agent-office'
const TITLE = 'Agent Office'
const APP = '/Applications/Agent Office.app'
/** how long one request to the tracker may take before it counts as unanswered */
const PROBE_MS = 500
/** the wait after a launch or a shutdown: polls POLL_MS apart until WAIT_MS have passed */
const WAIT_MS = 3000
const POLL_MS = 250

const status = atom(
  { plugin: 'agent-office', key: 'status' } as const,
  'Run /office to start the tracker.' as AgentOfficeStatus,
)

const snapshot = atom(
  { plugin: 'agent-office', key: 'snapshot' } as const,
  null as AgentOfficeSnapshot,
  { shape: 'snapshot-1' },
)
const reach = atom({ plugin: 'agent-office', key: 'reach' } as const, 'unknown' as AgentOfficeReach)
const selected = atom({ plugin: 'agent-office', key: 'selected' } as const, null as AgentOfficeSelected)

const NOT_RUNNING = 'office tracker not running — run /office'
const POLL_EVERY_MS = 1000
const FRAME_MS = 125
/** the pane may sit unplaced this long before the timers stop */
const UNPLACED_STOP_MS = 30_000
/** the rows the chips under the rooms may take */
const CHIP_ROWS = 2

const short = (err: unknown): string => (err instanceof Error ? err.message : String(err)).split('\n')[0]?.slice(0, 200) ?? ''
/** what the model reads of a reply: everything but the token */

async function officeDir($: Engine): Promise<string> {
  const dir = await $.env.get('AGENT_OFFICE_DIR').catch(() => undefined)
  if (dir) return dir
  const home = await $.env.get('HOME').catch(() => undefined)
  return `${home ?? ''}/.agent-office`
}

/** The tracker's Unix socket (tracker.sock in the owner-only office folder), when the file is there. */
async function trackerSocket($: Engine): Promise<string | undefined> {
  const sock = `${await officeDir($)}/tracker.sock`
  return (await $.fs.exists(sock).catch(() => false)) ? sock : undefined
}

type FetchInit = { method?: string; headers?: Record<string, string>; body?: string }

/**
 * Every request to the tracker. Over its Unix socket when it has one: no proxy setting applies, a
 * redirect can't leave it, and no other program on the TCP port can answer. Loopback TCP otherwise
 * (a tracker from before the socket, a stale socket file, or a host that can't dial one), where the
 * /hello proof still comes before the token.
 */
async function call($: Engine, url: string, init: FetchInit = {}) {
  const sock = await trackerSocket($)
  if (sock) {
    try {
      return await $.http.fetch(url, { ...init, socketPath: sock })
    } catch {
      // fall through to TCP
    }
  }
  return $.http.fetch(url, init)
}

async function readConfig($: Engine, path: string): Promise<OfficeConfig | null> {
  return $.fs.read(path).then(
    text => (typeof text === 'string' ? parseConfig(text) : null),
    () => null,
  )
}

async function pluginVersion($: Engine): Promise<string | undefined> {
  try {
    const text = await $.fs.read(`${$.plugin.root}/.claude-plugin/plugin.json`)
    const v: unknown = typeof text === 'string' ? JSON.parse(text) : undefined
    return typeof v === 'object' && v !== null && typeof (v as StateInfo).version === 'string'
      ? (v as StateInfo).version
      : undefined
  } catch {
    return undefined
  }
}

const now = ($: Engine): Promise<number> => $.clock.now().catch(() => Date.now())

/**
 * Races `work` against a PROBE_MS timer. The timer's sleep is aborted once the race is decided, so
 * it does not linger, and a clock that rejects counts as the timer running out.
 */
async function bounded<T>($: Engine, work: Promise<T>): Promise<T | 'timeout'> {
  const stop = new AbortController()
  const timer = $.clock.sleep(PROBE_MS, { signal: stop.signal }).then(
    () => 'timeout' as const,
    () => 'timeout' as const,
  )
  try {
    return await Promise.race([work, timer])
  } finally {
    stop.abort()
  }
}

/**
 * POST /event with body `{}`: an Agent Office app from before `/state` answers 400 ("not a hook
 * event") once the token matches. The status, or 'refused' when nothing answered in time.
 */
async function eventCheck($: Engine, cfg: OfficeConfig): Promise<number | 'refused'> {
  const sent = call($, `http://127.0.0.1:${cfg.port}/event`, {
      method: 'POST',
      headers: { 'X-Agent-Office-Token': cfg.token, 'Content-Type': 'application/json' },
      body: '{}',
    })
    .then(
      r => r.status,
      () => 'refused' as const,
    )
  const got = await bounded($, sent)
  return got === 'timeout' ? 'refused' : got
}

/** Asks whatever holds the port to prove it knows our token (GET /hello), without sending the token. */
async function hello($: Engine, cfg: OfficeConfig): Promise<Hello> {
  const nonce = newNonce()
  const asked = call($, `http://127.0.0.1:${cfg.port}/hello?nonce=${nonce}`)
    .then(r => ({ status: r.status, text: r.text }), () => 'refused' as const)
  const got = await bounded($, asked)
  return classifyHello(got === 'timeout' ? 'refused' : got, await proofFor(cfg.token, nonce))
}

/**
 * A tracker from before /hello can't prove itself. It is trusted only when tracker.pid names a live
 * process of this user (`kill -0` fails for anyone else's), the one our own launcher started, and
 * no tracker.sock exists.
 */
async function ownOlderTracker($: Engine): Promise<boolean> {
  try {
    // a tracker that made a socket file has /hello: whatever answers without it is not ours
    if (await trackerSocket($)) return false
    const pid = String(await $.fs.read(`${await officeDir($)}/tracker.pid`)).trim()
    if (!/^\d+$/.test(pid)) return false
    return (await $.process.run(['kill', '-0', pid], { timeoutMs: 2_000 })).exitCode === 0
  } catch {
    return false
  }
}

/** Whether the token may be sent to the port: proven, or an older tracker of our own. Cached until a request fails. */
let trustedPort: string | undefined
async function trusted($: Engine, cfg: OfficeConfig): Promise<Hello> {
  const k = `${cfg.port}#${cfg.token}`
  if (trustedPort === k) return 'proven'
  let h = await hello($, cfg)
  if (h === 'missing' && (await ownOlderTracker($))) h = 'proven'
  trustedPort = h === 'proven' ? k : undefined
  return h
}

async function probe($: Engine, cfg: OfficeConfig): Promise<ProbeResult> {
  const h = await trusted($, cfg)
  if (h === 'refused') return { kind: 'down' }
  if (h === 'wrong') return { kind: 'badToken' }
  if (h === 'missing') return { kind: 'foreign' }
  const asked = call($, `http://127.0.0.1:${cfg.port}/state`, { headers: { 'X-Agent-Office-Token': cfg.token } })
    .catch(() => 'refused' as const)
  const got = await bounded($, asked)
  if (got === 'refused' || got === 'timeout') {
    trustedPort = undefined
    return { kind: 'down' }
  }
  let json: unknown
  try {
    json = JSON.parse(got.text)
  } catch {
    json = undefined
  }
  const res = { status: got.status, json }
  const kind = classifyProbe(res, needsEventCheck(res) ? await eventCheck($, cfg) : undefined)
  return kind === 'ours' ? { kind, info: json as StateInfo } : { kind }
}

/** The reply for a port held by something that is not a usable tracker, or undefined. */
function notUsable(kind: Probe, port: number): string | undefined {
  if (kind === 'foreign') return MESSAGES.foreignPort(port)
  if (kind === 'older') return MESSAGES.older(port)
  if (kind === 'badToken') return MESSAGES.badToken(port)
  return undefined
}

async function onTerminal($: Engine): Promise<boolean> {
  const surfaces: readonly string[] = await $.session.surfaces().catch(() => [])
  return surfaces.includes('terminal')
}

/** A one-time ticket for the browser link (POST /ticket), or undefined (an older tracker, or no answer). */
async function ticket($: Engine, cfg: OfficeConfig): Promise<string | undefined> {
  const sent = call($, `http://127.0.0.1:${cfg.port}/ticket`, {
      method: 'POST',
      headers: { 'X-Agent-Office-Token': cfg.token },
    })
    .then(
      r => (r.status === 200 ? parseTicket(r.text) : undefined),
      () => undefined,
    )
  const got = await bounded($, sent)
  return got === 'timeout' ? undefined : got
}

/** POST /shutdown; the HTTP status, or 0 when nothing answered in time. */
async function shutdown($: Engine, cfg: OfficeConfig): Promise<number> {
  const sent = call($, `http://127.0.0.1:${cfg.port}/shutdown`, {
      method: 'POST',
      headers: { 'X-Agent-Office-Token': cfg.token },
    })
    .then(
      r => r.status,
      () => 0,
    )
  const got = await bounded($, sent)
  return got === 'timeout' ? 0 : got
}

/**
 * POST /limits: this session's plan limit readings (`rateLimits` from $.session.usage() or
 * session.measure), shaped by cleanLimits. Only to a tracker that is already running and has proven
 * it knows the token; never starts one. Every failure is swallowed: this runs inside hooks.
 */
async function sendLimits($: Engine, raw: unknown): Promise<void> {
  try {
    const limits = cleanLimits(raw)
    if (limits.length === 0) return
    const cfg = cfgCache ?? (await readConfig($, `${await officeDir($)}/config.json`))
    if (!cfg || (await trusted($, cfg)) !== 'proven') return
    const sent = call($, `http://127.0.0.1:${cfg.port}/limits`, {
      method: 'POST',
      headers: { 'X-Agent-Office-Token': cfg.token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ limits }),
    }).then(
      () => undefined,
      () => {
        trustedPort = undefined
      },
    )
    await bounded($, sent)
  } catch {
    // a missing tracker or a failed send is fine: the next reading tries again
  }
}

/** Sends the session's current reading, from $.session.usage() (absent on an older engine). */
async function sendCurrentLimits($: Engine): Promise<void> {
  try {
    await sendLimits($, (await $.session.usage()).rateLimits)
  } catch {
    // no $.session.usage here
  }
}

/** Calls `check` until it answers or WAIT_MS have passed, POLL_MS apart. */
async function poll<T>($: Engine, check: () => Promise<T | undefined>): Promise<T | undefined> {
  const end = (await now($)) + WAIT_MS
  for (;;) {
    const v = await check().catch(() => undefined)
    if (v !== undefined) return v
    const left = end - (await now($))
    if (left <= 0) return undefined
    const slept = await $.clock.sleep(Math.min(POLL_MS, left)).then(
      () => true,
      () => false,
    )
    if (!slept) return undefined
  }
}

type Launch = 'ok' | 'no-node' | 'no-process' | { exitCode: number }

async function launch($: Engine): Promise<Launch> {
  try {
    const root = $.plugin.root
    const r = await $.process.run(['/bin/sh', `${root}/scripts/launch-tracker.sh`, root], { timeoutMs: 10_000 })
    if (r.exitCode === 3) return 'no-node'
    return r.exitCode === 0 ? 'ok' : { exitCode: r.exitCode }
  } catch {
    // $.process is CLI only: a desktop, mobile or SDK host refuses it (on the terminal, the run failed)
    return 'no-process'
  }
}

async function setStatus($: Engine, text: string): Promise<void> {
  await update($, status, () => text).catch(() => undefined)
}

async function openOffice($: Engine): Promise<string> {
  const dir = await officeDir($)
  const cfgPath = `${dir}/config.json`
  const appInstalled = await $.fs.stat(APP).then(
    () => true,
    () => false,
  )

  let cfg = await readConfig($, cfgPath)
  let found: ProbeResult = cfg ? await probe($, cfg) : { kind: 'down' }
  const refused = cfg ? notUsable(found.kind, cfg.port) : undefined
  if (refused) return refused

  // a tracker of an older (or newer) plugin: restart it, unless the app runs it
  let note: string | undefined
  if (cfg && found.kind === 'ours' && found.info?.startedBy === 'plugin') {
    const want = await pluginVersion($)
    if (want !== undefined && found.info.version !== want) {
      const live = cfg
      const sent = await shutdown($, live)
      const gone =
        sent >= 200 && sent < 300 &&
        (await poll($, async () => ((await probe($, live)).kind === 'ours' ? undefined : true))) === true
      if (gone) found = { kind: 'down' }
      else note = MESSAGES.restartFailed
    }
  }

  let started = false
  if (found.kind === 'down') {
    const launched = await launch($)
    if (launched === 'no-process') return (await onTerminal($)) ? MESSAGES.launcherFailed(dir) : MESSAGES.noProcess
    if (launched === 'no-node') return MESSAGES.nodeMissing
    if (launched !== 'ok') {
      return `Couldn't start the office tracker (exit ${launched.exitCode}). See ${dir}/tracker.log.`
    }
    started = true
    const up = await poll($, async () => {
      const c = await readConfig($, cfgPath)
      if (!c) return undefined
      const p = await probe($, c)
      return p.kind === 'down' ? undefined : { cfg: c, found: p }
    })
    if (!up) return `The office tracker didn't answer within 3 seconds. See ${dir}/tracker.log.`
    const upRefused = notUsable(up.found.kind, up.cfg.port)
    if (upRefused) return upRefused
    cfg = up.cfg
    found = up.found
  }
  if (!cfg) return MESSAGES.noneRunning

  await setStatus($, `Tracker running on port ${cfg.port} (started by ${found.info?.startedBy ?? 'unknown'}).`)
  await $.ui.open({ id: PANE, title: TITLE }).catch(() => undefined)
  cfgCache = cfg
  ensurePoll($)
  await sendCurrentLimits($)
  await pollOnce($)
  const t = await ticket($, cfg)
  const reply = formatReply({ port: cfg.port, ...(t ? { ticket: t } : {}), started, appInstalled })
  return note ? `${note}\n${reply}` : reply
}

async function stopOffice($: Engine): Promise<string> {
  const cfg = await readConfig($, `${await officeDir($)}/config.json`)
  if (!cfg) return MESSAGES.noneRunning
  const found = await probe($, cfg)
  if (found.kind !== 'ours') return MESSAGES.noneRunning
  if (found.info?.startedBy !== 'plugin') return MESSAGES.appRuns
  const sent = await shutdown($, cfg)
  if (sent === 409) return MESSAGES.appRuns
  if (sent >= 200 && sent < 300) {
    await setStatus($, 'Tracker stopped. Run /office to start it again.')
    return MESSAGES.stopped
  }
  return sent === 0 ? MESSAGES.noneRunning : `Couldn't stop the office tracker (HTTP ${sent}).`
}

// ---- the pane: frame state lives in module variables (a reload resets them, which is fine) ----

let pollTimer: Timer | undefined
let animTimer: Timer | undefined
let inflight: Promise<void> | undefined
let cfgCache: OfficeConfig | null = null
/** `<tracker>#<seq>` of the snapshot last written: a restarted tracker counts seq from 0 again */
let lastKey: string | undefined
let lastState: PxState | null = null
let lastReach: AgentOfficeReach | undefined
let frame = 0
let anims: ActiveAnim[] = []
let isPlaced = true
let unplacedSince: number | undefined
/** the Raster as last drawn, so the frame timer can blit it without a render pass */
let mounted: { cols: number; rows: number; model: PanelModel; cells: string } | null = null

function stopTimers(): void {
  pollTimer?.cancel()
  animTimer?.cancel()
  pollTimer = undefined
  animTimer = undefined
  mounted = null
  // the next start comes from a drawing (or /office): placed until a poll says otherwise
  isPlaced = true
  unplacedSince = undefined
}

async function fetchSnapshot($: Engine, cfg: OfficeConfig): Promise<Snapshot | null> {
  if ((await trusted($, cfg)) !== 'proven') return null
  const asked = call($, `http://127.0.0.1:${cfg.port}/state`, { headers: { 'X-Agent-Office-Token': cfg.token } })
    .catch(() => 'refused' as const)
  const got = await bounded($, asked)
  if (got === 'refused' || got === 'timeout' || got.status !== 200) {
    trustedPort = undefined // ask again next time: the port may have changed hands
    return null
  }
  let json: unknown
  try {
    json = JSON.parse(got.text)
  } catch {
    return null
  }
  return classifyProbe({ status: got.status, json }) === 'ours' ? parseSnapshot(json) : null
}

/** Stops the timers once the pane is closed, or unplaced for a while; blits only while placed. */
async function checkPane($: Engine): Promise<void> {
  const panes = await $.ui.panes().catch(() => undefined)
  if (!panes) return
  const pane = panes.find(p => p.id === PANE)
  if (!pane) return stopTimers()
  isPlaced = pane.isPlaced
  if (isPlaced) {
    unplacedSince = undefined
    return
  }
  const t = await now($)
  unplacedSince ??= t
  if (t - unplacedSince >= UNPLACED_STOP_MS) stopTimers()
}

async function pollOnce($: Engine): Promise<void> {
  const run = async () => {
    cfgCache ??= await readConfig($, `${await officeDir($)}/config.json`)
    const snap = cfgCache ? await fetchSnapshot($, cfgCache) : null
    const r: AgentOfficeReach = snap ? 'up' : 'down'
    if (!snap) {
      cfgCache = null
      lastKey = undefined
    }
    // remembered only once written: a failed write is tried again on the next poll
    if (r !== lastReach) {
      const wrote = await update($, reach, () => r).then(() => true, () => false)
      lastReach = wrote ? r : undefined
    }
    // the limits (and, while there are any, the minute, so "resets in" moves on) count as a change too
    const limitsKey = snap?.limits?.length
      ? `${JSON.stringify(snap.limits.map(l => [l.kind, l.percentUsed, l.resetsAt]))}#${Math.floor((await now($)) / 60_000)}`
      : ''
    const key = snap ? `${snap.tracker ?? ''}#${snap.seq}#${snap.today?.cost.toFixed(2) ?? ''}#${limitsKey}` : undefined
    if (snap && key !== lastKey) {
      const wrote = await update($, snapshot, () => snap).then(() => true, () => false)
      if (wrote) {
        const fresh = startAnims(diffStates(lastState, snap.state), lastState, snap.state, frame)
        anims = [...anims.filter(a => isAnimLive(a, frame)), ...fresh]
        lastKey = key
        lastState = snap.state
      } else {
        lastKey = undefined
      }
    }
    await checkPane($)
  }
  inflight ??= run()
    .catch(() => undefined)
    .finally(() => {
      inflight = undefined
    })
  return inflight
}

function tick($: Engine): void {
  frame++
  if (anims.length > 0) anims = anims.filter(a => frame - a.start < 64)
  const m = mounted
  if (!m || !isPlaced) return
  const model: PanelModel = m.model.mode === 'rooms' ? { ...m.model, anims } : m.model
  if (!isMoving(model, frame)) return
  const { cells } = renderFrame(model, m.cols, m.rows, frame)
  if (cells === m.cells) return
  m.cells = cells
  void $.ui.blit({ requestId: PANE, key: 'office', cells, columns: m.cols, rows: m.rows }).then(
    r => {
      if (r.deny && mounted === m) mounted = null
    },
    () => {
      if (mounted === m) mounted = null
    },
  )
}

/** Starts the poll (and its first read) unless it runs; true when it was started now. */
function ensurePoll($: Engine): boolean {
  if (pollTimer) return false
  pollTimer = $.clock.every(POLL_EVERY_MS, () => void pollOnce($))
  return true
}

function ensureFrames($: Engine): void {
  animTimer ??= $.clock.every(FRAME_MS, () => tick($))
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.command
      .register({
        name: 'office',
        description: 'Open the Agent Office panel (starts the tracker if needed)',
        argumentHint: '[stop]',
      })
      .catch(() => undefined)
    const out = await next(e)
    // a fresh tracker gets a reading without waiting for a window to move
    await sendCurrentLimits($)
    return out
  })

  on('session.measure', async ($, e, next) => {
    if (e.changed.includes('rateLimits') && e.rateLimits.length > 0) await sendLimits($, e.rateLimits)
    return next(e)
  })

  on('command.run', { command: 'office' }, async ($, e) => {
    let text: string
    try {
      const arg = e.args.trim().toLowerCase()
      if (arg === 'stop') text = await stopOffice($)
      else if (arg === '') text = await openOffice($)
      else text = 'Usage: /office to open the panel, /office stop to stop the tracker.'
    } catch (err) {
      text = `Agent Office: ${short(err)}`
    }
    // for the person only: no context, so the model reads nothing and /office costs no tokens
    return { text, isTextDisplayOnly: true }
  })

  on('session.end', async ($, e, next) => {
    stopTimers()
    return next(e)
  })

  on('ui.close', { id: PANE }, async ($, e, next) => {
    stopTimers()
    return next(e)
  }).catch(($, e, next) => next(e))

  on('ui.render', { component: 'Pane', requestId: PANE }, async ($, e) => {
    const { Box, Text, Button } = $.ui.resolve(e)
    // never poll inside the draw (a state write there is denied): the first read runs off a timer
    if (ensurePoll($)) $.clock.after(0, () => void pollOnce($))
    const [snap, r, sel] = await Promise.all([read($, snapshot), read($, reach), read($, selected)])

    if (r === 'down') {
      mounted = null
      return <Text dimColor>{NOT_RUNNING}</Text>
    }
    if (!snap) {
      mounted = null
      return <Text dimColor>{await read($, status)}</Text>
    }

    const select = (next: AgentOfficeSelected) => () => update($, selected, () => next).then(() => undefined)
    const details = sel ? detailsFor(snap.state, sel, await now($)) : null
    if (details) {
      mounted = null
      return (
        <Box flexDirection="column">
          <Text bold>{details.title}</Text>
          {details.lines.map(line => (
            <Text>{line}</Text>
          ))}
          <Box>
            <Button key="close" label="close" onPress={select(null)} />
          </Box>
        </Box>
      )
    }

    const cols = Math.max(1, Math.min(512, e.props.bodyColumns))
    const chipRow = (chips: Chip[], width: number) => {
      const { shown, hidden } = fitChips(chips, width, CHIP_ROWS)
      return (
        <Box flexDirection="row" flexWrap="wrap" gap={1}>
          {shown.map(c => (
            <Button
              key={`chip:${c.sessionId}:${c.agentId}`}
              label={clipLabel(c.label)}
              onPress={select({ sessionId: c.sessionId, agentId: c.agentId })}
            />
          ))}
          {hidden > 0 && <Text dimColor>+{hidden}</Text>}
        </Box>
      )
    }

    const limits = limitsLine(snap.limits, await now($))
    if (e.surface !== 'terminal') {
      // no Raster here: a text list of rooms, every room, with its chips
      mounted = null
      const all = layoutPanel(snap.state, 200, 100_000)
      return (
        <Box flexDirection="column">
          {textRooms(all).map(line => (
            <Text>{line}</Text>
          ))}
          {chipRow(chipsOf(all), cols)}
          {snap.today && <Text dimColor>{todayLine(snap.today)}</Text>}
          {limits && <Text dimColor={!limits.startsWith('▲')}>{limits}</Text>}
        </Box>
      )
    }

    const { Raster } = $.ui.resolve(e)
    // the chips take up to CHIP_ROWS under the Raster; under 4 rows left, layoutPanel gives the summary
    // and one row each for the "today" usage line and the plan limits line when the tracker sends them
    const rowsGiven = Math.max(0, e.props.scroll.bodyRows - CHIP_ROWS - (snap.today ? 1 : 0) - (limits ? 1 : 0))
    const model = layoutPanel(snap.state, cols, rowsGiven, anims)
    if (model.mode === 'summary') {
      mounted = null
      return <Text>{model.line}</Text>
    }
    if (model.rooms.length === 0) {
      mounted = null
      return <Text dimColor>No Claude Code sessions yet.</Text>
    }
    const rows = Math.max(1, Math.min(256, model.height))
    const { cells, chips } = renderFrame(model, cols, rows, frame)
    mounted = { cols, rows, model, cells }
    ensureFrames($)
    return (
      <Box flexDirection="column">
        <Raster key="office" columns={cols} rows={rows} cells={cells} />
        {chipRow(chips, cols)}
        {snap.today && <Text dimColor>{todayLine(snap.today)}</Text>}
        {limits && <Text dimColor={!limits.startsWith('▲')}>{limits}</Text>}
      </Box>
    )
  })
}
