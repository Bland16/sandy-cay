# Carry forward asks first, December 2026

Status: **approved by the user 2026-12-24, every [+] included.** Draft 4: the last review's findings are fixed as it proposed. Changes SPEC §3.6 and OD-13. Items marked **[+]** were not asked for in so many words.
Built after `EVENTS-2026-12.md`, whose terms *timed booking* and *travel block* it uses. No new libraries.

**Today.** "Carry forward" (past-week banner) and "Wrap" (week menu) call `carryOver`, which at once re-places every unmarked past task of the week, fixed appointments included.

**After.** Both open one list, and nothing moves until it is confirmed.

## 1. What is listed

In `src/core/carryOver.js`: `carryCandidates(schedule, weekStart, now)` -> `{ flexible: Task[], fixed: Task[], missed: Task[] }`, by start. A candidate is what `carryOver` takes now: starts in that week, has ended, no completion, no `chunking`, no `recurrence`. Then:

- The next two rules come first: a task that stays put or was left is never flagged either. Of the rest, one whose deadline has passed goes in `missed`: flagged and not moved, as now, and not asked about.
- Timed bookings, their travel, and routine steps are never listed and stay where they are. A timed booking is known by `outing.start` or `travelFor()`, travel by `travelTo`, a routine step by `routineId`,
  whatever its `type`. A booking with just a place or notes is an ordinary task.
- One already answered "Leave" is not listed (§3). Nor is any fixed one while "all fixed appointments" is on.
- The rest go by `type`. A pinned flexible task is flexible. "Recovery time" blocks the app made are fixed, so they are listed there.

With nothing in `flexible` or `fixed`, no list opens **[+]**: `applyCarry` runs with no choices, which flags missed deadlines, and the toast says "Nothing to carry forward" or "2 missed their deadline".

The past-week banner shows when any of the three has something in it, so "Let them go" stays available for missed deadlines. It no longer shows, nor "Let them go" with it, for a week with only left tasks, bookings, travel, routine steps, or
fixed appointments while "all fixed" is on **[+]**. The banner itself still uses the time the page loaded, as now.

## 2. The list

Opens as a right-hand panel titled "Carry forward", like the app's other panels. Two groups, "Flexible" and "Fixed appointments"; an empty one is not shown. Each row is the task's name, its day and time, and one
three-way switch: **Move**, **Leave**, **Did it**. Nothing else. It starts on Move for flexible tasks and Leave for fixed appointments. Move means next week from Wrap, and the current week from the banner, as now, but never a
week before the current one, and never a time already past **[+]**: today a task carried on a Thursday can land on that Monday. The panel's subtitle names the week. **[+]**

**The list is fixed when it opens**: its rows, source week and target week, all worked out from the time at that moment, not from when the page loaded. Changing week closes it, like Escape. If a sync or another edit changes a listed task meanwhile,
the row stays and the change is honoured on confirming (§4).

**Confirming uses the time of the press.** Moves search from then, rounded up to 5 minutes. If the target week has ended by that rounded time, as when a list opened on Sunday is confirmed on Monday, the current week is used and the toast names it.

Under the fixed group, one checkbox: "Do this for all fixed appointments". Ticking it shows every fixed row as Leave and greys every fixed switch. A row already on "Did it" still shows it and still counts. Unticking brings back the earlier choices. **[+]**

One button does it and says what it will do: "Move 4, leave 2, mark 1 done", leaving out zeros. Closing the panel or pressing Escape changes nothing, and the next press asks again.

**Kept clean (a condition the user set).** Existing panel, pill and button styles; no new colours. The rows scroll inside the panel and the button sits in a footer below them, which is new layout: `.panel` scrolls as a whole today and is only 60vh tall on a phone. At most two lines per row at every width, name and time above the switch: the panel is about 320px wide even on a desktop. A long name is cut with an ellipsis and given in full to
screen readers and on hover. No rating prompts.

**Keyboard.** Each switch is a radio group named after its task: Tab enters it, arrows change it. The panel takes focus on opening (`tabIndex={-1}`). After confirming, the close button or Escape, focus goes to the week-menu button if Wrap opened it,
otherwise to the banner's button, or to the week sign (given `tabIndex={-1}`) if the banner has gone. If it closed because something else opened or the week changed, focus stays where the user put it.
The panel is labelled "Carry forward" for screen readers.

## 3. What is remembered

Written only when set, so a schedule that never uses this saves byte for byte as before. Both survive reload, export and sync.

- **One task:** `Task.leftOn`, the date key of its start when "Leave" was confirmed. It counts only while the task still starts on that date, so moving it to another day makes it an ordinary task again **[+]**. The date is local, like all
dates here, so a device in a distant time zone might ask again. Dropped by `duplicate()`; not in
  `UPDATE_WHITELIST`; invalid values are dropped.
- **All fixed appointments:** `config.carry = { leaveFixed: true }`, removed when switched off; any other value is ignored. The Cabana's settings get a switch, "Ask about past fixed appointments when carrying forward", on by default. It can turn the question off as well **[+]**.

"Move" is not remembered: if the task is still unmarked after that week, it is asked about again.

## 4. Applying it

In `carryOver.js`, exported from `index.js`: `applyCarry(schedule, fromWeek, toWeek, choices, { now, leaveAllFixed })` -> `{ carried, left, done, missedDeadline, gone }`, all arrays of tasks except `gone`, a number, where `choices` is `{ [taskId]: { choice: 'move' | 'leave' | 'done', type } }` and `type` is the task's when the list opened.

1. `now` is the time of the press. Candidates are worked out again. A choice for a task that no longer qualifies, because a sync marked, moved or deleted it, is skipped and counted in `gone`. So is one that changed between fixed and flexible while the list was open. If only its
   deadline has passed meanwhile, *Leave* and *Did it* are honoured, and a *Move* becomes missed. A candidate with no choice, such as one that arrived by sync, is untouched and asked about next time.
2. `leaveAllFixed: true` saves the setting; anything else leaves a saved setting alone. Every fixed candidate that has a choice other than `done` is treated as `leave`. If the question is switched back on later, appointments
   that passed in the meantime can be asked about, when you carry forward from their week.
   The setting never removes a choice already on screen: if it arrives by sync while the list is open, *Did it* and *Leave* are honoured and a fixed *Move* becomes *Leave*. Missed deadlines are worked out before the setting is saved, so ticking the box
   does not hide one.
3. *Leave* sets `leftOn`. *Did it* sets `completion: 'done'` through `updateTask`, as the tick does.
4. *Move* goes through `carryOver(schedule, from, to, { now, ids })`, last. `ids` is an array; an empty one carries nothing. This is always called, since it also flags missed deadlines. It searches from `now` when the target week has begun. A moved fixed appointment stays fixed. One that fits nowhere is parked and flagged, as now, but not in the past.
5. `applyCarry` ends with `_touch()`.

`carryOver` called without `ids` no longer moves fixed tasks, ones left on that date, or anything §1 says stays put, so no other caller can move an appointment without asking.

The toast says what happened: "Moved 4, left 2, marked 1 done", plus "1 missed its deadline" and "1 had changed" where they apply **[+]**. If nothing else happened it says only that. It replaces "Wrapped" and "Carried N forward" **[+]**.

"Let them go" is unchanged: it marks every unmarked past task of the week skipped. An older version of the app strips `leftOn`, and keeps `config.carry` but ignores it, so it would still move appointments: reload both devices first.

`SPEC.md` §3.6 and its data sections, OD-13 and the trigger above it in `USE-CASE-ANALYSIS.md`, and `design/UI-CONTROL-MAP.md` are updated to match.

## 5. Verification

Fixed `now`, invented names, in UTC and America/New_York.

- The saved fixture stays byte-identical; `leftOn` and `config.carry` survive save, reload, export and sync encode/decode.
- Confirming the defaults with only flexible tasks gives the same week as today when the target week is in the future, against results captured before the change.
- Each choice for each type; a left task is not listed again, after a reload too, and is listed again once moved to another date and past; a moved one still unmarked is listed again.
- "All fixed" on, then off; no list when only fixed ones remain; the banner in each case.
- Carrying into the current week on a Thursday, and Wrap on an old week: nothing lands in the past, including when nothing fits.
- The box ticked after "Did it", then unticked; `leaveAllFixed` against each choice; false or absent leaves a saved setting. The Cabana switch on and off restores identical bytes.
- `duplicate()`, a bad `leftOn`, and `updateTask` given one. A moved appointment stays fixed.
- Changing week closes the list; a page open overnight, and a list open across Sunday midnight, use the time of the press, with odd seconds too.
- While the list is open: a deadline passing under each choice; a task changing type; the "all fixed" setting arriving; a new candidate arriving. A left task whose deadline later passes.
- No Move at all still flags missed deadlines. Button and toast wording for each mix.
- "Let them go" as before. Focus after opening, confirming, closing and Escape, from Wrap and from the banner; left alone after changing week or opening a task or the Cabana.
- Bookings, travel and routine steps never listed or moved. Deadlines. Repeats and project records never listed.
- Closing and Escape change nothing. A task marked, moved or deleted while the panel is open.
- A fixed appointment is never moved by `carryOver` without `ids`.

Then the full suite, lint and build. In the browser as a guest: screenshots at 375, 667x375, 800 and 1280 with 1, 8 and 20 rows and a long name; the whole flow by keyboard; no overflow or console errors.

**Release.** Local commits only; pushing `main` needs the user's word.
