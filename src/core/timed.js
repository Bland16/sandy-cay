// timed.js — activities that happen at set times (design/REVIVAL-2026-12.md §4).
//
// "Line dancing, Mondays 19:00–21:00" is not something to do whenever there is
// room, so it leaves the ordinary pool (`suggestActivities`) and is offered here
// instead: only on its day, only until it is too late to go. Read-only except
// `placeTimedActivity`, which fires on an explicit "Add it".

import {
  addDays, addMinutes, atTime, dateFromKey, dateKey, dayKeyOf, isLastWeekdayOfMonth, minutesBetween, nthWeekdayOfMonth, sameDay,
} from './time.js';
import { classifyBlockers } from './conflicts.js';
import { bookOuting, SHORTEST_STAY_MIN } from './outing.js';

const HIDE_BEFORE_END_MIN = 90;
const ROUND_TO_MS = 5 * 60000;
const COMING_UP_DAYS = 7;

const inDates = (activity, key) => (!activity.timesFrom || key >= activity.timesFrom)
  && (!activity.timesUntil || key <= activity.timesUntil);

const runsThatWeek = (weeks, day) => !weeks
  || weeks.includes(nthWeekdayOfMonth(day)) || (weeks.includes('last') && isLastWeekdayOfMonth(day));

/**
 * The activity's sessions starting on a calendar date, by start: `[{ start, end, rare }]`.
 * `rare` is a one-time date or a certain-weeks row, the ones worth a day's notice.
 * The first and last date do not limit one-time dates.
 */
export function sessionsOn(activity, key) {
  const day = dateFromKey(key);
  const rows = [
    ...(activity.times || []).filter((t) => t.day === dayKeyOf(day) && inDates(activity, key) && runsThatWeek(t.weeks, day)),
    ...(activity.dates || []).filter((t) => t.date === key),
  ];
  const seen = new Map();
  for (const t of rows) {
    const id = `${t.start}-${t.end}`;
    const rare = !!(t.date || t.weeks);
    if (seen.has(id)) { seen.get(id).rare ||= rare; continue; }
    seen.set(id, { start: atTime(day, t.start), end: atTime(t.end > t.start ? day : addDays(day, 1), t.end), rare });
  }
  return [...seen.values()].sort((a, b) => a.start - b.start || a.end - b.end);
}

/** May an activity with no rows be offered on this date? */
export const isInSeason = (activity, now) => inDates(activity, dateKey(now));

/** Travel as its own block. A routine's is part of its first step, not an outing. */
const travelOf = (activity) => (activity.isRoutine ? 0 : activity.travelMin);

/**
 * Today's event still worth offering, or null. Unless the user typed a cutoff,
 * the offer closes 90 minutes before the end or when it is time to leave,
 * whichever is later, so a one-hour event is not hidden before it begins.
 */
export function timedSessionOn(activity, now = new Date()) {
  if (activity.openHours) return null;
  const closes = ({ start, end }) => (activity.hideBeforeEndMin !== null
    ? addMinutes(end, -activity.hideBeforeEndMin)
    : new Date(Math.max(addMinutes(end, -HIDE_BEFORE_END_MIN).getTime(), addMinutes(start, -travelOf(activity)).getTime())));
  const still = sessionsOn(activity, dateKey(now)).filter((s) => now < closes(s));
  const open = still.find((s) => leaveFor(activity, s, now)) || still[0]; // one there is time for, first
  return open ? { start: open.start, end: open.end } : null;
}

/**
 * Today's hours of an open-hours place, if leaving at the start of this opening
 * gets you there while it is open with room for the shortest visit. Else null.
 */
export function openSessionFor(activity, opening) {
  const arrive = addMinutes(opening.start, travelOf(activity));
  return sessionsOn(activity, dateKey(opening.start)).find((s) => arrive >= s.start
    && minutesBetween(arrive, new Date(Math.min(s.end.getTime(), opening.end.getTime()))) >= activity.durationMin) || null;
}

/** When "Add it" would leave: in time for the start, or the next 5 minutes if
 *  that has passed. null when too little of it would be left on arriving. */
function leaveFor(activity, session, now) {
  const leave = addMinutes(session.start, -travelOf(activity));
  const at = now > leave ? new Date(Math.ceil(now.getTime() / ROUND_TO_MS) * ROUND_TO_MS) : leave;
  return minutesBetween(addMinutes(at, travelOf(activity)), session.end) >= SHORTEST_STAY_MIN ? at : null;
}

/** On the calendar already? Overlap counts too: joining a late session just before
 *  midnight books it from 00:00, which is tomorrow. */
const isBooked = (schedule, activity, session, today = null) => schedule.tasks.some(
  (t) => t.activityId === activity.id && t.completion !== 'skipped'
    && ((today && sameDay(t.startTime, today))
      || (t.outing && t.outing.start === session.start.getTime())
      || (t.startTime < session.end && t.endTime > session.start)),
);

const matches = (activity, tags) => !tags || !tags.length || activity.tags.some((t) => tags.includes(t));

/** A visit's wanted length when booked ahead; an event's is its own. */
const stayFor = (activity) => (activity.openHours ? activity.durationMax : null);

/** One thing to offer. `clash` covers leaving to the end: null, or what is in the way. */
function entryFor(schedule, activity, session, leaveAt) {
  const arriveAt = addMinutes(leaveAt, travelOf(activity));
  const stay = stayFor(activity);
  const until = stay === null ? session.end : new Date(Math.min(addMinutes(arriveAt, stay).getTime(), session.end.getTime()));
  const { blockers, immovable } = classifyBlockers(schedule, leaveAt, until);
  const inTheWay = immovable.length ? immovable.map((b) => b.task) : blockers;
  return {
    activity,
    start: session.start,
    end: session.end,
    leaveAt,
    arriveAt,
    clash: blockers.length ? { movable: !immovable.length, titles: inTheWay.map((t) => t.title) } : null,
  };
}

const byStart = (a, b) => a.start - b.start || a.activity.label.localeCompare(b.activity.label);

/**
 * What is on today, by start time.
 * @returns [{ activity, start, end, leaveAt, arriveAt, clash: { movable, titles } | null }]
 */
export function timedActivities(schedule, now = new Date(), { tags = null } = {}) {
  const out = [];
  for (const activity of schedule.activities) {
    if (!matches(activity, tags)) continue;
    const session = timedSessionOn(activity, now);
    const leaveAt = session && leaveFor(activity, session, now);
    if (!leaveAt || isBooked(schedule, activity, session, now)) continue;
    out.push(entryFor(schedule, activity, session, leaveAt));
  }
  return out.sort(byStart);
}

/**
 * Tomorrow to 7 days ahead, one entry per session, as `timedActivities` plus
 * `booked`. Open-hours places only when the session is rare: listing every
 * museum every day would bury the rest.
 */
export function upcomingEvents(schedule, now = new Date(), { tags = null } = {}) {
  const out = [];
  for (let i = 1; i <= COMING_UP_DAYS; i += 1) {
    const key = dateKey(addDays(now, i));
    for (const activity of schedule.activities) {
      if (!activity.hasRows || !matches(activity, tags)) continue;
      for (const session of sessionsOn(activity, key)) {
        const leaveAt = (!activity.openHours || session.rare) && leaveFor(activity, session, now);
        if (!leaveAt) continue;
        const booked = isBooked(schedule, activity, session);
        const entry = entryFor(schedule, activity, session, leaveAt);
        out.push({ ...entry, booked, clash: booked ? null : entry.clash });
      }
    }
  }
  return out.sort(byStart);
}

/**
 * Put a session on the calendar, with its travel: today's, or the one starting at
 * `sessionStart`. Both are FIXED, so Re-optimize cannot move a class. Flexible
 * work in the way moves; anything else refuses, and then nothing has changed.
 * @returns {{ task, displaced, warned, rejected?: boolean, reason?: string, gone?: boolean }}
 */
export function placeTimedActivity(schedule, activityId, now = new Date(), { sessionStart = null } = {}) {
  const activity = schedule.activities.find((a) => a.id === activityId);
  const session = activity && (sessionStart
    ? sessionsOn(activity, dateKey(sessionStart)).find((s) => s.start.getTime() === sessionStart.getTime())
    : timedSessionOn(activity, now));
  const leaveAt = session && leaveFor(activity, session, now);
  if (!leaveAt) return { task: null, displaced: [], warned: [], gone: true };
  return bookOuting(schedule, activity, { leaveAt, session, stayMin: stayFor(activity) }, { now });
}
