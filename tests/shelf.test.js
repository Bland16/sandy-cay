// The Shelf (design/REVIVAL-2026-12.md §5): put a project aside, bring it back,
// add another of anything — without ever costing a finished session.
import { describe, it, expect, beforeEach } from 'vitest';
import {
  Schedule, resetIds, shelveProject, unshelveProject, copyProject, copyCommitment, projectStatus, repeatsInWeek,
  addRepeatSession, redistribute, resizeChunk, deleteChunk, generateSittings, expandRecurrence, dateFromKey, dateKey,
} from '../src/core/index.js';
import { encodeTaskParts, decodeEvent } from '../src/core/googleEncode.js';

const at = (d, h = 9, mi = 0) => new Date(2027, 0, 4 + d, h, mi); // d=0 is Mon 4 Jan 2027
const NOW = at(0, 8);
let s;
beforeEach(() => { resetIds(); s = new Schedule({}); });

const project = (extra = {}) => s.addProject({
  title: 'Website', details: 'the plan', tags: ['work'], now: NOW,
  chunking: { totalMinutes: 480, minChunk: 60, maxChunk: 120, range: { from: at(0, 0), until: at(10, 0) } }, ...extra,
}).parent;
const kids = (p) => s.tasks.filter((t) => t.parentId === p.id);
const sum = (ts) => ts.reduce((n, t) => n + t.getDuration(), 0);
const json = (t) => JSON.stringify(t.toJSON());
const ids = () => s.tasks.map((t) => t.id);
/** What a page load does: the counter restarts and everything is revived. */
const reload = () => { const blob = JSON.parse(JSON.stringify(s.toJSON())); resetIds(); s = Schedule.fromJSON(blob); };
const again = (p) => s.tasks.find((t) => t.id === p.id);

describe('shelving a project', () => {
  it('removes only unfinished sessions, hand-placed ones included', () => {
    const p = project();
    const [a, b, c, d] = kids(p);
    a.completion = 'done'; b.completion = 'skipped'; c.placedBy = 'user';
    const gone = shelveProject(s, p.id, NOW);
    expect(gone).toContain(c); expect(gone).toContain(d);
    expect(kids(p)).toEqual([a, b]);
    expect(projectStatus(s, p, NOW)).toEqual({ doneMin: a.getDuration(), skippedMin: b.getDuration(), totalMin: 480, state: 'shelved' });
  });

  it('stays shelved through a save, a sync, Re-optimize and redistribute', () => {
    const p = project();
    shelveProject(s, p.id, NOW);
    reload();
    expect(again(p).chunking.shelvedAt).toBe(NOW.getTime());
    s.autoSchedule({ now: NOW, weekStart: NOW });
    redistribute(s, again(p), { now: NOW });
    expect(kids(p)).toEqual([]);
    const back = decodeEvent(encodeTaskParts(again(p))[0]);
    expect(JSON.stringify(back)).toContain(`"shelvedAt":${NOW.getTime()}`);
  });

  it('a project never shelved gains no key', () => {
    expect('shelvedAt' in project().toJSON().chunking).toBe(false);
  });

  it('comes back with new dates and exactly the minutes that were left', () => {
    const p = project();
    const done = kids(p)[0]; done.completion = 'done';
    const was = json(done);
    shelveProject(s, p.id, NOW);
    const r = unshelveProject(s, p.id, { from: '2027-02-01', until: '2027-02-12' }, NOW);
    expect(r.problem).toBeUndefined();
    expect(sum(kids(p))).toBe(480);
    expect(json(done)).toBe(was);
    expect(r.sessions.every((t) => t.startTime >= dateFromKey('2027-02-01') && t.endTime <= dateFromKey('2027-02-12') && !t.schedulingWarning)).toBe(true);
    expect(p.startTime).toEqual(dateFromKey('2027-02-01'));
    expect(p.endTime).toEqual(p.startTime);
    expect(projectStatus(s, p, NOW).state).toBe('active');
  });

  it('refuses past, today, blank and reversed dates, and changes nothing', () => {
    const p = project();
    shelveProject(s, p.id, NOW);
    const before = JSON.stringify(s.tasks.map((t) => t.toJSON()));
    for (const [from, until] of [['2026-12-01', '2026-12-20'], ['2027-01-01', '2027-01-04'], ['', '2027-02-01'], ['2027-02-01', ''], ['2027-02-05', '2027-02-01']]) {
      expect(unshelveProject(s, p.id, { from, until }, NOW).problem).toBeTruthy();
    }
    expect(JSON.stringify(s.tasks.map((t) => t.toJSON()))).toBe(before);
  });

  it('with nothing left to place, says so and stays shelved', () => {
    const p = project();
    kids(p).forEach((t, i) => { t.completion = i ? 'done' : 'skipped'; });
    shelveProject(s, p.id, NOW);
    expect(unshelveProject(s, p.id, { from: '2027-02-01', until: '2027-02-12' }, NOW)).toMatchObject({ nothingLeft: true });
    expect(projectStatus(s, p, NOW).state).toBe('shelved');
  });

  it('is Ended once its last date has passed', () => {
    const p = project();
    expect(projectStatus(s, p, at(10, 9)).state).toBe('active');
    expect(projectStatus(s, p, at(11, 9)).state).toBe('ended');
  });
});

describe('ids after a page load', () => {
  const finished = () => { const p = project(); kids(p).slice(0, 2).forEach((t) => { t.completion = 'done'; }); return p; };
  const check = (p, act) => {
    const done = kids(p).filter((t) => t.completion === 'done').map(json);
    reload();
    act(again(p));
    expect(new Set(ids()).size).toBe(ids().length);
    expect(kids(p).filter((t) => t.completion === 'done').map(json)).toEqual(done);
  };

  it('a copy leaves the original and all its sessions unchanged', () => {
    const p = finished();
    const before = [p, ...kids(p)].map(json);
    reload();
    const r = copyProject(s, p.id, { from: '2027-02-01', until: '2027-02-12' }, NOW);
    expect(r.project.id).not.toBe(p.id);
    expect(r.project).toMatchObject({ title: 'Website', details: 'the plan', tags: ['work'] });
    expect(sum(r.sessions)).toBe(480);
    expect([again(p), ...kids(p)].map(json)).toEqual(before);
    expect(new Set(ids()).size).toBe(ids().length);
  });
  it('bring back keeps finished sessions', () => {
    const p = finished(); shelveProject(s, p.id, NOW);
    check(p, () => unshelveProject(s, p.id, { from: '2027-02-01', until: '2027-02-12' }, NOW));
  });
  it('resize keeps finished sessions', () => {
    const p = finished();
    check(p, () => resizeChunk(s, kids(p).find((t) => t.completion === null).id, 90));
  });
  it('delete keeps finished sessions', () => {
    const p = finished();
    check(p, () => deleteChunk(s, kids(p).find((t) => t.completion === null).id));
  });
  it('commitment sittings never take an id in use', () => {
    const c = s.addCommitment({ title: 'Maths', from: '2027-01-04', until: '2027-01-31', amountMinPerWeek: 180, maxSitting: 60 });
    const lay = (d) => generateSittings(s, c.engineInputForWeek(at(d), at(d, 0)), { now: at(d, 0) });
    lay(0); reload(); lay(7);
    expect(ids().length).toBeGreaterThan(3);
    expect(new Set(ids()).size).toBe(ids().length);
  });
});

describe('another commitment', () => {
  it('has the same settings, from today, for the same length of time', () => {
    const c = s.addCommitment({ title: 'Maths', tags: ['study'], from: '2026-09-01', until: '2026-12-12', amountMinPerWeek: 240, dueDay: 'thu', minSitting: 45, maxSitting: 90, maxPerDay: 2, priority: 4 });
    const before = json(c);
    const n = copyCommitment(s, c.id, NOW);
    const days = (x) => Math.round((dateFromKey(x.until) - dateFromKey(x.from)) / 86400000);
    expect(n.id).not.toBe(c.id);
    expect(n.from).toBe(dateKey(NOW));
    expect(days(n)).toBe(days(c));
    expect({ ...n.toJSON(), id: 0, from: 0, until: 0 }).toEqual({ ...c.toJSON(), id: 0, from: 0, until: 0 });
    expect(json(c)).toBe(before);
  });
});

describe('repeats', () => {
  const gym = (until = null) => s.addFixed({
    title: 'Gym', tags: [], startTime: at(0, 7), endTime: at(0, 8),
    recurrence: { periods: [{ windows: [{ day: 'mon', start: '07:00', end: '08:15' }], interval: 1, effectiveFrom: at(0, 0), effectiveUntil: until }], anchorDate: at(0, 0), exceptions: [] },
  });
  const on = (t, day) => expandRecurrence(t, dateFromKey(day)).filter((o) => o.occurrenceDate === `${day}#add`);

  it('an ended repeat shows only in weeks when it ran', () => {
    const t = gym(at(9, 0)); // last day is Tue of the second week
    expect(repeatsInWeek(s, at(14))).toEqual([]);
    expect(repeatsInWeek(s, at(7))).toMatchObject([{ task: t, days: ['2027-01-11', '2027-01-12'], start: '07:00', minutes: 75 }]);
  });

  it('reports a short repeat at its real length', () => {
    gym().recurrence.periods[0].windows[0].end = '07:10';
    expect(repeatsInWeek(s, at(0))[0].minutes).toBe(10);
  });

  it('adds one extra session, and names what it overlaps', () => {
    const t = gym();
    s.addFixed({ title: 'Call', tags: [], startTime: at(2, 18), endTime: at(2, 19) });
    expect(addRepeatSession(s, t.id, { day: '2027-01-06', start: '18:30', minutes: 60 })).toEqual({ start: at(2, 18, 30), overlaps: ['Call'] });
    expect(on(t, '2027-01-06')).toMatchObject([{ startTime: at(2, 18, 30), endTime: at(2, 19, 30) }]);
    expect(t.recurrence.periods).toHaveLength(1);
  });

  it('refuses a second extra that day, a day it is not running, and blanks', () => {
    const t = gym(at(9, 0));
    const add = (day, start = '18:00', minutes = 60) => addRepeatSession(s, t.id, { day, start, minutes });
    expect(add('2027-01-06').problem).toBeUndefined();
    expect(add('2027-01-06', '20:00').problem).toMatch(/already has an extra/);
    expect(on(t, '2027-01-06')[0].startTime).toEqual(at(2, 18));
    expect(add('2027-01-14').problem).toMatch(/not running/);
    expect(add('').problem).toBeTruthy(); expect(add('2027-01-07', '').problem).toBeTruthy(); expect(add('2027-01-07', '18:00', 0).problem).toBeTruthy();
    for (const m of [1, 14, 15.5, 1440, 1500]) expect(add('2027-01-07', '18:00', m).problem).toMatch(/15 minutes/);
    expect(add('2027-01-07', '18:00', 1439).problem).toBeUndefined();
    expect(on(t, '2027-01-07')[0].getDuration()).toBe(1439);
  });

  it('clears an old done mark under the same key, but refuses over a rating', () => {
    const t = gym();
    t.occurrenceData['2027-01-06#add'] = { completion: 'done' };
    t.occurrenceData['2027-01-07#add'] = { completion: 'done', satisfaction: { overall: 4 } };
    addRepeatSession(s, t.id, { day: '2027-01-06', start: '18:00', minutes: 60 });
    expect(on(t, '2027-01-06')[0].completion).toBeNull();
    expect(addRepeatSession(s, t.id, { day: '2027-01-07', start: '18:00', minutes: 60 }).problem).toMatch(/rating/);
    expect(t.occurrenceData['2027-01-07#add'].satisfaction.overall).toBe(4);
  });
});
