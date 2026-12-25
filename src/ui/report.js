// report.js — the Wrap report's view model (SPEC §7.1 / R-7).
//
// Pure: takes a Schedule and a week, returns data. No DOM, no React, so the
// awkward cases (an empty week, an untrained model, a week with no baseline)
// are testable without rendering anything.
//
// P-1 governs every line here. This is the app's most dangerous surface: a
// weekly report is exactly where a scheduler starts scolding. So:
//   - Accomplished leads. Skipped is a COUNT, never a list (§7.1).
//   - Nothing is scored, ranked against a target, or given a percentage of
//     "success". Fill ratio is physics; completion is not a grade.
//   - Every suggestion carries a graceful exit of equal weight, and "let it go"
//     is a real, mechanical action — not a dismiss that reappears next week.

import {
  getWeekLoad, getTagBreakdown, getSatisfactionMatrix, getBreakCompression,
  snapshot, snapshotDiff, isoWeekKey, addDays, dateKey, weekStart as weekStartOf,
  driftCheck, starvationCheck, skipStreakCheck, pinnedRatioNote, durationFitSuggestion,
  splitPeriod, endRecurrence, spendRestore, learnedCapacity, humanLabel, isNarratable,
  mirrorToTravel, previewWeek, dayWindowBounds, energyTrajectory, LOAD_AXES,
} from '../core/index.js';
import { fmtDur } from './format.js';

const MONTHS = ['January', 'February', 'March', 'April', 'May', 'June', 'July',
  'August', 'September', 'October', 'November', 'December'];

/** "July 13 – 19, 2026" — collapses the month when a week doesn't cross one. */
export function weekRangeLabel(ws) {
  const end = addDays(ws, 6);
  const y = end.getFullYear();
  if (ws.getMonth() === end.getMonth()) {
    return `${MONTHS[ws.getMonth()]} ${ws.getDate()} – ${end.getDate()}, ${y}`;
  }
  const startY = ws.getFullYear() !== y ? `, ${ws.getFullYear()}` : '';
  return `${MONTHS[ws.getMonth()]} ${ws.getDate()}${startY} – ${MONTHS[end.getMonth()]} ${end.getDate()}, ${y}`;
}

/** Minutes → "6h" / "6h 30m" / "45m", for prose rather than table cells. */
function hours(min) {
  return fmtDur(min);
}

/** The last N week-starts ending at `ws`, most-recent-first (skip-streak input). */
function recentWeeks(ws, n) {
  return Array.from({ length: n }, (_, i) => addDays(ws, -7 * i));
}

// ---- section 1: what happened ------------------------------------------------

function buildAccomplished(sched, ws, weekTasks) {
  // Project parents are bookkeeping records with zero duration (projects.js) —
  // they are not things that happened, so they never appear as items.
  const real = weekTasks.filter((t) => !t.chunking && !t.travelTo);

  const completed = real.filter((t) => t.completion === 'done' || t.completion === 'partial');
  const focusedMin = completed.reduce((n, t) => n + t.getDuration(), 0);

  const rated = real.filter((t) => t.satisfaction && typeof t.satisfaction.overall === 'number');
  const shellSum = rated.reduce((n, t) => n + t.satisfaction.overall, 0);

  // Project progress is a LIFETIME figure ("Thesis: 6h of 10h done"), so it
  // counts every chunk ever finished, not just this week's.
  const projects = sched.tasks
    .filter((t) => t.chunking)
    .map((parent) => {
      const children = sched.tasks.filter((t) => t.parentId === parent.id);
      const doneMin = children
        .filter((c) => c.completion === 'done' || c.completion === 'partial')
        .reduce((n, c) => n + c.getDuration(), 0);
      const thisWeek = weekTasks.filter((t) => t.parentId === parent.id).length;
      // Minutes actually done THIS WEEK, not just how many sittings landed in
      // it — a weekly report's row should be a weekly quantity.
      const thisWeekMin = weekTasks
        .filter((t) => t.parentId === parent.id
          && (t.completion === 'done' || t.completion === 'partial'))
        .reduce((n, t) => n + t.getDuration(), 0);
      return {
        id: parent.id,
        title: parent.title,
        doneMin,
        totalMin: parent.chunking.totalMinutes,
        thisWeek,
        thisWeekMin,
      };
    })
    // ⚠️ TOUCHED THIS WEEK ONLY. `thisWeek` was computed here and read by
    // nothing, so every project that had ever existed printed in every week's
    // report forever, unchanged, as a lifetime figure — which reads as a
    // standing debt rather than a fact about the week the sheet covers. The
    // lifetime total still prints beside the week's own contribution, so
    // nothing is lost; it just stops being the whole row.
    .filter((p) => p.totalMin > 0 && p.thisWeek > 0);

  return {
    items: completed
      .slice()
      .sort((a, b) => a.startTime - b.startTime)
      .map((t) => ({
        id: t.id,
        title: t.title,
        tags: [...t.tags],
        durationMin: t.getDuration(),
        partial: t.completion === 'partial',
        shells: t.satisfaction && typeof t.satisfaction.overall === 'number' ? t.satisfaction.overall : null,
      })),
    completedCount: completed.filter((t) => t.completion === 'done').length,
    partialCount: completed.filter((t) => t.completion === 'partial').length,
    // A count. Never a list — §7.1 is explicit, and an itemised list of what you
    // didn't do is the definition of the thing P-1 forbids.
    skippedCount: real.filter((t) => t.completion === 'skipped').length,
    focusedMin,
    projects,
    ratedCount: rated.length,
    avgShells: rated.length > 0 ? shellSum / rated.length : null,
  };
}

// ---- section 2: statistics ---------------------------------------------------

/** Planned-vs-actual, or null when this week has no baseline. Null is the
 *  honest answer for every week that predates the snapshot wiring — the section
 *  disappears rather than reporting a week that "went exactly to plan" because
 *  there was no plan to diff. */
function buildPlanDiff(sched, ws) {
  const planned = sched.plannedSnapshot(ws);
  if (!planned || Object.keys(planned).length === 0) return null;

  const actual = snapshot(sched, ws);
  const diff = snapshotDiff(planned, actual);
  const totalDriftMin = diff.moved.reduce((n, m) => n + Math.abs(m.deltaMin), 0);

  const biggest = diff.moved
    .slice()
    .sort((a, b) => Math.abs(b.deltaMin) - Math.abs(a.deltaMin))[0] || null;
  const titleOf = (id) => {
    const t = sched.tasks.find((x) => x.id === id) || sched.getTasksForWeek(ws).find((x) => x.id === id);
    return t ? t.title : 'a task';
  };

  // Which days survived intact — "Tuesday went exactly to plan" (6J).
  const movedIds = new Set(diff.moved.map((m) => m.id));
  const intactDays = [];
  for (let i = 0; i < 7; i += 1) {
    const date = addDays(ws, i);
    const key = dateKey(date);
    const dayPlanned = Object.keys(planned).filter((id) => dateKey(new Date(planned[id].start)) === key);
    if (dayPlanned.length > 0 && dayPlanned.every((id) => !movedIds.has(id))) intactDays.push(i);
  }

  return {
    movedCount: diff.moved.length,
    intactCount: diff.intactCount,
    addedCount: diff.added.length,
    removedCount: diff.removed.length,
    totalDriftMin,
    intactDays,
    biggest: biggest ? { title: titleOf(biggest.id), deltaMin: biggest.deltaMin } : null,
  };
}

// ---- section 3: suggestions --------------------------------------------------

/**
 * Every suggestion is mechanically derived and explainable (§7.2), and every one
 * offers an exit of equal weight. `apply` and `dismiss` are both real mutations:
 * a "Let it go" that merely hides the card would surface the same nag next week,
 * which is worse than saying nothing.
 */
function buildSuggestions(sched, ws, weekLoad, weekTasks) {
  const out = [];
  const config = sched.config;
  // The oldest evidence any sentence in this section may rest on. One value for
  // the whole section, so two findings printed side by side cannot be speaking
  // about different stretches of the user's life.
  const evidenceFloor = addDays(ws, -(config.detectors.evidenceWindowDays ?? 56));

  for (const task of sched.tasks) {
    if (task.recurrence) {
      // 6B — the pattern has drifted; offer to make the drift the pattern.
      // The same weeks the skip-streak detector reads, so both findings about
      // one pattern rest on the same stretch of the user's life. `driftN` weeks
      // is at least `driftN` occurrences for a weekly pattern and more for a
      // daily one — `driftCheck` takes the last `driftN` of whatever it finds.
      const d = driftCheck(sched, task, recentWeeks(ws, config.detectors.driftN), config);
      if (d.drift) {
        const mins = Math.round(Math.abs(d.median));
        out.push({
          id: `drift:${task.id}`,
          kind: 'drift',
          taskId: task.id,
          headline: `${task.title} keeps moving ${d.direction}`,
          // ⚠️ THE SAMPLE, NOT THE CONSTANT. This printed `config.driftN` as the
          // denominator regardless of how many sessions were actually behind
          // the finding — so a pattern with four occurrences on record claimed
          // "of the last 5", inventing the fifth.
          detail: `${d.count} of the last ${d.total} session${d.total === 1 ? '' : 's'} started about ${hours(mins)} ${d.direction} than the pattern says.`,
          actions: [
            { kind: 'apply', label: `Make that the pattern` },
            { kind: 'dismiss', label: 'Leave it as it is' },
          ],
          meta: { direction: d.direction, medianMin: Math.round(d.median) },
        });
      }

      // 6L — skipped for weeks. Both exits are real: change it, or end it via
      // effectiveUntil (§7.2 names that mutation explicitly).
      const streak = skipStreakCheck(sched, task, recentWeeks(ws, config.detectors.skipStreak + 1), config);
      if (streak.flag) {
        out.push({
          id: `skip:${task.id}`,
          kind: 'skip-streak',
          taskId: task.id,
          headline: `${task.title} hasn't happened in ${streak.streak} weeks`,
          detail: 'It may have run its course, or it may just be in the wrong slot. Both are fine.',
          actions: [
            { kind: 'open', label: 'Change the pattern' },
            { kind: 'letgo', label: 'Let it go' },
          ],
          meta: { streak: streak.streak },
        });
      }
    }

    // 6D — starvation: this keeps losing to everything else.
    //
    // ⚠️ IT FIRED ON WORK THAT WAS ALREADY DONE, AND ON WORK STRANDED IN THE
    // PAST. The guard excluded `skipped` and nothing else, and the loop above
    // walks `sched.tasks` — every task ever, not this week's. Measured on an
    // otherwise empty September report:
    //
    //   "Tax forms keeps getting pushed — Moved or carried 3 times.
    //    Pinning it gives it right of way next week."   ← completed in MARCH
    //
    // Two rules, and they are the same rule twice: the sentence is about work
    // that is STILL WAITING. A resolved task is history — `done` and `partial`
    // happened, `skipped` was let go — and none of them is waiting for a slot
    // next week. And a task sitting unresolved in a week months gone is not
    // this week's news either; `carryOver` is the thing that brings work
    // forward, and if it has not, a weekly report is the wrong place to nag.
    const st = starvationCheck(task, config);
    const live = task.completion == null && task.startTime.getTime() >= ws.getTime();
    if (st.starving && live && !task.pinned && !task.chunking && !task.travelTo) {
      out.push({
        id: `starve:${task.id}`,
        kind: 'starvation',
        taskId: task.id,
        headline: `${task.title} keeps getting pushed`,
        // ⚠️ "IN ALL", because that is what the number is. `displacedCount` and
        // `carriedCount` are lifetime counters with no timestamps on them, so
        // there is no honest way to say "this week" or "recently" — and a bare
        // "3 times" invites the reader to assume a period the app cannot back.
        // Bounding it properly needs the counters to record WHEN, which is a
        // schema change; naming the period correctly costs two words.
        detail: `Moved or carried ${st.count} times in all. Pinning it gives it right of way next week.`,
        actions: [
          { kind: 'apply', label: 'Pin it next week' },
          { kind: 'letgo', label: 'Let it go' },
        ],
        meta: { count: st.count },
      });
    }
  }

  // 6K — duration fit, per tag. Qualitative by design: no time tracking.
  const tags = [...new Set(weekTasks.flatMap((t) => t.tags))].sort();
  for (const tag of tags) {
    // ⚠️ `ratedSamples()`, NOT `sched.tasks` — the third reader to get this
    // wrong, and the one the user caught: "does this take routines into
    // consideration because it is pretty inaccurate".
    //
    // It did not. A recurring session's rating lives in
    // `parent.occurrenceData[date].satisfaction` (Schedule#rateOccurrence), and
    // `sched.tasks` holds patterns and one-offs only — so EVERY routine session
    // ever rated was invisible here. Measured: twelve weekly gym sessions, all
    // rated "too long", produced no suggestion at all; the same detector over
    // `ratedSamples()` returned 12 of 12.
    //
    // What the user actually saw was the other half of the same bug: with only
    // one-offs in the pool the denominators were 3, 4 and 5, and the floor is
    // `answered.length < 3` — so TWO complaints out of THREE cleared the 60%
    // bar and got printed as a finding.
    //
    // `ratedSamples()` is the single door that already exists for exactly this,
    // and its own header says why: "Two readers, one of them forgotten." There
    // were four. See also `suggest.js` and `whatToDo.js`, fixed in the same pass.
    //
    // ⚠️ AND BOUNDED IN TIME. The pool was every rating ever recorded, while
    // the TAG list comes from this week's tasks — so a September report stated
    // "12 of 12 rated gym sessions said the block ran long" from twelve sessions
    // rated in February, 139 days earlier, printed beside "Gym hasn't happened
    // in 4 weeks". A sentence about how your blocks are going is a claim about
    // NOW, and "12 of 12" reads as recent and unanimous.
    const fit = durationFitSuggestion(sched.ratedSamples({ since: evidenceFloor }), tag, config);
    if (fit.suggest) {
      out.push({
        id: `fit:${tag}`,
        kind: 'duration-fit',
        headline: `${tag} blocks may want to be ${fit.direction}`,
        // ⚠️ STATES ITS OWN EVIDENCE. This said "Most rated sessions said the
        // length didn't fit", which was not merely vague but false: the
        // detector's denominator excluded everyone who had said the length WAS
        // fine, so three complaints out of twenty read as "most". A sentence
        // that carries its own numerator and denominator cannot make that claim
        // silently — the reader can check it, which is the point.
        detail: `${fit.count} of ${fit.total} rated ${tag} sessions said the block ran ${fit.direction === 'shorter' ? 'long' : 'short'}. Worth trying ${fit.direction} next time.`,
        observationOnly: true,
        meta: { tag, direction: fit.direction },
      });
    }
  }

  // 6I — pinned ratio. An observation with no action attached, deliberately:
  // there is no cap, and "you pinned too much" is not a diagnosis the app gets
  // to make. It just says what's true and stops talking.
  // ⚠️ A RATIO NEEDS SOMETHING TO BE A RATIO OF, and this had two problems at
  // once. `pinnedRatio` is pinned minutes over SCHEDULED minutes, so a week
  // holding one pinned half-hour reported "100% of this week was pinned" — true
  // of the scheduled time, read by any person as a fact about the week. The
  // headline names its denominator now, and a week with almost nothing in it
  // does not produce the observation at all.
  const pin = pinnedRatioNote(weekLoad, config);
  const enoughToRatio = weekLoad.scheduledMin
    >= (config.detectors.pinnedRatioFloorMin ?? 240);
  if (pin.note && enoughToRatio) {
    out.push({
      id: `pinned-ratio:${dateKey(ws)}`,
      kind: 'pinned-ratio',
      headline: `${Math.round(pin.ratio * 100)}% of your scheduled time was pinned`,
      detail: 'Pinned time is time the scheduler leaves alone — that may be exactly what you wanted.',
      observationOnly: true,
      meta: { ratio: pin.ratio },
    });
  }

  // An answered suggestion never returns. Filtering here rather than at each
  // detector keeps the rule in one place and impossible to forget.
  return out.filter((s) => !sched.isSuggestionDismissed(s.id));
}

/**
 * Perform a suggestion's action. Returns a short past-tense line for the toast,
 * or null when the caller has to handle it (the 'open' kind routes to the task
 * panel, which is the App's business, not the engine's).
 *
 * Every path records the suggestion as answered — including "let it go", which
 * is the whole point: the app asked, you answered, it stops asking.
 */
export function applySuggestion(sched, suggestion, actionKind, now = new Date()) {
  const task = suggestion.taskId ? sched.tasks.find((t) => t.id === suggestion.taskId) : null;
  const nextWeek = addDays(weekStartOf(now), 7);

  if (actionKind === 'open') return null; // App opens the task panel; not answered yet.

  if (actionKind !== 'dismiss' && task) {
    if (suggestion.kind === 'drift' && actionKind === 'apply') {
      // 4B period split, "from now on" — the drift becomes the pattern from
      // next week, leaving every past session exactly as it was lived.
      const delta = suggestion.meta.medianMin;
      const active = task.recurrence.periods.find((p) => !p.effectiveUntil) || task.recurrence.periods[0];
      const shifted = active.windows.map((w) => ({
        day: w.day,
        start: shiftHHMM(w.start, delta),
        end: shiftHHMM(w.end, delta),
      }));
      splitPeriod(task, nextWeek, shifted);
    } else if (suggestion.kind === 'starvation' && actionKind === 'apply') {
      task.pinned = true;
    } else if (suggestion.kind === 'starvation' && actionKind === 'letgo') {
      // Released, not deleted — §3.6's "Let them go" marks skipped, and the
      // card stays where it was so nothing vanishes on you.
      task.completion = 'skipped';
      mirrorToTravel(sched, task);
    } else if (suggestion.kind === 'skip-streak' && actionKind === 'letgo') {
      endRecurrence(task, nextWeek); // §7.2 names effectiveUntil as the mechanism
    }
  }

  sched.dismissSuggestion(suggestion.id, now);
  sched._touch();

  switch (`${suggestion.kind}:${actionKind}`) {
    case 'drift:apply': return 'Pattern updated from next week';
    case 'starvation:apply': return 'Pinned — it gets right of way next week';
    case 'starvation:letgo': return 'Let go — guilt-free';
    case 'skip-streak:letgo': return 'Pattern ended — it stops after this week';
    default: return 'Noted — this won’t come up again';
  }
}

/** 'HH:MM' + minutes → 'HH:MM', clamped inside the day. */
function shiftHHMM(hhmm, deltaMin) {
  const [h, m] = hhmm.split(':').map((n) => parseInt(n, 10));
  const total = Math.max(0, Math.min(23 * 60 + 59, h * 60 + m + deltaMin));
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

/** Fresh model insight in plain language, or null below the cold-start floor.
 *  §5: the model is meaningless under 10 ratings, so it says nothing rather
 *  than dressing up noise as self-knowledge. */
function buildInsight(sched) {
  const { learning, config } = sched;
  // The same door placement and whatToDo use — a fit with no measured skill has
  // nothing to say, however many ratings are behind it.
  if (!sched.modelMaySpeak()) {
    return {
      cold: true,
      sampleCount: learning.sampleCount,
      needed: config.coldStartRatings,
    };
  }
  // Top 3 is editorial, not a page-fitting cap: §7.1 asks for "fresh model
  // insights in plain language", and the 30th-strongest weight is noise wearing
  // a sentence. The full vector is inspectable in the Cabana.
  //
  // ⚠️ RANKED ON EVIDENCE AND SIGNED, and each of those fixes a shipped defect.
  //
  //   THE SIGN. This ranked by `Math.abs(weight)` and rendered the winner as
  //   "the model leans toward X". Magnitude is the right ranking key and the
  //   sentence was written for a signed list, so the report asserted a
  //   PREFERENCE FOR THE THING RATED WORST. Measured at n=40: `time:night` at
  //   −0.50 was the largest weight, and the sheet printed "leans toward night".
  //
  //   THE EVIDENCE. A weight is only a fact about you if something sits behind
  //   it. `observations` now counts every column (it used to cover the 7
  //   duration columns alone), so a bucket tried twice can be told from one
  //   tried twenty times — the distinction `inspect()` promises.
  //
  //   THE FAMILY. Each one-hot block sums to 1, so it is collinear with the
  //   intercept and its weights are meaningful only RELATIVE TO EACH OTHER.
  //   Centring on the block's observed mean is what the number already means
  //   ("mornings, compared with your other times"), and it drops the weekday
  //   noise for free — seven day weights within 0.01 of each other all centre
  //   to ~0 and none of them earns a sentence. Tags are the exception: a task
  //   may carry none or three, so the block is not exhaustive and 0 is already
  //   its own baseline.
  //
  //   THE FLOOR IS DERIVED, NOT PICKED. The target is `(overall − 1) / 4`, so
  //   0.25 of weight is one step of the 5-shell scale the user actually typed.
  //   A claim smaller than one shell is smaller than the smallest thing they
  //   can say, and the old `> 0.01` cut-off sat ~20× below the noise floor.
  const minObs = sched.config.learning.interactionMinSamples ?? 4;
  const cols = learning.inspect().filter((w) => isNarratable(w.label) && !w.gated);
  const familyOf = (label) => label.slice(0, label.indexOf(':'));
  const means = new Map();
  for (const fam of new Set(cols.map((c) => familyOf(c.label)))) {
    if (fam === 'tag') { means.set(fam, 0); continue; }
    const seen = cols.filter((c) => familyOf(c.label) === fam && c.observations > 0);
    means.set(fam, seen.length ? seen.reduce((s, c) => s + c.weight, 0) / seen.length : 0);
  }
  const top = cols
    .filter((w) => w.observations >= minObs)
    .map((w) => ({
      label: w.label,
      text: humanLabel(w.label),
      observations: w.observations,
      shells: (w.weight - means.get(familyOf(w.label))) * 4,
    }))
    .filter((w) => Math.abs(w.shells) >= 1)
    .sort((a, b) => Math.abs(b.shells) - Math.abs(a.shells))
    .slice(0, 3);
  return { cold: false, sampleCount: learning.sampleCount, top };
}

// ---- assembly ----------------------------------------------------------------

/**
 * Deadline buffer — how close to the wire the week's deadlined work ran. PHYSICS,
 * not a verdict (P-1, design/RECONCILIATION.md): every number is a fact already in
 * the schedule — the deadline you set and when the task actually sat — never a read
 * of what you skipped or a word like "procrastinating". Just facts, and not obscured.
 * Buffer = deadline − the task's scheduled end (a completed task sits where it ran).
 */
function buildDeadlineBuffer(sched, ws, weekTasks) {
  const done = weekTasks.filter((t) => !t.chunking && t.deadline && (t.completion === 'done' || t.completion === 'partial'));
  // ⚠️ AGAINST THE APP'S OWN TARGET, NOT A FLAT 24 HOURS.
  //
  // This read `config.detectors.deadlineBufferHours ?? 24` and that key did not
  // exist anywhere, so every report ever printed judged "close to the wire"
  // against a hardcoded day — the same threshold for something due in two days
  // and something due in three months, and a number the user never set.
  //
  // Worse, the app already knows the right answer and optimises for it:
  // `bufferScore` aims to be clear ONE FIFTH OF THE RUNWAY before the deadline,
  // and its own docblock says it exists to close the loop where "the app
  // reported on a quality it never optimised for". It closed half — the scorer
  // moved and the report did not, so the app aimed at a fifth of the runway and
  // then reported against a day.
  //
  // ⚠️ The runway is measured from the WEEK START, because that is the only
  // honest anchor available: a runway begins when the plan is made, and `Task`
  // carries no creation timestamp (verified — no `createdAt`, no `Date.now()`).
  // For a weekly report "counting from when this week was planned" is the right
  // reading anyway, and it degrades correctly: a deadline already past at the
  // week's start has no runway to take a fifth of, so nothing is claimed.
  const targetHoursFor = (deadline) => {
    const runwayH = (deadline.getTime() - ws.getTime()) / 3600000;
    return runwayH > 0 ? runwayH / 5 : null;
  };
  const rows = done.map((t) => ({
    title: t.title,
    bufferHours: (t.deadline.getTime() - t.endTime.getTime()) / 3600000,
    targetHours: targetHoursFor(t.deadline),
  }));
  if (rows.length === 0) return { count: 0 };

  const tightest = rows.reduce((m, r) => (r.bufferHours < m.bufferHours ? r : m));

  // ⚠️ LATE AND TIGHT ARE TWO DIFFERENT FACTS, AND MERGING THEM PRINTED A FALSE
  // SENTENCE. `closeCount` was every row under its target, and the view called
  // all of them "came in later than the plan aims for" — so a task finished 23
  // HOURS EARLY, under a 24-hour target, was reported as having come in late.
  //
  // Meanwhile genuinely late work was EXCLUDED. `targetHoursFor` returns null
  // when the deadline sits at or before the week's start (no runway to take a
  // fifth of), and the filter dropped null targets — so on a real week two tasks
  // finished 16 and 19 hours PAST their deadline did not appear, and the report
  // said "2 came in later" when the true answer was 3.
  //
  // Finishing after a deadline needs no target to be judged against: a negative
  // buffer IS late, whatever the runway was. So the two are counted apart.
  const late = rows.filter((r) => r.bufferHours < 0);
  const close = rows.filter((r) => r.bufferHours >= 0 && r.targetHours != null && r.bufferHours < r.targetHours);

  // ⚠️ INDEX THE ARRAY YOU ACTUALLY SORTED. This filtered to non-null targets
  // and then indexed by `rows.length / 2` — the UNFILTERED count. On a week with
  // 7 rows and 5 targets it took element 3 of a 5-element array instead of
  // element 2, printing a median of 24h where the true median was 19.2h.
  const targets = rows.map((r) => r.targetHours).filter((h) => h != null).sort((a, b) => a - b);
  const median = targets.length === 0
    ? null
    // A real median, so an even count is the mean of the two middle values
    // rather than whichever one the index happened to land on.
    : targets.length % 2
      ? targets[(targets.length - 1) / 2]
      : (targets[targets.length / 2 - 1] + targets[targets.length / 2]) / 2;

  return {
    count: rows.length,
    lateCount: late.length,
    closeCount: close.length,
    // The median target across the week's deadlined work, so the sentence can
    // name the denominator instead of implying one.
    medianTargetHours: median,
    tightest: { title: tightest.title, bufferHours: tightest.bufferHours },
  };
}

/**
 * What the week CONTAINED, as facts — day notes and blocked days (A1;
 * design/DAY-NOTES.md D-4, RESOLVED 2026-08-11 and unbuilt until now).
 *
 * ⚠️ THE COPY RULE IS D-4'S OWN, AND IT IS THE LINE THIS SECTION EXISTS TO
 * WALK: "a fact explains, a story excuses. 'Thanksgiving fell on Thursday' is a
 * fact. 'You did less because of Thanksgiving' is the report doing your
 * thinking for you, and 'understandably quiet week' is sympathy — both are the
 * judgement §7.1 forbids. State the day, state the count, stop."
 *
 * So this returns nouns and counts and never a reason. The view must not join
 * them to anything with "because".
 *
 * Why it earns its place ahead of richer sections: a zero-height Thursday on
 * the sand bars currently reads as a failure. One caption turns it into a
 * decision the user made. That is the highest P-1 return per line in the
 * report, and the data has been loaded and invisible the whole time.
 */
function buildWeekContext(sched, ws) {
  const notes = [];
  const seen = new Set();
  const blockedDays = [];
  for (let i = 0; i < 7; i += 1) {
    const date = addDays(ws, i);
    if (sched.isDayBlocked && sched.isDayBlocked(date)) blockedDays.push(i);
    for (const n of sched.notesForDate(date)) {
      // A range spanning several days is ONE note, named once — "Reading week"
      // is not five findings. `dayIndex` is where it first lands in this week.
      if (seen.has(n.id)) continue;
      seen.add(n.id);
      notes.push({ id: n.id, label: n.label, kind: n.kind, dayIndex: i });
    }
  }
  // Consecutive blocked days read as one span: "Thursday–Friday", not a list.
  const spans = [];
  for (const i of blockedDays) {
    const last = spans[spans.length - 1];
    if (last && last.to === i - 1) last.to = i;
    else spans.push({ from: i, to: i });
  }
  return {
    notes,
    blockedCount: blockedDays.length,
    blockedSpans: spans,
    any: notes.length > 0 || blockedDays.length > 0,
  };
}

/**
 * What the week OWED and what it held — the commitment ledger (A2).
 *
 * ⚠️ THE DENOMINATOR IS A NUMBER THE USER TYPED. `amountMinPerWeek` is neither
 * invented (so P-2 is satisfied without argument) nor a grade (so P-1 is), and
 * unlike a project total it belongs to the week the report is about. It is the
 * best denominator in the app and the report had never heard of it. Commit
 * 0afd707 taught the engine that a week holding 2h of a 4h commitment is not
 * done; nothing said so afterwards.
 *
 * ⚠️ `state` IS NOT READ, AND MUST NOT BE. `previewWeek` derives it from
 * `engineInputForWeek(start, now)`, which is `now`-relative — so a RETROSPECTIVE
 * call, which is the only kind this report makes, marks every commitment
 * `passed` regardless of what happened. `placedMin`, `remainingMin`, `settled`
 * and `owedMin` are all computed above it and independently of it, so those are
 * the four fields taken here.
 *
 * ⚠️ A LEDGER, NEVER A SHORTFALL. "1h 30m of 2h laid out" states two facts the
 * user can check. "You missed 30m" is the same arithmetic as an accusation, and
 * `previewWeek`'s own rule — "a shortfall must never be manufactured by the
 * passage of time" — is the reason `remainingMin` is reported as hours that were
 * never laid out rather than hours you failed to do.
 */
function buildCommitments(sched, ws) {
  if (!Array.isArray(sched.commitments) || sched.commitments.length === 0) return null;
  const rows = previewWeek(sched, ws, new Date())
    .filter((r) => r.commitment.coversWeek(ws) && r.owedMin > 0)
    .map((r) => ({
      id: r.commitment.id,
      title: r.commitment.title,
      owedMin: r.owedMin,
      placedMin: r.placedMin,
      remainingMin: r.remainingMin,
      // The user's own mark that the week is finished, which the grid cannot
      // know — the work may have happened away from the app entirely (D-13).
      // It overrides the arithmetic, and the arithmetic is still reported.
      settled: r.settled,
      sittings: r.sittings.filter((t) => t.completion !== 'skipped').length,
    }));
  return rows.length > 0 ? rows : null;
}

/**
 * WHEN it happened — seven rows on one shared clock (A3).
 *
 * The report says how much, and what, and never when. That is the largest hole
 * in it, and it reverses the request behind commit b3631f2 — "it put the tasks
 * at 11pm after a very full day" — whose answer, the day-shapes chart, was
 * deleted on 2026-09-02 for reasons that were right about the chart and left the
 * question unanswered.
 *
 * ⚠️ ONE SHARED X AXIS, IN WALL-CLOCK TIME. This is the whole difference from
 * the chart that failed. `buildTrajectories` scaled each day to its OWN window
 * (`span = windowEnd - windowStart`), so a 2-hour task drew 2.5× wider on a
 * Sunday than a Monday — while its own docblock shouted about sharing the y
 * scale. Small multiples are the one form where EVERY axis must be shared; a
 * facet with private axes is seven unrelated charts in a row.
 *
 * ⚠️ THE AXIS COVERS TASKS, NOT JUST WINDOWS. A block at 23:00 falls outside
 * every window, and `getWeekLoad` clamps it to nothing — which is why an 11pm
 * sitting contributes zero to the sand bars and vanishes from the one chart
 * that survived. Here the axis stretches to hold it, so the late night is
 * visible as a late night.
 *
 * ⚠️ NO LEARNED QUANTITY, SO IT WORKS IN WEEK ONE. The deleted chart's y-axis
 * was `Σ|reserve|` in "load-hours", a unit no reader can name, scaled to the
 * week's own worst day. This draws clock time against the day's own window: the
 * row IS the denominator, and a reader arrives already fluent in it because it
 * is the app's own grid.
 */
function buildDayStrips(sched, ws) {
  const days = [];
  let axisFrom = Infinity;
  let axisTo = -Infinity;

  for (let i = 0; i < 7; i += 1) {
    const date = addDays(ws, i);
    const bounds = dayWindowBounds(sched.config, date);
    const blocked = sched.isDayBlocked ? sched.isDayBlocked(date) : false;
    // ⚠️ ONE INK WEIGHT, AND NO COMPLETION STATE (user's call, 2026-09-05).
    // The strip used to encode done / part-done / let-go / planned as four
    // fills. For a user who schedules things AFTER doing them and moves what
    // they do not do, completion is near-constant — so the strongest visual
    // channel on the chart was spent on its least informative variable, while
    // the energy behind it had none. The background carries the story now; the
    // blocks carry only when and how long.
    //
    // ⚠️ SKIPPED BLOCKS ARE NOT DRAWN. With one ink weight, drawing one would
    // claim it happened, and this section is called "when it happened". It also
    // keeps the blocks agreeing with the shading, since `energyTrajectory`
    // already omits skipped work from the reserve walk — and §7.1 wants skipped
    // as a quiet count, never a list, which this now is by construction.
    const items = sched.getTasksForDay(date)
      .filter((t) => !t.chunking && t.completion !== 'skipped')
      .map((t) => {
        // ⚠️ ONE COLOUR PER BLOCK, AND IT IS THE APP'S OWN.
        // `dominantBucketForTask` is the engine's answer to "which bucket claims
        // this" — most tags matched wins, ties fall to bucket order so it is
        // stable across renders — and its docstring already says it exists for
        // exactly this: "used when one colour is needed and a blend would be
        // meaningless". The grid tints its cards through the same door, so a
        // block on this sheet is the colour that block is in the week.
        const b = sched.dominantBucketForTask(t);
        return {
          id: t.id,
          title: t.title,
          from: t.startTime,
          to: t.endTime,
          bucketId: b ? b.id : null,
          bucketLabel: b ? b.label : null,
          color: b ? b.color : null,
        };
      })
      .sort((a, b) => a.from - b.from);

    const dayStart = new Date(date); dayStart.setHours(0, 0, 0, 0);
    const minsFrom = (d) => Math.round((d - dayStart) / 60000);
    const winFrom = minsFrom(bounds.start);
    const winTo = minsFrom(bounds.end);
    axisFrom = Math.min(axisFrom, winFrom, ...items.map((t) => minsFrom(t.from)));
    axisTo = Math.max(axisTo, winTo, ...items.map((t) => minsFrom(t.to)));

    // ⚠️ THE BACKGROUND IS THE ENERGY CURVE, in absolute load-hours (asked for
    // 2026-09-05). This is what the deleted day-shapes chart was reaching for,
    // and as a WASH it works where a chart did not: the blocks already carry
    // position and duration, so the reserve needs no y-axis of its own, no
    // second denominator, and no room on the page.
    //
    // ⚠️ ABSOLUTE STEPS, NOT THE WEEK'S OWN WORST DAY. `buildTrajectories`
    // scaled depth to `deepest`, so a punishing week and a gentle one shaded
    // identically. Each step is a fixed number of load-hours — the same move the
    // butterfly makes, and the unit is named on the same sheet.
    //
    // ⚠️ AND NOT AGAINST CAPACITY. `capacityPrior` is legitimate for scoring,
    // where the number is never shown; shading against it would render an
    // invented ceiling to the user, which is the P-2 line.
    //
    // ⚠️ THE WASH SPANS THE WHOLE DAY, NOT THE OPEN WINDOW (user's call,
    // 2026-09-07: "it shouldn't only be during day hours. This gives less
    // information"). It used to start at `winFrom` and stop at `winTo`, which
    // clipped it to exactly the hours the axis deliberately stretches PAST — so
    // a Saturday block at 01:00 and a Friday running to 23:30 sat on blank
    // background, and the late night, which is the most interesting thing on the
    // chart, was the one stretch with no shading at all.
    //
    // Worse than blank: when a task ran past `winTo` the walk advanced `prev`
    // beyond it, so the final `prev < winTo` push never fired and the tail was
    // dropped silently rather than drawn flat.
    //
    // 0 → 1440 now. The row is a whole day, and the wash is the only background
    // it has.
    // ⚠️ THIS WALK ASSUMES THE POINTS ARE IN TIME ORDER, and for a year they
    // were not — `energyTrajectory` returned `reserveWalk`'s points, which are
    // sorted by task START and stamped at task END. One task nested inside a
    // longer one put them out of order, `prev` moved BACKWARDS, and the row got
    // two overlapping fills whose depths ran the wrong way. That is fixed at the
    // source, where the arithmetic lives; the `Math.max` below is the assumption
    // stated rather than assumed, so a future regression upstream degrades to a
    // flat segment instead of a double-painted one.
    const { points } = energyTrajectory(sched, date);
    const depthOf = (r) => LOAD_AXES.reduce((n, a) => n + Math.max(0, -r[a]), 0);
    const shade = [];
    const DAY_END = 24 * 60;
    let prev = 0;
    let carried = 0;
    for (const pt of points) {
      const at = minsFrom(pt.at);
      if (at > prev) shade.push({ from: prev, to: at, depth: carried });
      carried = depthOf(pt.reserve);
      prev = Math.max(prev, at);
    }
    if (prev < DAY_END) shade.push({ from: prev, to: DAY_END, depth: carried });

    days.push({
      dayIndex: i,
      blocked,
      winFrom,
      winTo,
      shade,
      scheduledMin: items.reduce((n, t) => n + Math.max(0, minsFrom(t.to) - minsFrom(t.from)), 0),
      items: items.map((t) => ({
        ...t, from: minsFrom(t.from), to: minsFrom(t.to),
      })),
    });
  }

  if (!Number.isFinite(axisFrom) || axisTo <= axisFrom) return null;
  // One step of shading = this many load-hours spent and not yet recovered.
  //
  // ⚠️ IT WAS 2, AND AT 2 THERE WAS NO GRADIENT. The wash is capped at four
  // steps so it never competes with the ink of the blocks sitting on it, which
  // put the whole useful range of the scale between 0 and 8 load-hours — about
  // one morning. Measured on an ordinary week:
  //
  //     Mon    90m    depth  4.5    3 of 4 steps
  //     Tue   120m    depth  6.0    3 of 4
  //     Thu   300m    depth 14.0    4 of 4
  //     Wed   570m    depth 21.5    4 of 4
  //
  // A single ninety-minute lecture arrived three-quarters of the way to the
  // darkest shade, and a nine-and-a-half hour Wednesday was indistinguishable
  // from a five-hour Thursday — the two days the reader most wants told apart.
  // What was asked for was "a gradient based on levels of exaustion"; what the
  // calibration delivered was a band that goes dark by mid-morning and stays
  // there. At 10 the same week reads 1, 1, 2, 3 of 4, which is a gradient.
  //
  // Still ABSOLUTE, not scaled to the week's own worst day — a punishing week
  // must shade darker than a gentle one, which is why these are constants here
  // and not a maximum computed from `days`.
  //
  // ⚠️ AND THE STEP SIZE ALONE COULD NOT FIX IT — the CAP was the problem.
  // Four steps cannot carry both readings the wash is asked for at once. Within
  // one day the interesting range is a couple of load-hours at a time (a rest
  // block must visibly lighten what follows it); across days it is forty. At a
  // step of 2 the second reading was lost — every full day pinned at the
  // maximum; at a step of 10 the FIRST was, and a five-hour morning shaded
  // perfectly flat. Ten steps of 4 carry both, and the darkest shade is exactly
  // as dark as it was, so the wash still never competes with the ink of the
  // blocks sitting on it:
  //
  //     90m lecture   4.5 → 2/10        five-hour morning  2,4,6,8,10 → 1,1,2,2,3
  //     5h day       14.0 → 4/10        9.5h day          21.5 → 6/10
  const SHADE_STEP = 4;
  const SHADE_STEPS = 10;
  // Whole hours, so the labels land on the hour and the grid reads as a clock.
  axisFrom = Math.floor(axisFrom / 60) * 60;
  axisTo = Math.ceil(axisTo / 60) * 60;
  // ⚠️ THE WASH AND THE BLOCKS SHARE ONE MAPPING, so they have to share one
  // RANGE. The shade is built in day coordinates (0 … 1440) before the axis is
  // known, and the axis is the union of every day's window and every task — so
  // the two disagreed at BOTH ends. Measured on a week whose axis ran 480→1500:
  // the first segment started at 0, which is −47.1% of the track, and the last
  // ended at 1440, leaving the hour a midnight-crossing task had stretched the
  // axis to reach as the one stretch with no background at all. (The user's
  // call, 2026-09-07: the wash "shouldn't only be during day hours. This gives
  // less information." An unwashed tail is the same complaint one hour later.)
  //
  // Clamped to the drawn track, and the last segment carried out to its end.
  // ⚠️ THE AXIS COVERS THE WASH — NOT THE OTHER WAY ROUND. Clipping the shade
  // to the axis is the obvious repair and it deletes the most important segment
  // on the row: the debt a late block LEAVES BEHIND lands after that block ends,
  // so on a day whose last task finishes at 23:00 the whole of the day's
  // shading sat past an axis that stopped at 23:00, and clipping erased it.
  // (That segment used to be drawn at 104% of the track — off the end of the
  // row. It was visible only because it was out of bounds.)
  //
  // So the last hour a day still carries debt EXTENDS the shared clock, exactly
  // as a task running late does. The cost is real: on most weeks this carries
  // the axis out to midnight and every block loses a little width. That is the
  // trade the user already chose once, when the wash stopped being clipped to
  // the open window — "it shouldn't only be during day hours. This gives less
  // information."
  const litTo = Math.max(...days.map((d) => {
    const lit = d.shade.filter((g) => g.depth > 0);
    return lit.length ? lit[lit.length - 1].to : -Infinity;
  }));
  if (Number.isFinite(litTo)) axisTo = Math.max(axisTo, Math.ceil(litTo / 60) * 60);

  // Now that the track spans the wash, trim anything outside it (the leading
  // 00:00→axisFrom stretch, which has no row under it) and carry the last
  // segment out to the end so no hour of the track is left with no background.
  for (const d of days) {
    d.shade = d.shade
      .map((g) => ({ ...g, from: Math.max(g.from, axisFrom), to: Math.min(g.to, axisTo) }))
      .filter((g) => g.to > g.from);
    const last = d.shade[d.shade.length - 1];
    if (last && last.to < axisTo) last.to = axisTo;
  }
  // ⚠️ THE LEGEND IS NOT DECORATION — IT IS §10 COMPLIANCE, AND IT IS THE ANSWER.
  //
  // Two jobs. Colour may never be the only carrier of meaning, so every hue on
  // the sheet is named here in words. And the strip was asked a question it did
  // not answer: "how am I supposed to use this information — it would be easier
  // if there were colors for like different buckets so I can see where my time
  // goes." A row of coloured blocks shows WHEN. The total beside each name is
  // WHERE, which is what a weekly review is actually for.
  //
  // Ordered by minutes, largest first, because that ordering IS the finding.
  // Untagged work is left uncoloured and out of the legend rather than swept
  // into an "other" — a category it does not have is not a category.
  const byBucket = new Map();
  for (const d of days) {
    for (const it of d.items) {
      if (!it.bucketId) continue;
      const cur = byBucket.get(it.bucketId)
        || { id: it.bucketId, label: it.bucketLabel, color: it.color, minutes: 0 };
      cur.minutes += Math.max(0, it.to - it.from);
      byBucket.set(it.bucketId, cur);
    }
  }
  const legend = [...byBucket.values()].sort((a, b) => b.minutes - a.minutes);

  // ⚠️ THE TWO CHARTS DISAGREE ON EVERY WEEK THAT SKIPPED ANYTHING, not only on
  // a week that skipped everything. The `nothingRan` branch below already
  // explains the disagreement — and only fires when the ENTIRE week was skipped,
  // which is the rarest case. Measured on a real week: the sand bars drew
  // Saturday at 13h while the strips drew it at 4h 30m, an inch apart on one
  // page, because 510 minutes of that day were let go. Both numbers are right;
  // neither was labelled. Two more weeks in the same export showed the same gap
  // at 2h and 1h.
  //
  // So the count and the minutes travel with the normal return too, and the view
  // names them whenever they are non-zero. A COUNT AND A QUANTITY, never a list
  // — §7.1 is explicit, and the sentence is about the two drawings rather than
  // about the reader.
  let skipped = 0;
  let skippedMin = 0;
  for (let i = 0; i < 7; i += 1) {
    for (const t of sched.getTasksForDay(addDays(ws, i))) {
      if (t.chunking || t.completion !== 'skipped') continue;
      skipped += 1;
      skippedMin += t.getDuration();
    }
  }

  const any = days.some((d) => d.items.length > 0);
  const anyShade = days.some((d) => d.shade.some((g) => g.depth > 0));
  if (any) {
    return {
      axisFrom, axisTo, days, legend, shadeStep: SHADE_STEP, shadeSteps: SHADE_STEPS, anyShade,
      skipped, skippedMin,
    };
  }

  // ⚠️ A SECTION THAT VANISHES IS NOT A SECTION THAT SAID NOTHING. On a week
  // where every session was marked skipped, this returned `null` and the whole
  // "when it happened" block disappeared — while the sand bars above it went on
  // reporting 1200 minutes across five days, because `getWeekLoad` counts what
  // was SCHEDULED and is right to (a skipped block still occupied the grid, and
  // placement's balance term needs it). Two sections of one page, two different
  // denominators, and nothing on the page saying so.
  //
  // Which is the denominator rule exactly: the reader must be able to name what
  // a quantity is out of. So the section stays and names both. A COUNT, never a
  // list — §7.1 is explicit, and P-1 forbids the verdict that an itemised
  // "what you didn't do" amounts to. The sentence is about the two drawings, not
  // about the reader.
  return skipped > 0 ? { nothingRan: true, skipped, skippedMin } : null;
}

/**
 * The pattern you set, against the week you ran (A9).
 *
 * A whole domain the report has never mentioned. "Skip today, do it tomorrow"
 * and "one extra session this week" are expressible in the engine — commit
 * 237c71c added `move` and `add` for exactly that — and nothing has ever
 * reported on them afterwards.
 *
 * ⚠️ THE DENOMINATOR IS THE PATTERN'S OWN COUNT, which is the strongest kind:
 * the number of sessions your recurrence rules put on this week. Not a target,
 * not a capacity, not anything the app decided — the shape you wrote down.
 *
 * ⚠️ MOVES AND SKIPS SIT BESIDE THE ONES THAT RAN, never in a list of their own.
 * §7.1 forbids listing what you did not do, and "3 skipped" as a standalone
 * finding is that list with a number instead of names. Held together, they
 * describe a PATTERN's fit — and the natural response is "the pattern may be
 * wrong", which §7.2's suggestions already offer.
 */
function buildPatternDiff(sched, ws, now = new Date()) {
  const first = dateKey(ws);
  const last = dateKey(addDays(ws, 6));
  const todayKey = dateKey(now);
  const inWeek = (k) => {
    // Occurrence keys can carry a session suffix (`YYYY-MM-DD#2`), so compare
    // the calendar part only.
    const d = String(k).slice(0, 10);
    return d >= first && d <= last;
  };

  let scheduled = 0;
  let moved = 0;
  let skipped = 0;
  let added = 0;
  let patterns = 0;
  let ran = 0;       // carries a completion record
  let noRecord = 0;  // elapsed, never marked — the app does not know
  let upcoming = 0;  // today or later; not yet a fact about anything

  for (const t of sched.tasks) {
    if (!t.recurrence || t.chunking) continue;
    const ex = t.recurrence.exceptions || [];
    const weekEx = ex.filter((e) => inWeek(e.date) || (e.toDate && inWeek(e.toDate)));
    // What the pattern itself put on this week, before any exception applied.
    const occurrences = sched.getTasksForWeek(ws)
      .filter((o) => o.isOccurrence && o.parentId === t.id).length;
    const movedIn = weekEx.filter((e) => e.action === 'move').length;
    const skippedIn = weekEx.filter((e) => e.action === 'skip').length;
    const addedIn = weekEx.filter((e) => e.action === 'add').length;
    if (occurrences === 0 && movedIn + skippedIn + addedIn === 0) continue;
    patterns += 1;

    // ⚠️ "RAN AS WRITTEN" USED TO BE ARITHMETIC AND NEVER CONSULTED COMPLETION.
    // It was `scheduled - moved - skipped`, so any session the app had NO RECORD
    // of was counted as having run. Measured on the user's real sick week, the
    // sheet said "9 ran as written" when only 6 carried a completion: two were
    // the Tuesday they were too ill to get up, and one was a SATURDAY THAT HAD
    // NOT HAPPENED YET when the report was generated.
    //
    // The app's whole vocabulary for an unrecorded session was "ran as written"
    // or "you skipped", and it chose the first. So there is now a third state,
    // and it is split by the same day boundary the battery uses
    // (design/AUDIT-UNMARKED-WORK.md §6): a past day with no mark is
    // `noRecord` — the app does not know, and says so; today or later is
    // `upcoming` — it has not happened yet, which is not a finding at all.
    //
    // A moved session is counted under `moved` and never here; running at a
    // different time is precisely not running as written.
    const movedDays = new Set(
      weekEx.filter((e) => e.action === 'move').map((e) => String(e.date).slice(0, 10)),
    );
    for (const o of sched.getTasksForWeek(ws)) {
      if (!o.isOccurrence || o.parentId !== t.id) continue;
      if (movedDays.has(String(o.occurrenceDate || '').slice(0, 10))) continue;
      if (o.completion === 'done' || o.completion === 'partial') ran += 1;
      else if (dateKey(o.startTime) < todayKey) noRecord += 1;
      else upcoming += 1;
    }
    // A skipped occurrence is not materialised, so it is not in `occurrences` —
    // the pattern's own count has to add it back or the denominator shrinks by
    // exactly the thing being reported.
    scheduled += occurrences + skippedIn - addedIn;
    moved += movedIn;
    skipped += skippedIn;
    added += addedIn;
  }

  if (patterns === 0 || scheduled + added <= 0) return null;
  return {
    patterns,
    scheduled: Math.max(0, scheduled),
    ranAsWritten: ran,
    noRecord,
    upcoming,
    moved,
    skipped,
    added,
  };
}

/**
 * What a routine cost your evening, and what it cost your attention (A10).
 *
 * ⚠️ THE DENOMINATOR IS THE RUN'S OWN ELAPSED SPAN, and both numbers come from
 * the same frozen program — `spanMin` counts every step plus travel,
 * `attentionMin` counts the ACTIVE steps plus travel. Nothing is estimated and
 * nothing is invented, so this is the rare report line that needs no gating.
 *
 * It is also the only number that makes a routine feel like it earned its
 * place. "Laundry took 2h20 of your evening and 25 minutes of your attention"
 * is a fact no other surface in the app can state: the grid shows three
 * touchpoints and a lot of empty space between them, and the empty space is
 * exactly the point — a passive wait is not a task, and the difference between
 * the two numbers IS the waiting.
 *
 * ⚠️ P-1: the long one is not the bad one. A routine with a big gap between
 * span and attention is working WELL — the wash cycle ran while you did
 * something else. So this states two durations and draws no conclusion; there
 * is deliberately no "efficiency" and no ratio.
 */
function buildRoutines(sched, ws) {
  const instances = sched.routineInstances || [];
  if (instances.length === 0) return null;
  const first = ws.getTime();
  const last = addDays(ws, 7).getTime();
  const rows = [];
  for (const inst of instances) {
    // A run belongs to the week its touchpoints sit in — `startTime` alone can
    // be null on a run whose program was authored but never placed.
    const chain = sched.touchpointsFor(inst.id);
    const anchor2 = chain.length > 0 ? chain[0].startTime : inst.startTime;
    if (!anchor2) continue;
    const t = anchor2.getTime();
    if (t < first || t >= last) continue;
    const spanMin = inst.spanMin;
    const attentionMin = inst.attentionMin;
    if (!(spanMin > 0)) continue;
    rows.push({
      id: inst.id,
      label: inst.label,
      spanMin,
      attentionMin,
      // The waiting is the difference, and it is the interesting half.
      waitingMin: Math.max(0, spanMin - attentionMin),
      steps: chain.length,
    });
  }
  return rows.length > 0 ? rows.sort((a, b) => b.spanMin - a.spanMin) : null;
}

/**
 * What is still ahead in this week — F-9's "what's on the horizon", the user's
 * own framing (2026-09-20).
 *
 * ⚠️ A FACT, NOT A TO-DO LIST. §7.1 forbids the report listing what you have not
 * done, and a section headed "still to come" is one bad edit away from being
 * exactly that. So it states DAYS and COUNTS and stops: how many days are still
 * ahead, how much is on them, and the named days. No verdict, no "make sure you",
 * no ranking, and no highlighting of the busiest one.
 *
 * It returns null once the week is over, which is the ordinary case for a report
 * read at the weekend — the section simply is not there rather than printing
 * "0 days to come".
 */
function buildHorizon(sched, ws, allWeekTasks, now) {
  const todayKey = dateKey(now);
  const ahead = allWeekTasks.filter((t) => !t.chunking && !t.travelTo && dateKey(t.startTime) > todayKey);
  if (ahead.length === 0) return null;

  const byDay = new Map();
  for (const t of ahead) {
    const k = dateKey(t.startTime);
    const cur = byDay.get(k) || { key: k, date: t.startTime, count: 0, minutes: 0 };
    cur.count += 1;
    cur.minutes += t.getDuration();
    byDay.set(k, cur);
  }
  // Chronological, because that is the only ordering a horizon can honestly
  // have. Sorting by size would make it a ranking, and a ranking of work you
  // have not done yet is a verdict waiting to happen.
  const days = [...byDay.values()].sort((a, b) => a.key.localeCompare(b.key));
  return {
    dayCount: days.length,
    itemCount: ahead.length,
    minutes: ahead.reduce((n, t) => n + t.getDuration(), 0),
    days: days.map((d) => ({ key: d.key, weekday: d.date.getDay(), count: d.count, minutes: d.minutes })),
  };
}

export function buildWrapReport(sched, weekStartDate, now = new Date()) {
  const ws = weekStartOf(weekStartDate);
  const allWeekTasks = sched.getTasksForWeek(ws);

  // ⚠️ THE REPORT DOES NOT READ FROM DAYS THAT HAVE NOT HAPPENED (F-9). The
  // user's rule: *"don't project readings from things which haven't occurred
  // yet."*
  //
  // Measured on their real sick week, which was generated on the Friday: the
  // sheet reported *"how it felt: 4.7 out of 5 (12 rated)"* — the HIGHEST
  // average of all four weeks, on the week they were ill — and carried 630
  // scheduled minutes of Saturday and Sunday inside its energy figures for days
  // that had not arrived. Nothing on the page said the week was unfinished.
  //
  // ⚠️ REPORT-ONLY, and that is why this is a filter here rather than a change
  // in `queries.js`. `getWeekLoad` also drives the grid's load bar, which MUST
  // see the whole week — a planner that stops counting Thursday on Wednesday is
  // useless. So the exclusion is expressed by what this function passes, never
  // by changing what the queries do by default.
  //
  // The boundary is the DAY, matching `isCharged` and F-8 rather than inventing
  // a third notion of "elapsed": today counts in full, tomorrow does not count
  // at all.
  const todayKey = dateKey(now);
  const elapsed = (t) => dateKey(t.startTime) <= todayKey;
  const weekTasks = allWeekTasks.filter(elapsed);

  // Built once: the ledger feeds both the section and the "empty" test below,
  // and a week that owes hours is not an empty week.
  const commitments = buildCommitments(sched, ws);
  const owedMin = (commitments || []).reduce((n, c) => n + c.remainingMin, 0);
  const weekLoad = getWeekLoad(sched, ws);

  const accomplished = buildAccomplished(sched, ws, weekTasks);
  const real = weekTasks.filter((t) => !t.chunking && !t.travelTo);

  // What is still ahead — its own section, in its own tense (F-9, revised).
  // The user's call: *"Does it matter? I think I know the day of week. You can
  // do a what's on the horizon."* Splitting the tense out is what removes the
  // need for a caption explaining why a chart draws days it will not total.
  const horizon = buildHorizon(sched, ws, allWeekTasks, now);

  return {
    weekStart: ws,
    weekKey: isoWeekKey(ws),
    range: weekRangeLabel(ws),
    accomplished,
    stats: {
      load: weekLoad,
      tags: getTagBreakdown(sched, ws),
      matrix: getSatisfactionMatrix(sched, ws),
      breaks: getBreakCompression(sched, ws),
      plan: buildPlanDiff(sched, ws),
      deadlines: buildDeadlineBuffer(sched, ws, weekTasks),
      // Spend and restore kept APART. `capacity` is null until ratings earn it
      // (P-2), and the chart must draw no ceiling while it is — a ring that
      // appears later would mean the earlier weeks' charts were lying.
      energy: { ...spendRestore(sched, weekTasks, now), capacity: learnedCapacity(sched, now) },
      // What the week held that was not a task (A1 / DAY-NOTES D-4).
      context: buildWeekContext(sched, ws),
      // What the week owed, against a number the user typed (A2).
      commitments,
      // WHEN it happened — seven rows on one shared clock (A3).
      strips: buildDayStrips(sched, ws),
      // The pattern you set, against the week you ran (A9).
      pattern: buildPatternDiff(sched, ws, now),
      // What a routine cost in elapsed time vs attention (A10).
      routines: buildRoutines(sched, ws),
      // What is still to come. A fact, never a to-do list (P-1).
      horizon,
    },
    insight: buildInsight(sched),
    suggestions: buildSuggestions(sched, ws, weekLoad, weekTasks),
    // A week with nothing in it is a legitimate week, and it gets a page that
    // says so plainly instead of a grid of zeroes and NaNs.
    // ⚠️ "EMPTY" MEANS NOTHING SCHEDULED *AND* NOTHING OWED.
    //
    // This was `real.length === 0` alone, so a week where a 4h commitment was
    // set and the grid laid out none of it rendered the empty-week page:
    // "Nothing was scheduled this week. A quiet week is a week. There's nothing
    // to report and nothing to fix." Every clause of that is false in the one
    // direction that matters — the commitment is exactly what there was to
    // report, and the packer finding no room is a fact about the plan.
    //
    // The empty page itself is right and stays exactly as it was for a week
    // that is genuinely empty; it just no longer swallows a week that owed
    // something. `owedButUnplaced` gives that week its own sentence instead.
    isEmpty: real.length === 0 && owedMin === 0,
    owedButUnplaced: real.length === 0 && owedMin > 0 ? owedMin : 0,
    taskCount: real.length,
  };
}
