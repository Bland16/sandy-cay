// conflicts.js — drop-conflict resolution (SPEC §3.1) and the magnitude-aware
// ripple/displace chooser (SPEC §3.2, OD-8).

import { weekStart as weekStartOf, addDays, dayStart } from './time.js';
import { placeTask, intervalsOf, recurrenceIntervals } from './placement.js';
import { expandRecurrence } from './recurrence.js';

/**
 * What occupies [start, end), and which of it cannot be moved aside. Read-only.
 * The one answer to "what is in the way", shared by a drop and by the Something
 * To Do panel, so an offer can never promise what the drop then refuses.
 * @returns {{ blockers: Task[], immovable: {task: Task, why: string}[] }} why is
 *   'repeating' | 'finished' | 'pinned' | 'fixed' | 'protected'
 */
export function classifyBlockers(schedule, start, end, { excludeIds = [] } = {}) {
  const protectedTags = schedule.config.protectedTags;
  // Every week the span touches, and the one before for a session past midnight.
  const weeks = [];
  for (let ws = weekStartOf(addDays(start, -1)); ws < end; ws = addDays(ws, 7)) weeks.push(ws);
  const isInTheWay = (t) => t.startTime.getTime() < end.getTime() && start.getTime() < t.endTime.getTime();
  // Blocking tasks: real tasks + recurrence occurrences for the week.
  const blockers = [];
  for (const t of schedule.tasks) {
    if (excludeIds.includes(t.id)) continue;
    if (t.chunking) continue;
    // ⚠️ HISTORY IS NOT A BLOCKER TO BE SHOVED ASIDE (§2.4's resolved rule).
    // A `skipped` task is resolved as not-done: it neither moves nor holds its
    // old slot, so it is not a blocker at all and the drop simply lands on it.
    // Without this it was evicted and re-placed into the FUTURE — a session you
    // had already declined, put back on your calendar.
    if (t.completion === 'skipped') continue;
    if (t.recurrence) blockers.push(...weeks.flatMap((ws) => expandRecurrence(t, ws)).filter((o) => o.completion !== 'skipped' && isInTheWay(o)));
    else if (isInTheWay(t)) blockers.push(t);
  }
  const whyFixed = (t) => {
    if (t.isOccurrence) return 'repeating';
    // ⚠️ FINISHED WORK ANCHORS, exactly as it does in `autoSchedule` — you were
    // there, those hours are spent, so they are not free to be re-planned.
    if (t.holdsItsSlot()) return 'finished';
    if (!t.isAnchored(protectedTags)) return null;
    if (t.pinned) return 'pinned';
    return t.type === 'fixed' ? 'fixed' : 'protected';
  };
  const immovable = blockers.map((task) => ({ task, why: whyFixed(task) })).filter((b) => b.why);
  return { blockers, immovable };
}

/**
 * Resolve conflicts created by dropping/placing `droppedTask`.
 * R-1: the dropped task wins by the user's action; priority is NOT compared.
 * @returns { displaced: Task[], warned: Task[], rejected?: bool, snapBack?: bool,
 *            reason?: string, occurrenceMenu?: bool, occurrence?: Task,
 *            options?: string[] }
 */
export function resolveDropConflicts(schedule, droppedTask, opts = {}) {
  // Never re-place an evicted task into the past. Its search starts at its own
  // day, but if that day is today the floor is *now* — dropping onto a full
  // afternoon at 11:13 must not shove the displaced task back to 09:00 this
  // morning. Injected like autoSchedule/carryOver so tests stay deterministic.
  const now = opts.now || new Date();

  const { blockers, immovable } = classifyBlockers(
    schedule, droppedTask.startTime, droppedTask.endTime, { excludeIds: [droppedTask.id] },
  );
  const displaced = [];
  const warned = [];

  if (immovable.length) {
    const { task: target, why } = immovable[0];
    // Recurring occurrence target → occurrence menu, no silent default (§3.1/4C).
    if (why === 'repeating') {
      return { displaced, warned, occurrenceMenu: true, occurrence: target, options: ['move', 'skip', 'cancel'] };
    }
    // Finished / pinned / fixed / protected → reject the drop (snap-back), rather
    // than silently overlapping: the only answer that does not lie about the day.
    const what = why === 'finished' ? 'finished work' : why;
    return { displaced, warned, rejected: true, snapBack: true, reason: `Conflicts with ${what}: ${target.title}` };
  }

  // No rejection → evict every flexible/unpinned overlap and re-place it.
  for (const target of blockers) {
    // Rebuilt EVERY pass, deliberately. intervalsOf snapshots the Date objects,
    // and placeTask assigns fresh ones when it re-places a task — so a snapshot
    // taken before this loop still describes the slot the previous evictee just
    // vacated, and every later evictee is placed blind on top of it. evacuate.js
    // and carryOver.js already recompute inside their loops; this must too.
    // ⚠️ THE SEARCH RANGE FIRST, because the occupied set has to span it. This
    // expanded recurrence for `ws` alone while the search ran three days from
    // the target's own day — so displacing a Saturday task walked straight
    // through Monday's recurring lecture (sharp edge #3). Measured: the
    // displaced task landed 08:00-10:00 on top of a 09:00-11:00 lecture.
    let from = opts.from ? new Date(opts.from) : dayStart(target.startTime);
    if (from.getTime() < now.getTime()) from = new Date(now.getTime());
    const to = opts.to ? new Date(opts.to) : addDays(from, schedule.config.maxPlacementLookahead);
    const others = intervalsOf(
      schedule.tasks.filter((t) => t !== droppedTask && !t.chunking && !t.recurrence),
    ).concat(recurrenceIntervals(schedule, from, to));
    // occupied = everyone except the evicted target, including the dropped task.
    const occupied = others
      .filter((iv) => iv.task !== target && iv.task.id !== target.id)
      .concat([{ start: droppedTask.startTime, end: droppedTask.endTime, task: droppedTask }]);
    target.history.displacedCount += 1;
    const res = placeTask(schedule, target, { from, to, occupied, origin: target.startTime });
    target.placedBy = 'auto';
    displaced.push(target);
    if (res.warning) warned.push(target);
  }

  return { displaced, warned };
}

/**
 * Decide ripple vs displace (OD-8). Cause sets the bias, magnitude can flip it.
 *
 * dayState = {
 *   downstreamCount,   // movable tasks downstream of the pivot
 *   spareBreakMin,     // compressible break padding downstream (above minimum)
 *   tailRoomMin,       // free minutes between last downstream task and day end
 *   taskMin,           // typical downstream task duration (for evac count)
 *   displaceMoveMin,   // estimated minutes the evicted task(s) travel (score-loss proxy)
 *   evacuationPenalty  // optional override of config.evacuationPenalty
 * }
 */
export function strategyCosts(cause, deltaMin, dayState, config) {
  const penalty = dayState.evacuationPenalty ?? config.evacuationPenalty;
  const bias = config.strategyBias ?? 0.8;
  const downstreamCount = dayState.downstreamCount ?? 0;
  const taskMin = dayState.taskMin ?? 60;

  const residual = Math.max(0, deltaMin - (dayState.spareBreakMin ?? 0));
  const overflow = Math.max(0, residual - (dayState.tailRoomMin ?? 0));
  const evac = overflow > 0 ? Math.ceil(overflow / taskMin) : 0;
  const shiftMin = residual * downstreamCount;
  let ripple = shiftMin + evac * penalty;
  let displace = dayState.displaceMoveMin ?? 0;

  if (cause === 'resize') ripple *= bias;
  else if (cause === 'drop') displace *= bias;

  return { ripple, displace };
}

export function chooseConflictStrategy(cause, deltaMin, dayState, config) {
  const { ripple, displace } = strategyCosts(cause, deltaMin, dayState, config);
  return ripple <= displace ? 'ripple' : 'displace';
}
