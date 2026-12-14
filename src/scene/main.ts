// Scene entry: connects to the local event server and keeps the floor in sync. Browser-only.
import type { ServerMessage } from '../shared/types.js';
import { Floor } from './floor.js';
import { tickTimers } from './characters.js';
import { InfoPanel } from './panel.js';
import { setTok } from './tokTicker.js';
import { hasUsage } from './panel.js';
import { liveTokens, runningKey } from './looks.js';
import { officeTitle, waitingOnYou, workingCount } from '../shared/counts.js';
import { bossLook, humanLook, looksFor, poseClass } from './looks.js';
import { renderCharacter } from './characters.js';
import type { OfficeState } from '../shared/types.js';
import { animStats, planAnimations, ROOM_FADED_EVENT, runAnimations } from './animator.js';
import { roomTitle } from './layout.js';
import { UsageBar } from './usageBar.js';
import { LimitsBar } from './limitsBar.js';

const viewport = document.getElementById('floor') as HTMLElement;
const svg = document.getElementById('office') as unknown as SVGSVGElement;
const layer = document.getElementById('rooms') as unknown as SVGGElement;
const empty = document.getElementById('empty') as HTMLElement;
const conn = document.getElementById('conn') as HTMLElement;

const floor = new Floor(svg, layer, viewport);
const params = new URLSearchParams(location.search);
// The desktop app passes the token itself (?token=, never in a transcript). /office links carry a
// one-time ?ticket= instead, traded below for a read-only key that only this tab keeps.
let token = params.get('token') ?? '';
const KEY = 'agentOffice.key';
const shell = params.get('shell') === 'electron';
const compact = params.get('compact') === '1';
/** a room to zoom as soon as it exists (set when leaving compact mode via a chip) */
let pendingZoom = params.get('zoom');
document.documentElement.classList.toggle('shell', shell);
document.documentElement.classList.toggle('compact', compact);
// the preload (contextIsolation) exposes only these two calls, never Node
type Shell = { expandRoom(sessionId: string): void; hide(): void };
const shellApi = (window as unknown as { agentOfficeShell?: Shell }).agentOfficeShell;
if (shell) {
  (document.getElementById('dragbar') as HTMLElement).hidden = false;
  document.getElementById('hide-btn')?.addEventListener('click', () => shellApi?.hide());
}
const strip = document.getElementById('strip') as HTMLElement;
strip.hidden = !compact;
// usage across every session, at the top of the full office (not in the compact strip)
const usageEl = document.getElementById('usage') as HTMLElement;
usageEl.hidden = true;

/** Trades a ?ticket= for a key (once), drops it from the address bar, and falls back to this tab's saved key. */
async function signIn(): Promise<string> {
  if (token) return token;
  const ticket = params.get('ticket');
  if (ticket) {
    params.delete('ticket');
    const q = params.toString();
    history.replaceState(null, '', location.pathname + (q ? `?${q}` : '') + location.hash);
    try {
      const res = await fetch('/redeem', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket }), cache: 'no-store' });
      if (res.ok) {
        const key = String(((await res.json()) as { key?: unknown }).key ?? '');
        try {
          sessionStorage.setItem(KEY, key);
        } catch {
          /* not kept: this load still works */
        }
        return key;
      }
    } catch {
      /* fall through to a saved key */
    }
  }
  try {
    return sessionStorage.getItem(KEY) ?? '';
  } catch {
    return '';
  }
}


const panelEl = document.getElementById('panel') as HTMLElement;
const panel = new InfoPanel(panelEl);

// ---- room zoom: a CSS transform on the floor's svg (the animator only touches inner wrappers) ----
const PANEL_W = 300 + 24; // card width + margins
const ZOOM_MARGIN = 8;
let zoomed: string | null = null;
let savedScroll = { left: 0, top: 0 };

function applyZoom(): void {
  const rect = zoomed ? floor.layoutOf(zoomed)?.rect : undefined;
  if (!zoomed || !rect) {
    if (zoomed) zoomed = null; // the room is gone
    svg.style.transform = '';
    layer.classList.remove('zoomed');
    viewport.classList.remove('zoomed');
    for (const r of layer.querySelectorAll('.zoom-target')) r.classList.remove('zoom-target');
    return;
  }
  const vw = viewport.clientWidth;
  const vh = viewport.clientHeight;
  const availW = panel.isOpen && vw >= 520 ? vw - PANEL_W : vw;
  const s = Math.max(0.1, Math.min((availW - 2 * ZOOM_MARGIN) / rect.w, (vh - 2 * ZOOM_MARGIN) / rect.h));
  const tx = (availW - rect.w * s) / 2 - rect.x * s;
  const ty = (vh - rect.h * s) / 2 - rect.y * s;
  svg.style.transform = `translate(${tx.toFixed(2)}px, ${ty.toFixed(2)}px) scale(${s.toFixed(4)})`;
}

function setZoom(sessionId: string | null): void {
  if (sessionId === zoomed) return;
  if (sessionId && !floor.roomEl(sessionId)) return;
  if (!zoomed && sessionId) {
    savedScroll = { left: viewport.scrollLeft, top: viewport.scrollTop };
    viewport.scrollTo(0, 0);
  }
  const wasZoomed = zoomed !== null;
  zoomed = sessionId;
  for (const r of layer.querySelectorAll('.zoom-target')) r.classList.remove('zoom-target');
  if (sessionId) {
    floor.roomEl(sessionId)?.classList.add('zoom-target');
    layer.classList.add('zoomed');
    viewport.classList.add('zoomed');
    applyZoom();
  } else {
    applyZoom();
    if (wasZoomed) viewport.scrollTo(savedScroll.left, savedScroll.top);
  }
}
panel.onChange = applyZoom;

function markSelected(): void {
  const sel = panel.selection;
  for (const c of layer.querySelectorAll<SVGGElement>('g.char')) {
    c.classList.toggle('sel', !!sel && c.dataset.sessionId === sel.sessionId && c.dataset.agentId === sel.agentId);
  }
}

/** Name-tag counters, from the latest state (called after renders and once a second). */
function refreshTags(): void {
  const { sessions } = floor.state;
  const title = officeTitle(waitingOnYou(floor.state));
  if (document.title !== title) document.title = title;
  for (const c of layer.querySelectorAll<SVGGElement>('g.char')) {
    const sess = sessions[c.dataset.sessionId ?? ''];
    const isBoss = c.dataset.agentId === 'boss';
    const agent = isBoss ? undefined : sess?.agents[c.dataset.agentId ?? ''];
    const stats = isBoss ? sess?.boss.stats : agent?.stats;
    const tok = c.querySelector<SVGTextElement>('.tok');
    if (stats && tok) setTok(tok, hasUsage(stats) ? liveTokens(stats) : undefined);
    // "live": the bolt blinks while this agent is busy
    const live = isBoss ? sess?.boss.status === 'working' || sess?.boss.status === 'delegating' : agent?.status === 'working' || agent?.status === 'spawning';
    c.classList.toggle('live', !!live && sess?.status !== 'ended');
  }
}

let stripSig = '';
let compactState: OfficeState = { sessions: {} };
function renderStrip(state: OfficeState): void {
  const rooms = Floor.order(state).filter((s) => s.status !== 'ended');
  empty.hidden = rooms.length > 0;
  const info = rooms.map((s) => {
    const agents = Object.values(s.agents).filter((a) => a.status !== 'gone');
    const working = workingCount(s);
    return { s, working, need: s.boss.status === 'needs_you' ? 1 : 0, total: agents.length + 1 };
  });
  const sig = JSON.stringify(info.map((i) => [i.s.id, roomTitle(i.s), i.s.boss.status, i.working, i.need]));
  if (sig === stripSig) return;
  stripSig = sig;
  strip.replaceChildren();
  for (const { s, working, need } of info) {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'chip-room';
    b.dataset.sessionId = s.id;
    const look = bossLook(s.boss.status);
    const NS = 'http://www.w3.org/2000/svg';
    const svgEl = document.createElementNS(NS, 'svg');
    // head-and-shoulders bust: the viewBox (same aspect as the 36x46 chip svg, so nothing shows
    // outside it) clips the upright rig just above the hands and hips
    svgEl.setAttribute('viewBox', '-14.1 -62 28.2 36');
    svgEl.appendChild(
      renderCharacter({ id: 'boss', sessionId: s.id, color: looksFor('main').color, human: humanLook(s.id, 'boss'), mood: look.mood, pose: poseClass(look, true), fx: look.fx, name: roomTitle(s), tokens: '', bust: true }),
    );
    const text = document.createElement('div');
    const name = document.createElement('div');
    name.className = 'cr-name';
    name.textContent = roomTitle(s);
    const counts = document.createElement('div');
    counts.className = 'cr-counts';
    counts.append(`${working} working`);
    if (need) {
      const n = document.createElement('span');
      n.className = 'cr-need';
      n.textContent = ` \u00b7 ${need} needs you`;
      counts.append(n);
    }
    text.append(name, counts);
    b.append(svgEl, text);
    strip.appendChild(b);
  }
}
strip.addEventListener('click', (e) => {
  const id = (e.target as Element).closest<HTMLElement>('.chip-room')?.dataset.sessionId;
  if (!id) return;
  if (shellApi) shellApi.expandRoom(id);
  else {
    const q = new URLSearchParams(location.search);
    q.delete('compact');
    q.set('zoom', id);
    location.search = q.toString();
  }
});

function afterRender(): void {
  if (compact) return;
  if (pendingZoom && floor.roomEl(pendingZoom)) {
    setZoom(pendingZoom);
    pendingZoom = null;
  }
  if (zoomed && !floor.roomEl(zoomed)) setZoom(null);
  else if (zoomed) applyZoom();
  if (zoomed) floor.roomEl(zoomed)?.classList.add('zoom-target');
  refreshTags();
  panel.refresh(floor.state);
  markSelected();
}

function draw(): void {
  if (compact) return renderStrip(compactState);
  const n = floor.render();
  empty.hidden = n > 0;
  afterRender();
}

viewport.addEventListener('click', (e) => {
  const t = e.target as Element;
  const room = t.closest<SVGGElement>('g.room');
  const char = t.closest<SVGGElement>('g.char');
  if (room && char && room.dataset.sessionId) {
    panel.open({ sessionId: room.dataset.sessionId, agentId: char.dataset.agentId ?? 'boss' }, floor.state);
    markSelected();
  } else if (room && room.dataset.sessionId) {
    setZoom(zoomed === room.dataset.sessionId ? null : room.dataset.sessionId);
  } else if (panel.isOpen) {
    panel.close();
    markSelected();
  } else {
    setZoom(null);
  }
});
panelEl.addEventListener('click', (e) => {
  if ((e.target as Element).closest('[data-action="close"]')) {
    panel.close();
    markSelected();
  }
});
document.addEventListener('keydown', (e) => {
  if (e.key !== 'Escape') return;
  if (panel.isOpen) panel.close();
  else setZoom(null);
  markSelected();
});

let delay = 500;
function connect(): void {
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  // the token or key rides as a subprotocol, not in the URL
  // (a hand-edited token with characters a subprotocol can't hold falls back to the query)
  const ws = /^[A-Za-z0-9._~-]+$/.test(token)
    ? new WebSocket(`${proto}://${location.host}/ws`, ['agent-office', token])
    : new WebSocket(`${proto}://${location.host}/ws?token=${encodeURIComponent(token)}`);
  ws.onopen = () => {
    delay = 500;
    conn.hidden = true;
  };
  ws.onmessage = (e) => {
    let msg: ServerMessage;
    try {
      msg = JSON.parse(String(e.data)) as ServerMessage;
    } catch {
      return;
    }
    if (!msg || typeof msg !== 'object' || !msg.state || typeof msg.state.sessions !== 'object') return;
    // queue first (marks departing characters so this render keeps them), then render; queued
    // steps start on a microtask, after the render and before the next paint
    if (compact) {
      compactState = msg.state;
      renderStrip(msg.state);
      return;
    }
    if (msg.type === 'events' && Array.isArray(msg.events)) runAnimations(planAnimations(msg.events, msg.state), svg);
    empty.hidden = floor.render(msg.state) > 0;
    afterRender();
  };
  ws.onclose = () => {
    conn.hidden = false;
    // a tracker that restarted no longer knows this tab's key: say so instead of retrying forever
    void fetch('/state', { headers: { 'X-Agent-Office-Token': token }, cache: 'no-store' })
      .then((r) => r.status === 401)
      .catch(() => false)
      .then((expired) => {
        if (expired) {
          try {
            sessionStorage.removeItem(KEY);
          } catch {
            /* nothing kept */
          }
          conn.textContent = 'Signed out (the link is over 12 hours old, or the office tracker restarted): run /office again for a fresh link.';
          return;
        }
        setTimeout(connect, delay);
        delay = Math.min(delay * 2, 5000);
      });
  };
}

// an ended room leaves the floor once its fade-out completes
svg.addEventListener(ROOM_FADED_EVENT, (e) => {
  const sid = (e as CustomEvent<{ sessionId: string }>).detail?.sessionId;
  if (!sid) return;
  floor.hideEnded(sid);
  draw();
});

let pending = 0;
new ResizeObserver(() => {
  cancelAnimationFrame(pending);
  pending = requestAnimationFrame(draw);
}).observe(viewport);
let running = '';
setInterval(() => {
  // a tool call just crossed the "running" mark: no event arrives for that, so redraw here
  const r = runningKey(floor.state, Date.now());
  if (r !== running) {
    running = r;
    draw();
  }
  tickTimers(layer);
  refreshTags();
  panel.refresh(floor.state);
}, 1000);

draw();
void signIn().then((t) => {
  token = t;
  if (!token) {
    empty.textContent = 'This link has expired or was already used: run /office again for a fresh one.';
    return;
  }
  if (!compact) {
    usageEl.hidden = false;
    new UsageBar(usageEl, document.getElementById('usage-details') as HTMLElement, token);
    // plan limits under it: hidden until a session has reported one
    new LimitsBar(document.getElementById('limits') as HTMLElement, token);
  }
  connect();
});

// hooks for later tasks (animator, click panel) and for debugging
(window as unknown as { agentOffice: unknown }).agentOffice = { floor, panel, zoom: setZoom, anim: animStats, planAnimations, runAnimations, svg };
