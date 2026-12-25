// Carry forward asks first (design/CARRY-FORWARD-2026-12.md §1, §3, §4).
import { describe, it, expect, beforeEach } from 'vitest';
import {
  Schedule, Task, addDays, applyCarry, carryCandidates, carryOver, carryTarget, letThemGo, placeTimedActivity, resetIds, travelFor,
} from '../src/core/index.js';
import { decodeEvent, encodeTask } from '../src/core/googleEncode.js';

const MON = new Date(2026, 6, 6); // the week being carried from
const NEXT = addDays(MON, 7);
const at = (d, h = 10, mi = 0) => { const x = addDays(MON, d); x.setHours(h, mi, 0, 0); return x; };
const SUN = at(6, 20);
let s;
beforeEach(() => { resetIds(); s = new Schedule({}); });
const flex = (title, d, over = {}) => s.addFlexible({ title, tags: [], startTime: at(d), endTime: at(d, 11), ...over });
const fix = (title, d, over = {}) => s.addFixed({ title, tags: [], startTime: at(d), endTime: at(d, 11), ...over });
const pick = (...pairs) => Object.fromEntries(pairs.map(([t, choice]) => [t.id, { choice, type: t.type }]));
const titles = (list) => list.map((t) => t.title);
const listed = (now = SUN) => { const c = carryCandidates(s, MON, now); return [titles(c.flexible), titles(c.fixed), titles(c.missed)]; };
const reload = () => { s = Schedule.fromJSON(JSON.parse(JSON.stringify(s.toJSON()))); };

describe('what is listed', () => {
  it('sorts by type and start, and a pinned flexible task is flexible', () => {
    flex('B', 2); flex('A', 1, { pinned: true }); fix('Dentist', 0);
    flex('Late', 0, { deadline: at(3) });
    flex('Done', 0, { completion: 'done' }); flex('Not yet', 6, { startTime: at(6, 21), endTime: at(6, 22) }); flex('Elsewhere', 8);
    expect(listed()).toEqual([['A', 'B'], ['Dentist'], ['Late']]);
  });

  it('never lists or moves bookings, travel, routine steps, repeats or projects, nor flags them', () => {
    s.addActivity({ label: 'Class', tags: [], travelMin: 30, times: [{ day: 'mon', start: '18:00', end: '20:00' }] });
    const { task: class_ } = placeTimedActivity(s, s.activities[0].id, at(0, 12), { sessionStart: at(0, 18) });
    class_.deadline = at(2);
    flex('Wash', 1, { routineId: 'r1', stepIndex: 0 });
    fix('Repeat', 1, { recurrence: { periods: [{ windows: [{ day: 'tue', start: '10:00', end: '11:00' }], interval: 1, effectiveFrom: null, effectiveUntil: null }], anchorDate: MON, exceptions: [] } });
    flex('Project', 1, { chunking: { totalMinutes: 60, minChunk: 30, maxChunk: 60, range: { from: MON, until: at(5) } } });
    const before = s.tasks.map((t) => [t.id, +t.startTime, t.missedDeadline]);
    expect(travelFor(s, class_.id)).toBeTruthy();
    expect(listed()).toEqual([[], [], []]);
    s.carryOver(MON, NEXT, { now: SUN });
    s.carryOver(MON, NEXT, { now: SUN, ids: s.tasks.map((t) => t.id) });
    expect(s.tasks.map((t) => [t.id, +t.startTime, t.missedDeadline])).toEqual(before);
  });

  it('a booking with only a place is an ordinary task', () => {
    fix('Museum', 1, { outing: { place: 'Main St', notes: '' } });
    expect(listed()[1]).toEqual(['Museum']);
  });
});

describe('answers', () => {
  it('the defaults on flexible tasks give the week that carrying over always gave', () => {
    // Recorded from the code before this change, in both time zones.
    [['Read', 0, 10, 60], ['Laundry', 1, 14, 90], ['Email', 2, 9, 30], ['Sketch', 4, 16, 120], ['Call', 5, 11, 45]].forEach(([title, d, h, len]) => {
      flex(title, d, { startTime: at(d, h), endTime: new Date(+at(d, h) + len * 60000) });
    });
    fix('Class', 7, { startTime: at(7, 10), endTime: at(7, 12) });
    const { flexible } = carryCandidates(s, MON, SUN);
    applyCarry(s, MON, NEXT, pick(...flexible.map((t) => [t, 'move'])), { now: SUN });
    expect(s.tasks.map((t) => [t.title, (t.startTime - NEXT) / 60000, t.schedulingWarning])).toEqual([
      ['Read', 1920, false], ['Laundry', 3360, false], ['Email', 4800, false], ['Sketch', 6240, false], ['Call', 480, false], ['Class', 600, false],
    ]);
  });

  it.each(['flexible', 'fixed'])('move, leave and did it, for a %s task', (type) => {
    const make = type === 'fixed' ? fix : flex;
    const [a, b, c] = [make('A', 0), make('B', 1), make('C', 2)];
    const r = applyCarry(s, MON, NEXT, pick([a, 'move'], [b, 'leave'], [c, 'done']), { now: SUN });
    expect([titles(r.carried), titles(r.left), titles(r.done), r.missedDeadline, r.gone]).toEqual([['A'], ['B'], ['C'], [], 0]);
    expect(a.startTime >= NEXT && a.type === type && a.history.carriedCount === 1).toBe(true);
    expect([b.leftOn, +b.startTime, b.completion]).toEqual(['2026-07-07', +at(1), null]);
    expect([c.completion, +c.startTime]).toEqual(['done', +at(2)]);
    reload();
    expect(listed()).toEqual([[], [], []]);
    // Still unmarked after its new week: asked about again.
    const again = carryCandidates(s, NEXT, addDays(NEXT, 8));
    expect(titles(again[type])).toEqual(['A']);
  });

  it('a left task moved to another day is an ordinary task again, and back on its day is not', () => {
    const t = flex('A', 0);
    applyCarry(s, MON, NEXT, pick([t, 'leave']), { now: SUN });
    s.updateTask(t.id, { startTime: at(1), endTime: at(1, 11) });
    expect(listed()[0]).toEqual(['A']);
    s.updateTask(t.id, { startTime: at(0, 15), endTime: at(0, 16) });
    expect(listed()[0]).toEqual([]);
  });

  it('a left task whose deadline then passes is not flagged', () => {
    const t = flex('A', 0, { deadline: at(7) });
    applyCarry(s, MON, NEXT, pick([t, 'leave']), { now: SUN });
    applyCarry(s, MON, NEXT, {}, { now: at(8) });
    expect([t.missedDeadline, listed(at(8))[2]]).toEqual([false, []]);
  });

  it('no moves at all still flags a missed deadline', () => {
    const t = flex('Late', 0, { deadline: at(3) });
    expect(titles(applyCarry(s, MON, NEXT, {}, { now: SUN }).missedDeadline)).toEqual(['Late']);
    expect([t.missedDeadline, +t.startTime]).toEqual([true, +at(0)]);
  });

  it('without ids, carryOver moves no appointment', () => {
    const [a, b] = [fix('A', 0), flex('B', 1)];
    expect(titles(carryOver(s, MON, NEXT, { now: SUN }).carried)).toEqual(['B']);
    expect([+a.startTime, b.startTime >= NEXT]).toEqual([+at(0), true]);
    expect(carryOver(s, MON, NEXT, { now: SUN, ids: [] }).carried).toEqual([]);
  });

  it('"Let them go" still marks everything unmarked, answered or not', () => {
    const [a, b] = [flex('A', 0), fix('B', 1)];
    applyCarry(s, MON, NEXT, pick([a, 'leave']), { now: SUN });
    expect(titles(letThemGo(s, MON, { now: SUN }))).toEqual(['A', 'B']);
    expect(b.completion).toBe('skipped');
  });
});

describe('all fixed appointments', () => {
  it('leaves every one except those done, remembers it, and can be asked again', () => {
    const [a, b, c] = [fix('A', 0), fix('B', 1), flex('C', 2)];
    const late = fix('Late', 0, { deadline: at(3) });
    applyCarry(s, MON, NEXT, pick([a, 'move'], [b, 'done'], [c, 'move']), { now: SUN, leaveAllFixed: true });
    expect([a.leftOn, b.completion, c.startTime >= NEXT, late.missedDeadline]).toEqual(['2026-07-06', 'done', true, true]);
    expect(s.config.carry).toEqual({ leaveFixed: true });
    const d = fix('D', 3);
    reload();
    expect(listed()[1]).toEqual([]);
    applyCarry(s, MON, NEXT, {}, { now: SUN, leaveAllFixed: false });
    expect(s.config.carry).toEqual({ leaveFixed: true });
    delete s.config.carry;
    expect(listed()[1]).toEqual([d.title]);
  });

  it('arriving while the list is open keeps the answers, and a move becomes a leave', () => {
    const [a, b, c] = [fix('A', 0), fix('B', 1), fix('C', 2)];
    s.config.carry = { leaveFixed: true };
    const r = applyCarry(s, MON, NEXT, pick([a, 'move'], [b, 'done'], [c, 'leave']), { now: SUN });
    expect([titles(r.left), titles(r.done), r.carried, r.gone]).toEqual([['A', 'C'], ['B'], [], 0]);
  });

  it.each([{ leaveFixed: 'yes' }, 'x', null])('ignores a setting of %j', (carry) => {
    s.config.carry = carry;
    fix('A', 0);
    expect(listed()[1]).toEqual(['A']);
  });
});

describe('time and change', () => {
  it('never lands in the past: this week on a Thursday, with odd seconds', () => {
    const now = at(10, 13, 2); now.setSeconds(40);
    const a = flex('A', 0); const b = fix('B', 1);
    applyCarry(s, MON, NEXT, pick([a, 'move'], [b, 'move']), { now });
    for (const t of [a, b]) {
      expect(t.startTime >= at(10, 13, 5) && t.startTime < addDays(NEXT, 7)).toBe(true);
      expect(t.startTime.getMinutes() % 5).toBe(0);
    }
  });

  it('not even when nothing fits, for a fixed task', () => {
    for (let d = 7; d < 14; d += 1) fix(`Full ${d}`, d, { startTime: at(d, 0), endTime: at(d, 23, 59) });
    const a = fix('A', 0);
    applyCarry(s, MON, NEXT, pick([a, 'move']), { now: at(10, 13, 2) });
    expect(a.startTime >= at(10, 13, 5)).toBe(true);
    expect([a.schedulingWarning, a.type]).toEqual([true, 'fixed']);
  });

  it('a target week that is over becomes the current one, across Sunday midnight too', () => {
    expect(+carryTarget(NEXT, at(24, 9))).toBe(+at(21, 0));
    expect(+carryTarget(NEXT, at(13, 23, 54))).toBe(+NEXT);
    expect(+carryTarget(NEXT, at(13, 23, 57))).toBe(+at(14, 0));
    const a = flex('A', 0);
    applyCarry(s, MON, NEXT, pick([a, 'move']), { now: at(14, 9) });
    expect(a.startTime >= at(14, 9) && a.startTime < at(21, 0)).toBe(true);
  });

  it('counts what was marked, moved, deleted or changed type meanwhile, and leaves new arrivals', () => {
    const [a, b, c, d] = [flex('A', 0), flex('B', 1), flex('C', 2), flex('D', 3)];
    const choices = pick([a, 'move'], [b, 'leave'], [c, 'done'], [d, 'move']);
    s.updateTask(a.id, { completion: 'done' });
    s.updateTask(b.id, { startTime: at(9), endTime: at(9, 11) });
    s.removeTask(c.id);
    s.updateTask(d.id, { type: 'fixed' });
    const e = flex('E', 4);
    const r = applyCarry(s, MON, NEXT, choices, { now: SUN });
    expect([r.gone, r.carried, r.left, r.done]).toEqual([4, [], [], []]);
    expect([b.leftOn, +d.startTime, +e.startTime]).toEqual([null, +at(3), +at(4)]);
  });

  it('a deadline that passed meanwhile: leave and did it hold, a move becomes missed', () => {
    const [a, b, c] = [0, 1, 2].map((d) => flex('ABC'[d], d, { deadline: at(6, 21) }));
    const r = applyCarry(s, MON, NEXT, pick([a, 'move'], [b, 'leave'], [c, 'done']), { now: at(6, 22) });
    expect([titles(r.missedDeadline), titles(r.left), titles(r.done), r.carried, r.gone]).toEqual([['A'], ['B'], ['C'], [], 0]);
  });
});

describe('what is saved', () => {
  it('nothing until it is used; then it survives saving and Google', () => {
    const t = flex('A', 0);
    expect(JSON.stringify(s.toJSON())).not.toMatch(/leftOn|"carry"/);
    applyCarry(s, MON, NEXT, pick([t, 'leave']), { now: SUN });
    reload();
    expect(s.tasks[0].leftOn).toBe('2026-07-06');
    expect(decodeEvent(encodeTask(s.tasks[0])).task.leftOn).toBe('2026-07-06');
  });

  it('is not copied, not editable, and a bad date is dropped', () => {
    const t = flex('A', 0);
    t.leftOn = '2026-07-06';
    expect(t.duplicate().leftOn).toBeNull();
    s.updateTask(t.id, { leftOn: '2026-07-09' });
    expect(t.leftOn).toBe('2026-07-06');
    for (const leftOn of ['2026-02-31', '7/6/2026', 5, {}, true]) expect(new Task({ ...t.toJSON(), startTime: at(0), endTime: at(0, 11), leftOn }).leftOn).toBeNull();
  });
});
