// An event and its travel through Google and a second device
// (design/EVENTS-2026-12.md §2, Sync). The calendar is an in-memory fake.
import { describe, it, expect, beforeEach } from 'vitest';
import {
  Schedule, resetIds, placeTimedActivity, moveOuting, resizeOuting, removeOuting, outingSpans, travelFor, formatHHMM,
} from '../src/core/index.js';
import {
  planSync, advanceState, emptyState, outsideEdits, seedBaseline, baselineAfterPass, recordLocalHalf, markDirty,
} from '../src/core/syncPlan.js';
import { pull, applyPlan } from '../src/ui/googleSync.js';
import { applyLocal, needsRepair, repairAfterSync } from '../src/ui/useGoogleSync.js';

const at = (h, mi = 0) => new Date(2027, 0, 4, h, mi); // Mon 4 Jan 2027
const NOW = at(8);

let events; let clock; let laptop; let phone;
const stamp = () => { clock += 1000; return new Date(clock).toISOString(); };
const api = {
  listAll: async () => [...events.values()].map((e) => structuredClone(e)),
  insert: async (_c, body) => { const id = `ev${events.size + 1}-${clock}`; events.set(id, { ...body, id, updated: stamp() }); return events.get(id); },
  // As Google does: private properties an update leaves out are KEPT.
  patch: async (_c, id, body) => {
    const was = events.get(id);
    const kept = { ...was.extendedProperties?.private, ...body.extendedProperties?.private };
    events.set(id, { ...was, ...body, extendedProperties: { private: kept }, updated: stamp() });
    return events.get(id);
  },
  remove: async (_c, id) => { events.delete(id); },
};
const device = () => ({ s: new Schedule({}), state: emptyState(), baseline: null });

/** One pass, in the order `useGoogleSync` does it. Returns how much it did;
 *  the app syncs again after any change, so a caller goes on until that is 0. */
async function sync(d, { only = null } = {}) {
  const remote = await pull(api, 'cal');
  const tasks = only ? remote.tasks.filter((r) => only(r.task)) : remote.tasks;
  d.baseline ??= seedBaseline(d.state.seen, tasks, d.state);
  d.state = markDirty(d.state, d.s.toJSON().tasks, clock);
  const plan = planSync(d.s.toJSON().tasks, tasks, d.state, { changedOutside: outsideEdits(d.baseline, tasks) });
  const applied = await applyPlan(api, 'cal', plan, {});
  const before = outingSpans(d.s);
  applyLocal(d.s, plan);
  d.state = advanceState(d.state, applied, clock);
  d.state.entries = recordLocalHalf(d.state.entries, plan, (id) => d.s.tasks.find((t) => t.id === id)?.toJSON() ?? null, { onlyNew: true });
  d.baseline = baselineAfterPass(tasks, applied.wrote);
  const repair = needsRepair(d.s, before, plan);
  if (repair) d.state.entries = repairAfterSync(d.s, before, plan, tasks, d.state.entries);
  return repair + applied.synced.length + applied.forgotten.length + plan.adopt.length + plan.deleteLocal.length;
}
const settle = async () => {
  for (let i = 0; i < 8; i += 1) if ((await sync(laptop)) + (await sync(phone)) === 0) return;
  throw new Error('the two devices never settled');
};
const pair = (d) => {
  const task = d.s.tasks.find((t) => t.outing); const travel = task && travelFor(d.s, task.id);
  return { task, travel };
};
const show = (d) => { const { task, travel } = pair(d); return [travel, task].map((t) => t && `${formatHHMM(t.startTime)}-${formatHHMM(t.endTime)}`); };
/** Edit an event the way a person does in Google Calendar. */
const inGoogle = (title, change) => {
  const [id, ev] = [...events].find(([, e]) => e.summary === title);
  if (change === null) { events.delete(id); return; }
  const { start, end, ...rest } = change;
  events.set(id, { ...ev, ...rest, ...(start ? { start: { dateTime: start.toISOString() } } : {}), ...(end ? { end: { dateTime: end.toISOString() } } : {}), updated: stamp() });
};
const both = (want) => { expect(show(laptop)).toEqual(want); expect(show(phone)).toEqual(want); };

const start = async (over = {}) => {
  const a = laptop.s.addActivity({ label: 'Class', tags: [], travelMin: 45, times: [{ day: 'mon', start: '18:00', end: '21:00' }], ...over });
  if (a.openHours) laptop.s.placeActivity(a, at(10), 150, { now: NOW });
  else placeTimedActivity(laptop.s, a.id, NOW);
  await settle();
};
beforeEach(() => { resetIds(); events = new Map(); clock = NOW.getTime(); laptop = device(); phone = device(); });

describe('changed in Google', () => {
  it('the event moved: it keeps the times set there, and travel follows', async () => {
    await start();
    inGoogle('Class', { start: at(19), end: at(22) });
    await settle();
    both(['18:15-19:00', '19:00-22:00']);
  });

  it('travel moved later, then back', async () => {
    await start();
    inGoogle('Travel to Class', { start: at(19), end: at(19, 45) });
    await settle();
    both(['19:00-19:45', '19:45-21:00']);
    inGoogle('Travel to Class', { start: at(17, 15), end: at(18) });
    await settle();
    both(['17:15-18:00', '18:00-21:00']);
  });

  it('one edge at a time: a later event start opens a gap, and longer travel pushes the event', async () => {
    await start();
    inGoogle('Class', { start: at(19) });
    await settle();
    both(['17:15-18:00', '19:00-21:00']);
    inGoogle('Travel to Class', { end: at(19, 30) });
    await settle();
    both(['17:15-19:30', '19:30-21:00']);
    expect(pair(phone).task.outing.travelMin).toBe(135);
  });

  it('both moved: both stay, unless travel would end after the event starts', async () => {
    await start();
    inGoogle('Class', { start: at(18, 30), end: at(21) });
    inGoogle('Travel to Class', { start: at(16), end: at(16, 45) });
    await settle();
    both(['16:00-16:45', '18:30-21:00']);
    inGoogle('Class', { start: at(18), end: at(21) });
    inGoogle('Travel to Class', { start: at(17, 45), end: at(18, 30) });
    await settle();
    both(['17:15-18:00', '18:00-21:00']);
  });

  it('an end or a travel length changed by hand is remembered', async () => {
    await start();
    inGoogle('Class', { end: at(20) });
    inGoogle('Travel to Class', { start: at(17) });
    await settle();
    both(['17:00-18:00', '18:00-20:00']);
    expect(pair(phone).task.outing).toMatchObject({ endAt: at(20).getTime(), travelMin: 60 });
  });

  it('the event deleted takes its travel; travel deleted leaves the event; a rename of travel is undone', async () => {
    await start();
    inGoogle('Travel to Class', { summary: 'Bus' });
    await settle();
    expect(pair(phone).travel.title).toBe('Travel to Class');
    expect([...events.values()].map((e) => e.summary).sort()).toEqual(['Class', 'Travel to Class']);
    inGoogle('Travel to Class', null);
    await settle();
    both([null, '18:00-21:00']);
    expect(pair(laptop).task.outing.travelMin).toBe(0);
    laptop.s.addFixed({ title: 'Other', tags: [], startTime: at(9), endTime: at(10) });
    await start({ label: 'Second', times: [{ day: 'mon', start: '12:00', end: '14:00' }] });
    inGoogle('Second', null);
    await settle();
    expect(phone.s.tasks.map((t) => t.title).sort()).toEqual(['Class', 'Other']);
  });
});

describe('changed on another device', () => {
  it('a push for lateness is not mistaken for a hand edit', async () => {
    await start();
    const { travel, task } = pair(phone);
    resizeOuting(phone.s, task.id, 'end', at(20), { now: NOW });
    await settle();
    moveOuting(phone.s, travel.id, at(19, 5), { now: NOW }); // under 15 minutes to 20:00, so to 21:00
    await settle();
    both(['19:05-19:50', '19:50-21:00']);
    expect(pair(laptop).task.outing.endAt).toBe(at(20).getTime());
    moveOuting(laptop.s, travel.id, at(17, 15), { now: NOW });
    await settle();
    both(['17:15-18:00', '18:00-20:00']);
  });

  it('nor is a visit cut at closing, or an event ticked early', async () => {
    await start({ openHours: true, travelMin: 30, durationMin: 60, durationMax: 120, times: [{ day: 'mon', start: '10:00', end: '17:00' }] });
    both(['10:00-10:30', '10:30-12:30']);
    moveOuting(phone.s, pair(phone).task.id, at(16), { now: NOW });
    await settle();
    both(['15:30-16:00', '16:00-17:00']);
    moveOuting(laptop.s, pair(laptop).task.id, at(11), { now: NOW });
    await settle();
    both(['10:30-11:00', '11:00-13:00']);
    laptop.s.updateTask(pair(laptop).task.id, { completion: 'done', endTime: at(12) });
    await settle();
    expect(pair(phone).task.outing.stayMin).toBe(120);
    expect(pair(phone).travel.completion).toBe('done');
  });

  it('a pair that arrives in two passes is left alone until both are here', async () => {
    const a = laptop.s.addActivity({ label: 'Class', tags: [], travelMin: 45, times: [{ day: 'mon', start: '18:00', end: '21:00' }] });
    placeTimedActivity(laptop.s, a.id, NOW);
    await sync(laptop);
    await sync(phone, { only: (t) => !t.travelTo });
    expect(pair(phone).task.outing.travelMin).toBe(45);
    await settle();
    both(['17:15-18:00', '18:00-21:00']);
  });

  it.each([true, false])('each half moved on a different device before either synced (laptop first: %s)', async (laptopFirst) => {
    await start();
    moveOuting(laptop.s, pair(laptop).task.id, at(16), { now: NOW });
    clock += 60000;
    moveOuting(phone.s, pair(phone).travel.id, at(16, 30), { now: NOW });
    await sync(laptopFirst ? laptop : phone);
    await settle();
    both(['15:15-16:00', '16:00-19:00']);
  });

  it('a booking left with only its place still settles when moved', async () => {
    const a = laptop.s.addActivity({ label: 'Museum', tags: [], travelMin: 45, place: 'Main St' });
    laptop.s.placeActivity(a, at(10), 150, { now: NOW });
    await settle();
    removeOuting(laptop.s, pair(laptop).travel.id);
    await settle();
    const { task } = pair(laptop);
    laptop.s.updateTask(task.id, { startTime: at(14), endTime: at(15) });
    await settle();
    both([null, '14:00-15:00']);
    inGoogle('Museum', { start: at(16), end: at(17) });
    await settle();
    both([null, '16:00-17:00']);
  });

  it('ticking early is not an edit in Google, though Google drops the milliseconds', async () => {
    await start();
    laptop.s.updateTask(pair(laptop).task.id, { completion: 'done', endTime: new Date(+at(20, 7) + 33512) });
    await sync(laptop);
    for (const e of events.values()) e.end.dateTime = e.end.dateTime.replace(/\.\d+Z/, 'Z');
    await settle();
    expect(pair(phone).task.outing.endAt).toBeNull();
    expect(pair(laptop).task.outing.endAt).toBeNull();
  });

  it('a deletion reaches the other device as a pair', async () => {
    await start();
    removeOuting(phone.s, pair(phone).task.id);
    await settle();
    expect([laptop.s.tasks, phone.s.tasks]).toEqual([[], []]);
  });
});
