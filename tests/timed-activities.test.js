// Activities that happen at set times (design/REVIVAL-2026-12.md §4).
import { describe, it, expect, beforeEach } from 'vitest';
import {
  Schedule, Activity, Todo, resetIds, timedSessionOn, timedActivities, placeTimedActivity, suggestActivities, resolveDropConflicts, Task,
} from '../src/core/index.js';

const at = (d, h = 9, mi = 0) => new Date(2027, 0, 4 + d, h, mi); // d=0 is Mon 4 Jan 2027
const MON_EVENING = { times: [{ day: 'mon', start: '19:00', end: '21:00' }] };
let s; let dance;
beforeEach(() => {
  resetIds(); s = new Schedule({});
  dance = s.addActivity({ label: 'Line dancing', tags: ['fun'], ...MON_EVENING });
});
const week = () => JSON.stringify(s.tasks.map((t) => t.toJSON()));
const flex = (title, start, end, extra = {}) => s.addFlexible({ title, tags: [], startTime: start, endTime: end, ...extra });
const fixed = (title, start, end, extra = {}) => Object.assign(s.addFixed({ title, tags: [], startTime: start, endTime: end }), extra);

describe('when it is offered', () => {
  const open = (now, extra = {}) => !!timedSessionOn(new Activity({ label: 'A', ...MON_EVENING, ...extra }), now);
  it('on its day, until 90 minutes before the end, to the minute', () => {
    expect(open(at(0, 8))).toBe(true);
    expect(open(at(1, 8))).toBe(false);
    expect(open(at(0, 19, 29))).toBe(true);
    expect(open(at(0, 19, 30))).toBe(false);
  });
  it('respects its own cutoff, including none and one longer than the session', () => {
    expect(open(at(0, 20, 59), { hideBeforeEndMin: 0 })).toBe(true);
    expect(open(at(0, 18), { hideBeforeEndMin: 180 })).toBe(false);
    expect(open(at(0, 17, 59), { hideBeforeEndMin: 180 })).toBe(true);
  });
  it('through its last date, inclusive', () => {
    expect(open(at(0, 9), { timesUntil: '2027-01-04' })).toBe(true);
    expect(open(at(7, 9), { timesUntil: '2027-01-04' })).toBe(false);
  });
  it('a session past midnight ends the next day, and stops being offered at midnight', () => {
    const late = new Activity({ label: 'Late', times: [{ day: 'mon', start: '22:00', end: '02:00' }] });
    expect(timedSessionOn(late, at(0, 23, 30))).toEqual({ start: at(0, 22), end: at(1, 2) });
    expect(timedSessionOn(late, at(1, 0))).toBeNull();
  });
  it('with two sessions, the earliest still open', () => {
    const a = new Activity({ label: 'Two', times: [{ day: 'mon', start: '18:00', end: '20:00' }, { day: 'mon', start: '07:00', end: '09:00' }] });
    expect(timedSessionOn(a, at(0, 6)).start).toEqual(at(0, 7));
    expect(timedSessionOn(a, at(0, 8)).start).toEqual(at(0, 18));
  });
});

describe('the list', () => {
  it('needs no opening, and never fills one as an ordinary pick', () => {
    const now = at(0, 10);
    expect(timedActivities(s, now)).toMatchObject([{ activity: dance, start: at(0, 19), end: at(0, 21), clash: null }]);
    expect(suggestActivities(s, now, { opening: { start: now, end: at(0, 22), minutes: 720 } })).toEqual([]);
  });
  it('honours the tag filter, and is left out once added unless that was skipped', () => {
    expect(timedActivities(s, at(0, 10), { tags: ['work'] })).toEqual([]);
    expect(timedActivities(s, at(0, 10), { tags: ['fun'] })).toHaveLength(1);
    const { task } = placeTimedActivity(s, dance.id, at(0, 10));
    expect(timedActivities(s, at(0, 11))).toEqual([]);
    task.completion = 'skipped';
    expect(timedActivities(s, at(0, 11))).toHaveLength(1);
  });
});

describe('adding it', () => {
  it('adds a fixed task for the session, linked to the activity', () => {
    const { task } = placeTimedActivity(s, dance.id, at(0, 10));
    expect(task).toMatchObject({ type: 'fixed', activityId: dance.id, startTime: at(0, 19), endTime: at(0, 21), title: 'Line dancing' });
  });
  it('once begun, starts at the next 5 minutes; with under 15 left it is gone', () => {
    s.updateActivity(dance.id, { hideBeforeEndMin: 0 });
    expect(placeTimedActivity(s, dance.id, at(0, 20, 42)).task.startTime).toEqual(at(0, 20, 45));
    s.tasks = [];
    expect(placeTimedActivity(s, dance.id, at(0, 20, 46))).toMatchObject({ gone: true, task: null });
    expect(timedActivities(s, at(0, 20, 46))).toEqual([]);
    expect(placeTimedActivity(s, dance.id, at(1, 9)).gone).toBe(true);
    expect(s.tasks).toEqual([]);
  });

  // The panel's answer and the booking's must be the same answer.
  const weekly = () => s.addFixed({
    title: 'Seminar', tags: [], startTime: at(0, 20), endTime: at(0, 21),
    recurrence: { periods: [{ windows: [{ day: 'mon', start: '20:00', end: '21:00' }], interval: 1, effectiveFrom: at(0, 0), effectiveUntil: null }], anchorDate: at(0, 0), exceptions: [] },
  });
  const cases = {
    flexible: [() => flex('Reading', at(0, 19), at(0, 20)), true, ['Reading']],
    fixed: [() => fixed('Dinner', at(0, 20), at(0, 22)), false, ['Dinner']],
    finished: [() => fixed('Shift', at(0, 18), at(0, 20), { type: 'flexible', completion: 'done' }), false, ['Shift']],
    repeating: [weekly, false, ['Seminar']],
    mixed: [() => { flex('Reading', at(0, 19), at(0, 20)); fixed('Dinner', at(0, 20), at(0, 22)); }, false, ['Dinner']],
  };
  for (const [name, [build, movable, titles]] of Object.entries(cases)) {
    it(`clash: ${name}`, () => {
      build();
      expect(timedActivities(s, at(0, 10))[0].clash).toEqual({ movable, titles });
      const before = week(); // after a read: the first one numbers a repeat's windows
      const r = placeTimedActivity(s, dance.id, at(0, 10));
      if (movable) {
        expect(r.displaced.map((t) => t.title)).toEqual(titles);
        expect(r.displaced.some((t) => t.overlaps(r.task))).toBe(false);
      } else {
        expect(r.rejected).toBe(true);
        expect(r.reason).toContain(titles[0]);
        expect(week()).toBe(before);
      }
    });
  }
  it('a skipped task is not in the way, nor is one that ended before a late start', () => {
    fixed('Skipped', at(0, 19), at(0, 21), { completion: 'skipped' });
    expect(timedActivities(s, at(0, 10))[0].clash).toBeNull();
    fixed('Call', at(0, 19), at(0, 19, 15));
    expect(timedActivities(s, at(0, 10))[0].clash.movable).toBe(false);
    expect(timedActivities(s, at(0, 19, 16))[0].clash).toBeNull();
  });
  it('a skipped session of a repeat is not in the way either', () => {
    weekly().occurrenceData['2027-01-04'] = { completion: 'skipped' };
    expect(timedActivities(s, at(0, 10))[0].clash).toBeNull();
  });
  it('a late session joined just before midnight is not offered against itself', () => {
    s.updateActivity(dance.id, { times: [{ day: 'mon', start: '23:00', end: '02:00' }] });
    expect(placeTimedActivity(s, dance.id, at(0, 23, 57)).task.startTime).toEqual(at(1, 0));
    expect(timedActivities(s, at(0, 23, 58))).toEqual([]);
  });
  it('a drop still reports the first thing in the way', () => {
    fixed('Dinner', at(0, 20), at(0, 22));
    const t = new Task({ title: 'X', type: 'flexible', startTime: at(0, 19), endTime: at(0, 21) });
    expect(resolveDropConflicts(s, t)).toMatchObject({ rejected: true, snapBack: true, reason: 'Conflicts with fixed: Dinner' });
  });
});

describe('what is stored', () => {
  it('bad rows are dropped at both doors, and no rows removes the cutoff but keeps the dates', () => {
    const bad = [{ day: 'mon', start: '19:00', end: '19:00' }, { day: 'xyz', start: '01:00', end: '02:00' }, { day: 'tue', start: '25:00', end: '26:00' }, null];
    expect(new Activity({ label: 'A', times: [...bad, MON_EVENING.times[0]], timesUntil: '2027-02-31', hideBeforeEndMin: -5 }).toJSON())
      .toMatchObject(MON_EVENING);
    s.updateActivity(dance.id, { timesUntil: '2027-05-01', hideBeforeEndMin: 60 });
    expect(dance.toJSON()).toMatchObject({ ...MON_EVENING, timesUntil: '2027-05-01', hideBeforeEndMin: 60 });
    s.updateActivity(dance.id, { timesUntil: 'soon', hideBeforeEndMin: 'x' });
    expect(Object.keys(dance.toJSON())).not.toContain('timesUntil');
    expect(Object.keys(dance.toJSON())).not.toContain('hideBeforeEndMin');
    s.updateActivity(dance.id, { times: bad });
    expect(JSON.stringify(dance.toJSON())).toBe(JSON.stringify(new Activity({ label: 'Line dancing', id: dance.id, tags: ['fun'] }).toJSON()));
  });
  it('survives a save; a todo never carries the fields', () => {
    s.updateActivity(dance.id, { hideBeforeEndMin: 0 });
    const back = Schedule.fromJSON(JSON.parse(JSON.stringify(s.toJSON())));
    expect(back.activities[0].toJSON()).toEqual(dance.toJSON());
    const todo = new Todo({ label: 'T', ...MON_EVENING, timesUntil: '2027-05-01', hideBeforeEndMin: 5 });
    expect(Object.keys(todo.toJSON()).filter((k) => /times|hide/.test(k))).toEqual([]);
  });
});
