// When events happen, when they are offered, and what is stored
// (design/EVENTS-2026-12.md §1, §3-§5). The pair itself is in outing.test.js.
import { describe, it, expect, beforeEach } from 'vitest';
import {
  Activity, Schedule, Todo, resetIds, sessionsOn, timedActivities, upcomingEvents, placeTimedActivity, currentOpening, dateKey, formatHHMM, addDays,
} from '../src/core/index.js';
import { encodeTask, decodeEvent } from '../src/core/googleEncode.js';
import { encodeLibrary, decodeLibrary, libraryFrom } from '../src/core/googleLibrary.js';
import { applyLibraryMerge } from '../src/core/libraryMerge.js';

const at = (d, h = 0, mi = 0) => new Date(2027, 0, 4 + d, h, mi); // Mon 4 Jan 2027
let s;
beforeEach(() => { resetIds(); s = new Schedule({}); });
const EVERYTHING = {
  label: 'Class', tags: ['fun'], travelMin: 45, place: 'Hall, Park St', notes: 'Bring water', openHours: true,
  times: [{ day: 'thu', start: '19:30', end: '22:00', weeks: [2, 'last'] }],
  dates: [{ date: '2027-02-01', start: '18:00', end: '21:00' }],
  timesFrom: '2027-01-10', timesUntil: '2027-05-01',
};
const starts = (a, from, days) => Array.from({ length: days }, (_, i) => dateKey(addDays(from, i))).filter((k) => sessionsOn(a, k).length);

describe('patterns', () => {
  const monthly = (weeks, from, days, over = {}) => starts(new Activity({ label: 'A', times: [{ day: 'thu', start: '19:00', end: '20:00', weeks }], ...over }), from, days);
  const JAN = new Date(2027, 0, 1); const APR = new Date(2027, 3, 1);

  it('nth and last, in months with four and with five', () => {
    // January 2027 has four Thursdays, April has five.
    expect(monthly([1], JAN, 31)).toEqual(['2027-01-07']);
    expect(monthly([2, 4], JAN, 31)).toEqual(['2027-01-14', '2027-01-28']);
    expect(monthly([5], JAN, 31)).toEqual([]);
    expect(monthly(['last'], JAN, 31)).toEqual(['2027-01-28']);
    expect(monthly([5], APR, 30)).toEqual(['2027-04-29']);
    expect(monthly(['last'], APR, 30)).toEqual(['2027-04-29']);
    expect(monthly([4], APR, 30)).toEqual(['2027-04-22']);
    expect(sessionsOn(new Activity({ label: 'A', times: [{ day: 'thu', start: '19:00', end: '20:00', weeks: [4, 'last'] }] }), '2027-01-28')).toHaveLength(1);
  });

  it('first and last dates are inclusive, and do not limit one-time dates', () => {
    const range = { timesFrom: '2027-01-14', timesUntil: '2027-01-21', dates: [{ date: '2027-01-30', start: '10:00', end: '11:00' }] };
    expect(monthly(undefined, JAN, 31, range)).toEqual(['2027-01-14', '2027-01-21', '2027-01-30']);
  });

  it('two sessions on one day are in order, and one past midnight ends the next day', () => {
    const a = new Activity({ label: 'A', times: [{ day: 'mon', start: '21:00', end: '01:00' }, { day: 'mon', start: '10:00', end: '11:00' }] });
    expect(sessionsOn(a, '2027-01-04').map((x) => x.end)).toEqual([at(0, 11), at(1, 1)]);
  });
});

describe('what is stored', () => {
  it('every new field survives save, sync and library merge', () => {
    s.addBucket({ label: 'People', tags: ['fun'] });
    const a = s.addActivity({ ...EVERYTHING, bucketId: s.buckets[0].id });
    const json = a.toJSON();
    expect(json).toMatchObject(EVERYTHING);
    expect(Schedule.fromJSON(JSON.parse(JSON.stringify(s.toJSON()))).activities[0].toJSON()).toEqual(json);
    const back = decodeLibrary(encodeLibrary(s.toJSON()));
    expect(back.library.activities).toEqual(libraryFrom(s.toJSON()).activities);

    const other = new Schedule({});
    other.addBucket({ label: 'People', tags: ['fun'] });
    applyLibraryMerge(other, s.toJSON());
    const { id: _a, bucketId: _b, ...copied } = other.activities[0].toJSON();
    const { id: _c, bucketId: _d, ...original } = json;
    expect(copied).toEqual(original);
  });

  it('bad values are dropped, the same at both doors', () => {
    const bad = {
      times: [{ day: 'thu', start: '19:00', end: '20:00', weeks: [6, 'x'] }, { day: 'fri', start: '19:00', end: '20:00', weeks: ['last', 2, 2, 9] }, { day: 'sat', start: '19:00', end: '20:00', weeks: [5, 4, 3, 2, 1] }],
      dates: [{ date: '2027-02-30', start: '19:00', end: '20:00' }, { date: '2027-02-01', start: '19:00', end: '19:00' }],
      timesFrom: '2027-05-01', timesUntil: '2027-01-01', travelMin: 9999, place: '  ', notes: 'x'.repeat(900),
    };
    const made = new Activity({ label: 'A', id: 'a', ...bad }).toJSON();
    expect(made.times).toEqual([{ day: 'fri', start: '19:00', end: '20:00', weeks: [2, 'last'] }, { day: 'sat', start: '19:00', end: '20:00' }]);
    expect(made).toMatchObject({ timesFrom: '2027-05-01', travelMin: 600 });
    expect(made.notes).toHaveLength(500);
    expect(['dates', 'timesUntil', 'place', 'openHours'].filter((k) => k in made)).toEqual([]);
    const a = s.addActivity({ label: 'A' });
    s.updateActivity(a.id, bad);
    expect({ ...a.toJSON(), id: 'a', tags: [] }).toEqual({ ...made, tags: [] });
    s.updateActivity(a.id, { travelMin: -3 });
    expect(a.travelMin).toBe(0);
  });

  it('dates survive without rows; open hours do not; a todo carries none of it', () => {
    const a = s.addActivity(EVERYTHING);
    s.updateActivity(a.id, { times: null, dates: null });
    expect(a).toMatchObject({ hasRows: false, openHours: false, timesFrom: '2027-01-10', timesUntil: '2027-05-01' });
    const todo = Object.keys(new Todo(EVERYTHING).toJSON());
    expect(todo.filter((k) => /times|dates|open|place|notes/.test(k))).toEqual([]);
  });
});

describe('Google', () => {
  it('writes place, hours and notes, and reads the booking back whole', () => {
    s.addActivity({ ...EVERYTHING, openHours: false });
    const { task, displaced } = placeTimedActivity(s, s.activities[0].id, at(8, 9), { sessionStart: at(10, 19, 30) });
    expect(displaced).toEqual([]);
    const travel = s.tasks.find((t) => t.travelTo);
    const event = encodeTask(task);
    expect(event.location).toBe('Hall, Park St');
    expect(event.description.split('\n').slice(1, 4)).toEqual(['Runs 19:30–22:00', 'Bring water', `Code: ${task.id}`]);
    expect(encodeTask(travel).location).toBe('Hall, Park St');
    for (const t of [task, travel]) {
      const back = decodeEvent(encodeTask(t));
      expect(back.editedInGoogle).toBe(false);
      expect(back.task).toEqual(t.toJSON());
    }
    const moved = encodeTask(task);
    moved.end.dateTime = at(10, 21).toISOString();
    expect(decodeEvent(moved).editedInGoogle).toBe(true);
  });

  it('an ordinary task is encoded with nothing extra', () => {
    const e = encodeTask(s.addFixed({ title: 'Dentist', tags: [], details: 'Floor 2', startTime: at(0, 9), endTime: at(0, 10) }));
    expect(e).not.toHaveProperty('location');
    expect(e.description).not.toMatch(/Floor 2|Runs/);
    expect(Object.keys(e.extendedProperties.private)).not.toContain('sc.t');
  });
});

describe('offers today', () => {
  const event = (over) => s.addActivity({ label: 'Class', tags: ['fun'], times: [{ day: 'mon', start: '18:00', end: '21:00' }], ...over });
  const offered = (h, mi) => timedActivities(s, at(0, h, mi)).length > 0;

  it('closes 90 minutes before the end, or when it is time to leave if that is later', () => {
    event({ travelMin: 45 });
    expect([offered(19, 29), offered(19, 30)]).toEqual([true, false]);
    s = new Schedule({});
    event({ travelMin: 30, times: [{ day: 'mon', start: '18:00', end: '19:00' }] });
    expect([offered(17, 29), offered(17, 30)]).toEqual([true, false]);
  });
  it('follows a typed cutoff exactly', () => {
    event({ travelMin: 0, hideBeforeEndMin: 20 });
    expect([offered(20, 39), offered(20, 40)]).toEqual([true, false]);
  });
  it('says when to leave and arrive, and what is in the way of either', () => {
    event({ travelMin: 45 });
    s.addFlexible({ title: 'Reading', tags: [], startTime: at(0, 17, 30), endTime: at(0, 18), completion: null });
    const [e] = timedActivities(s, at(0, 9));
    expect([formatHHMM(e.leaveAt), formatHHMM(e.arriveAt), e.clash]).toEqual(['17:15', '18:00', { movable: true, titles: ['Reading'] }]);
  });

  const museum = (over) => s.addActivity({
    label: 'Museum', openHours: true, travelMin: 30, durationMin: 60, durationMax: 120, times: [{ day: 'mon', start: '12:00', end: '17:00' }], ...over,
  });
  const suggest = (now) => s.suggestActivities(now, { opening: currentOpening(s, now) });
  const pool = (h, mi = 0) => suggest(at(0, h, mi)).map((p) => p.activity.label);
  it('offers an open-hours place only when you would arrive in time to stay', () => {
    museum();
    expect(pool(11)).toEqual([]); // would arrive at 11:30, before it opens
    expect(pool(11, 30)).toEqual(['Museum']);
    expect(pool(15, 30)).toEqual(['Museum']); // arrive 16:00, one hour left
    expect(pool(15, 31)).toEqual([]);
    expect(timedActivities(s, at(0, 13))).toEqual([]);
    s.addFixed({ title: 'Call', tags: [], startTime: at(0, 14), endTime: at(0, 15) });
    expect(pool(12, 30)).toEqual(['Museum']);
    expect(pool(12, 31)).toEqual([]); // no room for travel and an hour before the call
  });

  it('with no rows, offers it between its dates only, and counts travel', () => {
    const a = s.addActivity({ label: 'Skating', travelMin: 40, durationMin: 60, durationMax: 90, timesFrom: '2027-01-04', timesUntil: '2027-01-05' });
    const on = (d) => suggest(at(d, 10)).length > 0;
    expect([on(-1), on(0), on(1), on(2)]).toEqual([false, true, true, false]);
    const opening = { start: at(0, 10), end: at(0, 11, 39), minutes: 99 };
    expect(s.suggestActivities(at(0, 10), { opening })).toEqual([]);
    const r = s.placeActivity(a, at(0, 10), 120, { now: at(0, 10) });
    expect([formatHHMM(r.task.startTime), r.task.getDuration(), r.task.type]).toEqual(['10:40', 80, 'fixed']);
  });

  it('a routine with travel is offered and booked as before', () => {
    const a = s.addActivity({ label: 'Laundry', isRoutine: true, travelMin: 20, steps: [{ label: 'Wash', kind: 'active', durationMin: 15 }, { label: 'Dry', kind: 'active', durationMin: 15 }] });
    const before = currentOpening(s, at(0, 10));
    const r = s.placeActivity(a, before.start, before.minutes, { now: at(0, 10) });
    expect(s.tasks.every((t) => !t.outing && !t.travelTo)).toBe(true);
    expect(r.gone).toBeUndefined();
  });
});

describe('Coming up', () => {
  const NOW = at(0, 9);
  const daily = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((day) => ({ day, start: '18:00', end: '20:00' }));
  const list = () => upcomingEvents(s, NOW);

  it('runs from tomorrow to 7 days ahead', () => {
    s.addActivity({ label: 'Class', times: daily });
    expect(list().map((e) => dateKey(e.start))).toEqual([1, 2, 3, 4, 5, 6, 7].map((d) => dateKey(at(d))));
  });

  it('lists an open-hours place only when it is rare', () => {
    s.addActivity({ label: 'Everyday', openHours: true, times: daily });
    s.addActivity({ label: 'Free day', openHours: true, dates: [{ date: '2027-01-09', start: '10:00', end: '17:00' }], durationMax: 90, travelMin: 30 });
    s.addActivity({ label: 'Second Thursday', openHours: true, times: [{ day: 'thu', start: '17:00', end: '21:00', weeks: [1] }] });
    expect(list().map((e) => e.activity.label)).toEqual(['Second Thursday', 'Free day']);
    const { task } = placeTimedActivity(s, s.activities[1].id, NOW, { sessionStart: at(5, 10) });
    expect([formatHHMM(task.startTime), formatHHMM(task.endTime), task.outing.stayMin]).toEqual(['10:00', '11:30', 90]);
  });

  it('books that session with its travel, and marks only that one as booked', () => {
    const a = s.addActivity({ label: 'Class', travelMin: 30, times: [{ day: 'wed', start: '10:00', end: '11:00' }, { day: 'wed', start: '18:00', end: '20:00' }, { day: 'thu', start: '18:00', end: '20:00' }] });
    const reading = s.addFlexible({ title: 'Reading', tags: [], startTime: at(2, 17, 30), endTime: at(2, 18, 30), completion: null });
    expect(list()[1].clash).toEqual({ movable: true, titles: ['Reading'] });
    expect(placeTimedActivity(s, a.id, NOW, { sessionStart: at(2, 18) }).displaced).toEqual([reading]);
    expect(list().map((e) => e.booked)).toEqual([false, true, false]);
    expect(list()[1].clash).toBeNull();
  });

  it('names what cannot move, fixed or repeating, and a refusal changes nothing', () => {
    const a = s.addActivity({ label: 'Class', travelMin: 30, times: daily.slice(1, 3) });
    s.addFixed({ title: 'Dentist', tags: [], startTime: at(1, 17, 30), endTime: at(1, 18) });
    const gym = s.addFixed({ title: 'Gym', tags: [], startTime: at(2, 19), endTime: at(2, 20) });
    gym.recurrence = { periods: [{ effectiveFrom: at(0), effectiveUntil: null, interval: 1, windows: [{ day: 'wed', start: '19:00', end: '20:00' }] }], exceptions: [] };
    expect(list().map((e) => e.clash)).toEqual([{ movable: false, titles: ['Dentist'] }, { movable: false, titles: ['Gym'] }]);
    const before = JSON.stringify(s.toJSON());
    for (const d of [1, 2]) expect(placeTimedActivity(s, a.id, NOW, { sessionStart: at(d, 18) })).toMatchObject({ task: null, rejected: true });
    expect(JSON.stringify(s.toJSON())).toBe(before);
    expect(placeTimedActivity(s, a.id, NOW, { sessionStart: at(3, 18) }).gone).toBe(true);
  });
});
