// Tidying a stretch the user was away for (design/REVIVAL-2026-12.md §2).
import { describe, it, expect, beforeEach } from 'vitest';
import {
  Schedule, resetIds, suggestStretch, planTidy, applyTidy, expandRecurrence, weekStart, addDays,
  dateKey, learnedCapacity,
} from '../src/core/index.js';
import { encodeTaskParts } from '../src/core/googleEncode.js';

const at = (y, m, d, h = 9, mi = 0) => new Date(y, m - 1, d, h, mi, 0, 0);
const NOW = at(2026, 12, 24, 17);
const FIRST = '2026-10-13';
const LAST = '2026-12-23';

beforeEach(() => resetIds());

const once = (s, title, start, extra = {}, min = 60) => {
  const t = s.addFixed({ title, tags: ['x'], startTime: start, endTime: new Date(start.getTime() + min * 60000) });
  Object.assign(t, extra);
  return t;
};
const DONE = { completion: 'done' };
const RATED = { completion: 'done', satisfaction: { overall: 4 } };

const weekly = (windows, from = at(2026, 8, 31, 0), until = null, extra = {}) => ({
  windows, interval: 1, effectiveFrom: from, effectiveUntil: until, ...extra,
});
const repeat = (s, title, periods, start = at(2026, 8, 31, 9)) => s.addFixed({
  title, tags: ['class'], startTime: start, endTime: new Date(start.getTime() + 3600000),
  recurrence: { periods, anchorDate: at(2026, 8, 31, 0), exceptions: [] },
});
const session = (t, key, from = at(2026, 8, 31, 0), weeks = 20) => {
  for (let i = 0; i < weeks; i += 1) {
    const hit = expandRecurrence(t, addDays(weekStart(from), 7 * i)).find((o) => o.occurrenceDate === key);
    if (hit) return hit;
  }
  return null;
};
const keys = (t, weeks = 26) => {
  const out = [];
  for (let i = 0; i < weeks; i += 1) {
    out.push(...expandRecurrence(t, addDays(at(2026, 8, 31, 0), 7 * i)).map((o) => o.occurrenceDate));
  }
  return out;
};

/** Busy weeks, then planned things nobody marked. */
function away() {
  const s = new Schedule({});
  for (let w = 0; w < 7; w += 1) {
    for (let d = 0; d < 3; d += 1) once(s, `Early ${w}-${d}`, addDays(at(2026, 8, 24), 7 * w + d), RATED);
  }
  s.tasks.splice(-3, 3);
  for (let h = 9; h < 12; h += 1) once(s, `Last day ${h}`, at(2026, 10, 12, h), RATED);
  once(s, 'Midnight thing', at(2026, 10, 13, 0)); // drawn in the 12 Oct column
  const planned = ['2026-10-19', '2026-10-23', '2026-11-02', '2026-11-11', '2026-11-12', '2026-11-20', '2026-11-30', '2026-12-07']
    .map((k, i) => { const [y, m, d] = k.split('-').map(Number); return once(s, `Planned ${i}`, at(y, m, d, 14)); });
  const messages = once(s, 'Sent something', at(2026, 11, 30, 10), RATED);
  const future = once(s, 'Next term', at(2027, 1, 19, 18));
  return { s, planned, messages, future };
}

describe('suggestStretch', () => {
  it('runs from the day after the last active task to yesterday', () => {
    expect(suggestStretch(away().s, NOW)).toEqual({ firstDay: FIRST, lastDay: LAST });
  });

  it('still offers the old gap after an active week back, ending where the gap ended', () => {
    const { s } = away();
    for (let h = 9; h < 12; h += 1) once(s, `Back ${h}`, at(2027, 1, 5, h), DONE);
    expect(suggestStretch(s, at(2027, 1, 13))).toEqual({ firstDay: FIRST, lastDay: '2027-01-03' });
  });

  it('says nothing when there is no gap, or nobody was ever active', () => {
    expect(suggestStretch(new Schedule({}), NOW)).toBeNull();
    expect(suggestStretch(away().s, at(2026, 10, 21))).toBeNull();
  });

  it('does not count planned events, projects or commitment sessions as activity', () => {
    const { s } = away();
    for (let i = 0; i < 4; i += 1) once(s, `Chunk ${i}`, at(2026, 11, 3 + i), { ...DONE, parentId: 'p' });
    expect(suggestStretch(s, NOW).firstDay).toBe(FIRST);
  });
});

describe('one-off tasks', () => {
  it('removes exactly the unmarked ones, and changes nothing until applied', () => {
    const { s, planned, messages, future } = away();
    const before = JSON.stringify(s.toJSON());
    const plan = planTidy(s, FIRST, LAST);
    expect(JSON.stringify(s.toJSON())).toBe(before);
    expect(plan.remove.sort()).toEqual(planned.map((t) => t.id).sort());
    expect(plan.keep).toContain(messages.id);

    expect(applyTidy(s, plan)).toEqual({ removed: 8, ended: 0, skipped: 0 });
    const left = s.tasks.map((t) => t.title);
    expect(left).toContain('Midnight thing');
    expect(left).toContain(messages.title);
    expect(left).toContain(future.title);
    expect(left.some((t) => t.startsWith('Planned'))).toBe(false);
  });

  it('never offers rated-but-unmarked, or project sessions', () => {
    const s = new Schedule({});
    once(s, 'Rated', at(2026, 11, 3), { satisfaction: { overall: 3 } });
    once(s, 'Chunk', at(2026, 11, 4), { parentId: 'p' });
    expect(planTidy(s, FIRST, LAST).remove).toEqual([]);
  });

  it('leaves alone what was unticked, finished by a sync, or already gone', () => {
    const { s, planned } = away();
    const plan = planTidy(s, FIRST, LAST);
    // A sync replaces the instance outright; the plan must not hold the old one.
    s.upsertTaskFromJSON({ ...planned[0].toJSON(), completion: 'done' });
    s.removeTask(planned[1].id);
    const removeIds = plan.remove.filter((id) => id !== planned[2].id);
    expect(applyTidy(s, plan, { removeIds })).toEqual({ removed: 5, ended: 0, skipped: 2 });
    expect(s.tasks.some((t) => t.id === planned[0].id)).toBe(true);
    expect(s.tasks.some((t) => t.id === planned[2].id)).toBe(true);
  });
});

describe('training', () => {
  it('skips ratings from the stretch but keeps them stored', () => {
    const { s } = away();
    const all = s.retrain();
    applyTidy(s, planTidy(s, FIRST, LAST));
    expect(s.learning.sampleCount).toBe(all - 1);
    expect(s.ratedSamples()).toHaveLength(all);
  });

  it('survives a save, and a second run neither removes more nor records twice', () => {
    const { s } = away();
    applyTidy(s, planTidy(s, FIRST, LAST));
    const back = Schedule.fromJSON(JSON.parse(JSON.stringify(s.toJSON())));
    expect(back.config.history.inactiveSpans).toEqual([{ first: FIRST, last: LAST }]);
    expect(applyTidy(back, planTidy(back, FIRST, LAST))).toEqual({ removed: 0, ended: 0, skipped: 0 });
    expect(back.config.history.inactiveSpans).toHaveLength(1);
  });

  it('joins touching stretches and keeps separate ones apart', () => {
    const s = new Schedule({});
    for (const [a, b] of [['2026-10-13', '2026-10-20'], ['2026-10-21', '2026-10-30'], ['2026-12-01', '2026-12-05']]) applyTidy(s, planTidy(s, a, b));
    expect(s.config.history.inactiveSpans).toEqual([{ first: '2026-10-13', last: '2026-10-30' }, { first: '2026-12-01', last: '2026-12-05' }]);
  });

  it('the energy ceiling skips them too', () => {
    const s = new Schedule({});
    for (let w = 0; w < 4; w += 1) once(s, `R${w}`, addDays(at(2026, 11, 3), 7 * w), { completion: 'done', satisfaction: { overall: 4, energy: 1 } });
    expect(learnedCapacity(s, NOW)).not.toBeNull();
    applyTidy(s, planTidy(s, FIRST, LAST));
    expect(learnedCapacity(s, NOW)).toBeNull();
  });

  it('an untouched schedule gains no new key', () => {
    expect('history' in new Schedule({}).toJSON().config).toBe(false);
  });
});

describe('ending repeats', () => {
  const mon = [{ day: 'mon', start: '09:00', end: '10:00' }];
  const tidy = (s) => applyTidy(s, planTidy(s, FIRST, LAST));

  it('stops at the first day and keeps everything before it', () => {
    const s = new Schedule({});
    const t = repeat(s, 'Class', [weekly(mon)]);
    expect(tidy(s).ended).toBe(1);
    expect(keys(t).at(-1)).toBe('2026-10-12');
    expect(keys(t)).toHaveLength(7);
  });

  it('several periods: past ones stay, the last is cut, next term survives', () => {
    const s = new Schedule({});
    const t = repeat(s, 'Gym', [
      weekly(mon, at(2026, 8, 31, 0), at(2026, 9, 7, 0)),
      weekly([{ day: 'tue', start: '07:00', end: '08:00' }], at(2026, 9, 7, 0)),
      weekly([{ day: 'wed', start: '07:00', end: '08:00' }], at(2027, 1, 18, 0)),
    ]);
    tidy(s);
    const k = keys(t);
    expect(k).toContain('2026-08-31');
    expect(k).toContain('2026-10-06');
    expect(k).not.toContain('2026-10-13');
    expect(k).toContain('2027-01-20');
  });

  // Each of these is a finished session that must survive WITH its mark, on its
  // own key, counted once.
  const lived = {
    plain: () => ['2026-11-02', null],
    'finished early': () => ['2026-11-02', { date: '2026-11-02', action: 'move', start: '09:00', end: '09:30' }],
    moved: () => ['2026-11-02', { date: '2026-11-02', action: 'move', toDate: '2026-11-04', start: '12:00', end: '13:00' }],
    extra: () => ['2026-11-03#add', { date: '2026-11-03', action: 'add', start: '15:00', end: '16:00' }],
  };
  for (const [name, make] of Object.entries(lived)) {
    it(`keeps a finished session: ${name}`, () => {
      const s = new Schedule({});
      const t = repeat(s, 'Class', [weekly(mon)]);
      const [key, ex] = make();
      if (ex) t.recurrence.exceptions.push(ex);
      s.rateOccurrence(session(t, key), RATED);
      const was = session(t, key);
      const samples = s.ratedSamples().length;
      const plan = planTidy(s, FIRST, LAST);
      expect(plan.keep).toEqual([was.id]);
      applyTidy(s, plan);
      const now = session(t, key);
      expect(now).toMatchObject({ id: was.id, completion: 'done', startTime: was.startTime, endTime: was.endTime });
      expect(now.satisfaction.overall).toBe(4);
      expect(s.ratedSamples()).toHaveLength(samples);
      expect(keys(t).filter((k) => k > '2026-10-12#')).toEqual([key]);
    });
  }

  it('keeps a finished monthly session, and the evening half of a twice-a-day one', () => {
    const s = new Schedule({});
    const m = repeat(s, 'Rent', [weekly([{ monthDay: 15, start: '09:00', end: '10:00' }], at(2026, 8, 31, 0), null, { freq: 'monthly' })]);
    const p = repeat(s, 'Pills', [weekly([{ day: 'mon', start: '08:00', end: '08:15' }, { day: 'mon', start: '20:00', end: '20:15' }])]);
    s.rateOccurrence(session(m, '2026-11-15'), RATED);
    s.rateOccurrence(session(p, '2026-11-09#2'), RATED);
    tidy(s);
    expect(session(m, '2026-11-15').completion).toBe('done');
    expect(session(p, '2026-11-09#2')).toMatchObject({ completion: 'done', startTime: at(2026, 11, 9, 20) });
    expect(session(p, '2026-11-09')).toBeNull();
  });

  it('an unfinished session moved into the stretch goes, and does not return to its old day', () => {
    const s = new Schedule({});
    const t = repeat(s, 'Class', [weekly(mon)]);
    t.recurrence.exceptions.push({ date: '2026-10-05', action: 'move', toDate: '2026-10-14', start: '09:00', end: '10:00' });
    tidy(s);
    expect(session(t, '2026-10-05')).toBeNull();
  });

  it('a session moved OUT of the stretch, to before it, stays', () => {
    const s = new Schedule({});
    const t = repeat(s, 'Class', [weekly(mon)]);
    t.recurrence.exceptions.push({ date: '2026-10-19', action: 'move', toDate: '2026-10-10', start: '09:00', end: '10:00' });
    tidy(s);
    expect(dateKey(session(t, '2026-10-19').startTime)).toBe('2026-10-10');
  });

  it('flags a repeat that was picked up again, and leaves one with no earlier period', () => {
    const s = new Schedule({});
    const gym = repeat(s, 'Gym', [weekly(mon)]);
    const club = repeat(s, 'Never went', [weekly(mon, at(2026, 11, 2, 0), at(2026, 12, 1, 0))]);
    s.rateOccurrence(session(gym, '2026-12-28'), DONE);
    const plan = planTidy(s, FIRST, LAST);
    expect(plan.resumed).toEqual([gym.id]);
    const before = JSON.stringify(club.toJSON());
    expect(applyTidy(s, plan, { endIds: [club.id] })).toMatchObject({ ended: 0, skipped: 1 });
    expect(JSON.stringify(club.toJSON())).toBe(before);
  });

  it('judges a moved session by the day it moved to', () => {
    const s = new Schedule({});
    const out = repeat(s, 'Out', [weekly(mon)]); const back = repeat(s, 'Back', [weekly(mon)]);
    for (const [t, date, toDate] of [[out, '2026-12-21', '2026-12-26'], [back, '2026-12-28', '2026-12-15']]) {
      t.recurrence.exceptions.push({ date, action: 'move', toDate, start: '09:00', end: '10:00' });
      t.occurrenceData[date] = { completion: 'done' };
    }
    expect(planTidy(s, FIRST, LAST).resumed).toEqual([out.id]);
  });

  it('skips and counts a repeat that no longer runs in the stretch', () => {
    const s = new Schedule({});
    const t = repeat(s, 'Class', [weekly(mon)]);
    const plan = planTidy(s, FIRST, LAST);
    t.recurrence.periods = [weekly(mon, at(2027, 1, 4, 0))];
    expect(applyTidy(s, plan)).toEqual({ removed: 0, ended: 0, skipped: 1 });
  });

  it('Google shows the latest pattern once ended, not the oldest — one time, or split by time', () => {
    const rules = (t) => encodeTaskParts(t).flatMap((e) => e.recurrence || []);
    const s = new Schedule({});
    const single = repeat(s, 'One time', [
      weekly(mon, at(2026, 8, 31, 0), at(2026, 9, 7, 0)),
      weekly([{ day: 'thu', start: '09:00', end: '10:00' }], at(2026, 9, 7, 0)),
    ], at(2026, 9, 10, 9));
    const split = repeat(s, 'By time', [
      weekly(mon, at(2026, 8, 31, 0), at(2026, 9, 7, 0)),
      weekly([{ day: 'tue', start: '07:00', end: '08:00' }, { day: 'sat', start: '09:00', end: '10:00' }], at(2026, 9, 7, 0)),
    ]);
    s.rateOccurrence(session(single, '2026-11-05'), DONE); // leaves a one-day period behind
    tidy(s);
    expect(rules(single)).toHaveLength(1);
    expect(rules(single)[0]).toMatch(/BYDAY=TH;UNTIL=/);
    // UNTIL is written in UTC; read back, it is the end of the day before, anywhere.
    const [, y, mo, d, h, mi, sec] = rules(single)[0].match(/UNTIL=(\d{4})(\d\d)(\d\d)T(\d\d)(\d\d)(\d\d)Z/).map(Number);
    expect(dateKey(new Date(Date.UTC(y, mo - 1, d, h, mi, sec)))).toBe('2026-10-12');
    expect(rules(split)).toHaveLength(2);
    expect(rules(split).join()).toMatch(/BYDAY=TU.*BYDAY=SA/);
    expect(rules(split).join()).not.toMatch(/BYDAY=MO/);
  });
});
