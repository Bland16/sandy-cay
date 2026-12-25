// Protected time (design/REVIVAL-2026-12.md §3): Re-optimize moves nothing in
// it, moves nothing into it, and never parks a task there for want of room.
import { describe, it, expect, beforeEach } from 'vitest';
import {
  Schedule, Zone, resetIds, placeTask, protectTime, clearProtected, spanFromForm, protectedSpans, freeCapacityBefore, intervalsOf,
} from '../src/core/index.js';

const at = (d, h = 9, mi = 0) => new Date(2027, 0, 4 + d, h, mi); // d=0 is Mon 4 Jan 2027
const NOW = at(0, 0);
let s;
beforeEach(() => { resetIds(); s = new Schedule({}); });

const flex = (title, start, min = 60, extra = {}) => s.addFlexible({ title, tags: [], startTime: start, endTime: new Date(+start + min * 60000), ...extra });
const wall = (start, end) => s.addFixed({ title: 'Wall', tags: [], startTime: start, endTime: end });
const run = (opts = {}) => s.autoSchedule({ now: NOW, weekStart: NOW, ...opts });
const times = () => s.tasks.map((t) => [t.title, +t.startTime, +t.endTime]);
const touches = (t, a, b) => t.startTime < b && t.endTime > a;

describe('Re-optimize and protected time', () => {
  it('holds Mon–Wed to the minute and moves nothing in', () => {
    for (let d = 0; d < 7; d += 1) for (let i = 0; i < 3; i += 1) flex(`T${d}${i}`, at(d, 9 + 3 * i, 7));
    const { start, end } = spanFromForm({ fromDay: '2027-01-04', toDay: '2027-01-06' });
    protectTime(s, start, end);
    const inside = s.tasks.filter((t) => touches(t, start, end));
    const before = inside.map((t) => +t.startTime);
    const r = run();
    expect(inside.map((t) => +t.startTime)).toEqual(before);
    expect(s.tasks.filter((t) => touches(t, start, end))).toHaveLength(9);
    expect(r.protectedCount).toBe(9);
    expect(r.placed).toHaveLength(12);
  });

  it('protects part of a day, with no break needed beside it', () => {
    wall(at(0, 8), at(0, 9)); wall(at(0, 13), at(0, 23));
    protectTime(s, at(0, 9), at(0, 12));
    const t = flex('Fits exactly', at(1, 9), 60, { deadline: at(0, 13) });
    const r = run();
    expect(+t.startTime).toBe(+at(0, 12));
    expect(r.placed).toEqual([t]);
  });

  it('a 01:00 task belongs to the protected evening before', () => {
    const { start, end } = spanFromForm({ fromDay: '2027-01-04', toDay: '2027-01-04' });
    protectTime(s, start, end);
    const late = flex('Late', at(1, 1));
    const next = flex('Dawn', at(1, 5));
    expect(run().protectedCount).toBe(1);
    expect(+late.startTime).toBe(+at(1, 1));
    expect(+next.startTime).not.toBe(+at(1, 5));
  });

  it('holds a task in another week that its deadline pulls into this one', () => {
    const t = flex('Early', at(-4, 9), 60, { deadline: at(2, 12) });
    protectTime(s, at(-4, 8), at(-4, 12));
    expect(run().protectedCount).toBe(1);
    expect(+t.startTime).toBe(+at(-4, 9));
  });

  it('with no room left, tasks stay put, flagged and counted once', () => {
    const a = flex('A', at(1, 9)); const b = flex('B', at(1, 9)); // already overlapping
    wall(at(1, 5), at(7, 0));
    protectTime(s, at(0, 5), at(1, 5));
    const before = times();
    const r = run();
    expect(times()).toEqual(before);
    expect(r.placed).toEqual([]);
    expect(r.warnings).toHaveLength(2);
    expect(a.schedulingWarning && b.schedulingWarning).toBe(true);
    expect(r.protectedCount).toBe(0);
  });

  it('is not relaxed for a zoned task', () => {
    s.zones.push(new Zone({ label: 'Study', tags: ['study'], exclusive: true, windows: [{ day: 'tue', start: '10:00', end: '12:00' }] }));
    protectTime(s, at(1, 5), at(2, 5));
    const t = flex('Read', at(3, 9), 60, { tags: ['study'] });
    run();
    expect(touches(t, at(1, 5), at(2, 5))).toBe(false);
  });

  it('spans elsewhere, or none, change nothing', () => {
    const build = () => {
      resetIds(); s = new Schedule({});
      for (let i = 0; i < 12; i += 1) flex(`T${i}`, at(i % 5, 9 + (i % 4)), 30 + 15 * (i % 4), i % 3 ? {} : { deadline: at(1 + (i % 5), 12) });
      wall(at(2, 8), at(2, 22));
    };
    build(); run(); const plain = times();
    build(); protectTime(s, at(30), at(31)); run();
    expect(times()).toEqual(plain);
  });

  it('counts protected time as unavailable once, even with a task inside it', () => {
    const inside = flex('Inside', at(0, 10));
    const free = (avoid) => freeCapacityBefore(s, at(0, 14), intervalsOf([inside]), at(0, 9), avoid);
    expect(free([])).toBe(240);
    expect(free([{ start: at(0, 10), end: at(0, 12) }])).toBe(180);
  });

  it('binds nothing but Re-optimize', () => {
    protectTime(s, at(0, 5), at(7, 5));
    const t = flex('Placed by hand', at(8, 9));
    expect(placeTask(s, t, { from: at(0, 8), to: at(6) }).placed).toBe(true);
    expect(touches(t, at(0, 5), at(7, 5))).toBe(true);
  });
});

describe('spans', () => {
  it('blank hours mean grid days; clock hours mean the named date; backwards is refused', () => {
    expect(spanFromForm({ fromDay: '2027-01-04', toDay: '2027-01-05' })).toEqual({ start: at(0, 5), end: at(2, 5) });
    expect(spanFromForm({ fromDay: '2027-01-04', toDay: '2027-01-05', fromTime: '14:00', toTime: '02:00' })).toEqual({ start: at(0, 14), end: at(1, 2) });
    expect(spanFromForm({ fromDay: '2027-01-05', toDay: '2027-01-04' })).toBeNull();
    expect(spanFromForm({ fromDay: '2027-01-04', toDay: '2027-01-04', fromTime: '14:00', toTime: '14:00' })).toBeNull();
    expect(spanFromForm({ fromDay: '', toDay: '2027-01-04' })).toBeNull();
  });

  it('merge, survive a save, and leave no key behind when cleared', () => {
    const untouched = JSON.stringify(s.toJSON().config);
    protectTime(s, at(2, 5), at(3, 5)); protectTime(s, at(0, 5), at(1, 5)); protectTime(s, at(2, 20), at(4, 5));
    const back = Schedule.fromJSON(JSON.parse(JSON.stringify(s.toJSON())));
    expect(protectedSpans(back.config)).toEqual([{ start: at(0, 5), end: at(1, 5) }, { start: at(2, 5), end: at(4, 5) }]);
    clearProtected(back, at(0, 5)); clearProtected(back, at(2, 5));
    expect(JSON.stringify(back.toJSON().config)).toBe(untouched);
  });
});
