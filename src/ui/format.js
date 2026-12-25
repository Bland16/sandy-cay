// format.js — pure presentation helpers (no engine mutation). Time math for
// display only; the engine remains the source of truth for scheduling.

import { formatHHMM, weekStart, addDays, isoWeek, gridDayOf, dateFromKey, DAY_START_HOUR } from '../core/index.js';

export const DAY_NAMES = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];
export const DAY_FULL = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];
export const DAY_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
export const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** Human duration: 90 → "1h 30m", 60 → "1h", 45 → "45m". */
export function fmtDur(mins) {
  const m = Math.max(0, Math.round(mins));
  const h = Math.floor(m / 60);
  const mm = m % 60;
  if (h && mm) return `${h}h ${mm}m`;
  if (h) return `${h}h`;
  return `${m}m`;
}

/** 12-hour clock label matching the mockup's time axis ("8a", "1p"). */
/** Grid rows run past 24 (the 5am-anchored day), so 26 must read "2a", not "2p". */
export function hourLabel(h) {
  const hh = ((h % 24) + 24) % 24;
  const disp = hh % 12 === 0 ? 12 : hh % 12;
  return `${disp}${hh >= 12 ? 'p' : 'a'}`;
}

export function fmtTime(date) {
  return formatHHMM(date);
}

/** "9:00–10:30" for a task's own span. */
export function fmtRange(task) {
  return `${fmtTime(task.startTime)}–${fmtTime(task.endTime)}`;
}

/** "July 13 – 19" week-range sign, plus the "2026 · wk NN" sub-line.
 *
 *  Both the year and the week come from the engine's `isoWeek`, and they have to
 *  come from the SAME place: pairing a calendar year with an ISO week number
 *  mislabels the turn of the year (the week of 2026-12-28 is 2026-W53, so a
 *  calendar year would sign it "2027 · wk 53"). The Wrap report's filename is
 *  built from the same helper, so the sign and the PDF always agree. */
export function weekSign(ws) {
  const start = weekStart(ws);
  const end = addDays(start, 6);
  const sameMonth = start.getMonth() === end.getMonth();
  const left = `${MONTHS[start.getMonth()]} ${start.getDate()}`;
  const right = sameMonth ? `${end.getDate()}` : `${MONTHS[end.getMonth()]} ${end.getDate()}`;
  const { year, week } = isoWeek(start);
  return { range: `${left} – ${right}`, sub: `${year} · wk ${week}` };
}

/** Hour in decimal (9:30 → 9.5) for grid positioning. */
export function decimalHour(date) {
  return date.getHours() + date.getMinutes() / 60;
}

/** The grid is a full 24 hours (SPEC §2.1, §11: "the grid is 24h and users may
 *  drag anywhere"). config.windows bound AUTOMATIC placement only, so hours
 *  outside them still exist as drop targets — shaded, not missing (windowForDay).
 *
 *  The day is anchored at 05:00 rather than midnight: it runs 05:00 → 05:00, so
 *  a 02:00 task belongs to the night it actually belongs to (the previous
 *  column, row 26) instead of jumping to the next day. Rows therefore run
 *  5 → 29, and hour 26 means 02:00 tomorrow. */
export function gridBounds() {
  return { start: DAY_START_HOUR, end: DAY_START_HOUR + 24 }; // 5 → 29
}

/** Decimal hour on the 5am-anchored grid: 02:00 → 26, 09:30 → 9.5. */
export function gridHour(date) {
  const h = decimalHour(date);
  return h < DAY_START_HOUR ? h + 24 : h;
}

// `gridDayOf` and `DAY_START_HOUR` live in core/time.js, because the tidy and
// protected time have to agree with these columns about which day 02:00 is.
export { gridDayOf, DAY_START_HOUR };

/** What a Re-optimize did, for the toast. Both buttons say it the same way. */
export function reoptimizedMessage({ placed, warnings, protectedCount }) {
  return `Re-optimized · ${placed.length} placed, ${warnings.length} flagged`
    + (protectedCount ? `, ${protectedCount} protected` : '');
}

const WEEK_NAMES = {
  1: '1st', 2: '2nd', 3: '3rd', 4: '4th', 5: '5th', last: 'last',
};
const dayName = (date) => DAY_NAMES[(date.getDay() + 6) % 7];

/** "2nd & 4th Thu 19:30–22:00, Mon, Feb 1 19:30–22:00" for when an activity happens. */
export function timesText({ times, dates, openHours }) {
  const rows = [
    ...(times || []).map((t) => `${t.weeks ? `${t.weeks.map((w) => WEEK_NAMES[w]).join(' & ')} ` : ''}${DAY_NAMES[DAY_KEYS.indexOf(t.day)]} ${t.start}–${t.end}`),
    ...(dates || []).map((t) => `${dateText(dateFromKey(t.date))} ${t.start}–${t.end}`),
  ];
  return `${openHours ? 'open ' : ''}${rows.join(', ')}`;
}

/** "Mon, Feb 1" */
export function dateText(date) {
  return `${dayName(date)}, ${MONTHS[date.getMonth()]} ${date.getDate()}`;
}

/** "Thu 19:30–22:00" for a session. */
export function sessionText({ start, end }) {
  return `${dayName(new Date(start))} ${formatHHMM(new Date(start))}–${formatHHMM(new Date(end))}`;
}

/** "move 4, leave 2, mark 1 done", leaving out zeros. */
export const carryCounts = (words, counts) => words
  .map(([word, after = ''], i) => (counts[i] ? `${word} ${counts[i]}${after}` : ''))
  .filter(Boolean).join(', ').replace(/^./, (c) => c.toUpperCase());

/** What carrying forward did. `week` is named only when it is not the one asked for. */
export function carriedText({ carried, left, done, missedDeadline, gone }, week = null) {
  const missed = missedDeadline.length;
  return [
    carryCounts([['moved', week ? ` to ${week}` : ''], ['left'], ['marked', ' done']], [carried.length, left.length, done.length]),
    missed ? `${missed} missed ${missed === 1 ? 'its' : 'their'} deadline` : '',
    gone ? `${gone} had changed` : '',
  ].filter(Boolean).join(' · ') || 'Nothing to carry forward';
}

/** What moving a booking or its travel did, for the toast; '' when it speaks for itself. */
export function outingMovedText(booking, { displaced, warned, missed }) {
  const names = (tasks) => tasks.map((t) => t.title).join(', ');
  return [
    missed ? `${booking.title} runs ${sessionText(booking.outing)}` : '',
    displaced.length ? `moved ${names(displaced)}` : '',
    warned.length ? `no free slot found for ${names(warned)}` : '',
  ].filter(Boolean).join(' · ');
}

/** The auto-placement window for a day key (§2.1) — the hours outside it are
 *  shaded: the scheduler won't place there, but you may drag there. */
export function windowForDay(config, dayKey) {
  if (dayKey === 'sat') return config.windows.sat;
  if (dayKey === 'sun') return config.windows.sun;
  return config.windows.monFri;
}

/** A recurring occurrence card carries id "parent@YYYY-MM-DD". */
export function isOccurrence(task) {
  return task.isOccurrence === true;
}

/** Percentage helper for load meters. */
export function pct(ratio) {
  return `${Math.round(Math.min(1, Math.max(0, ratio)) * 100)}%`;
}

/**
 * A todo's date, said as a FACT (design/TODO-LIST.md §8.5): "due 3 Oct",
 * "due today", "was due 28 Sep". Never coral and never a count of days late —
 * the same rule the commitments footer follows ("no 'you missed'").
 * `deadline` and `todayKey` are 'YYYY-MM-DD'; returns '' for an undated todo.
 */
export function todoDueText(deadline, todayKey) {
  if (!deadline) return '';
  if (deadline === todayKey) return 'due today';
  const [, m, d] = deadline.split('-').map(Number);
  const day = `${d} ${MONTHS[m - 1]}`;
  return deadline < todayKey ? `was due ${day}` : `due ${day}`;
}

/** The one-line summary a todo's row shows: "15–30m · due 3 Oct". */
export function todoMeta(todo, todayKey) {
  // "15–30m", one unit for the pair, when both are under an hour; "1h–2h" else.
  let len;
  if (todo.durationMin === todo.durationMax) len = fmtDur(todo.durationMin);
  else if (todo.durationMax < 60) len = `${todo.durationMin}–${todo.durationMax}m`;
  else len = `${fmtDur(todo.durationMin)}–${fmtDur(todo.durationMax)}`;
  const due = todoDueText(todo.deadline, todayKey);
  return due ? `${len} · ${due}` : len;
}
