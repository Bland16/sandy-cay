// shelf.js — put a project aside, or start another one like it
// (design/REVIVAL-2026-12.md §5).
//
// "Shelved" is `chunking.shelvedAt` (epoch ms) on the project's parent record and
// nothing else: no sessions on the calendar, and `redistribute` makes no new
// ones. The finished sessions are history and never move.

import {
  addDays, addMinutes, atTime, dateFromKey, dateKey, dayKeyOf, formatHHMM, minutesBetween, weekStart as weekStartOf,
} from './time.js';
import { redistribute } from './projects.js';
import { addException, expandRecurrence, periodFor } from './recurrence.js';
import { classifyBlockers } from './conflicts.js';

const SHORTEST_MIN = 15; // the grid's shortest block

export const isOpenProject = (t) => !!t.chunking && t.completion === null;

const childrenOf = (schedule, parent) => schedule.tasks.filter((t) => t.parentId === parent.id);
const minutesOf = (tasks) => tasks.reduce((n, t) => n + t.getDuration(), 0);
const findProject = (schedule, id) => schedule.tasks.find((t) => t.id === id && isOpenProject(t));

/** Sessions not done, partly done or skipped — what shelving takes off the
 *  calendar, including the ones placed by hand. */
export function unfinishedSessions(schedule, parent) {
  return childrenOf(schedule, parent).filter((t) => t.completion === null);
}

/** @returns {{ doneMin, skippedMin, totalMin, state: 'shelved'|'ended'|'active' }} */
export function projectStatus(schedule, parent, now = new Date()) {
  const children = childrenOf(schedule, parent);
  const { shelvedAt, range, totalMinutes } = parent.chunking;
  let state = 'active';
  if (shelvedAt) state = 'shelved';
  else if (range.until && dateKey(range.until) < dateKey(now)) state = 'ended';
  return {
    doneMin: minutesOf(children.filter((t) => t.holdsItsSlot())),
    skippedMin: minutesOf(children.filter((t) => t.completion === 'skipped')),
    totalMin: totalMinutes,
    state,
  };
}

/** Why a project cannot run between these dates ('YYYY-MM-DD'), or null. The
 *  last date is a deadline at its own midnight, so today leaves no time at all. */
export function rangeProblem(from, until, now = new Date()) {
  if (!from || !until) return 'Choose both dates.';
  if (until <= dateKey(now)) return 'The last date has to be after today.';
  if (from >= until) return 'The first date has to be before the last date.';
  return null;
}

/** @returns {Task[]} the sessions removed */
export function shelveProject(schedule, id, now = new Date()) {
  const parent = findProject(schedule, id);
  if (!parent) return [];
  const gone = unfinishedSessions(schedule, parent);
  schedule.tasks = schedule.tasks.filter((t) => !gone.includes(t));
  parent.chunking.shelvedAt = now.getTime();
  parent.schedulingWarning = false;
  schedule._touch();
  return gone;
}

/**
 * Take a project off the shelf, with new dates.
 * @returns {{ sessions: Task[], problem?: string, nothingLeft?: boolean }}
 */
export function unshelveProject(schedule, id, { from, until }, now = new Date()) {
  const parent = findProject(schedule, id);
  const problem = parent ? rangeProblem(from, until, now) : 'That project is no longer here.';
  if (problem) return { sessions: [], problem };
  const { doneMin, skippedMin, totalMin } = projectStatus(schedule, parent, now);
  if (totalMin - doneMin - skippedMin <= 0) return { sessions: [], nothingLeft: true };

  parent.chunking.range = { from: dateFromKey(from), until: dateFromKey(until) };
  // Zero length at the first day, as `addProject` makes it. Ending it at the last
  // date would draw one calendar event weeks long.
  parent.startTime = dateFromKey(from);
  parent.endTime = dateFromKey(from);
  delete parent.chunking.shelvedAt;
  const sessions = redistribute(schedule, parent, { now });
  schedule._touch();
  return { sessions };
}

/** Another project with the same settings. The original is untouched. */
export function copyProject(schedule, id, { from, until }, now = new Date()) {
  const source = findProject(schedule, id);
  const problem = source ? rangeProblem(from, until, now) : 'That project is no longer here.';
  if (problem) return { sessions: [], problem };
  const { totalMinutes, minChunk, maxChunk } = source.chunking;
  const { parent, children } = schedule.addProject({
    title: source.title,
    details: source.details,
    tags: [...source.tags],
    chunking: { totalMinutes, minChunk, maxChunk, range: { from: dateFromKey(from), until: dateFromKey(until) } },
    now,
  });
  return { project: parent, sessions: children };
}

/** The same commitment again, from today, for as long as the original ran. */
export function copyCommitment(schedule, id, now = new Date()) {
  const source = schedule.commitments.find((c) => c.id === id);
  if (!source) return null;
  const days = Math.round((dateFromKey(source.until) - dateFromKey(source.from)) / 86400000);
  return schedule.addCommitment({
    ...source.toJSON(), id: undefined, from: dateKey(now), until: dateKey(addDays(now, days)),
  });
}

// ---- repeats ---------------------------------------------------------------

/** The days of a week on which a repeat is running, as date keys. */
function runningDays(task, ws) {
  return Array.from({ length: 7 }, (_, i) => addDays(weekStartOf(ws), i))
    .filter((d) => periodFor(task.recurrence, d)).map(dateKey);
}

/**
 * Repeats with a session or a running period in the week, and what a new
 * session would start from.
 * @returns [{ task, days: string[], day, start: 'HH:MM', minutes }]
 */
export function repeatsInWeek(schedule, ws) {
  const out = [];
  for (const task of schedule.tasks) {
    if (!task.recurrence) continue;
    const days = runningDays(task, ws);
    const sessions = expandRecurrence(task, weekStartOf(ws));
    if (!days.length && !sessions.length) continue;
    const period = days.length ? periodFor(task.recurrence, dateFromKey(days[0])) : null;
    const usual = period && (period.windows.find((w) => w.day === dayKeyOf(dateFromKey(days[0]))) || period.windows[0]);
    const base = new Date(2000, 0, 1);
    const start = usual ? usual.start : null;
    let minutes = task.getDuration() || 60;
    if (usual) {
      const a = atTime(base, usual.start);
      const b = atTime(base, usual.end);
      minutes = minutesBetween(a, b > a ? b : addDays(b, 1));
    }
    out.push({ task, days, day: days[0] || null, start, minutes });
  }
  return out.sort((a, b) => a.task.title.localeCompare(b.task.title));
}

/**
 * One extra session of a repeat; the pattern is untouched.
 * @returns {{ problem?: string, start?: Date, overlaps?: string[] }}
 */
export function addRepeatSession(schedule, taskId, { day, start, minutes }) {
  const task = schedule.tasks.find((t) => t.id === taskId && t.recurrence);
  if (!task) return { problem: 'That repeat is no longer here.' };
  if (!day || !/^\d{2}:\d{2}$/.test(start || '') || !minutes) return { problem: 'Choose a day, a time and a length.' };
  // Only the end's clock time is stored, so a day or more would come back shorter.
  if (!Number.isInteger(minutes) || minutes < SHORTEST_MIN || minutes >= 24 * 60) {
    return { problem: 'The length has to be from 15 minutes to just under 24 hours.' };
  }
  if (!periodFor(task.recurrence, dateFromKey(day))) return { problem: `${task.title} is not running that day.` };
  // `addException` replaces an earlier extra on the same day without a word.
  if (task.recurrence.exceptions.some((e) => e.action === 'add' && e.date === day)) {
    return { problem: `${task.title} already has an extra session that day.` };
  }
  // A record can outlive the extra it belonged to; the new one would inherit it.
  const key = `${day}#add`;
  const leftover = task.occurrenceData[key];
  if (leftover && leftover.satisfaction) {
    return { problem: `${task.title} has a rating from an earlier extra session that day.` };
  }
  if (leftover) delete task.occurrenceData[key];

  const from = atTime(dateFromKey(day), start);
  const until = addMinutes(from, minutes);
  const overlaps = classifyBlockers(schedule, from, until).blockers.map((t) => t.title);
  addException(task, day, 'add', { start, end: formatHHMM(until) });
  schedule._touch();
  return { start: from, overlaps };
}
