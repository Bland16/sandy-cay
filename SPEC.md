# Tidepool — Scheduling App Build Specification

**Status:** PRIMARY spec, v2 (consolidated). Supersedes the conversational spec.
**Companion:** `USE-CASE-ANALYSIS.md` — the decision record. Every rule here traces to a use case (1A–7D), an open decision (OD-1…15), a ruling (R-1…R-7), or principle P-1 there. When this doc is ambiguous, the analysis doc arbitrates.
**Working title:** **Sandy Cay** (named by the art). Frontend note: §10–§11 below are SUPERSEDED by `FRONTEND-SPEC.md` (hand-tinted film direction, asset-grounded); engine and data-model sections remain authoritative.

---

## 0. Principles & scope

- **P-1 — The app never guilts.** Skipping things is a legitimate outcome. Insights and observations live in the Wrap report and the Cabana, never as grid nagging. Warning color (coral) is reserved for scheduling physics ("this won't fit"), never moral bookkeeping. Every diagnostic offers a graceful exit ("Let it go") with equal visual weight to the fix.
- **R-1 — Manual always wins.** A user drop/edit overrides the algorithm unconditionally; priority values influence `autoSchedule()` ordering only, never manual conflict outcomes.
- **Visible beats invisible.** A task that can't be placed well is parked with a warning badge — never hidden, never silently dropped.
- **In scope:** everything below. **Out of scope:** nothing formerly excluded remains excluded — "What To Do" is reinstated (§6).

---

## 1. Data model

Three classes. All date math local-time, minute precision, seconds zeroed. All classes implement `toJSON()`/`fromJSON()` with `schemaVersion: 1`.

### 1.1 Task

```js
class Task {
  id            // string; provided or auto: slug(title) + 4-char suffix
  title         // string, REQUIRED (only required field; UI blocks empty submit)
  details       // string = ''
  tags          // string[] = []
  type          // 'fixed' | 'flexible'
  pinned        // bool = false
  priority      // int 1–5 = 3 (clamped)
  startTime     // Date (day+time encoded)
  endTime       // Date; guard: end<=start → swap; equal → +defaultDuration
  deadline      // Date | null — hard "must end before"
  placedBy      // 'auto' | 'user' — soft; set 'user' on any manual drag/time-edit
  schedulingWarning // bool, set by engine when parked badly
  completion    // null | 'done' | 'partial' | 'skipped'
  satisfaction  // null | { overall:1–5, timingFit:-1|0|1, durationFit:-1|0|1, energy:-1|0|1 }
  history       // { moveCount, displacedCount, rippleCount, carriedCount }
  recurrence    // null | { periods:[{ windows:[{day,start,end}], interval, effectiveFrom, effectiveUntil }],
                //          anchorDate, exceptions:[{date, action:'skip'|'move', start?, end?}] }
  occurrenceData// { 'YYYY-MM-DD': { completion, satisfaction, history } } — per-occurrence lived data
  chunking      // null | { totalMinutes, minChunk, maxChunk, range:{from,until} }
  parentId      // string | null — set on materialized project chunks
  // Written only when set (a new key on every task would re-push the whole term):
  outing        // a booked event: { place, travelMin, start, end, … } — design/EVENTS-2026-12.md
  travelTo      // { id, place } on the travel block that leads to an event
  leftOn        // 'YYYY-MM-DD' it was on when "Leave" was answered (§3.6)
}
```

**Defaults cascade (7A):** `new Task({title})` → flexible, priority 3, `config.defaultDuration` (60 min), no deadline, `placedBy:'auto'`, **placed immediately** via scored placement. No unscheduled tray.

**Methods:** `moveTo(newStart)` (preserves duration; what drag calls) · `bump(newDay)` (delegates to moveTo, preserves time-of-day) · `getDuration()` (min, null-safe→0) · `getDayIndex(weekStart)` · `overlaps(other)` · `clone()` (**same id** — internal only: ghosts, optimistic edits; never enters tasks[]) · `duplicate()` (**new id**; resets completion/satisfaction/history/placedBy; recurrence NOT copied; placed via scoring) · `toJSON()`.

**Semantics table (7B) — load-bearing documentation:**

| | autoSchedule moves it | displacement evicts it | drop onto it | user drags it |
|---|---|---|---|---|
| flexible | yes | yes | displaces/ripples | yes |
| fixed | never | never | rejected, snap-back | yes (R-1) |
| pinned (any type) | never | never | rejected, snap-back | yes |
| protected tag | not post-placement | never | rejected | yes |

### 1.2 Zone

```js
class Zone {
  id, label
  matchTags     // string[] — task.tags ∩ matchTags ≠ ∅ → task routes here
  windows       // [{day,start,end}] — per-day, multiple per day allowed
  exclusive     // bool = true — zone time reserved; non-matching tasks excluded
  color         // optional tint; default soft aqua
  windowsForDay(day); containsRange(start,end); matches(task)
}
```

### 1.3 Schedule

```js
class Schedule {
  tasks: Task[];  zones: Zone[];  config  // §8 reference
  // CRUD
  addFixed(data)  addFlexible(data)  addProject(data /* → chunking, materializes children */)
  removeTask(id)  updateTask(id, changes /* whitelisted keys */)
  addZone(d) removeZone(id) updateZone(id, ch)
  // queries (pure)
  getTasksForWeek(weekStart)   // expands recurrence → virtual occurrences (§4.4)
  getTasksForDay(date)
  findFreeSlots({from,to,durationMin,window,respectBreaks}) → [{start,end}]
  getWeekLoad(weekStart) → { scheduledMin, capacityMin, fillRatio, perDay[], warnings, pinnedRatio }
  getTagBreakdown(weekStart) → [{tag, scheduledMin, completedMin, avgShells}]
  whatToDo(now) → top-3 ranked existing tasks with reasons (§6)
  // engine
  autoSchedule()  resolveDropConflicts(dropped)  chooseConflictStrategy(cause, delta, dayState)
  rippleShift(pivot, deltaMin)  evacuateDay(date, {blockDay})  blockRange(from,to,label)
  carryOver(fromWeek, toWeek)  snapshot()
  // internal shared core
  _walkGaps(...)   // single gap-walker behind findFreeSlot(s), autoSchedule, backfill
}
```

---

## 2. Placement engine

### 2.1 Windows & capacity
`config.windows`: Mon–Fri 08–18, Sat 08–22, Sun 10–14 (`lightDay`, `maxTasks: 2`, used only when other days ≥ ~80% full). Windows bound **automatic** placement only — the grid is 24h and users may drag anywhere. They are the **default availability** — roughly "when I'm awake and happy for the app to put things" — not a statement about which hours exist.

**A zone DEFINES the window for its own tags, and is not clipped by `config.windows`** (amended 2026-08-11). Drawing a zone is a deliberate statement that *this* time is for *these* tags, so it overrides the default rather than being trimmed by it — a 06:00–08:00 gym zone works while the day still starts at 08:00, and an 18:00–22:00 study zone works while it ends at 18:00. Clipping to the day window had made such a zone **silently unusable**: the intersection was empty, placement relaxed out of the zone, and the task landed in general time wearing an "outside zone" badge — the opposite of what was drawn. Non-matching tasks are unaffected and stay bound by `config.windows`, and symmetric exclusivity is unaffected: a task routed into its own zone still may not sit inside a *different* exclusive zone it does not match.

**Finish-early (`buffer`) weight** — added 2026-08-11. A deadline was only a hard cap on the search window: nothing could be placed past it, and nothing preferred earlier, so a task due Friday 17:00 could land finishing 16:59. Meanwhile `report.js#buildDeadlineBuffer` already measured `deadline − scheduled end` and flagged anything under 24 h — **the app reported on a quality it never optimised for**. Placement now aims to finish **one fifth of the task's own length** before the deadline: an *overrun allowance* ("if this runs 20% over, you still make it"), which scales with the size of the job rather than with how much notice you happened to get. One fifth of the *runway* was rejected as a restatement of `proximity`. It is a **weight, not a rule**, which is what lets an overburdened week or a two-day deadline override it with **no special-case logic**. Tasks without a deadline score a constant and are provably unaffected. For a chunked project the buffer protects the whole remaining amount, not one sitting. See `design/WEEKLY-PLANNING.md` §4.4.

### 2.2 Constraint precedence
**deadline > zone > general windows.** Deadline tasks may only occupy slots ending ≤ deadline. If a matching zone lacks pre-deadline capacity, the zone relaxes (info badge: "placed outside Study zone — due Wed"). No pre-deadline capacity at all → park in best pre-deadline gap, `schedulingWarning`, coral badge.

**Who this binds — automatic placement only.** Precedence is a guarantee the *engine* keeps on every automatic move: first placement, `autoSchedule`/re-optimize, displacement, `carryOver`, **and both branches of ripple** (the plain shift as well as the overflow). No automatic move may land a task past its deadline or route a non-matching task into an exclusive zone; where the natural target would, the engine relocates the task clear of the violation (parking with `schedulingWarning` only when nothing pre-deadline fits). **Manual drag/drop is exempt (R-1): the user's hand always wins.** A person may drop a non-work task into the work zone, or place a work task there themselves — the zone constrains the scheduler, not the hand, and a manual placement is never silently re-routed or auto-corrected. (Ripple's shift branch honoured the deadline half of this but not the zone half until 2026-07-16 — it could nudge a flexible into an exclusive zone; see the decision record.)

### 2.3 Slot scoring (all placement flows share this)

```js
score(slot) = w.proximity · (1 − |slot.start − origin| / lookaheadHorizon)
            + w.balance   · (1 − dayFillRatioAfterPlacement)
            + w.stability · stabilityBonus(placedBy === 'user')
            + w.preference· modelScore(task, slot)          // §5; 0 until earned
            + w.buffer    · bufferScore(slot.end, deadline, runwayStart)
            + w.energy    · (1 − arrivalDepletion(slot.start, task.load))
// highest wins; ties → earlier. Weights renormalized; Cabana sliders.
```

**`w.energy` — how depleted you ARRIVE at the slot** (added 2026-09-03, settling
D-1 in `design/ENERGY-PLACEMENT-EVAL.md`). The quantity is the reserve at
sit-down, weighted by the axes the task actually draws on, over per-axis
capacity. It is **gated**: a task carrying no load gets no opinion rather than
inheriting a preference from the day's state, which in a weighted sum means a
constant across every candidate. Note the eval document's *headline* recommends
C1, the day's total dip; its later evidence overturns that — on a fixture where
every day carries the same block, mornings on half and evenings on the other,
the day's dip is identical and only the order differs. Weight measured, not
chosen: `design/probes/probe-energy-weight.mjs`.

### 2.4 autoSchedule()
1. Anchors: fixed, pinned, protected-tag (post-placement), materialized recurrence occurrences.
2. Candidates: flexible ∧ unpinned. Sort: **urgent first** (deadline ∧ `slack < duration × urgencyFactor`, ordered slack ASC; slack = free capacity before deadline − duration, **recomputed after each placement**) → then priority DESC → deadline ASC → duration DESC → title ASC.
3. Day order: load ascending (spread-before-stack), recomputed per placement; Sunday per §2.1.
4. Slot search honors current break padding: 30 min default → 15 at day-fill 0.5 → 5 at 0.7.
5. Failure → §2.2 parking rule.
6. Post-run overpack check (§7.3).
Runs on: initial load, explicit Re-optimize, week rollover. Never as a side effect of drags.

---

## 3. Interactive operations

### 3.1 Drop conflicts — `resolveDropConflicts`
Target flexible ∧ unpinned → evict via scored placement. Target fixed/pinned/protected → snap-back + shake + toast. Target recurring occurrence → **occurrence menu, no silent default**: Move this occurrence (writes `move` exception) / Skip this occurrence / Cancel.

### 3.2 Ripple vs displace — `chooseConflictStrategy` (OD-8)
Cause biases, magnitude flips: `cost(ripple)` = downstream shift minutes + forced evacuations × `evacuationPenalty`; `cost(displace)` = Σ score-loss of evicted. Resize → ripple cost ×0.8; drop → displace ×0.8. Cheaper option is pre-highlighted in the always-shown inline chooser (Enter = default, Esc = snap back). Encoded test cases: +15 min resize→ripple; +4 h resize→displace; 15 min drop into cluster→ripple; 2 h drop→displace.

### 3.3 `rippleShift(pivot, delta)` — three-stage absorption
(1) compress downstream breaks to `breaks.minimum`; (2) shift movable tasks by residual; (3) overflow evacuates forward via scoring. Fixed/pinned downstream = walls; flexibles before a wall compress or evacuate.

### 3.4 Clear Day (OD-7)
Panel, not confirm. Scope: flexibles-only vs full clear. **Full clear requires resolving each pinned/fixed row individually** (Reschedule → mini slot-picker / leave / skip) before commit enables. Block-day toggle default **on** → emits full-day protected blocker. Flexibles relocate forward-only via scoring.

### 3.5 `blockRange(from, to, label)` — one full-day protected blocker per day (individually deletable); existing flexibles evacuate forward.

### 3.6 `applyCarry(from, to, choices)` and `carryOver(from, to)` (OD-9/13)
*Amended 2026-12: it asks first. `design/CARRY-FORWARD-2026-12.md` has the detail.*

Incomplete ∧ past → recurring: regenerate naturally; events with a session or travel, and routine steps: stay put; answered "Leave" (`leftOn` is still its day), or fixed while `config.carry.leaveFixed`: stay put; deadline-passed: flag `missedDeadline`, don't move; rest: `carryCandidates` lists them, and each gets **Move**, **Leave** or **Did it**. Move re-places as `placedBy:'auto'`, never before now, and increments `history.carriedCount`. `carryOver` called without `ids` moves flexible tasks only. Triggers: week `⋯` menu "Wrap up week"; past-week banner with equal-weight **Carry forward / Let them go** (marks `skipped`), shown while anything is unsettled.

### 3.7 Projects & work conservation (OD-14)
`addProject()` materializes children (`parentId`), sized in [minChunk, maxChunk], placed by §2; `range.until` enters slack math. **Conservation:** shrink chunk → Δ flows to siblings (≤maxChunk) or spawns chunk (≥minChunk) or merges residue; none fits → parent `schedulingWarning`. Grow chunk → future auto-placed siblings shrink/dissolve. Delete chunk → ask: remove work vs redistribute. Completed & user-placed chunks never auto-flexed. Re-optimize may re-slice auto-placed chunks. **Finish project here** → remaining chunks vanish, undo toast, actual-vs-planned recorded.

### 3.8 Removal toast (3C)
On removing ≥ `backfillOfferThreshold` (45 min): **Leave open** (default) / **Backfill** (warned → urgent-deadline → auto-placed score-improvers; never user-placed) / **Protect** (rest blocker).

### 3.9 Completion (3D)
Check control → `done|partial|skipped`; early done truncates block (crosshatch remainder) + fires removal toast for remainder; completed cards stay, dimmed; rating prompt = shells + 3 optional facet taps.

### 3.10 Recurring deletes (7D)
This occurrence (skip exception) / This and future (`effectiveUntil: now`) / Entire task & history (only confirming path; states ML data loss).

---

## 4. Recurrence semantics

**4.1 Periods:** windows (R-4 shape) + `interval` (every Nth week, parity vs `anchorDate`) + `effectiveFrom/Until`. Permanent change = period split ("From now on, or including the past?" — default from now on). Temporary change = editor builds period sandwich from "from…until…".
**4.2 Exceptions:** per-date `skip` / `move`.
**4.3 Editor:** one shared window-row component (day+start+end+remove) used by zones and recurrence. — ⚠️ **NOT TRUE AS BUILT (verified 2026-08-11).** `RecurrenceEditor.jsx` is imported by the Add-task and Task panels only; `ZonesEditor.jsx` builds its own `.winrow` markup and never imports it, so the weekday affordance exists **twice** and has already drifted (`toWeekdayWindows`/`isWeekdayPattern` in one, a "＋ every weekday" button in the other). Either extract the row for real or drop this claim — decision **D-7** in `design/SPEC-COMB-2026-08.md`. Worth settling *before* P2 touches this component.
**4.4 Virtual occurrences (OD-12):** materialized at read time, id `taskId@<occurrence key>`, behave as fixed anchors; lived data in `occurrenceData`; editing an occurrence writes exceptions/occurrenceData, never the pattern. One task = one identity = continuous ML history across pattern changes.

**The occurrence key** (amended 2026-08-11) is `YYYY-MM-DD` for the **first** session of a day, `YYYY-MM-DD#2` / `#3` for later ones, and `YYYY-MM-DD#add` for an extra session added by exception. A date used to carry exactly one occurrence, and anything else landing on it was **silently dropped** by the dedupe — which blocked two things at once: **twice-a-day patterns** (the evening dose vanished) and **"one extra session this week" on a day the pattern already fills**, the likeliest day to want one. The first session keeps the **bare** key, so every save written before this is byte-identical and every existing exception still matches. Later sessions are numbered by the window's **declared** time, not its final adjusted one, so moving a session cannot renumber it and carry its lived data to a different one. An extra session gets its own namespace rather than the next free ordinal, so adding or removing a pattern window can't shift it. Exceptions match on the **session** key, which is how "skip just the evening dose" is expressible. `dateOfOccurrence()` strips the suffix for the rare caller that needs the calendar date rather than the identity.

---

## 5. Learning module (R-5)

**Boundary:** learns *where/when placements satisfy you*; never suggests tasks.
**Data:** structured satisfaction (§1.1) + implicit history counters. Facets optional always.
**Features:** top-N tag indicators, time-of-day bucket (6), day-of-week, duration bucket, priority, day-fill at completion. Target: overall∈[0,1]; `timingFit≠0` doubles sample weight on time features.

> **`moveCount` was removed as a feature 2026-09-03** (model layout v5). It counted *only* the user's own drags — `moveTo` has one caller and nothing passes `countMove:true` to `placeAt` — so it never measured engine displacement, and a deliberate nudge at creation was indistinguishable from a reschedule. It was also inert at placement (a task-level constant cannot move the arg-max) and narrating it is moral bookkeeping (P-1). `history.moveCount` is still **recorded**; only the feature is gone. See `design/ML-HEURISTICS-RECOMMENDATIONS.md` §1.3b.

> **`placedBy` was removed as a feature 2026-09-08** (model layout v6). Measured
> across `ratedSamples()` it got two of four rows wrong. Ticking a task done
> partway through sends an `endTime` change into `updateTask`, which flips
> `placedBy` on any time change — so an engine-placed task the user never
> touched read 1 because they **finished it early**, the outcome leaking into
> the input. In the other direction `ratedSamples` hard-codes `placedBy:'auto'`
> on every materialised occurrence, so a recurring event the user placed by hand
> read 0. What remained was a mixture of "not recurring" and "finished early".
> It was also inert at placement and double-counted `w.stability` (§6), which
> reads `placedBy` directly. The **field is unchanged** — stability,
> re-optimize and carry-over all still read it; only the feature is gone.
> See `design/ML-HEURISTICS-RECOMMENDATIONS.md` §1.2.
>
> ⚠️ **Known divergence, not yet resolved:** this section says `timingFit≠0` doubles the sample weight *"on time features"*. `learning.js` doubles the **whole sample** — every tag, duration and dayFill column too. Per-feature sample weighting is not expressible in a single weighted least-squares fit, so one of the two has to give. Recorded, not silently reconciled.
**Model:** ridge linear regression, plain-JS gradient descent, weights inspectable → Cabana renders plain-language preferences.
**Output:** `modelScore(task, slot)∈[0,1]` → `w.preference` (default 0.15; forced 0 until the model has **earned** it — see below).

> **Authority is earned by being right, not by rating count** (added 2026-09-03).
> `≥10 ratings` remains the floor, and a second gate sits above it: `train`
> runs grouped cross-validation (folds by `parentId`, so a whole recurring
> series leaves together) and stores R² against the mean predictor. A fit that
> does not beat predicting your average, on ratings it did not see, contributes
> nothing.
>
> This exists because a count cannot see the case that matters. Measured
> (`design/probes/probe-learn-baselines.mjs`), a user with forty ratings and no
> real preference gets a fit whose held-out MAE is **0.0431 against 0.0260 for
> no model at all** — it fits noise, clears every count-based gate, and then
> steers every placement with what it found. An additive fit on interacting
> preferences loses to a constant the same way. `trained` only ever meant
> "gradient descent produced finite numbers".
>
> A **null** skill means "too little to split honestly", not "no skill": a small
> dataset is not punished for being small, and only a measured failure gates.
**Retraining:** week rollover (before Wrap report) + Cabana "Retrain now" (shows sample count).

---

## 6. What To Do (R-6)

`whatToDo(now)` ranks **existing** tasks for the current moment: gap fit (`_walkGaps`) · deadline slack/warnings · `modelScore(task, now)` · priority tiebreak · rest-boost when recent `energy:-1`. Returns top 3 with reasons generated from actual scoring terms. Cold start (<10 ratings): urgency/fit/priority only. Placement UI = **OD-11, decided at the frontend drawing.**

---

## 7. Reports & detectors

**7.1 Wrap report (R-7) — PDF only (OD-15).** Generated at rollover (post-retrain) + on demand. Sections: **Accomplished** (completed, chunk progress, hours, shells; skipped = quiet count only) · **Statistics** (`getWeekLoad`, `getTagBreakdown`, satisfaction by tag×time, break compression, planned-vs-actual via `snapshot()` diff) · **Suggestions** (all mechanical & explainable). Design: real document — Playfair headings, Nunito body, ocean palette, shell glyphs, sand-bar day-load chart, sprite accents if available. Filename `wrap-YYYY-'W'ww.pdf`.

**Length — amended 2026-07-15 (was "≤2 pages", R-7/OD-15).** No hard page budget; ~5 pages is fine, and a busy week is expected to be longer. **The report never truncates to fit paper** — the 2-page rule had produced silent caps (top-8 tags, top-6 tag×time rows) that dropped a real week's quieter data without saying so. Page-fitting is a *layout* concern (`@media print` avoids tearing rows and orphaning headings), never a *content* one. Editorial limits that exist for signal rather than space (top-3 learned weights) stand.
**7.2 Detectors (report/Cabana only — P-1 corollary):** drift (≥4/5 occurrences moved same direction ≥30 min → one-click pattern update) · starvation (`displaced+carried ≥ 3` → Pin next week / Let it go) · skip-streak (≥3 weeks → Change pattern / Let it go via `effectiveUntil`) · pinnedRatio observation (>0.5, informational) · duration-fit suggestion (qualitative; no time tracking, deliberately).
**7.3 Overpack notice** — the one grid-side notice (physics): post-autoSchedule, ≥3 days with avg break ≤ minimum×1.5 → one-time non-modal dismissible line, optional "Block recovery time?".

---

## 8. Config reference (all Cabana-tunable unless noted)

```js
config = {
  windows: { monFri:{start:'08:00',end:'18:00'}, sat:{start:'08:00',end:'22:00'},
             sun:{start:'10:00',end:'14:00', maxTasks:2, lightDay:true} },
  breaks: { default:30, medium:15, minimum:5 }, breakThresholds: { medium:0.5, minimum:0.7 },
  maxPlacementLookahead: 3 /*days*/, defaultDuration: 60,
  weights: { proximity:0.5, balance:0.35, stability:0.15, preference:0.15 /*renormalized*/ },
  urgencyFactor: 1.5, evacuationPenalty: /*tunable*/, strategyBias: 0.8,
  backfillOfferThreshold: 45, protectedTags: ['rest','break','recovery'],
  detectors: { driftN:5, driftHits:4, driftMin:30, starvation:3, skipStreak:3,
               overpackDays:3, pinnedRatioNote:0.5 },
  coldStartRatings: 10
}
```

---

## 9. Persistence (OD-10)

**StorageAdapter** (env-detected priority): GitHub Pages → localStorage primary; artifact → `window.storage`; final fallback in-memory. Auto-save full state debounced 2 s; status dot (green persistent / amber session).
**Export/Import** ("footlocker", Cabana): versioned `schedule-YYYY-MM-DD.json`; import = validate → dry-run summary → replace/merge.
**Exit reminder:** `beforeunload` on unexported changes + badge on export button + gentle toast at 25+ changes. Reminder concerns *export*; auto-save runs regardless.

---

## 10. Design system

**Palette:** **`src/ui/styles.css` `:root` is the source of truth — read it there, not here.** The app was reskinned to the "hand-tinted film" palette (ported from `design/layout-interactive.html`), and the list this section used to carry was never updated: none of its `--color-*` names exist in the app and five of six values had drifted (`primary` `#1A9BAB`→`#2E8C99`, `cta` `#FFD166`→`#E8B94D`, `warning` `#FF6B6B`→`#E2685F`, and so on). Duplicating the values here just grows a second one to drift. Names are `--paper/--paper-shade/--ink/--ink-soft/--hair`, `--primary/--fixed/--flexible/--pinned`, `--rest/--warning/--cta/--info`, and the Cabana's `--cab-*`. *(Corrected 2026-08-11 — see `design/SPEC-COMB-2026-08.md` §3.)*
**Fonts:** Nunito (UI), Playfair Display (app title + section headers only), Google Fonts.
**Card language:** frosted glass = pinned (R-2: blur 3px + wash rgba(255,253,247,.55); badges/chips on crisp layer above; AA contrast; reduced-transparency fallback) · full sea-glass tint = protected (tag chip is the non-color indicator; `--color-dark` text) · **wave strip top border** = resize start · **sand strip bottom border** = resize end (8 px, ns-resize cursor, 15-min snap, min duration 15; body drag = move) · coral badge = schedulingWarning · gold badge = pinned · due-date chip · info badge (outside-zone). Zones: tinted background regions (~12% opacity, label on hover).
**Rating glyphs: shells** (filled/outline via opacity+grayscale on one sprite).
**Motion:** ghost 0.85 opacity/scale 1.03/raw follow, 150 ms snap; hover lift 150 ms; panels 250 ms cubic-bezier(.4,0,.2,1); popover fade 120 ms; `prefers-reduced-motion` → 0 ms.
**Accessibility:** draggables `role="button" aria-grabbed tabIndex=0`; cells `role="gridcell"` labeled; keyboard: Space pick up, arrows move, Enter drop, Esc cancel; `Shift+↑/↓` end-resize, `Alt+↑/↓` start-resize; AA everywhere; meaning never by color alone; sprites decorative `aria-hidden` with CSS fallbacks.
**Sprites:** Appendix A of `USE-CASE-ANALYSIS.md` (12-cell sheet, prompt, segmentation workflow).

---

## 11. UI inventory (PROVISIONAL — final layout waits on the model-speccing drawing)

24 h × 7-day grid (responsive: ≥1280 full week · 768–1279 Mon–Fri + weekend drawer · <768 single-day, primary mobile layout) · week nav ‹ Today › + date jump + load bar (hover ‹› previews adjacent week) · week `⋯` menu (Re-optimize / Wrap up week / Wrap report / Block days…) · day `⋯` menu (Clear this day → panel) · TaskCard (badges, chips, check, context menu: duplicate/delete) · hover EditPopover (title, exact times, duration chips 15m/30m/1h/2h/custom, tags, pin toggle, deadline) · detail modal (all fields, recurrence editor, Find times + Copy-as-text, satisfaction, occurrence actions) · Add task / **Add project** panels · Cabana (Palmtree button; zones, tag roles, tuning sliders, retrain, insights, footlocker) · What-To-Do surface (OD-11 pending) · toasts/banners per §3, §7.

---

## 12. Deployment — GitHub Pages + PWA

Vite + React 18 repo; `src/core` **pure JS, zero DOM imports (lint-enforced)**; `src/ui`; `src/assets` (sprite files); `/tests` Vitest; GitHub Actions deploy on push to main; `manifest.json` + minimal service worker → installable, offline (pairs with localStorage). Lifted former artifact constraints: single-file, no-localStorage, no-form-tags (onClick/onChange patterns retained anyway).

---

## 13. Build order

**Phase 1 — backend (now):** Task → Zone → Schedule CRUD + `_walkGaps` + `findFreeSlots` → scoring (4 weights) → `autoSchedule` (urgency, zones, deadlines, protected) → `resolveDropConflicts` + `chooseConflictStrategy` → `rippleShift` → `evacuateDay` → `blockRange` → `carryOver` → recurrence expansion + exceptions + occurrenceData → projects/chunking + conservation → learning module → `whatToDo` → queries (`getWeekLoad`, `getTagBreakdown`, `findFreeSlots`, `snapshot`) → detectors → StorageAdapter + export/import → **Vitest suite: every worked example in the analysis doc is a named test** (OD-8 quartet, 2E slack, 3B break absorption, conservation cases, parity/period/exception expansion, round-trip serialization, adapter fallback).
**Phase 2 — frontend (after the drawing):** grid → cards → drag/resize → popover/modal → panels (add task/project, Clear Day) → Cabana → report view + PDF → sprites → PWA wrap.

**Seed data:** 8 realistic tasks (mix fixed/flexible, ≥2 pinned, ≥1 protected, ≥1 recurring w/ exception, 1 project, 1 deadline task), 1 study zone — chosen to exercise every badge and rule on first paint.
