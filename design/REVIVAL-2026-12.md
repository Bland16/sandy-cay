# Revival, December 2026

Status: **approved by the user 2026-12-24; built.** Draft 3's remaining findings (none high)
are fixed here as the reviewer proposed; those last edits have not been independently re-checked.

Built and committed in this order: test upkeep (§6), tidy (§2), protected time (§3), timed
activities (§4), shelf and Cabana order (§5).

Out of scope: other project changes, re-entering commitments, optimizing more than one
week, scoring weights.

Items marked **[+]** go beyond what the user asked for and need their approval.

## 1. Rules for all saved data

- **New fields are written only when set.** A schedule that uses none of this serialises byte
  for byte as it does now. Otherwise every device's library hash changes on release and sync
  pauses (`Todo.js:11-15`, `Task.js:294-306`). So: nothing is added to `defaultConfig`;
  thresholds are `?? n` fallbacks in code; `config.history`, `config.protectedTime`, the
  activity time fields and `chunking.shelvedAt` are absent when unused, and removed again when
  emptied.
- **Days are grid days**, starting 05:00 like the week view. "1 Oct" means from 05:00 on
  1 Oct. One shared helper is used in §2 and §3. A 01:00 task belongs to the evening before.
  One exception: a repeat ends at calendar midnight, because that is how periods are stored, so its
  session between 00:00 and 05:00 on the first day of a tidied stretch goes too.
- Dates from form fields go through `dateFromKey`, never `new Date('YYYY-MM-DD')`.
- `shelvedAt` (epoch ms) is added to both `reviveChunking` and `chunkingToJSON`, which list their fields.
- Every new mutation calls `_touch`.
- An older app version on the other device would strip the new activity fields and `shelvedAt`.
  The release note says to reload both devices before using these features.

## 2. Tidy a stretch you were away

**Screen.** A permanent button in the Footlocker card, "Tidy weeks you were away" **[+ reusable]**.
It opens a review in the card:

1. First and last day, prefilled and editable. Blank dates, a first day
   after the last, or a last day of today or later show a message and list nothing.
2. Tasks to remove, each with a ticked checkbox **[+]**.
3. Repeats that will end on the first day, each with a checkbox **[+]**. Ticked, unless the repeat has a
   completed session after the last day, which means you picked it up again; then unticked, and it says so.
4. What is kept.
5. "Save backup", then, once that has run without error, "I have the file, tidy now".
   `doExport` is split so the export reports success or failure. A browser cannot confirm that a
   download finished, which is why there are two steps.

**Prefilled dates.** A *counted task* has no `recurrence`, `chunking` or `parentId`, and
`completion` is `done` or `partial`. A week is *active* with 3 or more **[+ the number]**. Take
the longest run of non-active weeks among the last 26 that lies after some active week, not
counting the current week. The first day is the day after the last counted task before that run;
the last day is the Sunday that ends it, or yesterday if the run reaches the current week. With
no such run of 2 weeks or more, both dates start blank.

**`src/core/tidy.js`**

- `suggestStretch(schedule, now)` -> `{ firstDay, lastDay } | null` (date keys)
- `planTidy(schedule, firstDay, lastDay)` -> `{ firstDay, lastDay, remove: Id[], endRepeats: Id[], keep: Id[] }`
  - `remove`: starts in the stretch; no `recurrence`, `chunking` or `parentId`; `completion`
    null; no `satisfaction`. Project and commitment sessions are never included.
  - `keep`: everything else stored that starts in the stretch, plus repeat sessions there with
    a completion or rating.
  - `endRepeats`: repeats with at least one session in the stretch.
- `applyTidy(schedule, plan, { removeIds, endIds })` -> `{ removed, ended, skipped }`. Looks each id
  up again and re-checks the rules, because a sync may have replaced or finished a task during
  the review. Anything that no longer qualifies is skipped and counted. Then records the
  stretch and retrains.

A task at 00:00 on the first day belongs to the day before and stays.

**Ending a repeat** at the first day `F`, last day `L`:

- A period starting before `F` and running past it gets `effectiveUntil = F`.
- A period starting within `F..L` is dropped, and one starting after `L` is kept.
- If that would leave no period, the repeat is left alone and reported as skipped.
- Exceptions are judged by the day the session actually lands on (`toDate` if moved). Those
  landing on or after `F` are dropped, unless a kept later period owns them. If the dropped one had moved a
  session from before `F`, a `skip` on its original date replaces it, so the session does not reappear there.
- A finished or rated session on or after `F` stays visible with its mark and rating. For a session on its
  own day, a one-day period `[D, D+1)` is kept: a copy of the period that owned the session, `freq` and
  `interval` included, with only its dates and windows narrowed, along with any
  exception on it, so its key does not change. Sessions moved to another date, and extra (`#add`)
  sessions, keep their exception. Nothing in `occurrenceData` is copied or re-keyed.
- `occurrenceData` is never deleted.

**Google series.** `googleEncode.js` picks the open period, else the *first*, to show in the
calendar (lines 236, 300, 578), and `toRRULE` in `ical.js:93` has its own copy of the rule. Once a repeat
ends they would show its August pattern. One shared `periodToShow(recurrence)` replaces all four: the open
period, else the one with the latest `effectiveFrom`, ignoring one-day periods kept by a tidy unless there is
nothing else. `toRRULE` also serves `.ics` export and day notes, so those change the same way for a repeat
whose periods have all ended. Sessions from a repeat's earlier periods were not
in that series before this change either.

**Training.** `config.history.inactiveSpans: [{ first, last }]` (date keys) gains the stretch;
touching or overlapping spans merge. `Schedule#retrain` skips rated sessions inside a span. The
energy ceiling (`learnedCapacity`, `energyCalibration`) skips them too **[+]**, since it also learns
from ratings. Other readers are unchanged. Every rating stays stored. "Restore setup only" from an older file also restores that file's list.

**Sync.** Removals go up as `deleteRemote`, ended repeats as updates. `isBulkDelete` counts only
`deleteLocal`, so it does not stop this device, and 8 of about 250 is far below its share on another.

## 3. Protected time when optimizing

`config.protectedTime: [{ from, to }]` (epoch ms, `to` exclusive). It lasts until the user clears it.

**It governs Re-optimize and nothing else**: both buttons, through `autoSchedule`. Dragging, adding,
clashes, wrap-up, block days, projects and routines behave as they do now and may use that time.

In `autoSchedule`:

- **Nothing in it moves.** A candidate whose current time overlaps any span, in any week, is an anchor.
  The result gains `protectedCount`: tasks that would have been candidates but for a span.
- **Nothing is moved in.** `autoSchedule` passes the spans that overlap its search range to
  `placeTask` as `avoid`; if there are none, `avoid` is not set. `computeWindows`
  subtracts `avoid` from its result, beside the blocked-day rule. Without `avoid` every result is as now.
  A span is a gap in the day, not a task, so it needs no break beside it.
- **No room.** With `avoid` set, `placeTask` does not use its last-resort park. It returns
  `{ placed: false, warning: true }` and leaves the task's times and flags untouched. `autoSchedule` then
  keeps the task where it was, treats that time as occupied, sets `schedulingWarning`, and lists it in
  `warnings` but not `placed`. If its old time has already passed or is now taken, it still stays there,
  flagged. The week menu's message already counts flagged tasks;
  the Cabana button's message gains the same count.
- `freeCapacityBefore` treats spans as unavailable. Only the overlap between a span and tasks is merged,
  so results without spans do not change.

**Screen.** Week menu, under Re-optimize: "Protect time...". From day, to day, optional start and end hours;
blank means whole grid days. Hours are clock times on the named calendar date. One continuous span runs from
the first start to the last end. An end at or before the start is refused with a message. Overlapping spans
merge. Below, this week's spans, each with a "Clear" button naming its dates. The form says: "Re-optimize
leaves this time alone. You can still move things yourself."

Protected spans show as a quiet hatched band behind the cards in the week and day views, phone included
**[+]**, from existing tokens, with a text label. Both Re-optimize messages add "N protected" **[+]** when
above zero.

## 4. Timed activities

Optional `Activity` fields:

- `times: [{ day: 'mon'..'sun', start: 'HH:MM', end: 'HH:MM' }]`. `end` before `start` means the
  next day. Several rows are allowed **[+]**, for a class held twice a week.
- `timesUntil: 'YYYY-MM-DD'`, the last date, inclusive.
- `hideBeforeEndMin`, whole number from 0, used as 90 when absent.

One `normaliseTimes` runs in the constructor and in `updateActivity`, which today assigns without
checking. It drops invalid or equal-time rows; no rows left removes all three fields. A bad
`timesUntil` is removed; a bad `hideBeforeEndMin` falls back to 90. The editor
holds a half-typed row locally and saves it once both times are valid. `Todo` discards the fields
when built and never writes them.

`timedSessionOn(activity, now)` -> `{ start, end } | null`: a session starting today, not past
`timesUntil`, with `now` before `end - hideBeforeEndMin`. If several, the earliest still open. It is
offered only on the calendar date it starts, so a late session stops being offered at midnight. A
cutoff longer than the session closes the offer before it starts. That is intended: it is travel
time.

**In Something To Do**

- Timed activities leave the ordinary pool in `suggestActivities`, so they are never offered on
  other days or at other times.
- `timedActivities(schedule, now, { tags })` -> `[{ activity, start, end, clash }]`, by start. No
  current opening is needed. If a task with the same `activityId` starts today and is not
  skipped, the activity is left out for the rest of the day **[+]**.
- `clash` is null or `{ movable, titles }`, from a read-only `classifyBlockers(schedule, start, end, { excludeId })` split
  out of `resolveDropConflicts` and used by both, so they cannot disagree. It covers the interval that would
  actually be booked. Skipped tasks are not blockers. If anything cannot move, `movable` is false and
  `titles` lists only those; otherwise it lists what would move.
- Order **[+]**: waiting tasks as now, then todos due or overdue, then timed activities, then the
  other library picks. The todos-only filter hides them. The tag filter applies.
- Shown with its time, "Mon 19:00-21:00". Button: "Add it - 19:00". With a clash that cannot move,
  it names what is in the way and has no button **[+]**.

**`placeTimedActivity(schedule, activityId, now)`** -> `{ task, displaced, warned, rejected?, reason?, gone? }`

- Works the session out again; closed means `gone`.
- Starts at the session start, or `now` rounded up to 5 minutes if it has begun. If less than 15
  minutes would remain, `gone`.
- Adds a **fixed** task **[+]** carrying the `activityId`, so Re-optimize will not move the class, ending at the session's
  end. The activity's usual length is not used.
- Runs `resolveDropConflicts`. Flexible items move. On `rejected` or `occurrenceMenu` the task is
  removed and the reason returned.
- The toast names what moved, and says so if a moved item found no free slot.

**Editor.** "Happens at set times": labelled rows with add and remove, a last date, and "stop
offering N minutes before it ends". The length field is hidden while times are set.

## 5. Shelf and Cabana order

**Order:** Tuning, Todos, Energy today, Routines, Standing commitments, Shelf, Tags & buckets, Your
landing, Zones, Calendar, Footlocker, Insights. When "Your landing" is absent, Calendar takes its
place before Zones.

The grid is capped at 4 columns **[+]**; today a wide window makes 5 to 7. With 3 or 4 columns,
Energy today is in the top row, Shelf is directly right of Standing commitments in the second,
and Zones is in the third. To allow that, Routines moves ahead of Standing commitments **[+]**.
With 1 or 2 columns they follow this order.

**Shelf card**, `ShelfCard.jsx`, built from the `Drill` pieces and `cabcard` styles. It is given the
week being viewed. Every button names its item for screen readers.

1. **Projects** with `chunking` and `completion === null`: title, done of total, state.
   - *Put on shelf*: a confirm names the unfinished sessions, including hand-placed ones, which are
     removed. Done, partial and skipped sessions stay. Sets `chunking.shelvedAt`.
   - *Bring back*: asks for new dates, writes them to `chunking.range`, sets the parent's start to the new
     first day in the same shape `addProject` uses (never the end date, which would make a weeks-long
     calendar event), clears `shelvedAt`, runs `redistribute`. Dates must be filled in and in order, and the
     last date must be after today, because the engine treats it as midnight at its start and would
     otherwise use hours already past. If no time is left to place, nothing changes; it says so and offers
     *Add* instead.
   - *Add*: a new project prefilled with title, tags, total and chunk sizes, asking for dates.
     Details are copied too. The original is untouched.
   - `redistribute` returns early while shelved. Skipped sessions count as used time, as they
     already do. "Done" shows done and partial only, with skipped time named separately.
   - States shown: On shelf; Ended (its last date has passed); Active.
2. **Standing commitments**, each with *Add*: a new commitment with the same settings, from today,
   for the same length of time. `editingId` moves up to the Cabana so either card can open the new one in the
   Standing commitments editor, with focus on it. Finished ones too, since this is how a new
   term is entered **[+]**.
3. **Repeating**: repeats with a session or active period in the viewed week. *Add* asks for a day
   in that week when the repeat is running, and a time, prefilled with its usual length. It adds one
   extra session. If that day already has an extra, it refuses and says so **[+]**, because
   `addException` would silently replace the first. A leftover record under that extra's key from an earlier,
   removed extra is cleared first, so the new one does not start out done; if that record holds a rating, *Add*
   refuses instead. It may overlap other things, as
   adding a session from the task panel does today, and the message names what it overlaps **[+]**. Ended repeats therefore appear only in weeks when they ran.

*Add* is also on each row of the Standing commitments card. `DrillRow` is a single button, so it gains an
optional second button beside it, not inside it.

**Ids.** The id counter restarts on each page load, and project code adds tasks without checking, so a copy
can take the original's id and erase its sessions, and Bring back can reuse a finished session's id. The fix
goes where tasks are added: `addProject` calls `_uniqueId` on the parent before pushing it, and
`redistribute` calls it on each session before placing it. That covers copy, Bring back, resize, delete and
today's Add project panel. `generateSittings` has the same gap for commitments and gets the same call **[+]**.
Bare test schedules without `_uniqueId` keep working.

`src/core/shelf.js`: `shelveProject`, `unshelveProject`, `copyProject`, `copyCommitment`,
`repeatsInWeek`, `addRepeatSession`.

## 6. Tests that expired [+]

Six tests in `activity-cabana`, `energy-shape`, `occurrence-load` and `rated-samples` compare fixed
autumn 2026 dates with the real clock. Each gets a fixed `now`. No assertion or product code changes.

## 7. Verification

All new tests use a fixed `now` and invented titles.

- **Data:** an untouched schedule serialises identically to a saved fixture. Upgrade on two devices,
  one tidied: the other adopts, no conflict.
- **Tidy:** a fixture shaped like a real schedule gives exactly the expected removals and samples; a 01:00 task on the
  boundary; a rated but unmarked task; project sessions; a finished monthly session; an unfinished session moved into the
  stretch does not reappear; a multi-period repeat, split by time and with a single time, including
  its Google encoding; a next-term period; moved sessions in both directions; finished sessions in the stretch (plain,
  finished early, moved, extra), checking the mark, the rating and the sample count; a repeat resumed later is
  unticked; a task finished by sync mid-review; unticked items; export failure applies nothing; running
  it twice changes nothing more; suggestion still offered after a new active week.
- **Protected:** Mon-Wed held to the minute and nothing enters; part days; a 01:00 task; a task in
  another week with its deadline in this one; urgency with a task inside a span; a week with no room left
  leaves tasks where they were, flagged and counted once; no spans gives the same result as before.
- **Timed:** right and wrong day; a minute either side of the cutoff; last date; past midnight; no
  opening; already added; flexible, fixed, finished, repeating and mixed clashes, with the panel and the booking agreeing and a refusal
  leaving the week identical; `updateActivity` with bad rows; a todo never carries the fields.
- **Shelf:** a copy made after `resetIds()` and a reload leaves the original's sessions unchanged;
  bring back, resize and delete after the same reload keep finished sessions and give every task its own id;
  bring back with past, blank or reversed dates, and with nothing left;
  shelve and bring back conserve minutes; shelved survives save, sync and Re-optimize; second extra
  refused; ended repeats hidden this week, shown in a past one.

Then the full suite, lint and build. In the browser, as a guest with copied data: card positions at 375,
800, 1000, 1280 and 1920 px, every new control by keyboard, no console errors. The user's real calendar
is not touched in testing.

**Release.** Local commits only. Pushing `main` publishes the site and needs the user's word. The user
runs the tidy.
