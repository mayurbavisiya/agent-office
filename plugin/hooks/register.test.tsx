import { expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'
import type { On } from 'claude-code'
import { proofFor } from '../mod/office'

const DIR = '/tmp/ao-test'
const CONFIG = `${DIR}/config.json`
const PORT = 47999
const TOKEN = 'tok-test-123'
const TICKET = 'tkt-test-abcdefghijklmnop'
const PLUGIN_VERSION = '0.1.0'

type Answer = 'refused' | 'hang' | { status: number; json?: unknown; text?: string }

const ours = (over: Record<string, unknown> = {}): Answer => ({
  status: 200,
  json: { version: PLUGIN_VERSION, startedBy: 'plugin', seq: 1, state: { sessions: {} }, ...over },
})

type World = {
  /** answers for GET /state, in order; the last repeats */
  state: Answer[]
  /** exit code the launcher answers, or 'deny' for a surface with no process noun */
  launch?: number | 'deny'
  /** config.json exists from the start (true) or only after the launcher ran ('after-launch') */
  config?: true | 'after-launch'
  appInstalled?: boolean
  shutdown?: number
  /** status POST /event answers (default 404) */
  event?: number
  /** the tracker's Unix socket file exists; 'stale' = it exists but nothing listens on it */
  socket?: true | 'stale'
  /** what ui.panes says of the pane's seat (default placed) */
  placed?: boolean
  /** the rateLimits $.session.usage() answers (default none); 'deny' for an engine without it */
  rateLimits?: unknown[] | 'deny'
  /** status POST /limits answers (default 204) */
  limits?: number
}

function world(on: On, w: World) {
  const runs: string[][] = []
  const opened: string[] = []
  const posts: { url: string; headers: Record<string, string> }[] = []
  const events: { headers: Record<string, string>; body: unknown }[] = []
  const limitPosts: { headers: Record<string, string>; body: unknown; via?: string }[] = []
  let launched = false
  let probes = 0
  let hellos = 0
  const tickets: { headers: Record<string, string> }[] = []
  /** the socketPath of every request, in order (undefined = loopback TCP) */
  const vias: (string | undefined)[] = []

  const clock = mock.clock(on)
  mock.env(on, { AGENT_OFFICE_DIR: DIR, HOME: '/home/u' })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('command.register', (_, e) => ({ value: { command: e.name } }))
  on('session.usage', () =>
    w.rateLimits === 'deny'
      ? { deny: 'session.usage is not available' }
      : { value: { startedAt: 0, context: { window: 200_000 }, rateLimits: (w.rateLimits ?? []) as never } },
  )
  on('session.measure', (_, e) => ({ changed: e.changed }))
  let closed = false
  on('ui.open', (_, e) => {
    opened.push(e.id)
    closed = false
    return { value: { isPlaced: true } }
  })
  on('ui.close', () => {
    closed = true
  })
  // the pane is up (opened, or mounted by the test) until it is closed
  on('ui.panes', () => ({
    value: closed ? [] : [{ id: 'agent-office', title: 'Agent Office', isShown: true, isFocused: false, isPlaced: w.placed ?? true }],
  }))
  on('fs.read', (_, e) => {
    if (e.path.endsWith('/.claude-plugin/plugin.json')) {
      return { value: JSON.stringify({ name: 'agent-office', version: PLUGIN_VERSION }) }
    }
    if (e.path === CONFIG) {
      const has = w.config === undefined || w.config === true || launched
      if (has) return { value: JSON.stringify({ port: PORT, token: TOKEN }) }
    }
    return { deny: 'ENOENT: no such file' }
  })
  on('fs.stat', (_, e) => {
    if (w.appInstalled && e.path === '/Applications/Agent Office.app') {
      return { value: { kind: 'dir' as const, size: 0, mtimeMs: 0, isLink: false } }
    }
    return { deny: 'ENOENT: no such file' }
  })
  on('fs.exists', (_, e) => ({
    value: Boolean((w.appInstalled && e.path === '/Applications/Agent Office.app') || (w.socket && e.path === `${DIR}/tracker.sock`)),
  }))
  on('process.run', (_, e) => {
    runs.push([...e.argv])
    if (w.launch === 'deny') return { deny: 'process is not available here' }
    launched = true
    return { value: {
        exitCode: w.launch ?? 0,
        stdout: '4242\n',
        stderr: '',
        isStdoutTruncated: false,
        isStderrTruncated: false,
      } }
  })
  on('http.fetch', async (_, e) => {
    const headers = (e.init?.headers ?? {}) as Record<string, string>
    const via = (e.init as { socketPath?: string } | undefined)?.socketPath
    vias.push(via)
    if (via && w.socket === 'stale') return { deny: 'connect ECONNREFUSED tracker.sock' }
    if (e.url.includes('/hello?nonce=')) {
      // a current tracker proves it knows TOKEN; one with another token (401 on /state) can't;
      // anything that is not a tracker has no /hello. Peeks at the next /state answer.
      hellos++
      const a = w.state[Math.min(probes, w.state.length - 1)]
      if (a === 'hang') return new Promise<never>(() => undefined)
      if (a === undefined || a === 'refused') {
        probes++ // nothing listening: this step of the script is spent here
        return { deny: 'connect ECONNREFUSED 127.0.0.1' }
      }
      if (a.status === 200 || a.status === 401) {
        const nonce = new URL(e.url).searchParams.get('nonce') ?? ''
        const proof = a.status === 200 ? await proofFor(TOKEN, nonce) : 'not-the-proof'
        return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify({ app: 'agent-office', proof }) } }
      }
      return { value: { status: 404, ok: false, headers: {}, text: 'not found' } }
    }
    if (e.url.endsWith('/ticket')) {
      tickets.push({ headers })
      return { value: { status: 200, ok: true, headers: {}, text: JSON.stringify({ ticket: TICKET }) } }
    }
    if (e.url.endsWith('/event')) {
      events.push({ headers, body: e.init?.body })
      const status = w.event ?? 404
      return { value: { status, ok: status < 300, headers: {}, text: '' } }
    }
    if (e.url.endsWith('/limits')) {
      limitPosts.push({ headers, body: JSON.parse(String(e.init?.body ?? 'null')), via })
      const status = w.limits ?? 204
      return { value: { status, ok: status < 300, headers: {}, text: '' } }
    }
    if (e.url.endsWith('/shutdown')) {
      posts.push({ url: e.url, headers })
      const status = w.shutdown ?? 202
      return { value: { status, ok: status < 300, headers: {}, text: '' } }
    }
    const a = w.state[Math.min(probes, w.state.length - 1)]
    probes++
    if (a === 'hang') return new Promise<never>(() => undefined)
    if (a === undefined || a === 'refused') return { deny: 'connect ECONNREFUSED 127.0.0.1' }
    const text = a.text ?? (a.json === undefined ? '' : JSON.stringify(a.json))
    return { value: { status: a.status, ok: a.status < 300, headers: {}, text } }
  })

  return {
    runs,
    opened,
    posts,
    events,
    limitPosts,
    clock,
    probes: () => probes,
    hellos: () => hellos,
    vias,
    tickets,
    /** the person closes the pane: the engine lists it no more */
    closePane: () => {
      closed = true
    },
  }
}

async function office($: Engine, args = '') {
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const r = await $.command.run({
    command: 'office',
    args,
    origin: { kind: 'composer' },
    presentation: { isFullscreen: true, columns: 160 },
  })
  return r.text ?? ''
}

/** Runs `/office` while moving the mocked clock, so waits on it come due. */
async function officeOverTime(
  $: Engine,
  clock: ReturnType<typeof mock.clock>,
  args = '',
): Promise<{ text: string; clockMs: number; realMs: number }> {
  const t0 = Date.now()
  const c0 = clock.now()
  let done = false
  const run = office($, args).finally(() => {
    done = true
  })
  for (let i = 0; i < 100 && !done; i++) await clock.advance(100)
  const text = await run
  return { text, clockMs: clock.now() - c0, realMs: Date.now() - t0 }
}

test('/office starts the tracker when none answers', async ($, on) => {
  const w = world(on, { state: ['refused', ours()] })
  const text = await office($)

  expect(w.runs.length).toBe(1)
  expect(w.runs[0]?.some(a => a.endsWith('/scripts/launch-tracker.sh'))).toBe(true)
  expect(w.runs[0]?.some(a => a.includes(TOKEN))).toBe(false)
  expect(w.opened).toEqual(['agent-office'])
  expect(text).toContain(`http://127.0.0.1:${PORT}/?ticket=${TICKET}`)
  expect(text).toMatch(/started/i)
})

test('/office talks to the tracker over its Unix socket when it has one', async ($, on) => {
  const w = world(on, { state: [ours()], socket: true })
  const text = await office($)
  expect(text).toContain(`/?ticket=${TICKET}`)
  expect(w.vias.length).toBeGreaterThan(2)
  expect(w.vias.every(v => v === `${DIR}/tracker.sock`)).toBe(true)
})

test('/office falls back to loopback (behind the proof) when the socket file is stale', async ($, on) => {
  const w = world(on, { state: [ours()], socket: 'stale' })
  const text = await office($)
  expect(text).toContain(`/?ticket=${TICKET}`)
  expect(w.vias.some(v => v === undefined)).toBe(true)
})

test('a listener without /hello gets no token when a socket file exists, even with a live pid file', async ($, on) => {
  const w = world(on, { state: [{ status: 404, text: 'not found' }], socket: 'stale' })
  await office($)
  expect(w.probes()).toBe(0)
  expect(w.events.length).toBe(0)
  expect(w.runs.some(r => r[0] === 'kill')).toBe(false)
})

test('/office costs no tokens: its reply is display-only and the model gets no context', async ($, on) => {
  world(on, { state: [ours()] })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const r = await $.command.run({
    command: 'office',
    args: '',
    origin: { kind: 'composer' },
    presentation: { isFullscreen: true, columns: 160 },
  })
  expect(r.isTextDisplayOnly).toBe(true)
  expect(r.context ?? []).toEqual([])
  expect(r.text).toContain(`ticket=${TICKET}`)
  expect(r.text).not.toContain(TOKEN)
})

test('/office waits for the config the tracker writes on first run', async ($, on) => {
  const w = world(on, { state: [ours()], config: 'after-launch' })
  const text = await office($)

  expect(w.runs.length).toBe(1)
  expect(w.opened).toEqual(['agent-office'])
  expect(text).toContain(`http://127.0.0.1:${PORT}/?ticket=${TICKET}`)
})

test('/office reuses a running tracker', async ($, on) => {
  const w = world(on, { state: [ours()] })
  const text = await office($)

  expect(w.runs.length).toBe(0)
  expect(w.opened).toEqual(['agent-office'])
  expect(text).toContain(`http://127.0.0.1:${PORT}/?ticket=${TICKET}`)
  expect(text).not.toMatch(/desktop app/i)
})

test('/office mentions the desktop app when it is installed', async ($, on) => {
  world(on, { state: [ours()], appInstalled: true })
  expect(await office($)).toMatch(/desktop app/i)
})

test('/office reports node missing', async ($, on) => {
  const w = world(on, { state: ['refused'], launch: 3 })
  const text = await office($)

  expect(w.runs.length).toBe(1)
  expect(text).toBe(
    'Agent Office needs Node.js 20 or newer — install it from nodejs.org, then run /office again.',
  )
  expect(w.opened).toEqual([])
})

test('/office reports a foreign port', async ($, on) => {
  const w = world(on, { state: [{ status: 404, text: 'not found' }] })
  const text = await office($)

  expect(w.runs.length).toBe(0)
  expect(text).toBe(
    `Port ${PORT} is in use by something that can't prove it is this Agent Office (or an older Agent Office app: rebuild or quit it). Change "port" in ~/.agent-office/config.json and run /office again.`,
  )
  expect(w.opened).toEqual([])
})

test('/office never sends the token to a listener that cannot prove it knows it (an older app, or a stranger)', async ($, on) => {
  const w = world(on, { state: [{ status: 404, text: 'not found' }], event: 400 })
  const text = await office($)

  expect(w.hellos()).toBeGreaterThan(0)
  expect(w.probes()).toBe(0)
  expect(w.events.length).toBe(0)
  expect(w.posts.length).toBe(0)
  expect(w.runs.length).toBe(0)
  expect(w.opened).toEqual([])
  expect(text).toBe(
    `Port ${PORT} is in use by something that can't prove it is this Agent Office (or an older Agent Office app: rebuild or quit it). Change "port" in ~/.agent-office/config.json and run /office again.`,
  )
})

test('/office reports a tracker with a different token', async ($, on) => {
  const w = world(on, { state: [{ status: 401, text: 'unauthorized' }] })
  const text = await office($)

  expect(w.events.length).toBe(0)
  expect(w.runs.length).toBe(0)
  expect(w.opened).toEqual([])
  expect(text).toBe(
    `The office tracker on port ${PORT} uses a different token. Restart it, or check ~/.agent-office/config.json.`,
  )
})

test('/office on the terminal reports a launcher that failed to run', async ($, on) => {
  world(on, { state: ['refused'], launch: 'deny' })
  on('session.surfaces', () => ({ value: ['terminal'] as const }))
  expect(await office($)).toBe(
    `Couldn't start the office tracker (the launcher failed). See ${DIR}/tracker.log.`,
  )
})

test('/office on a surface that cannot run processes points to the terminal', async ($, on) => {
  world(on, { state: ['refused'], launch: 'deny' })
  on('session.surfaces', () => ({ value: ['desktop'] as const }))
  expect(await office($)).toBe(
    'Run /office once in terminal Claude, or open the Agent Office app.',
  )
})

test('/office restarts a plugin tracker of another version', async ($, on) => {
  const w = world(on, { state: [ours({ version: '0.0.9' }), 'refused', ours()] })
  const text = await office($)

  expect(w.posts.length).toBe(1)
  expect(w.posts[0]?.headers['X-Agent-Office-Token']).toBe(TOKEN)
  expect(w.runs.length).toBe(1)
  expect(w.opened).toEqual(['agent-office'])
  expect(text).toContain(`/?ticket=${TICKET}`)
})

test('/office leaves an app tracker of another version alone', async ($, on) => {
  const w = world(on, { state: [ours({ version: '0.0.9', startedBy: 'app' })] })
  await office($)

  expect(w.posts.length).toBe(0)
  expect(w.runs.length).toBe(0)
  expect(w.opened).toEqual(['agent-office'])
})

test('/office stop stops a plugin tracker', async ($, on) => {
  const w = world(on, { state: [ours()] })
  const text = await office($, 'stop')

  expect(w.posts.length).toBe(1)
  expect(w.posts[0]?.url).toBe(`http://127.0.0.1:${PORT}/shutdown`)
  expect(w.posts[0]?.headers['X-Agent-Office-Token']).toBe(TOKEN)
  expect(text).toBe('Stopped the office tracker.')
})

test('/office stop leaves the app tracker running', async ($, on) => {
  const w = world(on, { state: [ours({ startedBy: 'app' })] })
  const text = await office($, 'stop')

  expect(w.posts.length).toBe(0)
  expect(text).toBe(
    'The office tracker is run by the Agent Office app — quit it from the menu bar.',
  )
})

test('/office stop with nothing running', async ($, on) => {
  const w = world(on, { state: ['refused'] })
  const text = await office($, 'stop')

  expect(w.posts.length).toBe(0)
  expect(w.runs.length).toBe(0)
  expect(text).toBe('No office tracker is running.')
})

const stats = (over: Record<string, unknown> = {}) => ({
  inputTokens: 1200, outputTokens: 300, cacheRead: 0, cacheWrite: 0, tools: {}, files: [], recent: [], lastActivity: 0, ...over,
})
const helper = (sid: string, id: string, type: string, task: string) => ({
  id, sessionId: sid, parentId: null, type, task, status: 'working', startedAt: 0, stats: stats(),
})
const room = (id: string, name: string, agents: ReturnType<typeof helper>[]) => ({
  id, cwd: `/w/${id}`, label: id, name, status: 'active',
  boss: { status: 'working', startedAt: 0, stats: stats() },
  agents: Object.fromEntries(agents.map(a => [a.id, a])), lastActivity: 0, floorSince: id === 's1' ? 1 : 2,
})
const TWO = {
  sessions: {
    s1: room('s1', 'alpha', [helper('s1', 'a1', 'Explore', 'map the repo')]),
    s2: room('s2', 'beta', [helper('s2', 'b1', 'Plan', 'plan it'), helper('s2', 'b2', 'general-purpose', 'do it')]),
  },
}
const PANE_PROPS = (bodyColumns: number, bodyRows: number) => ({
  title: 'Agent Office',
  isFocused: false,
  bodyColumns,
  placement: 'dock' as const,
  scroll: { offset: 0, bodyRows },
  view: {},
})
const mountPane = ($: Engine, surface: 'terminal' | 'desktop' | 'vscode' | 'mobile', cols = 60, rows = 40) =>
  $.ui.mount({ plugin: 'agent-office', surface, component: 'Pane', requestId: 'agent-office', props: PANE_PROPS(cols, rows) })

test('the pane draws the office: a Raster keyed office and one chip per character', async ($, on) => {
  world(on, { state: [ours({ seq: 2, state: TWO })] })
  await office($)

  const ui = await mountPane($, 'terminal')
  const raster = await ui.find({ type: 'Raster', key: 'office' })
  expect(raster).toBeDefined()
  expect(raster?.props.columns).toBe(60)
  const chips = await ui.findAll({ type: 'Button' })
  expect(chips.map(c => c.text)).toEqual(['alpha: boss', 'Explore', 'beta: boss', 'Plan', 'general-purpose'])
  await ui.unmount()
})

test('pressing a chip shows its details, and close goes back to the rooms', async ($, on) => {
  world(on, { state: [ours({ seq: 2, state: TWO })] })
  await office($)

  const ui = await mountPane($, 'terminal')
  const plan = await ui.find({ type: 'Button', text: 'Plan' })
  await ui.press({ key: plan!.key! })
  expect(await ui.find({ type: 'Raster' })).toBeUndefined()
  expect(await ui.find({ type: 'Text', text: /plan it/ })).toBeDefined()
  expect(await ui.find({ type: 'Text', text: /\(estimate\)|unknown model/ })).toBeDefined()
  await ui.press({ key: 'close' })
  expect(await ui.find({ type: 'Raster', key: 'office' })).toBeDefined()
  await ui.unmount()
})

test('the pane lists rooms as text where there is no Raster', async ($, on) => {
  world(on, { state: [ours({ seq: 2, state: TWO })] })
  await office($)

  for (const surface of ['desktop', 'vscode', 'mobile'] as const) {
    const ui = await mountPane($, surface)
    expect(await ui.find({ type: 'Text', text: /alpha: working · 1 helper/ })).toBeDefined()
    expect(await ui.find({ type: 'Text', text: /beta: working · 2 helpers/ })).toBeDefined()
    await ui.unmount()
  }
})

test('the pane says the tracker is not running, once, and recovers', async ($, on) => {
  const w = world(on, { state: ['refused', 'refused', ours({ seq: 3, state: TWO })] })
  const logs: string[] = []
  on('ui.log', (_, e) => {
    logs.push(String(e.text))
    return { value: undefined }
  })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  const ui = await mountPane($, 'terminal')
  await w.clock.advance(1000)
  expect((await ui.find({ type: 'Text', text: /not running/ }))?.text).toBe('office tracker not running — run /office')
  await w.clock.advance(1000)
  await w.clock.advance(1000)
  expect(await ui.find({ type: 'Raster', key: 'office' })).toBeDefined()
  expect(logs).toEqual([])
  await ui.unmount()
})

test('the frame timer blits the office while the pane is placed', async ($, on) => {
  const w = world(on, { state: [ours({ seq: 2, state: TWO })] })
  const blits: { key: string; cells: string }[] = []
  on('ui.blit', (_, e) => {
    if ('cells' in e) blits.push({ key: e.key, cells: e.cells })
    return { value: {} }
  })
  await office($)
  const ui = await mountPane($, 'terminal')
  const first = (await ui.find({ type: 'Raster', key: 'office' }))?.props.cells
  await w.clock.advance(500)
  expect(blits.length).toBeGreaterThan(0)
  expect(blits.every(b => b.key === 'office')).toBe(true)
  expect(blits.some(b => b.cells !== first)).toBe(true)
  await ui.unmount()
})

test('no blits while the pane is not placed', async ($, on) => {
  const w = world(on, { state: [ours({ seq: 2, state: TWO })], placed: false })
  let blits = 0
  on('ui.blit', () => {
    blits++
    return { value: {} }
  })
  await office($)
  const ui = await mountPane($, 'terminal')
  await w.clock.advance(1000) // a poll reads the pane unplaced
  blits = 0
  await w.clock.advance(1000)
  expect(blits).toBe(0)
  await ui.unmount()
})

test('a tracker that stops answering shows the not-running line, then the office again', async ($, on) => {
  const up = ours({ seq: 2, state: TWO })
  const w = world(on, { state: [up, up, 'refused', 'refused', ours({ seq: 5, state: TWO })] })
  await office($) // probe + first poll: up
  const ui = await mountPane($, 'terminal')
  expect(await ui.find({ type: 'Raster', key: 'office' })).toBeDefined()
  await w.clock.advance(1000)
  expect((await ui.find({ type: 'Text', text: /not running/ }))?.text).toBe('office tracker not running — run /office')
  expect(await ui.find({ type: 'Raster' })).toBeUndefined()
  await w.clock.advance(1000)
  await w.clock.advance(1000)
  expect(await ui.find({ type: 'Raster', key: 'office' })).toBeDefined()
  await ui.unmount()
})

const ONE = { sessions: { s1: room('s1', 'gamma', [helper('s1', 'g1', 'Explore', 'look')]) } }

test('a tracker restarted at the same seq still refreshes the pane', async ($, on) => {
  const before = ours({ seq: 2, startedAt: 1000, state: TWO })
  const w = world(on, { state: [before, before, ours({ seq: 2, startedAt: 2000, state: ONE })] })
  await office($) // probe + first poll: the first run
  const ui = await mountPane($, 'terminal')
  expect((await ui.findAll({ type: 'Button' })).map(c => c.text)).toContain('alpha: boss')
  await w.clock.advance(1000) // a new run answers, its seq back at 2
  const after = (await ui.findAll({ type: 'Button' })).map(c => c.text)
  expect(after).toContain('gamma: boss')
  expect(after).not.toContain('alpha: boss')
  await ui.unmount()
})

test('an inline pane never draws taller than its body', async ($, on) => {
  world(on, { state: [ours({ seq: 2, state: TWO })] })
  await office($)
  for (const [cols, rows] of [[60, 5], [60, 6], [60, 8], [120, 8], [40, 40]] as const) {
    const ui = await mountPane($, 'terminal', cols, rows)
    const raster = await ui.find({ type: 'Raster', key: 'office' })
    const used = (raster ? Number(raster.props.rows) : 1) + 2 // chips take at most 2 rows
    expect(used).toBeLessThanOrEqual(rows)
    await ui.unmount()
  }
})

test('no timers run in a session that never opened the panel', async ($, on) => {
  const w = world(on, { state: [ours()] })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  for (let i = 0; i < 10; i++) await w.clock.advance(1000)
  expect(w.probes()).toBe(0)
})

test('a closed pane stops the poll', async ($, on) => {
  const w = world(on, { state: [ours({ seq: 2, state: TWO })] })
  await office($)
  await w.clock.advance(1000)
  expect(w.probes()).toBeGreaterThan(1)
  w.closePane()
  await w.clock.advance(1000) // this poll finds the pane gone and stops
  const after = w.probes()
  for (let i = 0; i < 5; i++) await w.clock.advance(1000)
  expect(w.probes()).toBe(after)
})

test('/office answers with one line when the port never replies', async ($, on) => {
  const w = world(on, { state: ['hang'] })
  const { text, clockMs, realMs } = await officeOverTime($, w.clock)

  expect(text.split('\n').length).toBe(1)
  expect(text).toMatch(/didn't answer within 3 seconds/)
  expect(w.runs.length).toBe(1)
  expect(w.opened).toEqual([])
  // first probe (0.5 s) + about 3 s of polling, each probe bounded to 0.5 s
  expect(clockMs).toBeLessThanOrEqual(4500)
  expect(realMs).toBeLessThan(5000)
})

test('/office stop answers when the tracker never replies to the shutdown', async ($, on) => {
  on('http.fetch', { url: `http://127.0.0.1:${PORT}/shutdown` }, () => new Promise<never>(() => undefined))
  const w = world(on, { state: [ours()] })
  const { text } = await officeOverTime($, w.clock, 'stop')

  expect(text).toBe('No office tracker is running.')
})

test('/office keeps an old tracker that will not stop for the update', async ($, on) => {
  const w = world(on, { state: [ours({ version: '0.0.9' })] })
  const { text, clockMs } = await officeOverTime($, w.clock)

  expect(w.posts.length).toBe(1)
  expect(w.runs.length).toBe(0)
  expect(w.opened).toEqual(['agent-office'])
  expect(text.split('\n')[0]).toBe(
    "Couldn't restart the office tracker for the update; using the running one.",
  )
  expect(text).toContain(`/?ticket=${TICKET}`)
  expect(clockMs).toBeLessThanOrEqual(4500)
})

// ---- plan limits: the mod reports the session's rate-limit windows; the pane shows the tracker's ----

const FIVE = { kind: 'five_hour', percentUsed: 34, resetsAt: '2026-12-14T21:00:00.000Z' }
const WEEK = { kind: 'seven_day', percentUsed: 61, resetsAt: '2026-12-17T09:00:00.000Z' }
const measure = (rateLimits: unknown[], changed: ('context' | 'rateLimits' | 'cost')[]) =>
  ({ context: { window: 200_000 }, rateLimits: rateLimits as never, changed })

test('session.measure sends moved rate limits to the running tracker, with the token, over its socket', async ($, on) => {
  const w = world(on, { state: [ours()], socket: true })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const r = await $.session.measure(measure([FIVE, WEEK, { kind: 'Bad Kind', percentUsed: 1 }], ['rateLimits']))
  expect(r.changed).toEqual(['rateLimits'])
  expect(w.limitPosts.length).toBe(1)
  expect(w.limitPosts[0]?.headers['X-Agent-Office-Token']).toBe(TOKEN)
  expect(w.limitPosts[0]?.via).toBe(`${DIR}/tracker.sock`)
  expect(w.limitPosts[0]?.body).toEqual({ limits: [FIVE, WEEK] })
  expect(w.runs.length).toBe(0)
})

test('session.measure sends nothing when the limits did not move, or there are none', async ($, on) => {
  const w = world(on, { state: [ours()] })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect((await $.session.measure(measure([FIVE], ['context']))).changed).toEqual(['context'])
  await $.session.measure(measure([], ['rateLimits']))
  expect(w.limitPosts.length).toBe(0)
})

test('with no tracker running, a measure starts nothing, sends nothing and does not throw', async ($, on) => {
  const w = world(on, { state: ['refused'] })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const r = await $.session.measure(measure([FIVE], ['rateLimits']))
  expect(r.changed).toEqual(['rateLimits'])
  expect(w.runs.length).toBe(0)
  expect(w.limitPosts.length).toBe(0)
})

test('a tracker that refuses the limits does not break the hook', async ($, on) => {
  const w = world(on, { state: [ours()], limits: 404 })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  const r = await $.session.measure(measure([FIVE], ['rateLimits']))
  expect(r.changed).toEqual(['rateLimits'])
  expect(w.limitPosts.length).toBe(1)
})

test('session start and /office send the session\'s current reading', async ($, on) => {
  const w = world(on, { state: [ours()], rateLimits: [FIVE, WEEK] })
  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })
  expect(w.limitPosts.length).toBe(1)
  expect(w.limitPosts[0]?.body).toEqual({ limits: [FIVE, WEEK] })
  await office($)
  expect(w.limitPosts.length).toBe(3) // office() starts the session again, then /office sends
  expect(w.limitPosts.every(p => p.headers['X-Agent-Office-Token'] === TOKEN)).toBe(true)
})

test('an engine without $.session.usage still opens the office', async ($, on) => {
  const w = world(on, { state: [ours()], rateLimits: 'deny' })
  const text = await office($)
  expect(text).toContain(`/?ticket=${TICKET}`)
  expect(w.limitPosts.length).toBe(0)
})

test('the pane shows the plan limits line under the rooms, bright with a ▲ at 90%', async ($, on) => {
  const at = Date.now()
  const calm = [{ ...FIVE, resetsAt: undefined, at }, { ...WEEK, resetsAt: undefined, at }]
  const hot = [{ ...FIVE, percentUsed: 92, resetsAt: undefined, at }]
  const w = world(on, {
    state: [
      ours({ seq: 2, state: TWO, limits: calm }),
      ours({ seq: 2, state: TWO, limits: calm }),
      ours({ seq: 2, state: TWO, limits: hot }),
    ],
  })
  await office($)
  for (const surface of ['terminal', 'desktop'] as const) {
    const ui = await mountPane($, surface)
    const line = await ui.find({ type: 'Text', text: /^limits · / })
    expect(line?.text).toBe('limits · 5-hour 34% · week 61%')
    expect(line?.props.dimColor).toBe(true)
    await ui.unmount()
  }
  await w.clock.advance(1000) // the next poll: the same seq, but the limits moved
  const ui = await mountPane($, 'terminal')
  const line = await ui.find({ type: 'Text', text: /limits · / })
  expect(line?.text).toBe('▲ limits · 5-hour 92%')
  expect(line?.props.dimColor).toBeFalsy()
  await ui.unmount()
})

test('the limits line takes a row of an inline pane', async ($, on) => {
  const at = Date.now()
  world(on, { state: [ours({ seq: 2, state: TWO, usage: { today: { cost: 1, tokens: 10 } }, limits: [{ ...FIVE, resetsAt: undefined, at }] })] })
  await office($)
  for (const [cols, rows] of [[60, 6], [60, 8], [120, 8], [40, 40]] as const) {
    const ui = await mountPane($, 'terminal', cols, rows)
    const raster = await ui.find({ type: 'Raster', key: 'office' })
    const used = (raster ? Number(raster.props.rows) : 1) + 2 + 2 // chips, today, limits
    expect(used).toBeLessThanOrEqual(rows)
    await ui.unmount()
  }
})
