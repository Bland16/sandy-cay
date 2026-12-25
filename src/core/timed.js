// timed.js — activities that happen at set times (design/REVIVAL-2026-12.md §4).
//
// "Line dancing, Mondays 19:00–21:00" is not something to do whenever there is
// room, so it leaves the ordinary pool (`suggestActivities`) and is offered here
// instead: only on its day, only until it is too late to go. Read-only except
// `placeTimedActivity`, which fires on an explicit "Add it".

import { addDays, addMinutes, atTime, dateKey, dayKeyOf, dayStart, minutesBetween, sameDay } from './time.js';
import { classifyBlockers } from './conflicts.js';

const HIDE_BEFORE_END_MIN = 90;
const SHORTEST_VISIT_MIN = 15;
const ROUND_TO_MS = 5 * 60000;

/**
 * Today's session still worth offering, or null. The offer closes
 * `hideBeforeEndMin` before the end — travel time, so a cutoff longer than the
 * session closing it before it starts is intended.
 */
export function timedSessionOn(activity, now = new Date()) {
  if (!activity.times) return null;
  if (activity.timesUntil && dateKey(now) > activity.timesUntil) return null;
  const today = dayStart(now);
  const hideMin = activity.hideBeforeEndMin ?? HIDE_BEFORE_END_MIN;
  return activity.times
    .filter((t) => t.day === dayKeyOf(now))
    .map((t) => ({ start: atTime(today, t.start), end: atTime(t.end > t.start ? today : addDays(today, 1), t.end) }))
    .filter((s) => now < addMinutes(s.end, -hideMin))
    .sort((a, b) => a.start - b.start)[0] || null;
}

/** When "Add it" would start: the session's start, or the next 5 minutes if it
 *  has begun. null when too little of it would be left. */
function bookingStart(session, now) {
  const start = now > session.start ? new Date(Math.ceil(now.getTime() / ROUND_TO_MS) * ROUND_TO_MS) : session.start;
  return minutesBetween(start, session.end) >= SHORTEST_VISIT_MIN ? start : null;
}

/** Added already? Overlap counts too: joining a late session just before midnight
 *  books it from 00:00, which is tomorrow. */
const isBooked = (schedule, activity, session, now) => schedule.tasks.some(
  (t) => t.activityId === activity.id && t.completion !== 'skipped'
    && (sameDay(t.startTime, now) || (t.startTime < session.end && t.endTime > session.start)),
);

/**
 * What is on today, by start time. `bookFrom` is when it would be added from;
 * `clash` is null, or what is in the way over exactly that stretch.
 * @returns [{ activity, start, end, bookFrom, clash: { movable, titles } | null }]
 */
export function timedActivities(schedule, now = new Date(), { tags = null } = {}) {
  const out = [];
  for (const activity of schedule.activities) {
    if (tags && tags.length && !activity.tags.some((t) => tags.includes(t))) continue;
    const session = timedSessionOn(activity, now);
    const bookFrom = session && bookingStart(session, now);
    if (!bookFrom || isBooked(schedule, activity, session, now)) continue;
    const { blockers, immovable } = classifyBlockers(schedule, bookFrom, session.end);
    const inTheWay = immovable.length ? immovable.map((b) => b.task) : blockers;
    out.push({
      activity,
      ...session,
      bookFrom,
      clash: blockers.length ? { movable: !immovable.length, titles: inTheWay.map((t) => t.title) } : null,
    });
  }
  return out.sort((a, b) => a.start - b.start || a.activity.label.localeCompare(b.activity.label));
}

/**
 * Put today's session on the calendar as a FIXED task, so Re-optimize cannot
 * move a class. Flexible work in the way moves; anything else refuses, and then
 * nothing has changed.
 * @returns {{ task, displaced, warned, rejected?: boolean, reason?: string, gone?: boolean }}
 */
export function placeTimedActivity(schedule, activityId, now = new Date()) {
  const nothing = { task: null, displaced: [], warned: [] };
  const activity = schedule.activities.find((a) => a.id === activityId);
  const session = activity && timedSessionOn(activity, now);
  const start = session && bookingStart(session, now);
  if (!start) return { ...nothing, gone: true };

  const task = schedule.addFixed({
    title: activity.label,
    tags: [...activity.tags],
    priority: activity.priority ?? undefined,
    startTime: start,
    endTime: session.end,
    placedBy: 'user',
    load: activity.load ?? null,
    activityId: activity.id,
  });
  const res = schedule.resolveDropConflicts(task, { now });
  if (res.rejected || res.occurrenceMenu) {
    schedule.removeTask(task.id);
    return { ...nothing, rejected: true, reason: res.reason || `Conflicts with repeating: ${res.occurrence.title}` };
  }
  return { task, displaced: res.displaced, warned: res.warned };
}
