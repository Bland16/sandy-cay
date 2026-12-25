// tidy.js — clear out a stretch the user was away for (design/REVIVAL-2026-12.md §2).
//
// Three steps, each its own function: suggest the dates, plan (read-only, ids
// only), apply. The plan carries IDS because a sync can replace every Task
// instance while the review is open, and editing a detached object is a change
// that vanishes without an error.

import { addDays, dateFromKey, dateKey, dayStart, gridDayOf, weekStart as weekStartOf } from './time.js';
import { bookingOf, removeOuting } from './outing.js';
import { dateOfOccurrence, ensureWindowSeqs, expandRecurrence, periodActiveOn } from './recurrence.js';

const MIN_TASKS_PER_WEEK = 3;
const MIN_WEEKS_AWAY = 2;
const LOOKBACK_WEEKS = 26;

const gridKey = (date) => dateKey(gridDayOf(date));
const nextKey = (key) => dateKey(addDays(dateFromKey(key), 1));
const isLived = (rec) => !!rec && ((rec.completion ?? null) !== null || !!rec.satisfaction);

/** Did the user do something here beyond a repeat, a project or a commitment? */
function isCounted(t) {
  return !t.recurrence && !t.chunking && !t.parentId
    && (t.completion === 'done' || t.completion === 'partial');
}

// ---- inactive spans (what training skips) ---------------------------------

export function inactiveSpans(config) {
  return (config && config.history && config.history.inactiveSpans) || [];
}

/** Is this moment inside a stretch the user told us they were away for? */
export function inInactiveSpan(config, date) {
  const spans = inactiveSpans(config);
  if (!spans.length || !date) return false;
  const k = gridKey(date);
  return spans.some((s) => k >= s.first && k <= s.last);
}

function mergeSpans(spans) {
  const out = [];
  for (const s of [...spans].sort((a, b) => a.first.localeCompare(b.first))) {
    const last = out[out.length - 1];
    if (last && s.first <= nextKey(last.last)) {
      if (s.last > last.last) last.last = s.last;
    } else out.push({ first: s.first, last: s.last });
  }
  return out;
}

// ---- suggest ---------------------------------------------------------------

/**
 * The longest run of quiet weeks since the user was last active, as date keys,
 * or null when there is no run of two weeks or more. The current week is never
 * part of the run: it is not over.
 */
export function suggestStretch(schedule, now = new Date()) {
  const thisWeek = weekStartOf(gridDayOf(now));
  const counted = schedule.tasks.filter((t) => isCounted(t) && !t.travelTo).map((t) => gridDayOf(t.startTime));
  const perWeek = new Map();
  for (const d of counted) {
    const k = dateKey(weekStartOf(d));
    perWeek.set(k, (perWeek.get(k) || 0) + 1);
  }
  const min = (schedule.config.history && schedule.config.history.minTasksPerWeek) ?? MIN_TASKS_PER_WEEK;
  const active = (ws) => (perWeek.get(dateKey(ws)) || 0) >= min;

  let best = null;
  let run = null;
  let seenActive = false;
  for (let i = LOOKBACK_WEEKS; i >= 1; i -= 1) {
    const ws = addDays(thisWeek, -7 * i);
    if (active(ws)) { seenActive = true; run = null; continue; }
    if (!seenActive) continue;
    if (run) run.weeks += 1; else run = { from: ws, weeks: 1 };
    run.to = ws;
    if (!best || run.weeks >= best.weeks) best = run;
  }
  if (!best || best.weeks < MIN_WEEKS_AWAY) return null;

  const before = counted.filter((d) => d < best.from).sort((a, b) => a - b).pop();
  const reachesNow = dateKey(addDays(best.to, 7)) === dateKey(thisWeek);
  return {
    firstDay: dateKey(addDays(before, 1)),
    lastDay: dateKey(reachesNow ? addDays(gridDayOf(now), -1) : addDays(best.to, 6)),
  };
}

// ---- plan ------------------------------------------------------------------

const inStretch = (date, firstDay, lastDay) => {
  const k = gridKey(date);
  return k >= firstDay && k <= lastDay;
};

function isRemovable(t, firstDay, lastDay) {
  return !t.recurrence && !t.chunking && !t.parentId
    && (t.completion ?? null) === null && !t.satisfaction
    && inStretch(t.startTime, firstDay, lastDay);
}

/** A repeat's sessions from midnight on `firstDay` to the end of `lastDay`.
 *  Midnight, not 05:00: a period can only be cut at a calendar date. */
function sessionsIn(task, firstDay, lastDay) {
  const from = dateFromKey(firstDay);
  const out = [];
  for (let ws = weekStartOf(from); dateKey(ws) <= lastDay; ws = addDays(ws, 7)) {
    for (const o of expandRecurrence(task, ws)) {
      if (o.startTime >= from && gridKey(o.startTime) <= lastDay) out.push(o);
    }
  }
  return out;
}

/** Has a session been completed since the stretch? Then it was picked up again. */
function resumedAfter(task, lastDay) {
  const movedTo = (key) => (task.recurrence.exceptions || []).find((e) => e.date === key && e.toDate)?.toDate;
  return Object.entries(task.occurrenceData || {}).some(([key, od]) => (
    od && (od.completion === 'done' || od.completion === 'partial')
    && (od.at ? gridKey(new Date(od.at)) : movedTo(key) || dateOfOccurrence(key)) > lastDay
  ));
}

/**
 * What a tidy of these days would touch. Read-only; every list holds ids.
 * `resumed` is the part of `endRepeats` the screen should leave unticked.
 */
export function planTidy(schedule, firstDay, lastDay) {
  const plan = { firstDay, lastDay, remove: [], endRepeats: [], resumed: [], keep: [] };
  for (const t of schedule.tasks) {
    if (t.chunking) continue;
    if (t.travelTo && bookingOf(schedule, t)) continue; // goes or stays with its booking
    if (t.recurrence) {
      const sessions = sessionsIn(t, firstDay, lastDay);
      if (sessions.some((o) => !isLived(o))) {
        plan.endRepeats.push(t.id);
        if (resumedAfter(t, lastDay)) plan.resumed.push(t.id);
      }
      plan.keep.push(...sessions.filter(isLived).map((o) => o.id));
    } else if (isRemovable(t, firstDay, lastDay)) {
      plan.remove.push(t.id);
    } else if (inStretch(t.startTime, firstDay, lastDay)) {
      plan.keep.push(t.id);
    }
  }
  return plan;
}

// ---- apply -----------------------------------------------------------------

/** The occurrence stored under `key`, as the calendar shows it now, or null. */
function shownSession(task, key, host) {
  return expandRecurrence(task, weekStartOf(host)).find((o) => o.occurrenceDate === key) || null;
}

/**
 * A one-day copy of the period that owns the session `key`, so the session
 * outlives the period and keeps its key — and with it, its done mark and rating.
 * The whole period is copied because `freq` and `interval` live on it.
 */
function dayPeriodFor(task, key) {
  const day = dateFromKey(dateOfOccurrence(key));
  const seq = Number(key.split('#')[1]) || 1;
  for (const period of task.recurrence.periods) {
    if (!periodActiveOn(period, day)) continue;
    const windows = ensureWindowSeqs(period);
    const ordered = [...windows].sort((a, b) => Number(b.seq === seq) - Number(a.seq === seq));
    for (const w of ordered) {
      const candidate = {
        ...period, windows: [{ ...w, seq }], effectiveFrom: day, effectiveUntil: addDays(day, 1),
      };
      const probe = { ...task, recurrence: { ...task.recurrence, periods: [candidate], exceptions: [] } };
      if (expandRecurrence(probe, weekStartOf(day)).some((o) => o.occurrenceDate === key)) return candidate;
    }
  }
  return null;
}

/**
 * End a repeat at `firstDay`, keeping every lived session where it is.
 * @returns {boolean} false, with nothing changed, if no period would be left.
 */
export function endRepeatAt(task, firstDay, lastDay) {
  const rec = task.recurrence;
  if (!rec) return false;
  const from = dateFromKey(firstDay);
  const after = addDays(dateFromKey(lastDay), 1);

  const periods = [];
  const later = [];
  for (const p of rec.periods) {
    const start = p.effectiveFrom ? dayStart(p.effectiveFrom) : null;
    if (start && start >= after) { later.push(p); periods.push(p); continue; }
    if (start && start >= from) continue;
    const runsPast = !p.effectiveUntil || dayStart(p.effectiveUntil) > from;
    periods.push(runsPast ? { ...p, effectiveUntil: from } : p);
  }
  const ownedLater = (key) => {
    const day = dateFromKey(dateOfOccurrence(key));
    return later.some((p) => periodActiveOn(p, day));
  };

  const exceptions = rec.exceptions || [];
  const isRelocation = (e) => e.action === 'move' && e.toDate && e.toDate !== dateOfOccurrence(e.date);
  const landingOf = (e) => dateFromKey(isRelocation(e) ? e.toDate : dateOfOccurrence(e.date));

  // Lived sessions landing on or after the cut that the calendar shows today.
  const kept = new Set();
  const dayPeriods = [];
  for (const [key, od] of Object.entries(task.occurrenceData || {})) {
    if (!isLived(od)) continue;
    const moved = exceptions.find((e) => e.date === key && isRelocation(e));
    const host = moved ? landingOf(moved) : dateFromKey(dateOfOccurrence(key));
    if (host < from || !shownSession(task, key, host)) continue;
    kept.add(key);
    // Moved and extra sessions are drawn from their exception, not a period.
    if (moved || key.endsWith('#add') || ownedLater(key)) continue;
    const p = dayPeriodFor(task, key);
    if (p) dayPeriods.push(p);
  }

  if (periods.length + dayPeriods.length === 0) return false;

  const nextExceptions = [];
  for (const e of exceptions) {
    const key = e.action === 'add' ? `${e.date}#add` : e.date;
    if (landingOf(e) < from || kept.has(key) || ownedLater(e.date)) {
      nextExceptions.push(e);
    } else if (isRelocation(e) && dateFromKey(dateOfOccurrence(e.date)) < from) {
      // Dropping this outright would put the session back on its original day.
      nextExceptions.push({ date: e.date, action: 'skip' });
    }
  }

  rec.periods = [...periods, ...dayPeriods];
  rec.exceptions = nextExceptions;
  return true;
}

/**
 * Carry out the ticked parts of a plan, record the stretch so training skips it,
 * and retrain. Anything that stopped qualifying since the plan was made is left
 * alone and counted in `skipped`.
 */
export function applyTidy(schedule, plan, { removeIds = plan.remove, endIds = plan.endRepeats } = {}) {
  const { firstDay, lastDay } = plan;
  let removed = 0;
  let ended = 0;
  let skipped = 0;
  for (const id of removeIds) {
    const t = schedule.tasks.find((x) => x.id === id);
    if (t && isRemovable(t, firstDay, lastDay)) { removeOuting(schedule, id); removed += 1; } else skipped += 1;
  }
  for (const id of endIds) {
    const t = schedule.tasks.find((x) => x.id === id);
    const qualifies = t && t.recurrence && sessionsIn(t, firstDay, lastDay).some((o) => !isLived(o));
    if (qualifies && endRepeatAt(t, firstDay, lastDay)) ended += 1; else skipped += 1;
  }
  const { config } = schedule;
  config.history = {
    ...(config.history || {}),
    inactiveSpans: mergeSpans([...inactiveSpans(config), { first: firstDay, last: lastDay }]),
  };
  schedule.retrain();
  return { removed, ended, skipped };
}
