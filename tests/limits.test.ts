// Plan limits: the tracker keeps the newest reading per window (src/core/limits.ts) and serves it
// on GET /limits and in /state; sessions post them on POST /limits with the full token.
import { describe, it, expect, afterEach } from 'vitest';
import { tmpdir } from 'node:os';
import { createServer } from 'node:net';
import { OfficeStore } from '../src/core/store.js';
import { startEventServer } from '../src/server/eventServer.js';
import { cleanLimits, LimitsBook, DAY_MS } from '../src/core/limits.js';
import { cleanLimits as modClean } from '../plugin/mod/office.js';

const TOKEN = 'tok-lim';
const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

function freePort(): Promise<number> {
  return new Promise((res) => {
    const s = createServer();
    s.listen(0, '127.0.0.1', () => {
      const p = (s.address() as { port: number }).port;
      s.close(() => res(p));
    });
  });
}

async function boot() {
  const port = await freePort();
  const srv = await startEventServer({ port, token: TOKEN, store: new OfficeStore(), staticDir: tmpdir() });
  closers.push(() => srv.close());
  return { base: `http://127.0.0.1:${port}` };
}

const auth = { 'X-Agent-Office-Token': TOKEN, 'Content-Type': 'application/json' };
const postLimits = (base: string, body: unknown, headers: Record<string, string> = auth) =>
  fetch(`${base}/limits`, { method: 'POST', headers, body: typeof body === 'string' ? body : JSON.stringify(body) });
const getLimits = (base: string, token = TOKEN) => fetch(`${base}/limits`, { headers: { 'X-Agent-Office-Token': token } });
const inHours = (h: number) => new Date(Date.now() + h * 3_600_000).toISOString();

async function readKey(base: string): Promise<string> {
  const t = ((await (await fetch(`${base}/ticket`, { method: 'POST', headers: { 'X-Agent-Office-Token': TOKEN } })).json()) as { ticket: string }).ticket;
  const r = await fetch(`${base}/redeem`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ ticket: t }) });
  return ((await r.json()) as { key: string }).key;
}

describe('cleanLimits', () => {
  it('keeps valid items, re-serialises resetsAt, drops the rest', () => {
    expect(
      cleanLimits([
        { kind: 'five_hour', percentUsed: 34, resetsAt: '2026-12-14T22:00:00+01:00' },
        { kind: 'seven_day', percentUsed: 61.5 },
        { kind: 'Bad Kind', percentUsed: 1 },
        { kind: 'x'.repeat(41), percentUsed: 1 },
        { kind: 'nan', percentUsed: Number.NaN },
        { kind: 'neg', percentUsed: -1 },
        { kind: 'huge', percentUsed: 1001 },
        { kind: 'str', percentUsed: '5' },
        { kind: 'badreset', percentUsed: 5, resetsAt: 'not a date' },
        { kind: 'spend_limit', percentUsed: 1000, resetsAt: 12 },
        null,
        'five_hour',
      ]),
    ).toEqual([
      { kind: 'five_hour', percentUsed: 34, resetsAt: '2026-12-14T21:00:00.000Z' },
      { kind: 'seven_day', percentUsed: 61.5 },
    ]);
  });

  it('takes at most 8 items and nothing that is not an array', () => {
    const many = Array.from({ length: 12 }, (_, i) => ({ kind: `k${i}`, percentUsed: i }));
    expect(cleanLimits(many).map((l) => l.kind)).toEqual(['k0', 'k1', 'k2', 'k3', 'k4', 'k5', 'k6', 'k7']);
    expect(cleanLimits({ kind: 'five_hour', percentUsed: 1 })).toEqual([]);
    expect(cleanLimits(undefined)).toEqual([]);
  });

  it('the mod copy (plugin/mod/office.ts) shapes the same way', () => {
    const raw = [
      { kind: 'five_hour', percentUsed: 34, resetsAt: '2026-12-14T22:00:00+01:00', extra: 'x' },
      { kind: 'seven_day_opus', percentUsed: 0 },
      { kind: 'BAD', percentUsed: 1 },
      { kind: 'over', percentUsed: 1000.5 },
      { kind: 'r', percentUsed: 2, resetsAt: 'soon' },
      ...Array.from({ length: 10 }, (_, i) => ({ kind: `k${i}`, percentUsed: i })),
    ];
    expect(modClean(raw)).toEqual(cleanLimits(raw));
  });
});

describe('LimitsBook', () => {
  it('keeps the newest per kind, orders five_hour, seven_day, then the rest alphabetically', () => {
    const b = new LimitsBook();
    const now = Date.now();
    const later = new Date(now + 3_600_000).toISOString();
    b.put([{ kind: 'spend_limit', percentUsed: 5 }, { kind: 'seven_day', percentUsed: 10, resetsAt: later }], now);
    b.put([{ kind: 'five_hour', percentUsed: 20 }, { kind: 'seven_day', percentUsed: 11, resetsAt: later }, { kind: 'seven_day_opus', percentUsed: 3 }], now + 1);
    expect(b.list(now + 2)).toEqual([
      { kind: 'five_hour', percentUsed: 20, at: now + 1 },
      { kind: 'seven_day', percentUsed: 11, resetsAt: later, at: now + 1 },
      { kind: 'seven_day_opus', percentUsed: 3, at: now + 1 },
      { kind: 'spend_limit', percentUsed: 5, at: now },
    ]);
  });

  it('leaves out windows that have reset, and old readings with no reset time', () => {
    const b = new LimitsBook();
    const now = Date.now();
    b.put([
      { kind: 'five_hour', percentUsed: 90, resetsAt: new Date(now - 1000).toISOString() },
      { kind: 'seven_day', percentUsed: 40, resetsAt: new Date(now + 1000).toISOString() },
      { kind: 'spend_limit', percentUsed: 12 },
    ], now - DAY_MS - 1);
    expect(b.list(now).map((l) => l.kind)).toEqual(['seven_day']);
  });
});

describe('POST /limits and GET /limits', () => {
  it('stores a reading with the full token and serves it in order, with the tracker clock', async () => {
    const { base } = await boot();
    const r5 = inHours(2);
    const before = Date.now();
    expect((await postLimits(base, { limits: [{ kind: 'seven_day', percentUsed: 61 }, { kind: 'five_hour', percentUsed: 34, resetsAt: r5 }] })).status).toBe(204);
    const res = await getLimits(base);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toMatch(/application\/json/);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const body = (await res.json()) as { limits: Array<{ kind: string; percentUsed: number; resetsAt?: string; at: number }>; now: number };
    expect(body.limits.map((l) => l.kind)).toEqual(['five_hour', 'seven_day']);
    expect(body.limits[0]).toMatchObject({ kind: 'five_hour', percentUsed: 34, resetsAt: r5 });
    expect(body.limits[0]!.at).toBeGreaterThanOrEqual(before);
    expect(Math.abs(body.now - Date.now())).toBeLessThan(5000);
  });

  it('a newer post replaces the older reading for that kind only', async () => {
    const { base } = await boot();
    await postLimits(base, { limits: [{ kind: 'five_hour', percentUsed: 10 }, { kind: 'seven_day', percentUsed: 50 }] });
    await postLimits(base, { limits: [{ kind: 'five_hour', percentUsed: 12 }] });
    const body = (await (await getLimits(base)).json()) as { limits: Array<{ kind: string; percentUsed: number }> };
    expect(body.limits.map((l) => [l.kind, l.percentUsed])).toEqual([['five_hour', 12], ['seven_day', 50]]);
  });

  it('posting needs the full token: none, a wrong one or a read-only key gets 401', async () => {
    const { base } = await boot();
    const key = await readKey(base);
    const ok = { limits: [{ kind: 'five_hour', percentUsed: 1 }] };
    expect((await postLimits(base, ok, { 'Content-Type': 'application/json' })).status).toBe(401);
    expect((await postLimits(base, ok, { 'X-Agent-Office-Token': 'nope' })).status).toBe(401);
    expect((await postLimits(base, ok, { 'X-Agent-Office-Token': key })).status).toBe(401);
    expect(((await (await getLimits(base)).json()) as { limits: unknown[] }).limits).toEqual([]);
  });

  it('reading takes the token or a read-only key', async () => {
    const { base } = await boot();
    const key = await readKey(base);
    expect((await fetch(`${base}/limits`)).status).toBe(401);
    expect((await getLimits(base, 'nope')).status).toBe(401);
    expect((await getLimits(base, key)).status).toBe(200);
  });

  it('answers 400 to bad bodies, 413 past 4 KB, 405 to other methods', async () => {
    const { base } = await boot();
    expect((await postLimits(base, '{not json')).status).toBe(400);
    expect((await postLimits(base, { limits: [] })).status).toBe(400);
    expect((await postLimits(base, { limits: [{ kind: 'BAD', percentUsed: 1 }] })).status).toBe(400);
    expect((await postLimits(base, [{ kind: 'five_hour', percentUsed: 1 }])).status).toBe(400);
    const big = { limits: [{ kind: 'five_hour', percentUsed: 1, pad: 'x'.repeat(5000) }] };
    expect((await postLimits(base, big)).status).toBe(413);
    expect((await fetch(`${base}/limits`, { method: 'PUT', headers: auth, body: '{}' })).status).toBe(405);
    expect(((await (await getLimits(base)).json()) as { limits: unknown[] }).limits).toEqual([]);
  });

  it('/state carries the same limits beside usage', async () => {
    const { base } = await boot();
    const st0 = (await (await fetch(`${base}/state`, { headers: { 'X-Agent-Office-Token': TOKEN } })).json()) as { limits?: unknown[] };
    expect(st0.limits).toEqual([]);
    await postLimits(base, { limits: [{ kind: 'five_hour', percentUsed: 34 }] });
    const st = (await (await fetch(`${base}/state`, { headers: { 'X-Agent-Office-Token': TOKEN } })).json()) as { limits: Array<{ kind: string }> };
    const direct = (await (await getLimits(base)).json()) as { limits: unknown[] };
    expect(st.limits).toEqual(direct.limits);
    expect(st.limits.map((l) => l.kind)).toEqual(['five_hour']);
  });
});
