// outing.js — a booking and the travel that leads to it (design/EVENTS-2026-12.md §2).
//
// "Travel to Line dancing", then "Line dancing": two fixed tasks, linked by
// `travelTo`. THE RULE: travel may end before the event starts, never after. This
// is the only code that places the pair, so nothing else has to know the rule.
//
// Not a RoutineInstance: its re-flow only pushes later, and here leaving late has
// to SHORTEN the event, because the event ends when it ends.

import { addMinutes, minutesBetween, sameDay } from './time.js';
import { classifyBlockers, resolveDropConflicts } from './conflicts.js';

export const SHORTEST_STAY_MIN = 15;
const FAR_MIN = 6 * 60; // under this, crossing midnight is a nudge and not "another date"

export const travelTitle = (label) => `Travel to ${label}`;

export const travelFor = (schedule, bookingId) => (
  schedule.tasks.find((t) => t.travelTo && t.travelTo.id === bookingId) || null
);

/** The booking a task belongs to: itself, or the one its travel leads to. */
export const bookingOf = (schedule, task) => {
  if (!task) return null;
  if (task.travelTo) return schedule.tasks.find((t) => t.id === task.travelTo.id && t.outing) || null;
  return task.outing ? task : null;
};

/** Has a session or travel. One with only a place or notes is an ordinary task. */
export const isTimedBooking = (schedule, task) => !!(
  task && task.outing && (task.outing.start !== null || travelFor(schedule, task.id))
);

/** Is this one of the blocks this file places? Travel whose booking is missing, as
 *  between two sync passes, is not: it is an ordinary fixed task. */
export const isOutingBlock = (schedule, task) => !!(
  task && (task.travelTo ? bookingOf(schedule, task) : isTimedBooking(schedule, task))
);

const isEvent = (o) => o.start !== null && o.stayMin === null;
const inSession = (o, start) => o.start !== null
  && start.getTime() >= o.start && addMinutes(start, SHORTEST_STAY_MIN).getTime() <= o.end;

/** When it ends if it starts at `start`; `lengthMin` is what it keeps off its session. */
function endFor(o, start, lengthMin) {
  if (!inSession(o, start)) return addMinutes(start, lengthMin);
  if (!isEvent(o)) return new Date(Math.min(addMinutes(start, o.stayMin).getTime(), o.end));
  const chosen = o.endAt !== null && addMinutes(start, SHORTEST_STAY_MIN).getTime() <= o.endAt;
  return new Date(chosen ? o.endAt : o.end);
}

/** The rules, on plain values. `at` is where the pair is; `change` as in `outingAfter`. */
function work(o, at, isTravel, change) {
  const next = { ...at, outing: { ...o } };
  const lengthMin = minutesBetween(at.start, at.end);
  const startAt = (start) => { next.start = start; next.end = endFor(o, start, lengthMin); };

  if (change.leaveAt) {
    if (at.leave) { next.leave = change.leaveAt; next.arrive = addMinutes(next.leave, o.travelMin); }
    startAt(at.leave ? next.arrive : change.leaveAt);
    next.outing.pushed = isEvent(o) && !!at.leave && inSession(o, next.start) && next.start.getTime() > o.start;
    return next;
  }

  if (change.edge) {
    const { edge, time } = change;
    if (isTravel) {
      if (edge === 'start') next.leave = time; else next.arrive = time;
      next.outing.travelMin = Math.max(1, minutesBetween(next.leave, next.arrive));
      if (next.arrive > at.start) {
        startAt(next.arrive);
        next.outing.pushed = isEvent(o) && next.start.getTime() > o.start;
      }
      return next;
    }
    if (edge === 'start') {
      next.start = time;
      next.outing.pushed = false;
      if (at.leave && time < at.arrive) { next.arrive = time; next.leave = addMinutes(time, -o.travelMin); }
    } else next.end = time;
    if (inSession(o, next.start)) {
      if (isEvent(o)) {
        if (edge === 'end') next.outing.endAt = time.getTime() === o.end ? null : time.getTime();
      } else {
        next.end = new Date(Math.min(next.end.getTime(), o.end));
        next.outing.stayMin = minutesBetween(next.start, next.end);
      }
    }
    return next;
  }

  const from = isTravel ? at.leave : at.start;
  const shift = minutesBetween(from, change.start);
  const far = !sameDay(from, change.start) && Math.abs(shift) >= FAR_MIN;
  if (!at.leave) {
    startAt(change.start);
    next.outing.pushed = false;
  } else if (isTravel) {
    next.leave = change.start;
    next.arrive = addMinutes(change.start, o.travelMin);
    const touching = at.arrive.getTime() === at.start.getTime();
    if (far) startAt(addMinutes(at.start, shift));
    else if (next.arrive > at.start) startAt(next.arrive);
    else if (shift < 0 && touching && o.pushed) startAt(new Date(Math.max(next.arrive.getTime(), o.start)));
    next.outing.pushed = !far && isEvent(o) && next.start.getTime() > o.start
      && next.start.getTime() === next.arrive.getTime() && (o.pushed || next.start > at.start);
  } else {
    startAt(change.start);
    next.outing.pushed = false;
    if (far) {
      next.leave = addMinutes(at.leave, shift);
      next.arrive = addMinutes(at.arrive, shift);
    } else if (at.arrive.getTime() === at.start.getTime() || next.start < at.arrive) {
      next.arrive = next.start;
      next.leave = addMinutes(next.start, -o.travelMin);
    }
  }
  return next;
}

const placeNow = (booking, travel) => ({
  start: booking.startTime,
  end: booking.endTime,
  leave: travel ? travel.startTime : null,
  arrive: travel ? travel.endTime : null,
});

/** The travel block's real length wins over `travelMin`, should they ever differ. */
const workingOuting = (booking, travel) => ({
  ...booking.outing,
  travelMin: travel ? minutesBetween(travel.startTime, travel.endTime) : booking.outing.travelMin,
});

function plan(schedule, taskId, change) {
  const task = schedule.tasks.find((t) => t.id === taskId);
  const booking = bookingOf(schedule, task);
  if (!booking) return null;
  const travel = travelFor(schedule, booking.id);
  const next = work(workingOuting(booking, travel), placeNow(booking, travel), !!task.travelTo, change);
  return { task, booking, travel, next, missed: next.outing.start !== null && !inSession(next.outing, next.start) };
}

/**
 * Where the pair would be after a change. Read-only: the drag ghost, the search
 * for another time and the change itself all ask here, so they cannot disagree.
 * @param change `{ start }` a move · `{ edge: 'start'|'end', time }` a resize ·
 *   `{ leaveAt }` the two touching from there
 */
export function outingAfter(schedule, taskId, change) {
  const p = plan(schedule, taskId, change);
  if (!p) return null;
  const { next } = p;
  return {
    booking: { start: next.start, end: next.end },
    travel: p.travel ? { start: next.leave, end: next.arrive } : null,
    missed: p.missed,
  };
}

/** What stops these spans, as the words a refusal uses, or null. */
function refusal(schedule, spans, excludeIds) {
  for (const { start, end } of spans) {
    const [first] = classifyBlockers(schedule, start, end, { excludeIds }).immovable;
    if (first) return `Conflicts with ${first.why === 'finished' ? 'finished work' : first.why}: ${first.task.title}`;
  }
  return null;
}

const nothing = () => ({ displaced: [], warned: [], missed: false });

/** Flexible work under either block moves aside. Checked first: nothing here refuses. */
function clearTheWay(schedule, tasks, now) {
  const out = { displaced: [], warned: [] };
  for (const t of tasks) {
    const r = resolveDropConflicts(schedule, t, { now });
    out.displaced.push(...r.displaced);
    out.warned.push(...r.warned);
  }
  return out;
}

function apply(schedule, taskId, change, now) {
  const p = plan(schedule, taskId, change);
  if (!p) return nothing();
  const { task, booking, travel, next, missed } = p;
  const moved = [];
  if (next.start.getTime() !== booking.startTime.getTime() || next.end.getTime() !== booking.endTime.getTime()) {
    moved.push({ task: booking, start: next.start, end: next.end });
  }
  if (travel && (next.leave.getTime() !== travel.startTime.getTime() || next.arrive.getTime() !== travel.endTime.getTime())) {
    moved.push({ task: travel, start: next.leave, end: next.arrive });
  }
  // The gap is not checked: whatever is in it is meant to be there.
  const reason = refusal(schedule, moved, [booking.id, ...(travel ? [travel.id] : [])]);
  if (reason) return { ...nothing(), rejected: true, reason };

  for (const m of moved) {
    m.task.startTime = m.start;
    m.task.endTime = m.end;
    m.task.placedBy = 'user';
  }
  if (moved.length && !change.edge) task.history.moveCount += 1;
  booking.outing = next.outing;
  const cleared = clearTheWay(schedule, moved.map((m) => m.task), now);
  schedule._touch();
  return { ...cleared, missed };
}

/** Move either block to `newStart`; the other follows by the table in §2. */
export const moveOuting = (schedule, taskId, newStart, { now = new Date() } = {}) => (
  apply(schedule, taskId, { start: newStart }, now)
);

/** Drag one edge of either block to `time`. */
export const resizeOuting = (schedule, taskId, edge, time, { now = new Date() } = {}) => (
  apply(schedule, taskId, { edge, time }, now)
);

/** Put the two touching, leaving at `leaveAt`. */
export const placeOuting = (schedule, bookingId, leaveAt, { now = new Date() } = {}) => (
  apply(schedule, bookingId, { leaveAt }, now)
);

/**
 * Book an activity: travel from `leaveAt`, then the activity itself.
 * @param session `{ start, end }`, or null when it has none
 * @param stayMin how long to stay; null for an event, which lasts until it ends
 * @returns {{ task, travel, displaced, warned, rejected?: boolean, reason?: string }}
 */
export function bookOuting(schedule, activity, { leaveAt, session = null, stayMin = null }, { now = new Date() } = {}) {
  const travelMin = activity.isRoutine ? 0 : activity.travelMin; // a routine is never an outing
  const start = addMinutes(leaveAt, travelMin);
  const outing = {
    travelMin,
    start: session ? session.start.getTime() : null,
    end: session ? session.end.getTime() : null,
    endAt: null,
    stayMin: session ? stayMin : null,
    place: activity.place,
    pushed: !!session && stayMin === null && travelMin > 0 && start > session.start,
  };
  const end = endFor(outing, start, stayMin);
  const spans = [{ start, end }, ...(travelMin ? [{ start: leaveAt, end: start }] : [])];
  const reason = refusal(schedule, spans, []);
  if (reason) return { task: null, travel: null, displaced: [], warned: [], rejected: true, reason };

  const task = schedule.addFixed({
    title: activity.label,
    details: activity.notes ?? '',
    tags: [...activity.tags],
    priority: activity.priority ?? undefined,
    startTime: start,
    endTime: end,
    placedBy: 'user',
    load: activity.load ?? null,
    activityId: activity.id,
    outing: activity.isRoutine ? null : outing,
  });
  const travel = travelMin ? schedule.addFixed({
    title: travelTitle(activity.label),
    startTime: leaveAt,
    endTime: start,
    placedBy: 'user',
    travelTo: { id: task.id, place: activity.place },
  }) : null;
  return { task, travel, ...clearTheWay(schedule, travel ? [travel, task] : [task], now) };
}

/** Delete a booking and its travel, or the travel alone. */
export function removeOuting(schedule, taskId) {
  const task = schedule.tasks.find((t) => t.id === taskId);
  if (!task) return;
  const booking = bookingOf(schedule, task);
  if (task.travelTo) {
    if (booking) booking.outing.travelMin = 0;
  } else {
    const travel = travelFor(schedule, taskId);
    if (travel) schedule.removeTask(travel.id);
  }
  schedule.removeTask(taskId);
}

/**
 * The time deleting this would give back: from leaving to the end if nothing sits
 * between the two, else the event's own time.
 */
export function freedBy(schedule, taskId) {
  const task = schedule.tasks.find((t) => t.id === taskId);
  const own = { start: new Date(task.startTime), end: new Date(task.endTime) };
  const travel = task.outing && travelFor(schedule, taskId);
  if (!travel) return own;
  const between = classifyBlockers(schedule, travel.endTime, task.startTime, { excludeIds: [taskId, travel.id] });
  return between.blockers.length ? own : { ...own, start: new Date(travel.startTime) };
}

/** Free places for a pair, touching, as `{ start, end }` from leaving to the end.
 *  Each is checked at the length it would really have there. */
export function findOutingSlots(schedule, bookingId, { from, to }) {
  const booking = schedule.tasks.find((t) => t.id === bookingId);
  const travel = travelFor(schedule, bookingId);
  const excludeIds = [bookingId, ...(travel ? [travel.id] : [])];
  const isFree = ({ start, end }) => !classifyBlockers(schedule, start, end, { excludeIds }).blockers.length;
  const durationMin = booking.getDuration() + (travel ? travel.getDuration() : 0);
  return schedule.findFreeSlots({ from, to, durationMin })
    .map((slot) => ({ leaveAt: slot.start, ...outingAfter(schedule, bookingId, { leaveAt: slot.start }) }))
    .filter((r) => isFree(r.booking) && (!r.travel || isFree(r.travel)))
    .map((r) => ({ start: r.leaveAt, end: r.booking.end }));
}

/** Travel is marked and named after its booking. Called wherever either is written. */
export function mirrorToTravel(schedule, booking) {
  const travel = booking.outing && travelFor(schedule, booking.id);
  if (!travel) return;
  travel.completion = booking.completion;
  travel.title = travelTitle(booking.title);
}

/** Set a booking's completion, and its travel's. */
export function markOuting(schedule, taskId, completion) {
  const booking = schedule.tasks.find((t) => t.id === taskId);
  if (!booking) return;
  booking.completion = completion;
  mirrorToTravel(schedule, booking);
}

/** How a block's times differ from `was`, as a `change`, or null. */
function changeSince(task, was) {
  if (!was) return null;
  const sameStart = task.startTime.getTime() === was.start.getTime();
  const sameEnd = task.endTime.getTime() === was.end.getTime();
  if (sameStart && sameEnd) return null;
  if (sameEnd) return { edge: 'start', time: task.startTime };
  return sameStart ? { edge: 'end', time: task.endTime } : { start: task.startTime };
}

/** A length set by hand in Google is a wish, as it is when set here. */
function rememberLength(booking, was) {
  const o = booking.outing;
  if (booking.getDuration() === minutesBetween(was.start, was.end) || !inSession(o, booking.startTime)) return;
  if (isEvent(o)) o.endAt = booking.endTime.getTime() === o.end ? null : booking.endTime.getTime();
  else o.stayMin = booking.getDuration();
}

/** Where every pair is, for `repairOutings`. Take it just before a sync is applied. */
export function outingSpans(schedule) {
  const out = new Map();
  for (const t of schedule.tasks) {
    if (t.travelTo || isTimedBooking(schedule, t)) {
      out.set(t.id, { start: t.startTime, end: t.endTime, travelTo: t.travelTo?.id ?? null });
    }
  }
  return out;
}

/** Travel that ends after its event starts, unless a half of it arrived just now. */
export const strandedTravel = (schedule, arrivedIds = []) => schedule.tasks.filter((t) => {
  const booking = t.travelTo && bookingOf(schedule, t);
  return booking && t.endTime > booking.startTime && !arrivedIds.includes(t.id) && !arrivedIds.includes(booking.id);
});

/**
 * After a sync: bring back together a pair that was changed IN GOOGLE.
 *
 * ⚠️ ONLY what was edited or deleted there. A change made in this app on another
 * device arrives already worked out, both halves of it, though perhaps not in the
 * same pass; "repairing" the first half would fight the second. Never moves
 * anything else.
 *
 * The one exception is `strandedTravel`: each half moved in a different place
 * before either synced. Both devices then hold the same two blocks, and work out
 * the same answer, so they do not fight. `arrivedIds` is what this pass brought.
 * @returns {boolean} was anything changed?
 */
export function repairOutings(schedule, before, { deletedIds = [], editedIds = [], arrivedIds = [] } = {}) {
  const deleted = new Set(deletedIds);
  const edited = new Set(editedIds);
  let changed = false;

  for (const t of [...schedule.tasks]) {
    if (t.travelTo && deleted.has(t.travelTo.id) && !bookingOf(schedule, t)) { schedule.removeTask(t.id); changed = true; }
  }
  for (const id of deleted) {
    const was = before.get(id);
    const booking = was && was.travelTo && schedule.tasks.find((t) => t.id === was.travelTo);
    if (booking && booking.outing && !travelFor(schedule, booking.id)) { booking.outing.travelMin = 0; changed = true; }
  }

  for (const booking of schedule.tasks.filter((t) => isTimedBooking(schedule, t))) {
    const travel = travelFor(schedule, booking.id);
    // A rename or a tick may have reached only one of the two.
    if (travel && (travel.title !== travelTitle(booking.title) || travel.completion !== booking.completion)) {
      mirrorToTravel(schedule, booking);
      changed = true;
    }
    if (!edited.has(booking.id) && !(travel && edited.has(travel.id))) continue;
    changed = true;

    const edit = edited.has(booking.id) ? changeSince(booking, before.get(booking.id)) : null;
    const travelEdit = travel && edited.has(travel.id) ? changeSince(travel, before.get(travel.id)) : null;
    if (travelEdit) booking.outing.travelMin = travel.getDuration();
    if (edit) rememberLength(booking, before.get(booking.id));

    if (edit && !travelEdit) {
      const was = before.get(booking.id);
      const next = work(booking.outing, { ...placeNow(booking, travel), start: was.start, end: was.end }, false, edit);
      booking.outing = next.outing;
      if (travel) { travel.startTime = next.leave; travel.endTime = next.arrive; }
    } else if (travelEdit && !edit) {
      const was = before.get(travel.id);
      const next = work(booking.outing, { ...placeNow(booking, travel), leave: was.start, arrive: was.end }, true, travelEdit);
      booking.outing = next.outing;
      booking.startTime = next.start;
      booking.endTime = next.end;
    }
    if (travel && travel.endTime > booking.startTime) {
      travel.startTime = addMinutes(booking.startTime, -booking.outing.travelMin);
      travel.endTime = booking.startTime;
    }
  }
  for (const travel of strandedTravel(schedule, arrivedIds)) {
    const booking = bookingOf(schedule, travel);
    const lengthMin = travel.getDuration();
    travel.startTime = addMinutes(booking.startTime, -lengthMin);
    travel.endTime = booking.startTime;
    booking.outing.travelMin = lengthMin;
    changed = true;
  }
  if (changed) schedule._touch();
  return changed;
}
