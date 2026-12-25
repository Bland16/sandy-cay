// An event and the travel that leads to it (design/EVENTS-2026-12.md §2).
import { describe, it, expect, beforeEach } from 'vitest';
import {
  Schedule, resetIds, travelFor, isTimedBooking, outingAfter, moveOuting, resizeOuting, placeOuting, placeTimedActivity,
  removeOuting, freedBy, findOutingSlots, planTidy, applyTidy, letThemGo, formatHHMM, addMinutes, minutesBetween,
} from '../src/core/index.js';
import { snapshot, getTagBreakdown } from '../src/core/queries.js';
import { activityUsage } from '../src/core/activityList.js';
import { needsReviewFor, nextFreeSlot } from '../src/ui/gapActions.js';
import { applyClearDay } from '../src/ui/components/ClearDayPanel.jsx';
import { buildWrapReport } from '../src/ui/report.js';

// Mon 4 January 2027 is day 0.
const at = (d, h = 0, mi = 0) => new Date(2027, 0, 4 + d, h, mi);
const NOW = at(0, 9);
let s;
beforeEach(() => { resetIds(); s = new Schedule({}); });

const add = (over = {}) => s.addActivity({
  label: 'Class', tags: ['fun'], travelMin: 45, times: [{ day: 'mon', start: '18:00', end: '21:00' }], ...over,
});
const book = (over, now = NOW) => placeTimedActivity(s, add(over).id, now);
const day = (t) => Math.round((new Date(t).setHours(0, 0, 0, 0) - at(0)) / 86400000);
const span = (t) => `${day(t.startTime) ? `${day(t.startTime)}d ` : ''}${formatHHMM(t.startTime)}-${formatHHMM(t.endTime)}`;
const spans = ({ task, travel }) => [travel && span(travel), span(task)];
const visit = (over = {}) => {
  const a = add({ openHours: true, travelMin: 30, durationMin: 60, durationMax: 90, times: [{ day: 'mon', start: '10:00', end: '13:00' }], ...over });
  return s.placeActivity(a, at(0, 11), 90 + a.travelMin, { now: NOW });
};
const plain = () => s.placeActivity(add({ times: null, durationMin: 60, durationMax: 60 }), at(0, 12), 105, { now: NOW });
const fixed = (title, d, h, len = 60) => s.addFixed({ title, tags: [], startTime: at(d, h), endTime: addMinutes(at(d, h), len) });
const flexible = (title, d, h) => s.addFlexible({ title, tags: [], startTime: at(d, h), endTime: at(d, h + 1), completion: null });

describe('booking', () => {
  it('makes two fixed, linked tasks, back to back', () => {
    const r = book({ place: 'Hall', notes: 'Bring water', priority: 4 });
    expect(spans(r)).toEqual(['17:15-18:00', '18:00-21:00']);
    expect(r.travel).toMatchObject({ title: 'Travel to Class', type: 'fixed', placedBy: 'user', tags: [], activityId: null, load: null, details: '', travelTo: { id: r.task.id, place: 'Hall' } });
    expect(r.task).toMatchObject({ title: 'Class', type: 'fixed', details: 'Bring water', tags: ['fun'], priority: 4 });
    expect(r.task.outing).toEqual({
      travelMin: 45, start: at(0, 18).getTime(), end: at(0, 21).getTime(), endAt: null, stayMin: null, place: 'Hall', pushed: false,
    });
  });

  it('joins late with the travel whole and the event shorter, or says it is too late', () => {
    expect(spans(book({ hideBeforeEndMin: 0 }, at(0, 19, 2)))).toEqual(['19:05-19:50', '19:50-21:00']);
    expect(placeTimedActivity(s, add({ hideBeforeEndMin: 0 }).id, at(0, 20, 1))).toMatchObject({ task: null, gone: true });
  });

  it('has one block with no travel, and an open-hours visit is cut at closing', () => {
    expect(spans(book({ travelMin: 0 }))).toEqual([null, '18:00-21:00']);
    s = new Schedule({});
    const v = s.placeActivity(add({ openHours: true, durationMin: 30, durationMax: 180 }), at(0, 18, 30), 300, { now: NOW });
    expect(spans(v)).toEqual(['18:30-19:15', '19:15-21:00']);
    expect(v.task.outing.stayMin).toBe(180);
  });

  it('a place or notes alone stay an ordinary flexible task', () => {
    const { task } = s.placeActivity(add({ times: null, travelMin: 0, place: 'Hall' }), at(0, 12), 60, { now: NOW });
    expect(task.type).toBe('flexible');
    expect(isTimedBooking(s, task)).toBe(false);
    expect(task.outing.place).toBe('Hall');
  });
});

describe('moving', () => {
  it('the example table: leaving late shortens the event, and leaving early opens a gap', () => {
    const r = book();
    const go = (h, m = 0) => { moveOuting(s, r.travel.id, at(0, h, m), { now: NOW }); return spans(r); };
    expect(go(19)).toEqual(['19:00-19:45', '19:45-21:00']);
    expect(go(17, 15)).toEqual(['17:15-18:00', '18:00-21:00']);
    expect(go(16)).toEqual(['16:00-16:45', '18:00-21:00']);
  });

  it.each([
    ['event earlier while touching: travel follows', [['E', 0, 17]], ['16:15-17:00', '17:00-20:00']],
    ['event later while touching', [['E', 0, 19]], ['18:15-19:00', '19:00-21:00']],
    ['event later with a gap: travel stays', [['T', 0, 15], ['E', 0, 19]], ['15:00-15:45', '19:00-21:00']],
    ['event onto its own travel, with a gap: travel is pushed earlier', [['T', 0, 15], ['E', 0, 15, 30]], ['14:45-15:30', '15:30-18:30']],
    ['event to the morning keeps its length', [['E', 0, 9]], ['08:15-09:00', '09:00-12:00']],
    ['travel too late, then back', [['T', 0, 20, 30], ['T', 0, 17, 15]], ['17:15-18:00', '18:00-21:00']],
    ['moved later by hand: pulling travel earlier leaves it', [['E', 0, 22], ['T', 0, 20]], ['20:00-20:45', '22:00-01:00']],
    ['another date, another time', [['E', 1, 10]], ['1d 09:15-10:00', '1d 10:00-13:00']],
    ['and back', [['E', 1, 10], ['E', 0, 18]], ['17:15-18:00', '18:00-21:00']],
    ['another date by its travel, keeping the gap', [['T', 0, 16], ['T', 2, 16]], ['2d 16:00-16:45', '2d 18:00-21:00']],
    ['an earlier date, keeping the gap', [['T', 0, 16], ['E', -1, 18]], ['-1d 16:00-16:45', '-1d 18:00-21:00']],
  ])('%s', (_, moves, want) => {
    const r = book();
    for (const [who, d, h, m = 0] of moves) moveOuting(s, (who === 'T' ? r.travel : r.task).id, at(d, h, m), { now: NOW });
    expect(spans(r)).toEqual(want);
  });

  it('a morning event pushed far too late comes back', () => {
    const r = book({ travelMin: 30, times: [{ day: 'mon', start: '09:00', end: '10:00' }] }, at(0, 6));
    moveOuting(s, r.travel.id, at(0, 21), { now: NOW });
    expect(spans(r)).toEqual(['21:00-21:30', '21:30-22:30']);
    moveOuting(s, r.travel.id, at(0, 8, 30), { now: NOW });
    expect(spans(r)).toEqual(['08:30-09:00', '09:00-10:00']);
  });

  it('nudging a late trip across midnight, either way, is a small move', () => {
    const r = book({ times: [{ day: 'mon', start: '23:30', end: '03:00' }] });
    expect(spans(r)).toEqual(['22:45-23:30', '23:30-03:00']);
    moveOuting(s, r.travel.id, at(1, 0, 15), { now: NOW });
    expect(spans(r)).toEqual(['1d 00:15-01:00', '1d 01:00-03:00']);
    moveOuting(s, r.travel.id, at(0, 22, 45), { now: NOW });
    expect(spans(r)).toEqual(['22:45-23:30', '23:30-03:00']);
  });

  it('an open-hours visit keeps its length, cut at closing, and stays put when travel is pulled back', () => {
    const r = visit();
    expect(spans(r)).toEqual(['11:00-11:30', '11:30-13:00']);
    moveOuting(s, r.travel.id, at(0, 12), { now: NOW });
    expect(spans(r)).toEqual(['12:00-12:30', '12:30-13:00']);
    moveOuting(s, r.travel.id, at(0, 10), { now: NOW });
    expect(spans(r)).toEqual(['10:00-10:30', '12:30-13:00']);
    moveOuting(s, r.task.id, at(0, 11), { now: NOW });
    expect(spans(r)).toEqual(['10:00-10:30', '11:00-12:30']);
  });

  it('a booking with no session keeps its length', () => {
    const r = plain();
    expect(spans(r)).toEqual(['12:00-12:45', '12:45-13:45']);
    moveOuting(s, r.travel.id, at(0, 14), { now: NOW });
    expect(spans(r)).toEqual(['14:00-14:45', '14:45-15:45']);
  });

  it('says when it is out of its session', () => {
    const r = book();
    expect(moveOuting(s, r.task.id, at(0, 9), { now: NOW }).missed).toBe(true);
    expect(moveOuting(s, r.task.id, at(0, 18), { now: NOW }).missed).toBe(false);
  });

  it('keeps the rule through a clock change', () => {
    // 14 March 2027 is when the US clocks go forward.
    const r = book({ times: null, dates: [{ date: '2027-01-04', start: '18:00', end: '21:00' }] });
    moveOuting(s, r.task.id, new Date(2027, 2, 14, 3, 0), { now: NOW });
    expect(r.travel.endTime.getTime()).toBe(r.task.startTime.getTime());
    expect(r.task.getDuration()).toBe(180);
  });
});

describe('resizing', () => {
  const size = (r, who, edge, h, m = 0) => { resizeOuting(s, (who === 'T' ? r.travel : r.task).id, edge, at(0, h, m), { now: NOW }); return spans(r); };

  it('the end of an event is remembered, within its session', () => {
    const r = book();
    expect(size(r, 'E', 'end', 20)).toEqual(['17:15-18:00', '18:00-20:00']);
    moveOuting(s, r.travel.id, at(0, 18), { now: NOW });
    expect(spans(r)).toEqual(['18:00-18:45', '18:45-20:00']);
    // Too close to the chosen end, so the event's own end counts again.
    moveOuting(s, r.travel.id, at(0, 19, 10), { now: NOW });
    expect(spans(r)).toEqual(['19:10-19:55', '19:55-21:00']);
  });

  it('resizing on another day does not change the real one', () => {
    const r = book();
    moveOuting(s, r.task.id, at(1, 10), { now: NOW });
    resizeOuting(s, r.task.id, 'end', at(1, 11), { now: NOW });
    moveOuting(s, r.task.id, at(0, 18), { now: NOW });
    expect(spans(r)).toEqual(['17:15-18:00', '18:00-21:00']);
  });

  it('the start of an event: later opens a gap, earlier pushes travel', () => {
    const r = book();
    expect(size(r, 'E', 'start', 19)).toEqual(['17:15-18:00', '19:00-21:00']);
    expect(size(r, 'E', 'start', 17, 30)).toEqual(['16:45-17:30', '17:30-21:00']);
  });

  it('either edge of travel changes this booking only', () => {
    const r = book();
    const activity = s.activities[0];
    expect(size(r, 'T', 'start', 17)).toEqual(['17:00-18:00', '18:00-21:00']);
    expect(r.task.outing.travelMin).toBe(60);
    expect(size(r, 'T', 'end', 17, 30)).toEqual(['17:00-17:30', '18:00-21:00']);
    expect(size(r, 'T', 'end', 18, 30)).toEqual(['17:00-18:30', '18:30-21:00']);
    expect(activity.travelMin).toBe(45);
  });

  it('an open-hours visit cannot end after closing, and keeps the length chosen', () => {
    const r = visit();
    expect(size(r, 'E', 'end', 15)).toEqual(['11:00-11:30', '11:30-13:00']);
    expect(size(r, 'E', 'end', 12)).toEqual(['11:00-11:30', '11:30-12:00']);
    expect(r.task.outing.stayMin).toBe(30);
    expect(size(r, 'E', 'start', 11, 45)).toEqual(['11:00-11:30', '11:45-12:00']);
    expect(r.task.outing.stayMin).toBe(15);
  });
});

it('whatever is dragged, travel never ends after the event starts, and the preview matches the drop', () => {
  let seed = 7;
  const rand = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return seed % n; };
  for (let run = 0; run < 150; run += 1) {
    resetIds(); s = new Schedule({});
    const r = [() => book(), visit, plain][run % 3]();
    for (let k = 0; k < 8; k += 1) {
      const who = rand(2) ? r.travel : r.task;
      const lengthBefore = r.travel.getDuration();
      const to = addMinutes(at(rand(3), 5), rand(80) * 15);
      const resize = rand(4) === 0;
      const edge = rand(2) ? 'start' : 'end';
      const time = edge === 'end' ? addMinutes(who.startTime, 15 + rand(12) * 15) : addMinutes(who.endTime, -15 - rand(12) * 15);
      const change = resize ? { edge, time } : { start: to };
      const seen = outingAfter(s, who.id, change);
      if (resize) resizeOuting(s, who.id, edge, time, { now: NOW });
      else moveOuting(s, who.id, to, { now: NOW });
      expect([r.task.startTime, r.task.endTime, r.travel.startTime, r.travel.endTime])
        .toEqual([seen.booking.start, seen.booking.end, seen.travel.start, seen.travel.end]);
      expect(r.travel.endTime <= r.task.startTime).toBe(true);
      expect(r.task.getDuration()).toBeGreaterThanOrEqual(15);
      expect(r.task.outing.travelMin).toBe(r.travel.getDuration());
      if (!resize) {
        expect(who.startTime).toEqual(to);
        expect(r.travel.getDuration()).toBe(lengthBefore);
      }
      const { start, end, stayMin } = r.task.outing;
      if (start !== null && stayMin !== null && r.task.startTime >= start && addMinutes(r.task.startTime, 15) <= end) {
        expect(r.task.endTime.getTime()).toBeLessThanOrEqual(end);
      }
    }
  }
});

describe('conflicts', () => {
  const frozen = () => JSON.stringify(s.toJSON().tasks);

  it('refuses, by name, when either block would land on something that cannot move', () => {
    const r = book();
    fixed('Dentist', 0, 14); fixed('Dinner', 0, 11);
    fixed('Lecture', 1, 18);
    const before = frozen();
    expect(moveOuting(s, r.travel.id, at(0, 14, 15), { now: NOW })).toMatchObject({ rejected: true, reason: 'Conflicts with fixed: Dentist' });
    // The event itself is clear at 12:00, but its travel would cross Dinner.
    expect(moveOuting(s, r.task.id, at(0, 12), { now: NOW }).reason).toMatch(/Dinner|Dentist/);
    expect(resizeOuting(s, r.travel.id, 'start', at(0, 14, 30), { now: NOW }).rejected).toBe(true);
    expect(placeOuting(s, r.task.id, at(1, 17, 30), { now: NOW }).reason).toBe('Conflicts with fixed: Lecture');
    expect(frozen()).toBe(before);
  });

  it('refuses a repeating session too, with nothing changed', () => {
    const r = book();
    const gym = s.addFixed({ title: 'Gym', tags: [], startTime: at(2, 18), endTime: at(2, 19) });
    gym.recurrence = { periods: [{ effectiveFrom: at(0), effectiveUntil: null, interval: 1, windows: [{ day: 'wed', start: '18:00', end: '19:00' }] }], exceptions: [] };
    s.getTasksForWeek(at(0)); // numbers the pattern's windows, as any read does
    const before = frozen();
    expect(moveOuting(s, r.task.id, at(2, 18), { now: NOW })).toMatchObject({ rejected: true, reason: 'Conflicts with repeating: Gym' });
    expect(frozen()).toBe(before);
  });

  it('moves flexible work aside, and leaves alone what is in the gap', () => {
    const r = book();
    const reading = flexible('Reading', 0, 15);
    expect(moveOuting(s, r.travel.id, at(0, 15), { now: NOW }).displaced).toEqual([reading]);
    const dinner = fixed('Dinner', 0, 16);
    expect(moveOuting(s, r.travel.id, at(0, 14), { now: NOW }).rejected).toBeUndefined();
    expect(span(dinner)).toBe('16:00-17:00');
  });

  it('finds another time only where the whole pair fits, and puts them touching', () => {
    const r = book({ hideBeforeEndMin: 0 }, at(0, 19));
    fixed('Dinner', 0, 13, 60);
    const slots = findOutingSlots(s, r.task.id, { from: at(0, 9), to: at(1) });
    expect(slots.length).toBeGreaterThan(0);
    for (const slot of slots) {
      expect(placeOuting(s, r.task.id, slot.start, { now: NOW })).toMatchObject({ displaced: [] });
      expect(r.travel.startTime).toEqual(slot.start);
      expect(r.task.startTime).toEqual(r.travel.endTime);
      expect(r.task.endTime).toEqual(slot.end);
    }
  });
});

describe('the rest of the app sees one thing, not two', () => {
  it('marking and renaming the event does the same to its travel, whoever writes it', () => {
    const r = book();
    s.updateTask(r.task.id, { completion: 'done', title: 'Tango' });
    expect(r.travel).toMatchObject({ completion: 'done', title: 'Travel to Tango' });
    s.updateTask(r.task.id, { completion: null });
    expect(r.travel.completion).toBeNull();
    expect(letThemGo(s, at(0), { now: at(7, 9) })).toEqual([r.task]);
    expect(r.travel.completion).toBe('skipped');
  });

  it('deleting the event deletes its travel; deleting travel leaves the event', () => {
    const r = book();
    removeOuting(s, r.travel.id);
    expect(s.tasks).toEqual([r.task]);
    expect(r.task.outing.travelMin).toBe(0);
    s = new Schedule({});
    removeOuting(s, book().task.id);
    expect(s.tasks).toEqual([]);
  });

  it('offers the freed time as one, unless something sits in the gap', () => {
    const r = book();
    const freed = () => { const g = freedBy(s, r.task.id); return `${formatHHMM(g.start)}-${formatHHMM(g.end)}`; };
    expect(freed()).toBe('17:15-21:00');
    moveOuting(s, r.travel.id, at(0, 15), { now: NOW });
    expect(freed()).toBe('15:00-21:00');
    fixed('Dinner', 0, 16);
    expect(freed()).toBe('18:00-21:00');
  });

  it('is never carried forward, offered by What To Do, or moved by Re-optimize', () => {
    const r = book();
    const before = spans(r);
    s.autoSchedule({ weekStart: at(0), now: NOW });
    expect(s.whatToDo(at(0, 17, 30)).concat(s.whatToDo(at(0, 19)))).toEqual([]);
    s.carryOver(at(0), at(7), { now: at(7, 9) });
    expect(spans(r)).toEqual(before);
  });

  it('is left out of totals, counts and the report', () => {
    const r = book();
    s.updateTask(r.task.id, { completion: 'done' });
    expect(getTagBreakdown(s, at(0))).toMatchObject([{ tag: 'fun', scheduledMin: 180 }]);
    expect(activityUsage(s, { now: NOW })).toEqual({ [s.activities[0].id]: 1 });
    expect(Object.keys(snapshot(s, at(0)))).toEqual([r.task.id]);
    const { accomplished } = buildWrapReport(s, at(0), at(7, 9));
    expect(accomplished).toMatchObject({ completedCount: 1, focusedMin: 180 });
    expect(accomplished.items.map((i) => i.title)).toEqual(['Class']);
    // But the week is as full as it is.
    expect(s.getWeekLoad(at(0)).scheduledMin).toBe(225);
  });

  it('is tidied as one', () => {
    const r = book();
    const plan = planTidy(s, '2027-01-04', '2027-01-10');
    expect(plan.remove).toEqual([r.task.id]);
    expect(plan.keep).toEqual([]);
    expect(applyTidy(s, plan).removed).toBe(1);
    expect(s.tasks).toEqual([]);
  });

  it('a duplicate has the place and notes, and no session or travel', () => {
    const copy = book({ place: 'Hall', notes: 'Shoes' }).task.duplicate();
    expect(copy.details).toBe('Shoes');
    expect(copy.outing).toMatchObject({ place: 'Hall', travelMin: 0, start: null, end: null });
  });
});

describe('Clear Day', () => {
  const clear = (id, choice) => applyClearDay(s, at(0), { resolutions: { [id]: choice } }).resolved;

  it('has one row, listed on the event\'s date', () => {
    const r = book({ travelMin: 120, times: [{ day: 'tue', start: '01:00', end: '03:00' }] }, at(1, 0, 0));
    moveOuting(s, r.travel.id, at(0, 22), { now: NOW });
    expect(needsReviewFor(s, at(0))).toEqual([]);
    expect(needsReviewFor(s, at(1))).toEqual([r.task]);
  });

  it('moves both a week on with the gap, or to the next free place touching, or skips both', () => {
    const r = book();
    moveOuting(s, r.travel.id, at(0, 16), { now: NOW });
    expect(clear(r.task.id, 'next-weekday')).toEqual({ moved: 1, left: 0, skipped: 0 });
    expect(spans(r)).toEqual(['7d 16:00-16:45', '7d 18:00-21:00']);
    moveOuting(s, r.task.id, at(0, 18), { now: NOW });
    const slot = nextFreeSlot(s, r.task, at(0));
    clear(r.task.id, 'next-free');
    expect(r.travel.startTime).toEqual(slot.start);
    expect(r.travel.endTime).toEqual(r.task.startTime);
    expect(minutesBetween(slot.start, slot.end)).toBe(225);
    clear(r.task.id, 'skip');
    expect([r.task.completion, travelFor(s, r.task.id).completion]).toEqual(['skipped', 'skipped']);
  });

  it('counts a refused row as left in place', () => {
    const r = book();
    fixed('Exam', 7, 19);
    expect(clear(r.task.id, 'next-weekday')).toEqual({ moved: 0, left: 1, skipped: 0 });
    expect(spans(r)).toEqual(['17:15-18:00', '18:00-21:00']);
  });
});
