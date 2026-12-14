// The plan limits row in the browser office (src/scene/limitsBar.ts) and the panel line in Claude
// Code (plugin/mod/pixels.ts): their pure helpers.
import { describe, it, expect } from 'vitest';
import { ageText, limitLabel, limitTone, percentText, resetText } from '../src/scene/limitsBar.js';
import { limitsLine, parseSnapshot } from '../plugin/mod/pixels.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
// Monday 2026-12-14, 10:00 local time
const NOW = new Date(2026, 11, 14, 10, 0, 0).getTime();
const iso = (ms: number) => new Date(ms).toISOString();

describe('limitLabel', () => {
  it('names the known windows and keeps unknown kinds readable', () => {
    expect(limitLabel('five_hour')).toBe('5-hour');
    expect(limitLabel('seven_day')).toBe('Week');
    expect(limitLabel('spend_limit')).toBe('Spend limit');
    expect(limitLabel('seven_day_opus')).toBe('Week · Opus');
    expect(limitLabel('five_hour_sonnet')).toBe('5-hour · Sonnet');
    expect(limitLabel('monthly_cap')).toBe('Monthly cap');
    expect(limitLabel('x')).toBe('X');
  });
});

describe('limitTone and percentText', () => {
  it('ok below 75, warn from 75, high from 90, over from 100', () => {
    expect(limitTone(0)).toBe('ok');
    expect(limitTone(74.9)).toBe('ok');
    expect(limitTone(75)).toBe('warn');
    expect(limitTone(89.9)).toBe('warn');
    expect(limitTone(90)).toBe('high');
    expect(limitTone(99.9)).toBe('high');
    expect(limitTone(100)).toBe('over');
    expect(limitTone(250)).toBe('over');
  });
  it('the percent as text, never above 100: "limit reached" instead', () => {
    expect(percentText(34)).toBe('34%');
    expect(percentText(23.5)).toBe('23%');
    expect(percentText(99.9)).toBe('99%');
    expect(percentText(100)).toBe('limit reached');
    expect(percentText(130)).toBe('limit reached');
  });
});

describe('resetText', () => {
  it('hours and minutes under a day away', () => {
    expect(resetText(iso(NOW + 2 * HOUR + 14 * MIN + 30_000), NOW)).toBe('resets in 2h 14m');
    expect(resetText(iso(NOW + 9 * MIN + 5_000), NOW)).toBe('resets in 9m');
    expect(resetText(iso(NOW + 3 * HOUR), NOW)).toBe('resets in 3h');
    expect(resetText(iso(NOW + 30_000), NOW)).toBe('resets in under a minute');
    expect(resetText(iso(NOW - 1000), NOW)).toBe('resets in under a minute');
  });
  it('day and local time further away', () => {
    expect(resetText(iso(new Date(2026, 11, 17, 9, 0).getTime()), NOW)).toBe('resets Thu 9:00 AM');
    expect(resetText(iso(new Date(2026, 11, 19, 21, 5).getTime()), NOW)).toBe('resets Sat 9:05 PM');
    expect(resetText(iso(new Date(2026, 11, 16, 0, 30).getTime()), NOW)).toBe('resets Wed 12:30 AM');
  });
  it('nothing without a reset time', () => {
    expect(resetText(undefined, NOW)).toBe('');
    expect(resetText('nonsense', NOW)).toBe('');
  });
});

describe('ageText', () => {
  it('just now, minutes, hours', () => {
    expect(ageText(NOW - 20_000, NOW)).toBe('updated just now');
    expect(ageText(NOW + 5_000, NOW)).toBe('updated just now');
    expect(ageText(NOW - 5 * MIN, NOW)).toBe('updated 5 min ago');
    expect(ageText(NOW - 59 * MIN, NOW)).toBe('updated 59 min ago');
    expect(ageText(NOW - 3 * HOUR - 10 * MIN, NOW)).toBe('updated 3 h ago');
  });
});

describe('limitsLine (the panel in Claude Code)', () => {
  const five = { kind: 'five_hour', percentUsed: 34, resetsAt: iso(NOW + 2 * HOUR + 14 * MIN + 30_000), at: NOW };
  const week = { kind: 'seven_day', percentUsed: 61, resetsAt: iso(new Date(2026, 11, 17, 9, 0).getTime()), at: NOW };

  it('one line, every window, or nothing', () => {
    expect(limitsLine([five, week], NOW)).toBe('limits · 5-hour 34% (resets in 2h 14m) · week 61% (resets Thu 9:00 AM)');
    expect(limitsLine([], NOW)).toBe('');
    expect(limitsLine(undefined, NOW)).toBe('');
  });

  it('unknown kinds are shown, a missing reset time is left out', () => {
    expect(limitsLine([{ kind: 'seven_day_opus', percentUsed: 12, at: NOW }], NOW)).toBe('limits · week · Opus 12%');
  });

  it('flags a window at 90% or more, and says "limit reached" at 100', () => {
    expect(limitsLine([{ ...five, percentUsed: 90 }, week], NOW)).toBe('▲ limits · 5-hour 90% (resets in 2h 14m) · week 61% (resets Thu 9:00 AM)');
    expect(limitsLine([{ ...five, percentUsed: 100 }], NOW)).toBe('▲ limits · 5-hour limit reached (resets in 2h 14m)');
  });

  it('matches the browser helpers', () => {
    // the panel copies the labels and reset texts (the plugin ships on its own)
    for (const kind of ['five_hour', 'seven_day', 'spend_limit', 'seven_day_opus', 'odd_kind']) {
      const line = limitsLine([{ kind, percentUsed: 50, at: NOW }], NOW);
      const label = limitLabel(kind);
      expect(line).toBe(`limits · ${label[0]!.toLowerCase()}${label.slice(1)} 50%`);
    }
    for (const at of [NOW + 30_000, NOW + 9 * MIN, NOW + 5 * HOUR + MIN, new Date(2026, 11, 20, 23, 59).getTime()]) {
      expect(limitsLine([{ kind: 'five_hour', percentUsed: 1, resetsAt: iso(at), at: NOW }], NOW)).toBe(`limits · 5-hour 1% (${resetText(iso(at), NOW)})`);
    }
  });

  it('parseSnapshot keeps the limits /state sends, shaped and bounded', () => {
    const body = {
      version: '0.1.12', startedAt: 1, seq: 3, state: { sessions: {} },
      limits: [five, { kind: 'BAD', percentUsed: 1, at: 1 }, { kind: 'seven_day', percentUsed: 'x', at: 1 }, { kind: 'spend_limit', percentUsed: 3, at: 7, extra: 1 }],
    };
    expect(parseSnapshot(body)?.limits).toEqual([five, { kind: 'spend_limit', percentUsed: 3, at: 7 }]);
    expect(parseSnapshot({ version: '0.1.11', seq: 1, state: { sessions: {} } })?.limits).toBeUndefined();
  });
});
