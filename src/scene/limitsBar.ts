// The plan limits row under the usage bar: how much of each Claude plan window (5-hour, week, and
// any other the sessions report) is used, and when it resets, from the tracker's GET /limits.
// Pure helpers first (tested; plugin/mod/pixels.ts has copies for the panel), then the browser-only LimitsBar.

export type LimitReading = { kind: string; percentUsed: number; resetsAt?: string; at: number };
export type LimitTone = 'ok' | 'warn' | 'high' | 'over';

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

const BASE_LABELS = new Map([
  ['five_hour', '5-hour'],
  ['seven_day', 'Week'],
  ['spend_limit', 'Spend limit'],
]);
const cap = (s: string) => (s ? `${s[0]!.toUpperCase()}${s.slice(1)}` : s);

/** "five_hour" -> "5-hour", "seven_day_opus" -> "Week · Opus", "monthly_cap" -> "Monthly cap". */
export function limitLabel(kind: string): string {
  const known = BASE_LABELS.get(kind);
  if (known) return known;
  for (const base of ['five_hour', 'seven_day']) {
    if (kind.startsWith(`${base}_`) && kind.length > base.length + 1) return `${BASE_LABELS.get(base)} · ${cap(kind.slice(base.length + 1).replace(/_/g, ' '))}`;
  }
  return cap(kind.replace(/_/g, ' '));
}

export function limitTone(percent: number): LimitTone {
  if (percent >= 100) return 'over';
  if (percent >= 90) return 'high';
  if (percent >= 75) return 'warn';
  return 'ok';
}

/** "34%", rounded down so a window is never shown full before it is; "limit reached" from 100. */
export function percentText(percent: number): string {
  return limitTone(percent) === 'over' ? 'limit reached' : `${Math.floor(percent)}%`;
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];

/** "resets in 2h 14m" under a day away, "resets Thu 9:00 AM" (local time) further; '' without a time. */
export function resetText(resetsAt: string | undefined, now: number): string {
  const t = resetsAt === undefined ? Number.NaN : Date.parse(resetsAt);
  if (!Number.isFinite(t)) return '';
  const ms = t - now;
  if (ms < MIN) return 'resets in under a minute';
  if (ms < DAY) {
    const mins = Math.floor(ms / MIN);
    const h = Math.floor(mins / 60);
    const m = mins % 60;
    return `resets in ${h ? `${h}h${m ? ` ${m}m` : ''}` : `${m}m`}`;
  }
  const d = new Date(t);
  const h12 = d.getHours() % 12 || 12;
  return `resets ${DAYS[d.getDay()]} ${h12}:${String(d.getMinutes()).padStart(2, '0')} ${d.getHours() < 12 ? 'AM' : 'PM'}`;
}

/** "updated just now", "updated 5 min ago", "updated 3 h ago". */
export function ageText(at: number, now: number): string {
  const ms = now - at;
  if (ms < MIN) return 'updated just now';
  if (ms < HOUR) return `updated ${Math.floor(ms / MIN)} min ago`;
  return `updated ${Math.floor(ms / HOUR)} h ago`;
}

/** The readings in a GET /limits body, skipping anything malformed. */
export function readingsOf(body: unknown): LimitReading[] {
  const list = typeof body === 'object' && body !== null ? (body as { limits?: unknown }).limits : undefined;
  if (!Array.isArray(list)) return [];
  const out: LimitReading[] = [];
  for (const v of list) {
    if (typeof v !== 'object' || v === null) continue;
    const { kind, percentUsed, resetsAt, at } = v as Record<string, unknown>;
    if (typeof kind !== 'string' || typeof percentUsed !== 'number' || !Number.isFinite(percentUsed) || typeof at !== 'number') continue;
    out.push(typeof resetsAt === 'string' ? { kind, percentUsed, resetsAt, at } : { kind, percentUsed, at });
  }
  return out;
}

// ---- browser-only ----

const POLL_MS = 30_000;
/** a reading older than this shows its "updated" text in amber */
const STALE_MS = 15 * MIN;
const STALE_NOTE = 'No session has replied recently, so this may be out of date';
const NARROW = '(max-width: 699px)';

export class LimitsBar {
  private readings: LimitReading[] = [];
  /** tracker clock minus ours, so "updated" compares times on one clock */
  private skew = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private readonly groups: HTMLElement;
  private readonly age: HTMLElement;
  private readonly narrow: MediaQueryList;

  constructor(
    private readonly el: HTMLElement,
    private readonly token: string,
  ) {
    this.groups = el.querySelector<HTMLElement>('.l-groups')!;
    this.age = el.querySelector<HTMLElement>('.l-age')!;
    this.narrow = window.matchMedia(NARROW);
    this.narrow.addEventListener('change', () => this.paint());
    // the floor and the overlays sit below this row: follow its real height as it wraps
    if (typeof ResizeObserver !== 'undefined') new ResizeObserver(() => this.measure()).observe(el);
    window.addEventListener('resize', () => this.measure());
    // the relative texts move on without a request
    setInterval(() => this.paint(), POLL_MS);
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) void this.load();
    });
    void this.load();
  }

  private measure(): void {
    document.documentElement.style.setProperty('--limits-h', `${this.el.hidden ? 0 : this.el.offsetHeight}px`);
  }

  async load(): Promise<void> {
    clearTimeout(this.timer);
    let next = POLL_MS;
    try {
      const res = await fetch('/limits', { headers: { 'X-Agent-Office-Token': this.token }, cache: 'no-store' });
      if (res.ok) {
        const body = (await res.json()) as { now?: unknown };
        if (typeof body.now === 'number') this.skew = body.now - Date.now();
        this.readings = readingsOf(body);
      } else {
        // an older tracker without /limits (404), or a key it no longer knows: nothing to show
        this.readings = [];
      }
    } catch {
      next = 5000; // keep what is shown, try again soon
    }
    this.paint();
    this.timer = setTimeout(() => void this.load(), next);
  }

  private paint(): void {
    const now = Date.now() + this.skew;
    const shown = this.readings.filter((l) => l.resetsAt === undefined || Date.parse(l.resetsAt) > now);
    this.el.hidden = shown.length === 0;
    if (shown.length > 0) {
      this.groups.replaceChildren(...shown.map((l) => this.group(l, now)));
      const newest = Math.max(...shown.map((l) => l.at));
      const text = ageText(newest, now);
      const stale = now - newest > STALE_MS;
      this.age.textContent = text;
      this.age.classList.toggle('stale', stale);
      if (stale) this.age.title = STALE_NOTE;
      else this.age.removeAttribute('title');
      // narrow windows: "updated" moves into the row's tooltip
      if (this.narrow.matches) this.el.title = stale ? `${text}. ${STALE_NOTE}` : text;
      else this.el.removeAttribute('title');
    }
    this.measure();
  }

  /** One window: label, meter, percent as text, reset text. Text goes in through textContent only. */
  private group(l: LimitReading, now: number): HTMLElement {
    const doc = this.el.ownerDocument;
    const make = (tag: string, cls: string, text?: string) => {
      const n = doc.createElement(tag);
      n.className = cls;
      if (text !== undefined) n.textContent = text;
      return n;
    };
    const tone = limitTone(l.percentUsed);
    const label = limitLabel(l.kind);
    const pct = Math.max(0, Math.min(100, l.percentUsed));
    const g = make('div', 'l-group');
    g.dataset.tone = tone;
    const name = make('span', 'l-label');
    if (tone === 'over') {
      const bang = make('span', 'l-bang', '!');
      bang.setAttribute('aria-hidden', 'true');
      name.append(bang);
    }
    name.append(label);
    const meter = make('div', 'l-meter');
    meter.setAttribute('role', 'meter');
    meter.setAttribute('aria-valuemin', '0');
    meter.setAttribute('aria-valuemax', '100');
    meter.setAttribute('aria-valuenow', String(Math.round(pct)));
    meter.setAttribute('aria-label', `${label} limit, ${Math.floor(l.percentUsed)}% used`);
    const fill = make('div', 'l-fill');
    fill.style.width = `${pct}%`;
    meter.append(fill);
    g.append(name, meter, make('span', 'l-pct', percentText(l.percentUsed)));
    const reset = resetText(l.resetsAt, now);
    if (reset) g.append(make('span', 'l-reset', `· ${reset}`));
    return g;
  }
}
