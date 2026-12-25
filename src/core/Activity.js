// Activity.js — a user-authored template inside a bucket
// (design/ACTIVITY-LIBRARY.md): a label, tags, an elastic duration range
// (min..max) and an optional default priority. Instantiating one into an opening
// makes an ordinary flexible Task sized to *fill the opening*
// (clamp(opening, min, max)). Mirrors Zone.js / Bucket.js.

import { slug } from './ids.js';
import { normalizeLoad } from './energy.js';
import { DAY_KEYS, dateFromKey, dateKey } from './time.js';

const MIN_DURATION = 15; // grid minimum (OD-1) — the wave/sand borders can't cross
const DEFAULT_MAX = 60;

/**
 * ROUTINE STEPS (design/ROUTINES.md R-A).
 *
 * Laundry = `[load 2-5][wait 45][switch 2-5][wait 60][fold 10-15]`. An ACTIVE
 * step occupies you and becomes an anchored touchpoint task; a PASSIVE step is
 * the machine running, and is NOT a task — it is the enforced gap between two
 * touchpoints, which the existing placer already fills with other work.
 *
 * The two bounds on a WAIT are not the same kind of thing, and R-1 says that is
 * the whole decision:
 *
 *   `durationMin` — the machine is not finished. PHYSICS. The next touchpoint
 *                   may never be placed earlier, full stop.
 *   `maxWaitMin`  — it degrades after this. PREFERENCE. Stated, never enforced;
 *                   it may not block a placement or refuse a drop. Absent means
 *                   today's min-only behaviour exactly, so appliances (the
 *                   dishwasher's 4C hold, the oven's keep-warm) are unchanged.
 *
 * The user's words, deciding it: "I think it is fine though if there is cold
 * waffles, as long as I have the ability to place it there."
 *
 * SUB-15 IS ALLOWED HERE, and only here (Decision 2). A 2-minute "switch"
 * cannot exist at the 15-minute grid floor, but routine steps are placed
 * programmatically and never hand-resized, so the floor that protects drag
 * geometry does not apply. The floor stays for manual resize.
 */
const STEP_MIN = 1;

function reviveStep(raw, i) {
  const d = raw || {};
  const kind = d.kind === 'passive' ? 'passive' : 'active';
  const min = Number.isFinite(Number(d.durationMin))
    ? Math.max(STEP_MIN, Math.round(Number(d.durationMin))) : STEP_MIN;
  const rawMax = Number.isFinite(Number(d.durationMax)) ? Math.round(Number(d.durationMax)) : min;
  // ⚠️ `d.maxWaitMin == null` is checked FIRST, and it has to be:
  // `Number(null) === 0`, which is finite — so a round-trip through an already
  // -revived step (Activity → RoutineInstance) turned "no ceiling" into 0, and
  // the `Math.max(min, …)` below then raised it to the wait's own floor. A wait
  // with no ceiling acquired one exactly equal to its length, so ANY delay at
  // all warned. That is the nagging R-1 forbids, arriving through a coercion.
  const maxWait = d.maxWaitMin == null || !Number.isFinite(Number(d.maxWaitMin))
    ? null : Math.round(Number(d.maxWaitMin));
  return {
    label: typeof d.label === 'string' && d.label.trim()
      ? d.label.trim() : (kind === 'passive' ? 'wait' : `step ${i + 1}`),
    kind,
    durationMin: min,
    // A ceiling below the floor is incoherent; the floor is the physics, so it wins.
    durationMax: Math.max(min, rawMax),
    // Only meaningful on a wait. Kept null on an active step rather than
    // undefined, so the round-trip is symmetric.
    maxWaitMin: kind === 'passive' && maxWait !== null ? Math.max(min, maxWait) : null,
  };
}

const isClock = (v) => typeof v === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(v);
const isDay = (v) => typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) && dateKey(dateFromKey(v)) === v;

const isSpan = (t) => t && isClock(t.start) && isClock(t.end) && t.start !== t.end;

/** The weeks of the month a row runs in, in order. `null` = every week;
 *  `undefined` = nothing valid was given, so the row cannot be kept. */
function normaliseWeeks(weeks) {
  if (weeks == null) return null;
  const list = [1, 2, 3, 4, 5, 'last'].filter((w) => Array.isArray(weeks) && weeks.includes(w));
  if (!list.length) return undefined;
  return [1, 2, 3, 4, 5].every((w) => list.includes(w)) ? null : list;
}

/**
 * WHEN IT HAPPENS (design/REVIVAL-2026-12.md §4, EVENTS-2026-12.md §1). Bad rows
 * are dropped; `openHours` and the cutoff mean nothing without a row. An `end`
 * before its `start` is the next day. A bad cutoff becomes null, the default.
 *
 * ⚠️ The first and last dates outlive the rows: on their own they mean "any time
 * between these dates".
 */
export function normaliseTimes({
  times, dates, timesFrom, timesUntil, openHours, hideBeforeEndMin,
} = {}) {
  const rows = (Array.isArray(times) ? times : [])
    .filter((t) => isSpan(t) && DAY_KEYS.includes(t.day))
    .map(({ day, start, end, weeks }) => ({ day, start, end, weeks: normaliseWeeks(weeks) }))
    .filter((t) => t.weeks !== undefined)
    .map(({ weeks, ...t }) => (weeks ? { ...t, weeks } : t));
  const once = (Array.isArray(dates) ? dates : [])
    .filter((t) => isSpan(t) && isDay(t.date))
    .map(({ date, start, end }) => ({ date, start, end }));
  const has = rows.length > 0 || once.length > 0;
  const from = isDay(timesFrom) ? timesFrom : null;
  const until = isDay(timesUntil) ? timesUntil : null;
  return {
    times: rows.length ? rows : null,
    dates: once.length ? once : null,
    timesFrom: from,
    timesUntil: from && until && from > until ? null : until,
    openHours: has && openHours === true,
    hideBeforeEndMin: has && Number.isInteger(hideBeforeEndMin) && hideBeforeEndMin >= 0 ? hideBeforeEndMin : null,
  };
}

const MAX_TRAVEL_MIN = 600;
const text = (v, max) => (typeof v === 'string' && v.trim() ? v.trim().slice(0, max).trim() : null);

/** Travel, place and notes. Both doors (the constructor and `updateActivity`) use it. */
export function normaliseVisit({ travelMin, place, notes } = {}) {
  const n = Math.round(Number(travelMin));
  return {
    travelMin: Number.isFinite(n) && n > 0 ? Math.min(MAX_TRAVEL_MIN, n) : 0,
    place: text(place, 200),
    notes: text(notes, 500),
  };
}

export class Activity {
  constructor(data = {}) {
    this.label = data.label ?? 'Activity';
    this.id = data.id || slug(this.label) + '-act';
    this.bucketId = data.bucketId ?? null;
    this.tags = Array.isArray(data.tags) ? [...data.tags] : [];
    // Elastic range. Guard so a bad author input can never produce an invalid
    // span: min ≥ 15 (grid minimum), max ≥ min.
    const min = Number.isFinite(data.durationMin) ? Math.max(MIN_DURATION, Math.round(data.durationMin)) : MIN_DURATION;
    const max = Number.isFinite(data.durationMax) ? Math.round(data.durationMax) : Math.max(min, DEFAULT_MAX);
    this.durationMin = min;
    this.durationMax = Math.max(min, max);
    this.priority = Number.isFinite(data.priority) ? data.priority : null;
    // Optional load override (design/ENERGY-MODEL.md); null = inherit the bucket's.
    this.load = data.load ? normalizeLoad(data.load) : null;

    // ROUTINES (design/ROUTINES.md R-A) - both optional, both additive.
    //
    // `travelMin` is an active LEAD-IN fused to the core: the gym's "can't just
    // go whenever" - travel 15 + workout 45-60 is a 75-90m contiguous footprint,
    // so the picker needs a >=75m opening. It is sugar for a leading active step
    // (Decision 4: lead-in only for v1; a trailing cool-down waits until
    // something needs it).
    Object.assign(this, normaliseVisit(data));
    // `steps` PRESENT => this is a routine, and it overrides the single core
    // block. Absent => a simple activity, exactly as before.
    this.steps = Array.isArray(data.steps) && data.steps.length
      ? data.steps.map(reviveStep) : null;

    Object.assign(this, normaliseTimes(data));
  }

  /** Does it happen at set times, rather than whenever there is room? */
  get hasRows() {
    return !!(this.times || this.dates);
  }

  /** Is this a routine - a chain of touchpoints - rather than one block? */
  get isRoutine() {
    return Array.isArray(this.steps) && this.steps.length > 0;
  }

  /** The steps that become anchored TASKS. Waits are gaps, never tasks. */
  activeSteps() {
    return this.isRoutine ? this.steps.filter((s) => s.kind === 'active') : [];
  }

  /**
   * The whole chain's span, min and max, INCLUDING the waits - what "how long
   * does laundry take" means. Not the same as how much of your attention it
   * costs, which is the active steps alone.
   */
  span() {
    if (!this.isRoutine) {
      return { min: this.travelMin + this.durationMin, max: this.travelMin + this.durationMax };
    }
    return this.steps.reduce(
      (acc, s) => ({ min: acc.min + s.durationMin, max: acc.max + s.durationMax }),
      { min: this.travelMin, max: this.travelMin },
    );
  }

  /** How much of your ATTENTION it costs - active steps only, waits excluded. */
  attentionMin() {
    if (!this.isRoutine) return this.travelMin + this.durationMin;
    return this.travelMin + this.activeSteps().reduce((n, s) => n + s.durationMin, 0);
  }

  /** How long this activity runs to fill an opening of `openingMin` minutes:
   *  clamp(opening, min, max) — the design's "fill the opening" rule. */
  durationFor(openingMin) {
    const o = Number.isFinite(openingMin) ? openingMin : this.durationMin;
    return Math.max(this.durationMin, Math.min(this.durationMax, o));
  }

  /** Does this activity fit an opening of `openingMin` minutes? (min ≤ opening) */
  fits(openingMin) {
    return Number.isFinite(openingMin) && openingMin >= this.durationMin;
  }

  toJSON() {
    return {
      schemaVersion: 1,
      id: this.id,
      bucketId: this.bucketId,
      label: this.label,
      tags: [...this.tags],
      durationMin: this.durationMin,
      durationMax: this.durationMax,
      priority: this.priority,
      load: this.load ? { ...this.load } : null,
      travelMin: this.travelMin,
      steps: this.steps ? this.steps.map((x) => ({ ...x })) : null,
      // ⚠️ Written only when set. A new key on every activity would change the
      // library's hash on every device at once and pause sync.
      ...(this.times ? { times: this.times.map((t) => ({ ...t, ...(t.weeks ? { weeks: [...t.weeks] } : {}) })) } : {}),
      ...(this.dates ? { dates: this.dates.map((t) => ({ ...t })) } : {}),
      ...(this.timesFrom ? { timesFrom: this.timesFrom } : {}),
      ...(this.timesUntil ? { timesUntil: this.timesUntil } : {}),
      ...(this.openHours ? { openHours: true } : {}),
      ...(this.place ? { place: this.place } : {}),
      ...(this.notes ? { notes: this.notes } : {}),
      ...(this.hideBeforeEndMin !== null ? { hideBeforeEndMin: this.hideBeforeEndMin } : {}),
    };
  }

  // `new this`, not `new Activity`: a subclass (Todo) revives as itself. With
  // the class named here, `Todo.fromJSON` handed back a plain Activity and the
  // deadline was gone.
  static fromJSON(json) {
    return new this(json);
  }
}
