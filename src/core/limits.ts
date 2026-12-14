// Claude plan limits (the 5-hour and weekly windows), as the sessions report them on POST /limits.
// Memory only: a tracker restart forgets them until a session reports again. Only the window's
// kind, percent used, reset time and when the tracker heard it are kept, nothing about the account.
// plugin/mod/office.ts has a copy of cleanLimits (the plugin ships on its own); tests/limits.test.ts
// checks the two agree.

export type Limit = { kind: string; percentUsed: number; resetsAt?: string };
export type StoredLimit = Limit & { at: number };

export const MAX_LIMITS = 8;
export const KIND_RE = /^[a-z0-9_]{1,40}$/;
/** windows kept at most, across every post */
const MAX_KINDS = 32;
export const DAY_MS = 24 * 60 * 60 * 1000;

/** The valid readings in `raw` (an array), at most MAX_LIMITS, each re-shaped; anything else is dropped. */
export function cleanLimits(raw: unknown): Limit[] {
  if (!Array.isArray(raw)) return [];
  const out: Limit[] = [];
  for (const item of raw) {
    if (out.length >= MAX_LIMITS) break;
    if (typeof item !== 'object' || item === null) continue;
    const { kind, percentUsed, resetsAt } = item as Record<string, unknown>;
    if (typeof kind !== 'string' || !KIND_RE.test(kind)) continue;
    if (typeof percentUsed !== 'number' || !Number.isFinite(percentUsed) || percentUsed < 0 || percentUsed > 1000) continue;
    const l: Limit = { kind, percentUsed };
    if (resetsAt !== undefined) {
      const t = typeof resetsAt === 'string' ? Date.parse(resetsAt) : Number.NaN;
      if (!Number.isFinite(t)) continue;
      l.resetsAt = new Date(t).toISOString();
    }
    out.push(l);
  }
  return out;
}

const ORDER = ['five_hour', 'seven_day'];
const rank = (k: string) => {
  const i = ORDER.indexOf(k);
  return i === -1 ? ORDER.length : i;
};

/** The newest reading per window. */
export class LimitsBook {
  private readonly byKind = new Map<string, StoredLimit>();

  put(limits: Limit[], at: number): void {
    for (const l of limits) {
      this.byKind.delete(l.kind);
      this.byKind.set(l.kind, { ...l, at });
    }
    // a bound on kinds nobody reports any more: the least recently reported go first
    while (this.byKind.size > MAX_KINDS) this.byKind.delete(this.byKind.keys().next().value!);
  }

  /** Current readings: five_hour, seven_day, then the rest by name. Reset windows and day-old undated readings are left out. */
  list(now: number): StoredLimit[] {
    return [...this.byKind.values()]
      .filter((l) => (l.resetsAt !== undefined ? Date.parse(l.resetsAt) > now : now - l.at <= DAY_MS))
      .sort((a, b) => rank(a.kind) - rank(b.kind) || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0));
  }
}
