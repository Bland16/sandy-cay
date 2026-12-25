// placement.js — pure placement geometry + the scored best-slot search used by
// autoSchedule, displacement, evacuation, ripple overflow, backfill and
// carryOver. Constraint precedence: deadline > zone > general windows
// (SPEC §2.2). Zone relaxation and parking implemented in placeTask().

import {
  atTime,
  dayStart,
  addDays,
  addMinutes,
  minutesBetween,
  weekdayIndex,
  dayKeyOf,
  clamp,
  dateKey,
  weekStart as weekStartOf,
} from './time.js';
import { walkGaps, breakMinForFill } from './gaps.js';
import { score } from './scoring.js';
import { arrivalDepletionFor, loadForTask } from './energy.js';
import { expandRecurrence } from './recurrence.js';

/**
 * Is automatic placement barred from this day? (design/DAY-NOTES.md D-6.)
 *
 * Reads the collection directly rather than calling `Schedule#isDayBlocked`,
 * because the placement engine is handed bare `{config, tasks, zones}` objects
 * by several tests and probes. Absent collection → nothing is blocked, which is
 * what every save written before this feature means.
 */
export function isDayBlocked(schedule, date) {
  const days = schedule && schedule.blockedDays;
  return Array.isArray(days) && days.includes(dateKey(date));
}

/** Config window bounds for a calendar day. */
export function dayWindowBounds(config, date) {
  const idx = weekdayIndex(date); // Mon=0 … Sun=6
  let win;
  if (idx <= 4) win = config.windows.monFri;
  else if (idx === 5) win = config.windows.sat;
  else win = config.windows.sun;
  return {
    start: atTime(dayStart(date), win.start),
    end: atTime(dayStart(date), win.end),
    maxTasks: win.maxTasks ?? Infinity,
    lightDay: !!win.lightDay,
  };
}

export function dayCapacityMin(config, date) {
  const b = dayWindowBounds(config, date);
  return Math.max(0, minutesBetween(b.start, b.end));
}

/** Subtract holes from base intervals. Returns Date intervals. */
export function subtractIntervals(base, holes) {
  let out = base.map((iv) => ({ start: iv.start, end: iv.end }));
  for (const hole of holes) {
    const next = [];
    for (const iv of out) {
      if (hole.end <= iv.start || hole.start >= iv.end) {
        next.push(iv);
        continue;
      }
      if (hole.start > iv.start) next.push({ start: iv.start, end: new Date(Math.min(hole.start.getTime(), iv.end.getTime())) });
      if (hole.end < iv.end) next.push({ start: new Date(Math.max(hole.end.getTime(), iv.start.getTime())), end: iv.end });
    }
    out = next.filter((iv) => iv.end.getTime() > iv.start.getTime());
  }
  return out;
}

/** Merge/union Date intervals. */
export function unionIntervals(intervals) {
  const sorted = [...intervals].sort((a, b) => a.start - b.start);
  const out = [];
  for (const iv of sorted) {
    const last = out[out.length - 1];
    if (last && iv.start.getTime() <= last.end.getTime()) {
      if (iv.end.getTime() > last.end.getTime()) last.end = iv.end;
    } else out.push({ start: iv.start, end: iv.end });
  }
  return out;
}

function zoneIntervalsOnDay(zone, date) {
  const key = dayKeyOf(date);
  return zone.windowsForDay(key).map((w) => ({ start: atTime(dayStart(date), w.start), end: atTime(dayStart(date), w.end) }));
}

/**
 * Allowed placement windows for a task on a given day.
 *  - task matches ≥1 zone → union of those zones' windows. **The zone defines
 *    the window for its own tags; it is NOT clipped to the general day.**
 *  - else → base minus exclusive zones' windows.
 *  - deadline clips every window to end ≤ deadline.
 *
 * `config.windows` is the DEFAULT availability for auto-placement — roughly
 * "when I'm awake and happy for the app to put things". A zone is a deliberate
 * statement that *this* time is for *these* tags, so it overrides that default
 * rather than being trimmed by it. Clipping to base meant a gym zone at
 * 06:00–08:00 was silently unusable while the day began at 08:00: the
 * intersection was empty, placement relaxed out of the zone, and the task
 * landed at 08:00 flagged "outside zone" — the user got the opposite of what
 * they drew. Same at the other end: an 18:00–22:00 study zone against a day
 * ending at 18:00.
 */
/**
 * The latest an AUTOMATICALLY-placed task may end on `date`, so that the next
 * day's first commitment is still `config.sleep.minHoursBeforeNextDay` away.
 * Returns null when the guard is off, or when tomorrow holds nothing.
 *
 * This is physics, so it clips the legal window rather than merely scoring
 * badly — a preference can be outvoted by a busy week, and "you get four hours'
 * sleep because Thursday was full" is not a trade the scheduler may make. Like
 * every other window rule it binds the scheduler and not the user's hand (R-1):
 * a manual drop never consults `computeWindows`.
 *
 * Recurrence matters here. Tomorrow's 09:00 lecture is usually an OCCURRENCE,
 * not a stored task, so filtering `!t.recurrence` without adding the occurrences
 * back would make the guard blind to exactly the commitments it exists to
 * protect (sharp edge #3).
 */
export function sleepCutoff(schedule, date) {
  const cfg = (schedule.config && schedule.config.sleep) || {};
  const hours = cfg.minHoursBeforeNextDay ?? 0;
  if (!hours) return null;
  const tomorrow = dayStart(addDays(date, 1));
  const dayAfter = addDays(tomorrow, 1);
  let earliest = null;
  const consider = (start) => {
    if (!start) return;
    const t = start.getTime();
    if (t < tomorrow.getTime() || t >= dayAfter.getTime()) return;
    if (!earliest || t < earliest.getTime()) earliest = start;
  };
  for (const t of schedule.tasks) {
    if (t.chunking || t.recurrence) continue;
    consider(t.startTime);
  }
  for (const iv of recurrenceIntervals(schedule, tomorrow, dayAfter)) consider(iv.start);
  if (!earliest) return null;
  return addMinutes(earliest, -hours * 60);
}

export function computeWindows(schedule, task, date, { ignoreZone = false, avoid = null } = {}) {
  // A blocked day has no legal window for AUTOMATIC placement (D-6). One
  // subtraction here covers every automatic path at once — autoSchedule,
  // displacement, carryOver and ripple's overflow branch all route through
  // placeTask → computeWindows (SPEC §2.2).
  //
  // ⚠️ It deliberately does NOT reach the hand. A manual drop never comes
  // through here, so dropping Christmas brunch onto a blocked day still lands,
  // and What-To-Do (which does not call this at all) still answers. Blocked
  // means the scheduler stays out, not that you may not go there.
  //
  // Note this is NOT relaxed by `ignoreZone`: that escape hatch exists so a
  // deadline can outrank a zone, and a day you blocked yourself is not a
  // scheduling constraint to be optimised around.
  if (isDayBlocked(schedule, date)) return [];
  const b = dayWindowBounds(schedule.config, date);
  const base = [{ start: b.start, end: b.end }];
  let windows;
  // A zone only constrains the days it's in force on: a summer job's hours must
  // stop shaping September (§1.2 effectiveFrom/effectiveUntil).
  const matching = ignoreZone ? [] : schedule.zones.filter((z) => z.activeOn(date) && z.matches(task));
  if (matching.length > 0) {
    windows = unionIntervals(matching.flatMap((z) => zoneIntervalsOnDay(z, date)));
    // Matching a zone routes the task IN, but exclusivity is symmetric: a *different*
    // exclusive zone the task does NOT match still reserves its hours against
    // everyone else, and a matching window can overlap it (Work 09:00–18:30 vs an
    // evening Study block, both exclusive). Carve those out here too — the `else`
    // branch already does for the non-matching case — or a work task lands inside
    // the study block. If nothing survives, placeTask's relaxation (ignoreZone)
    // is the deadline > zone escape hatch.
    const otherHoles = schedule.zones
      .filter((z) => z.exclusive && z.activeOn(date) && !z.matches(task))
      .flatMap((z) => zoneIntervalsOnDay(z, date));
    windows = subtractIntervals(windows, otherHoles);
  } else {
    const exclusiveHoles = ignoreZone
      ? []
      : schedule.zones
        .filter((z) => z.exclusive && z.activeOn(date))
        .flatMap((z) => zoneIntervalsOnDay(z, date));
    windows = subtractIntervals(base, exclusiveHoles);
  }
  if (task.deadline) {
    windows = windows
      .map((iv) => ({ start: iv.start, end: new Date(Math.min(iv.end.getTime(), task.deadline.getTime())) }))
      .filter((iv) => iv.end.getTime() > iv.start.getTime());
  }
  // Sleep guard last, so it clips whatever survived — including a zone's own
  // window. A zone defines when its tags may run; it does not get to override
  // the night before a 06:00 start.
  const cutoff = sleepCutoff(schedule, date);
  if (cutoff) {
    windows = windows
      .map((iv) => ({ start: iv.start, end: new Date(Math.min(iv.end.getTime(), cutoff.getTime())) }))
      .filter((iv) => iv.end.getTime() > iv.start.getTime());
  }
  // Protected time (REVIVAL-2026-12 §3). Like a blocked day it is not relaxed by
  // `ignoreZone`; unlike one it is passed in, because only Re-optimize obeys it.
  return avoid ? subtractIntervals(windows, avoid) : windows;
}

/** Occupied minutes overlapping a day's window (for fill ratio). */
export function occupiedMinutesOnDay(occupied, config, date) {
  const b = dayWindowBounds(config, date);
  let total = 0;
  for (const iv of occupied) {
    const s = Math.max(iv.start.getTime(), b.start.getTime());
    const e = Math.min(iv.end.getTime(), b.end.getTime());
    if (e > s) total += Math.round((e - s) / 60000);
  }
  return total;
}

export function intervalsOf(tasks) {
  return tasks.map((t) => ({ start: t.startTime, end: t.endTime, task: t }));
}

/**
 * Occupied intervals contributed by recurring tasks over [from, to].
 *
 * A recurring parent must be filtered OUT of an occupied set — it's a pattern
 * record, not a thing sitting in the day. But its materialized occurrences are
 * `type: 'fixed'` anchors (§4.4), so dropping the parent without adding the
 * occurrences back makes those hours look free, and placement walks straight
 * through a pinned gym. Every caller that builds an occupied set from
 * `!t.recurrence` needs to concat this.
 */
export function recurrenceIntervals(schedule, from, to) {
  const out = [];
  const seen = new Set();
  const endMs = (to || addDays(from, 7)).getTime();
  let ws = weekStartOf(from);
  // Expand each week the range touches (a lookahead can cross a week boundary).
  for (let guard = 0; ws.getTime() <= endMs && guard < 60; guard += 1) {
    for (const t of schedule.tasks) {
      if (!t.recurrence) continue;
      for (const occ of expandRecurrence(t, ws)) {
        if (seen.has(occ.id)) continue;
        seen.add(occ.id);
        out.push({ start: occ.startTime, end: occ.endTime, task: occ });
      }
    }
    ws = addDays(ws, 7);
  }
  return out;
}

/**
 * Scored search for the best slot for `task` in [from, to].
 * @returns { slot:{start,end}, score, day } | null
 */
export function findBestSlot(schedule, task, opts = {}) {
  const config = schedule.config;
  const durationMin = task.getDuration() || config.defaultDuration;
  const from = opts.from ? new Date(opts.from) : new Date();
  const to = opts.to ? new Date(opts.to) : addDays(from, config.maxPlacementLookahead);
  const origin = opts.origin || task.startTime;
  const occupied = opts.occupied || [];
  const ignoreZone = !!opts.ignoreZone;
  const ignoreBreaks = !!opts.ignoreBreaks;
  const lookaheadHorizonMin = config.maxPlacementLookahead * 24 * 60;
  const weights = schedule._weights();
  // D-1 (design/ENERGY-PLACEMENT-EVAL.md): how depleted you ARRIVE at the slot,
  // evaluated per candidate — the quantity is slot-shaped and cannot live in a
  // day chooser. Built once here because the factory hoists `learnedCapacity`,
  // which walks every rated sample and every rated day; per-slot that walk
  // would run once per candidate. `taskLoad` is likewise fixed for the search.
  const depletionAt = arrivalDepletionFor(schedule);
  const taskLoad = loadForTask(schedule, task);

  let best = null;
  const lastDay = dayStart(to);
  for (let d = dayStart(from); d.getTime() <= lastDay.getTime(); d = addDays(d, 1)) {
    const windows = computeWindows(schedule, task, d, { ignoreZone, avoid: opts.avoid });
    if (windows.length === 0) continue;
    const capacity = dayCapacityMin(config, d) || 1;
    // ⚠️ Sliced by the CALENDAR DAY, not by `config.windows`. Since SPEC §2.1's
    // amendment a zone DEFINES the window for its own tags and is no longer
    // clipped to the day window — so an hour that is inside a zone but outside
    // `config.windows` was filtered out here and then walked as if free, and
    // placement landed straight on top of an existing task.
    //
    // Stock config is enough to hit it: Sunday opens at 10:00, so any
    // Sunday-morning zone does. Measured — an 08:45 stretch placed on top of an
    // 08:00 run, silently, with no warning. Found independently by two probe
    // agents, from the placement side and from the generation side.
    //
    // `walkGaps` re-filters per window, so a wider slice is safe.
    const dayFrom = dayStart(d);
    const dayTo = addDays(dayFrom, 1);
    const dayOccupied = occupied.filter((iv) => iv.end > dayFrom && iv.start < dayTo);
    const occMin = occupiedMinutesOnDay(dayOccupied, config, d);
    const fill = clamp(occMin / capacity, 0, 1);
    const breakMin = ignoreBreaks ? 0 : breakMinForFill(fill, config);

    for (const win of windows) {
      // Clamp the window start to the search lower bound (forward-only / now).
      //
      // The clamp is unconditional on purpose. It used to also require
      // `from < win.end`, which quietly did nothing for a window lying entirely
      // BEHIND `from` — so searching from 19:00 walked Wednesday's 08:00–18:00
      // window from 08:00 and placed the task eleven hours into the past. Clamp
      // first, then let the next line drop any window `from` has already passed.
      let wStart = win.start;
      if (from.getTime() > wStart.getTime()) wStart = new Date(from.getTime());
      if (wStart.getTime() >= win.end.getTime()) continue;
      const cands = walkGaps({ windowStart: wStart, windowEnd: win.end, occupied: dayOccupied, durationMin, breakMin });
      for (const slot of cands) {
        if (task.deadline && slot.end.getTime() > task.deadline.getTime()) continue;
        const dayFillAfter = clamp((occMin + durationMin) / capacity, 0, 1);
        // ⚠️ READS THE CONFIG VALUE, which it did not until 2026-09-04. This
        // hardcoded `1`, while `config.stabilityBonus` sat declared, documented
        // as Cabana-tunable, named in SPEC §2.3's formula — and read by nothing.
        // Setting it did nothing at all.
        const stability = task.placedBy === 'user' && slot.start.getTime() === task.startTime.getTime()
          ? (Number.isFinite(config.stabilityBonus) ? config.stabilityBonus : 1)
          : 0;
        const ms = schedule._modelScore(task, slot);
        const s = score({
          slotStart: slot.start,
          origin,
          lookaheadHorizonMin,
          dayFillAfter,
          stability,
          modelScore: ms,
          // The task under placement is excluded from its own arrival state.
          arrivalDepletion: depletionAt(slot.start, taskLoad, { excludeId: task.id }),
          // Finish-early preference: a fifth of the RUNWAY clear of the
          // deadline, where the runway starts at `from` — the moment the plan is
          // being made. Nothing about the task's own size enters into it, so a
          // chunked project and its individual sittings all aim at the same
          // moment and there is nothing to pass down.
          slotEnd: slot.end,
          deadline: task.deadline,
          runwayStart: from,
          weights,
        });
        if (
          !best ||
          s > best.score + 1e-9 ||
          (Math.abs(s - best.score) <= 1e-9 && slot.start.getTime() < best.slot.start.getTime())
        ) {
          best = { slot, score: s, day: new Date(d.getTime()) };
        }
      }
    }
  }
  return best;
}

/**
 * Place `task` honouring deadline > zone > windows, with relaxation + parking
 * (SPEC §2.2). Mutates the task's position and its warning/info flags.
 * With `opts.avoid` there is no last-resort park: parking would put the task
 * inside time it was told to stay out of, so it reports failure instead and
 * leaves the task exactly as it was.
 * @returns { placed, slot, outsideZone, warning }
 */
export function placeTask(schedule, task, opts = {}) {
  const config = schedule.config;
  // Only a zone that's actually in force can relax or flag "placed outside" —
  // an expired zone must not leave a badge about a rule that no longer exists.
  const zoneDay = opts.from || task.startTime;
  const matchesZone = schedule.zones.some((z) => z.activeOn(zoneDay) && z.matches(task));
  // Deadline caps the search end.
  const searchOpts = { ...opts };
  if (task.deadline) {
    const cap = task.deadline;
    if (!searchOpts.to || new Date(searchOpts.to).getTime() > cap.getTime()) searchOpts.to = cap;
  }

  // 1) honour zone.
  let best = findBestSlot(schedule, task, searchOpts);
  let outsideZone = false;

  // 2) zone relaxation — no pre-deadline zone capacity → general windows.
  if (!best && matchesZone) {
    best = findBestSlot(schedule, task, { ...searchOpts, ignoreZone: true });
    if (best) outsideZone = true;
  }

  // 3) park: no capacity anywhere pre-deadline → violate break padding.
  let warning = false;
  if (!best) {
    best = findBestSlot(schedule, task, { ...searchOpts, ignoreZone: true, ignoreBreaks: true });
    if (best) {
      warning = true;
      if (matchesZone) outsideZone = true;
    }
  }

  // 4) still nothing (e.g. deadline already impossible) → park at earliest
  //    pre-deadline window start; last resort keeps the task visible.
  if (!best && opts.avoid) return { placed: false, slot: null, outsideZone: false, warning: true };
  if (!best) {
    const from = searchOpts.from ? new Date(searchOpts.from) : new Date();
    const windows = computeWindows(schedule, task, from, { ignoreZone: true });
    const wStart = windows[0] ? windows[0].start : dayWindowBounds(config, from).start;
    // Clamp to `from`. This branch had exactly the bug the SCORED search was
    // fixed for in session 2 — it parked at the window's own start regardless
    // of how far into the day `from` already was, so an overdue task (whose
    // deadline nothing can satisfy, hence this branch) landed at 08:00 when it
    // was already 15:00. A park is a last resort to keep the task VISIBLE; it
    // is not a licence to schedule into hours that have already been lived.
    let start = wStart.getTime() < from.getTime() ? new Date(from.getTime()) : wStart;
    const durMin = task.getDuration() || config.defaultDuration;

    // ⚠️ PARKS MUST NOT PARK ON EACH OTHER. This branch computed its position
    // from the window and `from` alone and never looked at `occupied`, so every
    // task that reached it landed on the SAME instant. Reported from use:
    // "re-optimize places about 3 things in the same row each time I run it."
    // Measured on a week with no room in it, three homeless tasks:
    //
    //     Homeless 0   Mon 08:00 -> 09:00
    //     Homeless 1   Mon 08:00 -> 09:00
    //     Homeless 2   Mon 08:00 -> 09:00
    //
    // A park is a LAST RESORT whose entire purpose is to keep the task visible,
    // and three tasks on one instant are three tasks you cannot see. Overlapping
    // real work is this branch's nature and is left alone — by the time we are
    // here, step 3 has already searched every window with breaks and zones
    // relaxed and found nothing free, so overlapping SOMETHING is unavoidable.
    // Overlapping another park is not, and it is the one collision that hides
    // the thing it is trying to show.
    const parked = (opts.occupied || []).filter(
      (iv) => iv.task && iv.task !== task && iv.task.id !== task.id && iv.task.schedulingWarning,
    );
    // Bounded: each step clears one parked interval, and there are finitely many.
    for (let guard = 0; guard < parked.length + 1; guard += 1) {
      const s0 = start.getTime();
      const e0 = s0 + durMin * 60000;
      const hit = parked.find((iv) => iv.start.getTime() < e0 && iv.end.getTime() > s0);
      if (!hit) break;
      start = new Date(hit.end.getTime());
    }

    best = { slot: { start, end: addMinutes(start, durMin) }, score: 0, day: dayStart(from) };
    warning = true;
  }

  task.placeAt(best.slot.start);
  task.schedulingWarning = warning;
  task.schedulingInfo = outsideZone ? 'outside-zone' : null;
  return { placed: true, slot: best.slot, outsideZone, warning };
}
