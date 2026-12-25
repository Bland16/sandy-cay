// Edges of events and travel found by the build audit (design/EVENTS-2026-12.md).
import { describe, it, expect, beforeEach } from 'vitest';
import {
  Schedule, Task, addMinutes, carryCandidates, getBreakCompression, isOutingBlock, moveOuting, placeTimedActivity, resetIds, timedSessionOn, travelFor,
} from '../src/core/index.js';
import { buildWrapReport } from '../src/ui/report.js';

const at = (d, h = 9, mi = 0) => new Date(2027, 0, 4 + d, h, mi); // Mon 4 Jan 2027
let s;
beforeEach(() => { resetIds(); s = new Schedule({}); });
const add = (over = {}) => s.addActivity({ label: 'Class', tags: [], travelMin: 45, times: [{ day: 'mon', start: '18:00', end: '21:00' }], ...over });
const book = (a, now = at(0)) => placeTimedActivity(s, a.id, now);

describe('events, at the edges', () => {
  it('a routine with set times books one plain block, travel inside it as before', () => {
    const { task } = book(add({ steps: [{ label: 'Wash', kind: 'active', durationMin: 10 }] }));
    expect(s.tasks).toEqual([task]);
    expect([+task.startTime, +task.endTime, task.outing]).toEqual([+at(0, 18), +at(0, 21), null]);
  });

  it('offers the second session of a day while the first is closing', () => {
    const a = add({ travelMin: 0, hideBeforeEndMin: 0, times: [{ day: 'mon', start: '18:00', end: '19:00' }, { day: 'mon', start: '20:00', end: '22:00' }] });
    expect(timedSessionOn(a, at(0, 18, 40)).start).toEqual(at(0, 18));
    expect(timedSessionOn(a, at(0, 18, 50)).start).toEqual(at(0, 20));
  });

  it('refuses a session that runs into a repeating one on the next Monday', () => {
    s.addFixed({
      title: 'Night shift', startTime: at(0, 0, 30), endTime: at(0, 3),
      recurrence: { periods: [{ windows: [{ day: 'mon', start: '00:30', end: '03:00' }], interval: 1, effectiveFrom: null, effectiveUntil: null }], anchorDate: at(0, 0), exceptions: [] },
    });
    const r = book(add({ travelMin: 0, times: [{ day: 'sun', start: '22:00', end: '02:00' }] }), at(6));
    expect([r.rejected, s.tasks.length]).toEqual([true, 1]);
  });

  it('counts an event and its travel once, and no break between them', () => {
    s.addFixed({ title: 'Lunch', startTime: at(0, 12), endTime: at(0, 13) });
    book(add());
    expect(getBreakCompression(s, at(0)).perDay[0].avgBreak).toBe(255); // 13:00 to leaving at 17:15
    expect(buildWrapReport(s, at(0), at(7)).taskCount).toBe(2);
  });

  it('travel whose booking is missing or stripped is an ordinary task, never a crash', () => {
    const { task } = book(add());
    const travel = travelFor(s, task.id);
    task.outing = null;
    expect(isOutingBlock(s, travel)).toBe(false);
    s.tasks = [travel];
    expect(isOutingBlock(s, travel)).toBe(false);
    expect(carryCandidates(s, at(0), at(7)).fixed).toEqual([]);
  });

  it('drops a visit length that would end before it starts', () => {
    const json = book(add()).task.toJSON();
    for (const stayMin of [0, -5, 'x']) expect(Task.fromJSON({ ...json, outing: { ...json.outing, stayMin } }).outing.stayMin).toBeNull();
  });

  it('keeps a very short visit a visit through a reload', () => {
    const { task } = book(add({ travelMin: 0, times: [{ day: 'mon', start: '10:00', end: '17:00' }] }));
    const json = task.toJSON();
    s.tasks = [Task.fromJSON({ ...json, endTime: json.startTime + 10 * 60000, outing: { ...json.outing, stayMin: 10 } })];
    moveOuting(s, task.id, at(0, 11), { now: at(0) });
    expect([+s.tasks[0].startTime, +s.tasks[0].endTime]).toEqual([+at(0, 11), +at(0, 11, 10)]);
  });

  it('keeps minutes in the hour that repeats when clocks go back', () => {
    // 05:30 and 06:30 UTC are both 01:30 in New York on 7 Nov 2027.
    const second = new Date(Date.UTC(2027, 10, 7, 6, 30));
    expect(+addMinutes(second, 15)).toBe(+second + 15 * 60000);
    const { task } = book(add({ times: [], dates: [{ date: '2027-11-07', start: '03:00', end: '05:00' }], travelMin: 90 }), new Date(2027, 10, 7, 0, 0));
    const travel = travelFor(s, task.id);
    expect([+travel.endTime, travel.getDuration()]).toEqual([+task.startTime, 90]);
    moveOuting(s, travel.id, new Date(Date.UTC(2027, 10, 7, 5, 30)), { now: new Date(2027, 10, 7, 0, 0) });
    expect(travel.getDuration()).toBe(90);
  });
});
