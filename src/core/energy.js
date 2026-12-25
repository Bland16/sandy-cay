// energy.js — the load basis & the deterministic energy BATTERY (design/ENERGY-MODEL.md,
// design/RECONCILIATION.md). ZERO ML: buckets/activities carry a signed load RATE across
// four axes (+ spends per hour, − restores per hour). The accountant walks the day in time
// order, draining/refilling a per-axis reserve, and reports the deepest dip — so *when*
// you rest matters, not just how much. Physics, never a scold (P-1).

import { isoWeekKey, dateKey, addDays, dayStart } from './time.js';
import { inInactiveSpan } from './tidy.js';

export const LOAD_AXES = ['mental', 'physical', 'social', 'creative'];

// Load is a continuous float in [-2, 2] — the wave control stores where the float
// actually sits, not a snapped integer (smoother authoring). Clamp, don't round.
const clampAxis = (v) => Math.max(-2, Math.min(2, Number.isFinite(v) ? v : 0));
const zeroLoad = () => ({ mental: 0, physical: 0, social: 0, creative: 0 });

/** Normalise a partial load into a full, clamped 4-axis vector. */
export function normalizeLoad(load) {
  const out = {};
  for (const a of LOAD_AXES) out[a] = clampAxis(load && load[a]);
  return out;
}

/** A task's effective load — a per-hour RATE, per axis. An explicit override wins;
 *  otherwise it's DERIVED from every bucket the task's tags touch (not just the
 *  first — design/RECONCILIATION.md), so you never hand-assign a task's energy.
 *  Per axis: average the positive contributions and average the negative ones, then
 *  total. Splitting the sign before averaging means a restorative bucket offsets a
 *  demanding one without either being diluted by count — "trivia" that's a little
 *  mental + a little social + restful nets near zero, its social fatigue cancelling
 *  its rest. Distinct buckets (a bucket counts once, however many of its tags match). */
export function loadForTask(schedule, task) {
  if (task && task.load) return normalizeLoad(task.load);
  const tags = (task && task.tags) || [];
  const buckets = (schedule.buckets || []).filter((b) => b.load && b.tags.some((t) => tags.includes(t)));
  if (buckets.length === 0) return zeroLoad();
  const vectors = buckets.map((b) => normalizeLoad(b.load));
  const out = zeroLoad();
  for (const a of LOAD_AXES) {
    let posSum = 0; let posN = 0; let negSum = 0; let negN = 0;
    for (const v of vectors) {
      if (v[a] > 0) { posSum += v[a]; posN += 1; } else if (v[a] < 0) { negSum += v[a]; negN += 1; }
    }
    out[a] = (posN ? posSum / posN : 0) + (negN ? negSum / negN : 0);
  }
  return out;
}

const HOUR = 3600000;
const durationHours = (t) => Math.max(0, (t.endTime - t.startTime) / HOUR);

/**
 * The configured PRIOR — a starting guess at each axis's ceiling.
 *
 * ⚠️ NEVER RENDER THIS AS A LEARNED CEILING. It is legitimate as a denominator
 * for SCORING, where it is arithmetic the user never sees and where a term has
 * to work from the first week. It is not legitimate anywhere the number is
 * shown, compared against, or turned into a verdict — that is the fabricated
 * ceiling P-2 forbids. `learnedCapacity` deliberately does not fall back to it.
 */
export function capacityPrior(schedule) {
  const cap = (schedule.config.energy && schedule.config.energy.capacity) || {};
  const out = {};
  // ⚠️ FINITE IS NOT ENOUGH — THIS IS A DENOMINATOR. 0 and −3 are both finite
  // and both survive a save. A negative one makes `spent / capacity` negative,
  // `Math.min(1, …)` passes it straight through, and the depletion comes out
  // BELOW ZERO — so `1 − depletion` exceeds 1 and the energy term outgrows its
  // own weight (measured: 0.1465 against a legal maximum of 0.0968), letting it
  // outvote every other term in the sum. Anything not strictly positive falls
  // back to the prior.
  for (const a of LOAD_AXES) out[a] = Number.isFinite(cap[a]) && cap[a] > 0 ? cap[a] : 6;
  return out;
}

/**
 * Is the energy budget calibrated yet? A day's *capacity* is not something the
 * app can honestly invent — it's LEARNED from how you rate your energy over time
 * (design/RECONCILIATION.md, Principle 2). Until there are energy ratings across
 * at least `config.energy.calibrationWeeks` distinct weeks, the app shows a "still
 * learning" shape and NEVER a fabricated ceiling or over/under verdict.
 * Returns `{ calibrated, weeksRated, weeksNeeded }`.
 */
export function energyCalibration(schedule, now = new Date()) {
  const need = (schedule.config.energy && schedule.config.energy.calibrationWeeks) ?? 3;
  // ⚠️ CALIBRATION HAS TO STAY EARNED, NOT JUST GET EARNED. This counted
  // distinct rated weeks EVER, so a user who rated four weeks in February was
  // permanently calibrated — the budget card could never return to its honest
  // "still learning" shape, however many months went by without a rating. A
  // ceiling that outlives its evidence is the invented ceiling P-2 exists to
  // forbid; it just takes longer to become one.
  //
  // Bounded by the same window a printed finding may reach back over, so the
  // card and the report agree about what "lately" means.
  const days = (schedule.config.detectors && schedule.config.detectors.evidenceWindowDays) ?? 56;
  const since = addDays(dayStart(now), -days);
  const weeks = new Set();
  // Both stores, via the one door — a recurring session's energy rating counts
  // exactly as much as a one-off's. Walking `schedule.tasks` here meant a
  // recurring-heavy user could never calibrate, so the budget card sat in its
  // "still learning" shape forever (design/RATINGS-AND-LEARNING.md §3).
  for (const t of schedule.ratedSamples({ since })) {
    if (inInactiveSpan(schedule.config, t.startTime)) continue;
    const s = t.satisfaction;
    if (t.completion === 'done' && s && typeof s.energy === 'number') weeks.add(isoWeekKey(t.startTime));
  }
  return { calibrated: weeks.size >= need, weeksRated: weeks.size, weeksNeeded: need };
}

/**
 * Does this task's load reach the battery, as of `now`?
 *
 * ⚠️ ONE PREDICATE, FIVE CALL SITES. `energy.js` held five copies of
 * `!t.chunking && t.completion !== 'skipped'`, and this repo's recurring defect
 * is the walk somebody forgot to update — `ratedSamples()` exists because two
 * readers of one idea drifted. Every charge site now asks this and nothing else.
 *
 * ⚠️ RULE (e) — AN ELAPSED, UNMARKED TASK IS NOT EVIDENCE. The user's decision
 * (design/AUDIT-UNMARKED-WORK.md §6): *"Unmarked = didn't do it probably."*
 * Work that has finished without ever being marked did not happen, so it must
 * not drain a battery that claims to describe a lived day. Measured before this:
 * a single unmarked 75-minute block was setting two of the four learned
 * ceilings, and the sick week reported 92.8 load-hours spent against 48.2 lived.
 *
 * ⚠️ THE BOUNDARY IS THE DAY, NOT THE MOMENT — the user's correction, and it is
 * the load-bearing detail. *"I do batch rate so it would need to read unmarked
 * tasks. Consider anything unmarked on the current day as having been done and
 * assumed to will be done."*
 *
 * So TODAY is charged in full, marked or not: this morning's unticked block was
 * done, this evening's is a plan. Only on a day BEFORE today does unmarked mean
 * it did not happen.
 *
 * A first attempt keyed this on `endTime <= now` — "elapsed and unmarked" — and
 * it was wrong for exactly this user. They batch-rate, so mid-afternoon their
 * morning work is unmarked because they have not sat down to rate yet, not
 * because they skipped it. Under that version `arrivalDepletionFor` dropped the
 * morning, decided they were fresh at 14:00 and piled more work on — the
 * opposite of the term's purpose. It failed a named regression guard, *"it must
 * not recommend the day you have already wrecked"*, which is how it was caught.
 *
 * ⚠️ AND NEVER KEY IT ON `startTime <= now` EITHER. Of 299 unmarked instances in
 * the real save only 17 are in the past; the rest is future planned work, which
 * is still a plan. Dropping it zeroes every forward-looking number — `reserveAt`
 * returns all zeros, a future day's `energyBudget` reports `low = 0`, `w.energy`
 * silently dies, and the app stops noticing that Wednesday is already full.
 * Measured: a future slot's depletion went 0.865 → 0 under that version.
 *
 * Where this actually bites is the EVIDENCE POOL: `learnedCapacity` draws on
 * past days, and a past day that was never marked is not evidence of what you
 * tolerate. Measured before this, a single unmarked 75-minute block was setting
 * two of the four learned ceilings.
 *
 * A hypothetical draft (`dipIfPlaced`) carries no `completion` at all and is
 * added after this filter runs, so it is never judged here.
 */
export function isCharged(task, now = new Date()) {
  if (!task || task.chunking) return false;
  if (task.completion === 'skipped') return false;
  // Unmarked, on a day already behind us → it did not happen.
  if (task.completion === null && task.startTime && dateKey(task.startTime) < dateKey(now)) return false;
  return true;
}

/** Walk a set of tasks in time order → `{ net, low, reserve, points }`. The reserve
 *  starts full (0), can't bank credit above full, drains on spend and repays on
 *  restore; `low` (≤ 0) is the deepest dip, `net` the signed total, `reserve` the
 *  final level, `points` the trajectory (reserve snapshot after each task). */
function reserveWalk(schedule, tasks) {
  const sorted = tasks.slice().sort((a, b) => a.startTime - b.startTime);
  const net = zeroLoad();
  const low = zeroLoad();
  const reserve = zeroLoad();
  const points = [];
  for (const t of sorted) {
    const l = loadForTask(schedule, t);
    const h = durationHours(t);
    for (const a of LOAD_AXES) {
      net[a] += l[a] * h;
      reserve[a] = Math.min(0, reserve[a] - l[a] * h); // + spends (drains), − restores (repays)
      if (reserve[a] < low[a]) low[a] = reserve[a];
    }
    points.push({ at: t.endTime, reserve: { ...reserve } });
  }
  return { net, low, reserve: { ...reserve }, points };
}

/**
 * Per-axis SPEND and RESTORE over a set of tasks, kept apart instead of netted.
 *
 * Why this exists rather than reusing `net`. Net is what the engine acts on, and
 * it throws away the one thing a person most wants to see: a week that spends 15
 * and restores 15 nets to zero and reads identically to a week where nothing
 * happened. Those are not the same week. Keeping the two totals apart is what
 * lets the report draw the difference.
 *
 * ⚠️ The honest limit, so nobody describes this as more than it is:
 * `loadForTask` has ALREADY merged a task's own positive and negative
 * contributions per axis (`posMean + negMean`). So this splits *hours that spent
 * you* from *hours that gave back* — the true shape of the week at task
 * granularity, not a double-entry ledger of one task doing both.
 *
 * Hours-weighted, exactly as `reserveWalk` is, so `spend − restore` equals the
 * `net` that walk reports and the two readings can never disagree.
 *
 * @returns {{ axes: Object, totals: {spend,restore,net}, any: boolean }}
 */
export function spendRestore(schedule, tasks, now = new Date()) {
  const axes = {};
  for (const a of LOAD_AXES) axes[a] = { spend: 0, restore: 0, net: 0 };
  for (const t of tasks || []) {
    if (!isCharged(t, now)) continue;
    const l = loadForTask(schedule, t);
    const h = durationHours(t);
    for (const a of LOAD_AXES) {
      const v = l[a] * h;
      if (v > 0) axes[a].spend += v;
      else if (v < 0) axes[a].restore += -v;
    }
  }
  const totals = { spend: 0, restore: 0, net: 0 };
  for (const a of LOAD_AXES) {
    axes[a].net = axes[a].spend - axes[a].restore;
    totals.spend += axes[a].spend;
    totals.restore += axes[a].restore;
  }
  totals.net = totals.spend - totals.restore;
  // A week whose buckets carry no load at all computes to all zeros, which is
  // not the same as a quiet week — the caller must be able to say so instead of
  // drawing an empty diamond that looks like a finding.
  return { axes, totals, any: totals.spend > 0 || totals.restore > 0 };
}

/**
 * The day's reserve TRAJECTORY — per-axis reserve as of each hour work finished,
 * IN TIME ORDER. The "time points" a future model can learn bottom-out patterns
 * from, and the background wash on the wrap report's day strips.
 *
 * ⚠️ THIS DOC COMMENT SAID "in time order" AND THE FUNCTION DID NOT DO IT.
 * It returned `reserveWalk`'s points unchanged, and that walk sorts tasks by
 * START while stamping each point at that task's END — two orderings that
 * disagree the moment one task is NESTED inside a longer one. A five-hour call
 * inside a nine-hour lab produced points at 20:00 then 17:00, and the wash
 * consuming them painted overlapping segments whose depths ran BACKWARDS: 42
 * load-hours at 17:00 dropping to 27 at 20:00, as though finishing the lab had
 * rested you.
 *
 * Re-sorting the points cannot fix it, because each one carries a cumulative
 * total from its position in the START order, not from its own hour. The
 * question the trajectory answers is "how much had you spent by T", so each
 * point is now the reserve over exactly the work FINISHED by then.
 *
 * ⚠️ AND IT IS `reserveWalk` THAT ANSWERS IT, once per boundary, rather than
 * an accumulation written out again here. The reserve is clamped at 0 — rest
 * banked above the line is dropped — which makes the arithmetic
 * ORDER-DEPENDENT: applying a nap before the grind it sits inside is worth
 * nothing, while applying it after is worth its full value (measured: −27
 * against −25). A second walk written to look equivalent would differ exactly
 * there, on the days the wash matters most.
 */
export function energyTrajectory(schedule, date, now = new Date()) {
  const tasks = schedule.getTasksForDay(date).filter((t) => isCharged(t, now));
  const { low } = reserveWalk(schedule, tasks);
  const ends = [...new Set(tasks.map((t) => t.endTime.getTime()))].sort((a, b) => a - b);
  const points = ends.map((ms) => ({
    at: new Date(ms),
    reserve: reserveWalk(schedule, tasks.filter((t) => t.endTime.getTime() <= ms)).reserve,
  }));
  return { points, low };
}

/**
 * The day's deepest dip WITH one more thing in it — what placing this here
 * would cost the rest of the day (design/FIND-A-TIME.md P0).
 *
 * `energyTrajectory` walks the day's REAL tasks. Ranking an opening needs the
 * dip with a hypothetical one added, and the difference between the two is the
 * whole "least impact" term. Sharing `reserveWalk` rather than reimplementing
 * the arithmetic is the point: two walks would drift, and the order-aware
 * reserve rule (spend drains, restore repays, capped at 0) is exactly the sort
 * of thing that gets subtly re-derived wrong.
 *
 * ⚠️ The draft is a PLAIN OBJECT, not a Task, and only needs `startTime`,
 * `endTime` and `tags` — `loadForTask` reads tags (or an explicit `load`) and
 * `durationHours` reads the two times. Nothing here places anything or touches
 * the schedule.
 *
 * Returns `{ before, after, deeper, total }`. `deeper[axis] ≥ 0` is how much
 * further that axis bottoms out because of this; `total` sums them, so LOWER IS
 * BETTER and zero means it costs the day nothing.
 */
export function dipIfPlaced(schedule, slot, draft, now = new Date()) {
  const day = schedule.getTasksForDay(slot.start)
    .filter((t) => isCharged(t, now));
  const hypothetical = {
    startTime: slot.start,
    endTime: slot.end,
    tags: (draft && draft.tags) || [],
    load: (draft && draft.load) || null,
  };
  const before = reserveWalk(schedule, day).low;
  const after = reserveWalk(schedule, [...day, hypothetical]).low;
  const deeper = zeroLoad();
  let total = 0;
  for (const a of LOAD_AXES) {
    // `low` is ≤ 0 and a deeper dip is MORE negative, so before − after ≥ 0.
    deeper[a] = Math.max(0, before[a] - after[a]);
    total += deeper[a];
  }
  return { before, after, deeper, total };
}

/** How depleted each axis is right now — the reserve after the tasks already under
 *  way today (startTime ≤ now). Steers suggestions away from deepening a bottomed axis. */
/**
 * How depleted you ARRIVE at a slot, on the axes this task actually draws on.
 * ∈ [0,1] — 0 is fresh, 1 is at or past your ceiling. `null` means "no opinion".
 *
 * This is C3, "reserve at sit-down", settled on evidence in
 * design/ENERGY-PLACEMENT-EVAL.md. C1 — the DAY's total dip — was the earlier
 * front-runner and lost, because it is structurally blind to the thing that
 * matters: on a fixture where every day carries the same 2h block, mornings on
 * half the days and evenings on the other half, the day's total dip is
 * IDENTICAL either way and only the order differs. C1 saw nothing and chose
 * 0,1,2,3,4 (sat down fresh 0/5); C3 chose 7,8,9,10,11 (5/5).
 *
 * ⚠️ GATED ON THE TASK'S OWN LOAD. A task that spends nothing cannot make any
 * day worse, so it gets no opinion rather than inheriting a preference from the
 * day's state — returning null, which the caller turns into a constant across
 * every candidate slot, so it cannot move a ranking.
 *
 * ⚠️ AXES ARE WEIGHTED BY WHAT THE TASK SPENDS. Arriving physically wrecked is
 * not an argument against reading; the question is how depleted you are on the
 * axes this particular thing draws on.
 *
 * ⚠️ THE DENOMINATOR IS PER-AXIS CAPACITY, learned where it has been earned and
 * the configured prior where it has not. That fallback is legitimate HERE and
 * nowhere it would be shown: this number is arithmetic the user never sees, and
 * the term has to work in week one. See `capacityPrior`.
 */
export function arrivalDepletionFor(schedule, now = new Date()) {
  // ⚠️ HOISTED DELIBERATELY. `learnedCapacity` walks every rated sample and
  // every rated day's tasks; calling it from inside `findBestSlot`'s per-slot
  // loop would run that walk once per candidate. Capacity cannot change during
  // a placement, so it is computed once here and closed over.
  const learned = learnedCapacity(schedule, now);
  const prior = capacityPrior(schedule);
  // `|| 1` used to be the whole guard here, and it catches a 0 by accident (0 is
  // falsy) while letting −3 through untouched. Stated properly: a capacity is a
  // denominator, so it must be a positive number or it is not one.
  const pos = (v) => (Number.isFinite(v) && v > 0 ? v : null);
  const capOf = (a) => (learned && pos(learned[a])) || pos(prior[a]) || 1;

  return function depletionAt(at, load, { excludeId = null } = {}) {
    const l = load ? normalizeLoad(load) : null;
    if (!l) return null;
    let weightSum = 0;
    for (const a of LOAD_AXES) weightSum += Math.abs(l[a]);
    if (weightSum <= 0) return null; // characterless task — no opinion

    const reserve = reserveAt(schedule, at, { excludeId });
    let acc = 0;
    for (const a of LOAD_AXES) {
      const w = Math.abs(l[a]);
      if (w <= 0) continue;
      const spent = Math.max(0, -reserve[a]); // reserve ≤ 0; deeper is more negative
      const frac = Math.min(1, spent / capOf(a));
      // ⚠️ RESTORING WORK WANTS THE DEPLETED SLOT, NOT THE FRESH ONE, and this
      // scored it backwards. `Math.abs` above lets an all-negative load through
      // the gate, and it was then treated exactly like a spender — while
      // `scoring.js` rewards `1 − depletion`, i.e. arriving FRESH. So the term
      // put a nap BEFORE a five-hour grind rather than after it, overriding
      // proximity to do so. `generate.js#energyRank` has had the sign branch
      // all along: "Spending seeks the least-depleted day, restoring the most."
      acc += w * (l[a] > 0 ? frac : 1 - frac);
    }
    return acc / weightSum;
  };
}

/** One-shot form, for callers outside a placement loop. */
export function arrivalDepletion(schedule, at, load) {
  return arrivalDepletionFor(schedule)(at, load);
}

export function reserveAt(schedule, now = new Date(), { excludeId = null } = {}) {
  const tasks = schedule.getTasksForDay(now)
    .filter((t) => isCharged(t, now)
      && t.startTime.getTime() <= now.getTime()
      // ⚠️ THE TASK BEING PLACED IS NOT ALREADY SPENT. `findBestSlot` scores
      // candidates for a task that is ALREADY in `schedule.tasks`, so without
      // this its own load counted as drain the user had supposedly already
      // taken — at every candidate at or after where it currently sits.
      // Measured on a day holding nothing but the task itself: depletion 0 at
      // 08:00 and 1 at every later candidate, on an EMPTY day. The correct
      // answer is 0 everywhere. It made the term a blanket "earlier than
      // wherever this already is" force that outvoted proximity and stability.
      && !(excludeId && t.id === excludeId));
  return reserveWalk(schedule, tasks).reserve;
}

/**
 * The 70th percentile of the observed daily dips is the learned ceiling
 * (design/PLAN-AUDIT-2.md E-1, chosen by the user 2026-09-20). Seven days in ten
 * sat at or below it.
 */
const CAPACITY_QUANTILE = 0.70;

/** Linear-interpolated quantile of a numeric array. `p` in [0, 1]. */
function quantile(values, p) {
  if (!values || values.length === 0) return null;
  const v = [...values].sort((a, b) => a - b);
  const i = (v.length - 1) * p;
  const lo = Math.floor(i);
  const hi = Math.ceil(i);
  return lo === hi ? v[lo] : v[lo] + (v[hi] - v[lo]) * (i - lo);
}

/**
 * Learned per-axis capacity — how deep a dip you sustain before you're overdrawn.
 * Capacity is NOT invented (design/RECONCILIATION.md P-2): it's read from your own
 * history. For each past day that carries an energy rating, we take the day's reserve
 * dip per axis and the day's mean `energy` facet; a day you rated non-negative is one
 * you demonstrably tolerated. `capacity[axis]` = the deepest dip on such a day (the
 * most you took and still felt fine). Needs calibration + ≥ 2 evidence days per axis,
 * else that axis falls back to the config prior. Returns null until calibrated.
 */
export function learnedCapacity(schedule, now = new Date()) {
  // ⚠️ `now` IS THE WINDOW, and it has to be threadable. Capacity is gated on
  // calibration, and calibration is bounded in time — so a capacity learned in
  // February lapses back to null along with the ratings behind it, which is the
  // same P-2 rule one step down: a ceiling that outlives its evidence is still
  // an invented ceiling. Without the parameter a caller could not say WHICH now
  // it meant, and every test of this function became a time bomb that passed
  // until the fixture drifted past the window.
  if (!energyCalibration(schedule, now).calibrated) return null;

  // ⚠️ BOTH STORES, via the one door. This walked `schedule.tasks`, where a
  // materialized occurrence has never lived — so for a recurring-heavy user
  // `energyCalibration` (fixed) opened the gate while this function, thirty
  // lines below it, could not see a single one of their ratings and every axis
  // fell through to the prior. That is the bug design/RATINGS-AND-LEARNING.md
  // exists to fix, in the function it did not check.
  const ratedDays = new Map(); // dayKey → { date, energies[] }
  for (const t of schedule.ratedSamples()) {
    if (inInactiveSpan(schedule.config, t.startTime)) continue;
    const s = t.satisfaction;
    if (t.completion !== 'done' || !s || typeof s.energy !== 'number') continue;
    const k = dateKey(t.startTime);
    if (!ratedDays.has(k)) ratedDays.set(k, { date: t.startTime, energies: [] });
    ratedDays.get(k).energies.push(s.energy);
  }

  // TWO GATES, both the user's (2026-09-20), and they are different questions.
  //
  // ⚠️ GATE 1 — A DAY YOU RATED BADLY MAY NOT RAISE THE CEILING. *"A day I
  // marked bad shouldn't be allowed to positively affect capacity. It was
  // probably too much."* So a day whose mean energy facet is negative is not
  // evidence of tolerance and is dropped.
  //
  // This gate IS circular in a way worth writing down rather than hiding: the
  // ceiling becomes "the worst day you were fine on", so a day you rated
  // non-negative can never be reported over its own ceiling, and "over" only
  // ever fires on days you did not rate or rated badly. The user was told and
  // chose it anyway, on the reasoning above, which is sound — a day that felt
  // like too much is not an observation of what you tolerate.
  //
  // ⚠️ GATE 2 — ONLY DAYS YOU ACTUALLY TRACKED. *"Only draw on days where
  // everything but one task was marked or everything was marked."* A day you
  // half-recorded is not a day you can learn a ceiling from: under rule (e) its
  // unmarked work is uncharged, so its dip understates what the day held, and a
  // shallow dip from a badly-tracked day would drag the quantile down.
  //
  // One unmarked task is forgiven deliberately — the user's own allowance, and
  // it keeps a single forgotten tick from discarding an otherwise clean day.
  //
  // Measured on the real save: gate 2 changes NOTHING on this data — every day
  // passing gate 1 already had at most one unmarked task, and the only two days
  // with more were both rated negative. It is a guard against a case that has
  // not happened yet, kept for that reason rather than for present effect.
  const dips = { mental: [], physical: [], social: [], creative: [] };
  for (const { date, energies } of ratedDays.values()) {
    const meanEnergy = energies.reduce((sum, e) => sum + e, 0) / energies.length;
    if (meanEnergy < 0) continue; // gate 1
    const onDay = schedule.getTasksForDay(date).filter((t) => !t.chunking);
    const unmarked = onDay.filter((t) => t.completion === null).length;
    if (unmarked > 1) continue; // gate 2
    // The DAY's real load, not just its rated items: `getTasksForDay`
    // materializes occurrences, so the walk sees what the day actually held.
    // This is the same source `energyBudget` walks, which is the consumer that
    // compares its dip against the number returned here.
    const tasks = schedule.getTasksForDay(date).filter((t) => isCharged(t, now));
    const { low } = reserveWalk(schedule, tasks);
    for (const a of LOAD_AXES) if (-low[a] > 0) dips[a].push(-low[a]);
  }

  // ⚠️ PER-AXIS, AND null WHERE UNEARNED — never the configured prior.
  // Calibration is global (ratings across N weeks) but evidence is per-axis, so
  // three mental-only ratings used to open the gate and then hand back the
  // PRIOR for physical, social and creative — which `energyBudget` turns into
  // `remaining` headroom and `EnergyCard` prints as "in the red" in warning
  // colour, for an axis the user has never spent a minute on. A verdict against
  // an invented ceiling is exactly what P-2 forbids, and P-1 forbids the colour.
  // `energyBudget` already handles a null axis (capacity null → over false,
  // remaining null), which is the honest "still learning" state for that axis.
  const out = {};
  for (const a of LOAD_AXES) {
    // ⚠️ A QUANTILE, NOT `Math.max` — the note that used to sit here called for
    // exactly this and deferred it to an evaluation harness. The harness ran
    // (design/PLAN-AUDIT-2.md E-1), eight estimators against the real save, and
    // the user chose the 70th percentile over all rated days.
    //
    // `Math.max` is the highest-variance order statistic and is monotone in n,
    // so a learned ceiling could only ratchet UPWARD and could never contract
    // when tolerance dropped. The physical axis is the clearest case: `max` over
    // tolerated days published 7.31 on the strength of ONE outlier, while every
    // other observation sat between 2.50 and 3.13 and every quantile put it at
    // 2.5–3.9.
    //
    // p70 also matches the only calibration evidence that exists — the user's
    // own report of being at or above their ceiling most days. Measured: `max`
    // flagged 41% of their days, p70 flags 63%. A single subjective "most days"
    // cannot pin the quantile more precisely than that, so this is a judgement
    // they made rather than a number the data forced.
    out[a] = dips[a].length >= 2 ? quantile(dips[a], CAPACITY_QUANTILE) : null;
  }
  return out;
}

/**
 * The day's energy as a per-axis BATTERY, walked in TIME ORDER (design/RECONCILIATION.md).
 * The old accountant summed the whole day, which is order-blind — two 4-hour work blocks
 * split by a movie scored the same as 8 hours straight, and rest scheduled *after* draining
 * work "rescued" a day it couldn't really rescue. The battery fixes both:
 *   - load is a per-hour RATE, so longer blocks drain more (rate × duration);
 *   - the reserve starts full (0), can't bank credit above full — restoration only helps
 *     when spent BETWEEN demanding blocks; the signal is the DEEPEST DIP (`low` ≤ 0).
 * `capacity` is LEARNED (learnedCapacity) and stays null until calibrated — never a
 * fabricated ceiling (P-2). Per axis: `{ net, low, capacity, over, remaining }`.
 */
export function energyBudget(schedule, date, now = new Date()) {
  const cap = learnedCapacity(schedule, now); // null until calibrated
  const tasks = schedule.getTasksForDay(date).filter((t) => isCharged(t, now));
  const { net, low } = reserveWalk(schedule, tasks);
  const out = {};
  for (const a of LOAD_AXES) {
    const capacity = cap ? cap[a] : null;
    const over = capacity != null && -low[a] > capacity;
    const remaining = capacity != null ? capacity + low[a] : null; // headroom at the low point
    out[a] = { net: net[a], low: low[a], capacity, over, remaining };
  }
  return out;
}
