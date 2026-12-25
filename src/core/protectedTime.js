// protectedTime.js — stretches Re-optimize must leave alone
// (design/REVIVAL-2026-12.md §3).
//
// ⚠️ It binds `autoSchedule` and NOTHING else. Dragging, clashes, wrap-up,
// projects and routines may all use this time, which is why the spans are read
// there and passed down as `avoid` rather than looked up inside
// `computeWindows`, where every automatic path would meet them.
//
// Stored as `config.protectedTime: [{ from, to }]`, epoch milliseconds, `to`
// exclusive, sorted and never overlapping. The key is absent when empty.

import { addDays, atTime, dateFromKey } from './time.js';

const GRID_START = '05:00';

/** Protected spans overlapping [from, to), as Date intervals. No range → all. */
export function protectedSpans(config, from = null, to = null) {
  return ((config && config.protectedTime) || [])
    .filter((s) => (!from || s.to > from.getTime()) && (!to || s.from < to.getTime()))
    .map((s) => ({ start: new Date(s.from), end: new Date(s.to) }));
}

/**
 * The span a form describes: whole grid days unless a clock time is given.
 * @returns {{start: Date, end: Date} | null} null when blank or not after its start
 */
export function spanFromForm({ fromDay, toDay, fromTime = '', toTime = '' }) {
  if (!fromDay || !toDay) return null;
  const start = atTime(dateFromKey(fromDay), fromTime || GRID_START);
  const last = dateFromKey(toDay);
  const end = toTime ? atTime(last, toTime) : atTime(addDays(last, 1), GRID_START);
  return end > start ? { start, end } : null;
}

function write(schedule, spans) {
  if (spans.length) schedule.config.protectedTime = spans;
  else delete schedule.config.protectedTime;
  schedule._touch();
}

/** Protect [start, end). Overlapping and touching spans become one. */
export function protectTime(schedule, start, end) {
  const all = [...(schedule.config.protectedTime || []), { from: start.getTime(), to: end.getTime() }]
    .sort((a, b) => a.from - b.from);
  const out = [];
  for (const s of all) {
    const last = out[out.length - 1];
    if (last && s.from <= last.to) last.to = Math.max(last.to, s.to);
    else out.push({ from: s.from, to: s.to });
  }
  write(schedule, out);
}

/** Remove the span that starts at `start`. */
export function clearProtected(schedule, start) {
  write(schedule, (schedule.config.protectedTime || []).filter((s) => s.from !== start.getTime()));
}
