// Task.js — the Task class (SPEC §1.1). All date fields are Date instances with
// seconds zeroed. Every instance round-trips via toJSON()/fromJSON() at
// schemaVersion 1.

import { makeId } from './ids.js';
import { reviveRecurrence, recurrenceToJSON } from './recurrenceSerde.js';
import { normalizeLoad } from './energy.js';
import {
  zeroSeconds,
  addMinutes,
  minutesBetween,
  daysBetween,
  dateKey,
  dateFromKey,
  dateToJSON,
  dateFromJSON,
} from './time.js';

const DEFAULT_DURATION = 60;

const isDateKey = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && dateKey(dateFromKey(v)) === v;

function emptyHistory() {
  return { moveCount: 0, displacedCount: 0, rippleCount: 0, carriedCount: 0 };
}

export class Task {
  constructor(data = {}) {
    if (!data.title || String(data.title).trim() === '') {
      throw new Error('Task requires a title (the only required field).');
    }
    this.title = String(data.title);
    this.id = data.id || makeId(this.title);
    this.details = data.details ?? '';
    this.tags = Array.isArray(data.tags) ? [...data.tags] : [];
    this.type = data.type === 'fixed' ? 'fixed' : 'flexible';
    this.pinned = data.pinned ?? false;
    this.priority = clampPriority(data.priority ?? 3);

    // Time. startTime defaults to "now-ish" only when omitted; callers that care
    // about determinism always pass explicit dates.
    //
    // `durationMin` is how you say "45 minutes, you pick when": it sets the span
    // without pinning a start, so the task still goes through scored placement
    // (7A) instead of a caller having to pre-compute a slot and, by handing over
    // a startTime, accidentally opting out of placement altogether.
    const start = data.startTime ? zeroSeconds(new Date(data.startTime)) : zeroSeconds(new Date());
    const span = data.durationMin > 0 ? data.durationMin : DEFAULT_DURATION;
    let end = data.endTime ? zeroSeconds(new Date(data.endTime)) : addMinutes(start, span);
    // Guard: end <= start → swap; equal → +defaultDuration (SPEC §1.1).
    if (end.getTime() < start.getTime()) {
      const tmp = start;
      this.startTime = end;
      this.endTime = tmp;
    } else if (end.getTime() === start.getTime()) {
      this.startTime = start;
      this.endTime = addMinutes(start, DEFAULT_DURATION);
    } else {
      this.startTime = start;
      this.endTime = end;
    }

    this.deadline = data.deadline ? zeroSeconds(new Date(data.deadline)) : null;
    this.placedBy = data.placedBy === 'user' ? 'user' : 'auto';
    // Which Activity template this was instantiated from, if any (EDITOR-REDESIGN
    // §7.1). Null for ordinary tasks. Feeds the "most used" sort only.
    this.activityId = data.activityId ?? null;
    this.schedulingWarning = data.schedulingWarning ?? false;
    // Non-color info flag for the "placed outside zone — due Wed" badge (SPEC
    // §2.2). Distinct from schedulingWarning (physics failure). null | string.
    this.schedulingInfo = data.schedulingInfo ?? null;
    this.missedDeadline = data.missedDeadline ?? false;
    this.completion = data.completion ?? null;
    this.satisfaction = data.satisfaction ? { ...data.satisfaction } : null;
    // The four-axis energy reserve you were CARRYING when this task began,
    // snapshotted at the moment it was rated. Engine-recorded, never user-set,
    // and never recomputed — the whole point is that it captures the day as it
    // actually was. Recomputing it later from the current schedule would be
    // retroactive fiction, because tasks have since been added, moved and
    // deleted. `dayFill` has sat dead in the learning model for exactly this
    // reason; this is the fix for that class of problem.
    this.energyAt = data.energyAt ? { ...data.energyAt } : null;
    // How full the day was when this task began, snapshotted at rating time for
    // exactly the same reason as `energyAt`. It was read by the learning model
    // from a field nothing ever wrote (`_dayFillAtCompletion`), so the feature
    // has been silently constant-zero since it was added.
    this.dayFillAtCompletion = data.dayFillAtCompletion ?? null;
    this.history = data.history ? { ...emptyHistory(), ...data.history } : emptyHistory();
    this.recurrence = data.recurrence ? reviveRecurrence(data.recurrence) : null;
    this.occurrenceData = data.occurrenceData ? { ...data.occurrenceData } : {};
    this.chunking = data.chunking ? reviveChunking(data.chunking) : null;
    this.parentId = data.parentId ?? null;
    // Optional per-task energy load (design/ENERGY-MODEL.md): set when an activity
    // with a load override is instantiated, so a specific thing can spend/restore
    // differently from its bucket. null = inherit the bucket's load.
    this.load = data.load ? normalizeLoad(data.load) : null;
    // Virtual-occurrence marker: set on materialized recurrence occurrences.
    this.isOccurrence = data.isOccurrence ?? false;
    this.occurrenceDate = data.occurrenceDate ?? null; // 'YYYY-MM-DD'
    // ROUTINE TOUCHPOINT (design/ROUTINES.md R-A). A routine lays down one
    // anchored task per ACTIVE step — load, switch, fold — with the passive
    // waits as the gaps between them. These two fields are the whole link:
    // which run this belongs to, and where in the chain it sits.
    //
    // ⚠️ This is the DERIVED half of the hybrid. The chain's membership and its
    // placement live HERE, on the tasks, so deleting a touchpoint by hand makes
    // the chain honestly shorter and can never leave a record disagreeing with
    // the grid. The PROGRAM — the steps, the waits, and any per-run tweak —
    // lives in `RoutineInstance`, because a passive wait is not a task and a
    // stretched wash has nowhere else to go.
    // A BOOKING of an activity with a session, travel, a place or notes, and the
    // TRAVEL block that leads to it (design/EVENTS-2026-12.md §1). Placed only by
    // outing.js; not in `UPDATE_WHITELIST`.
    this.outing = reviveOuting(data.outing);
    this.travelTo = data.travelTo && data.travelTo.id
      ? { id: String(data.travelTo.id), place: data.travelTo.place ?? null } : null;
    // The day it was on when "Leave" was answered to carrying it forward. Counts
    // only while it is still on that day (design/CARRY-FORWARD-2026-12.md §3).
    this.leftOn = isDateKey(data.leftOn) ? data.leftOn : null;
    this.routineId = data.routineId ?? null;
    this.stepIndex = Number.isInteger(data.stepIndex) ? data.stepIndex : null;

    // ════════════════════════════════════════════════════════════════════════
    // WHERE THIS TASK CAME FROM, if it came from somewhere
    // ════════════════════════════════════════════════════════════════════════
    //
    // `{ uid, calendarId, importedAt }` for a task built from a calendar event
    // you did not write; `null` for anything you made here. See
    // design/CALENDAR-IMPORT.md §2.2 — its absence was the root cause of the
    // whole import family of bugs.
    //
    // BOTH import paths already receive the identifier and threw it away:
    // `parseICS` reads `UID` and `normalizeGoogleEvent` sets `uid: ev.id`. With
    // nothing recorded, a re-import minted a fresh task id every time, so
    // deduping was not unimplemented — it was INEXPRESSIBLE. So was "clear what
    // I imported last time", because nothing separated an imported task from one
    // you typed.
    //
    // ⚠️ IT IS NOT IN `UPDATE_WHITELIST` (Schedule.js). Provenance is a fact
    // about origin, not a field a user edits. The adopt path uses
    // `upsertTaskFromJSON`, which bypasses the whitelist, so it still survives a
    // sync round trip.
    this.source = data.source && data.source.uid
      ? {
        uid: String(data.source.uid),
        calendarId: data.source.calendarId ? String(data.source.calendarId) : null,
        importedAt: data.source.importedAt ?? null,
      }
      : null;
  }

  // ---- geometry ----------------------------------------------------------
  getDuration() {
    if (!this.startTime || !this.endTime) return 0;
    return Math.max(0, minutesBetween(this.startTime, this.endTime));
  }

  getDayIndex(weekStartDate) {
    return daysBetween(weekStartDate, this.startTime);
  }

  overlaps(other) {
    return (
      this.startTime.getTime() < other.endTime.getTime() &&
      other.startTime.getTime() < this.endTime.getTime()
    );
  }

  // ---- mutation (drag / edit) -------------------------------------------
  /** Move so startTime = newStart, preserving duration. Marks placedBy:'user'
   *  and increments moveCount. What a drag calls. */
  moveTo(newStart, { markUser = true, countMove = true } = {}) {
    const dur = this.getDuration();
    this.startTime = zeroSeconds(new Date(newStart));
    this.endTime = addMinutes(this.startTime, dur);
    if (markUser) this.placedBy = 'user';
    if (countMove) this.history.moveCount += 1;
    return this;
  }

  /** Move to the same time-of-day on newDay (delegates to moveTo). */
  bump(newDay, opts = {}) {
    const target = new Date(newDay.getTime());
    target.setHours(this.startTime.getHours(), this.startTime.getMinutes(), 0, 0);
    return this.moveTo(target, opts);
  }

  /** Internal reposition used by the engine (autoSchedule / displacement /
   *  ripple): does NOT flip placedBy to 'user'. */
  placeAt(newStart, { countMove = false } = {}) {
    const dur = this.getDuration();
    this.startTime = zeroSeconds(new Date(newStart));
    this.endTime = addMinutes(this.startTime, dur);
    if (countMove) this.history.moveCount += 1;
    return this;
  }

  /** Resize by adjusting endTime (start anchored). */
  resizeTo(newEnd) {
    let end = zeroSeconds(new Date(newEnd));
    if (end.getTime() <= this.startTime.getTime()) {
      end = addMinutes(this.startTime, 15); // min duration 15 (OD-1)
    }
    this.endTime = end;
    return this;
  }

  hasProtectedTag(protectedTags) {
    return this.tags.some((t) => protectedTags.includes(t));
  }

  /** Immovable to the engine: pinned OR fixed OR protected-tag. */
  isAnchored(protectedTags = []) {
    return this.pinned || this.type === 'fixed' || this.hasProtectedTag(protectedTags);
  }

  // ---- history (§2.4's resolved-task rule, made shared) -------------------
  //
  // ⚠️ THE RULE ALREADY EXISTED AND ONLY `autoSchedule` KNEW IT. Its comment
  // states it exactly — "a resolved task is history, never a re-placement
  // candidate; moving finished work into the present/future is the bug this
  // guards" — and `carryOver`, `projects` and `backfillCandidates` each check
  // `completion` by hand. `resolveDropConflicts`, `rippleShift` and
  // `evacuateDay` never got the memo, so all three moved work that had already
  // happened. Reported 2026-08-31 against "Do it now".
  //
  // Four hand-rolled copies of a rule is how the fifth caller gets it wrong, so
  // it lives here now, in the two halves the rule actually has.

  /** History: it happened (or explicitly didn't). Never re-placed, ever. */
  isResolved() {
    return this.completion != null;
  }

  /**
   * Does its slot stay spent?
   *
   * `done`/`partial` DO — you were there, those hours are gone, so they anchor
   * and still occupy. `skipped` does NOT: it is resolved as not-done, so it
   * neither moves nor blocks and its old slot is free for something else. That
   * asymmetry is the whole reason this is two predicates and not one.
   */
  holdsItsSlot() {
    return this.completion === 'done' || this.completion === 'partial';
  }

  // ---- copy semantics (7C) ----------------------------------------------
  /** clone(): SAME id. Internal only — drag ghosts, optimistic edits. Never
   *  enters tasks[]. */
  clone() {
    return new Task(this.toJSON());
  }

  /** duplicate(): NEW id; resets completion/satisfaction/history/placedBy;
   *  recurrence NOT copied. */
  duplicate() {
    const json = this.toJSON();
    delete json.id;
    json.completion = null;
    json.satisfaction = null;
    json.history = emptyHistory();
    json.placedBy = 'auto';
    json.recurrence = null;
    json.occurrenceData = {};
    json.schedulingWarning = false;
    json.schedulingInfo = null;
    json.missedDeadline = false;
    delete json.leftOn;
    // The travel block is not copied and the session was the original's.
    if (json.outing) json.outing = { ...json.outing, travelMin: 0, start: null, end: null, endAt: null, stayMin: null, pushed: false };
    return new Task(json);
  }

  // ---- serialization -----------------------------------------------------
  toJSON() {
    return {
      schemaVersion: 1,
      id: this.id,
      title: this.title,
      details: this.details,
      tags: [...this.tags],
      type: this.type,
      pinned: this.pinned,
      priority: this.priority,
      startTime: dateToJSON(this.startTime),
      endTime: dateToJSON(this.endTime),
      deadline: dateToJSON(this.deadline),
      placedBy: this.placedBy,
      activityId: this.activityId,
      schedulingWarning: this.schedulingWarning,
      schedulingInfo: this.schedulingInfo,
      missedDeadline: this.missedDeadline,
      completion: this.completion,
      satisfaction: this.satisfaction ? { ...this.satisfaction } : null,
      // Must be written here AND read in the constructor — a field present in
      // only one of the two is silently dropped (that is exactly how `freq` was
      // lost from recurrence periods, and `snapshots` from a footlocker import).
      energyAt: this.energyAt ? { ...this.energyAt } : null,
      dayFillAtCompletion: this.dayFillAtCompletion,
      history: { ...this.history },
      recurrence: recurrenceToJSON(this.recurrence),
      occurrenceData: { ...this.occurrenceData },
      chunking: chunkingToJSON(this.chunking),
      parentId: this.parentId,
      load: this.load ? { ...this.load } : null,
      isOccurrence: this.isOccurrence,
      routineId: this.routineId,
      stepIndex: this.stepIndex,
      occurrenceDate: this.occurrenceDate,
      // ⚠️ OMITTED ENTIRELY WHEN NULL, and that is not a style choice.
      //
      // `taskHash` (syncPlan.js) is FNV-1a over `JSON.stringify(toJSON())`, and
      // the sync uses it to decide whether a task changed since it was last
      // pushed. A new key present on every task — even as `source: null` —
      // changes every existing task's hash, so the first sync after this deploy
      // would read the WHOLE TERM as locally modified and re-push all of it:
      // hundreds of writes, Google's quota, and every one of them a chance for
      // the conflict rule to fire on a task nobody touched.
      //
      // Absent, a hand-authored task serialises byte-identically to how it did
      // before this field existed, and the deploy is invisible to the sync.
      ...(this.source ? { source: { ...this.source } } : {}),
      // Omitted for the same reason.
      ...(this.outing ? { outing: outingToJSON(this.outing) } : {}),
      ...(this.travelTo ? { travelTo: { ...this.travelTo } } : {}),
      ...(this.leftOn ? { leftOn: this.leftOn } : {}),
    };
  }

  static fromJSON(json) {
    return new Task({
      ...json,
      startTime: dateFromJSON(json.startTime),
      endTime: dateFromJSON(json.endTime),
      deadline: dateFromJSON(json.deadline),
    });
  }
}

function clampPriority(p) {
  const n = Math.round(Number(p));
  if (Number.isNaN(n)) return 3;
  return Math.max(1, Math.min(5, n));
}

const msOrNull = (v) => (Number.isFinite(v) ? v : null);

function reviveOuting(o) {
  if (!o) return null;
  const hasSession = Number.isFinite(o.start) && Number.isFinite(o.end) && o.end > o.start;
  return {
    travelMin: Number.isFinite(o.travelMin) && o.travelMin > 0 ? Math.round(o.travelMin) : 0,
    start: hasSession ? o.start : null,
    end: hasSession ? o.end : null,
    endAt: hasSession ? msOrNull(o.endAt) : null,
    stayMin: o.stayMin >= 15 ? msOrNull(o.stayMin) : null,
    place: o.place ?? null,
    pushed: o.pushed === true,
  };
}

/** Always every key but `pushed`, in one order, so equal bookings hash equal. */
function outingToJSON({ pushed, ...o }) {
  return { ...o, ...(pushed ? { pushed: true } : {}) };
}

function reviveChunking(ch) {
  return {
    totalMinutes: ch.totalMinutes,
    minChunk: ch.minChunk,
    maxChunk: ch.maxChunk,
    range: {
      from: ch.range?.from ? dateFromJSON(ch.range.from) : null,
      until: ch.range?.until ? dateFromJSON(ch.range.until) : null,
    },
    ...(Number.isFinite(ch.shelvedAt) ? { shelvedAt: ch.shelvedAt } : {}),
  };
}

function chunkingToJSON(ch) {
  if (!ch) return null;
  return {
    totalMinutes: ch.totalMinutes,
    minChunk: ch.minChunk,
    maxChunk: ch.maxChunk,
    range: { from: dateToJSON(ch.range?.from), until: dateToJSON(ch.range?.until) },
    // Only when on the shelf: a key on every project would mark them all changed.
    ...(ch.shelvedAt ? { shelvedAt: ch.shelvedAt } : {}),
  };
}
