// useGoogleSync — the app's end of the sync (design/GOOGLE-AS-STORAGE.md P3).
//
// The decisions live in `core/syncPlan.js` and the Google talk in
// `googleSync.js`. This is the glue: when to run, what to tell the user, and
// how to apply the LOCAL half of a plan to the live schedule.
//
// ════════════════════════════════════════════════════════════════════════════
// THE RULES IT ENFORCES, AND WHY EACH ONE IS HERE
// ════════════════════════════════════════════════════════════════════════════
//
// GS-6  debounced ~5s after the last change. Writing per keystroke would burn
//       Google's quota on a single afternoon of dragging cards about.
// GS-7  newest edit wins, and the toast NAMES what was replaced — a silent
//       overwrite is the surprise P-1 exists to prevent.
// GS-5  nothing is written until a calendar has been chosen AND verified to
//       hold nothing this app did not write.
// GS-9  an expired token is retried silently ONCE, then said out loud. The
//       token lasts about an hour, so a long afternoon will hit this.
//
// ⚠️ AND THE ONE THAT IS NOT NEGOTIABLE: a guest never reaches this file. The
// entry screen promises "nothing leaves this device", and that promise is only
// as good as the caller — App gates on session === 'google'.

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  planSync, markDirty, advanceState, emptyState, describePlan, taskHash, isBulkDelete,
  outsideEdits, seedBaseline, baselineAfterPass, forcePushPlan, recordLocalHalf,
} from '../core/syncPlan.js';
import { libraryFrom, libraryGate, applyLibrary } from '../core/googleLibrary.js';
import {
  Schedule, Task, defaultConfig, seedStarterBuckets, dateFromKey, outingSpans, repairOutings, strandedTravel,
} from '../core/index.js';
import {
  makeApi, pull, applyPlan, pushLibrary, inspectCalendar, encodeNoteParts, encodeBlockedParts,
  encodeTodoParts,
} from './googleSync.js';
import {
  getAccessToken, readClientId, cachedAccessToken, clearAccessToken,
} from './google.js';
import {
  logPull, logPlan, logApplied, logStopped, logOutside,
} from './syncLog.js';

/**
 * The library a brand-new install produces — starter buckets, default config,
 * nothing else. A device whose library still hashes to this has contributed
 * NOTHING, so adopting the store's library over the top of it cannot lose
 * anything, and that is the whole test for "fresh" (GS-8).
 *
 * Computed once, lazily. It reads no clock: verified stable across calls, which
 * matters because a moving value here would make every device look modified and
 * freeze the sync permanently.
 */
let pristineHash = null;
export function freshLibraryHash() {
  if (pristineHash === null) {
    const s = new Schedule({ config: defaultConfig });
    seedStarterBuckets(s);
    pristineHash = taskHash(libraryFrom(s.toJSON()));
  }
  return pristineHash;
}

export const SYNC_STATE_KEY = 'sandycay.sync.state';
export const SYNC_CALENDAR_KEY = 'sandycay.sync.calendar';
export const DEBOUNCE_MS = 5000;
/** The least time between two pulls triggered by returning to the tab. */
export const RETURN_PULL_MS = 30000;

const read = (key, fallback) => {
  try {
    const raw = globalThis.localStorage.getItem(key);
    return raw ? JSON.parse(raw) : fallback;
  } catch { return fallback; }
};
const write = (key, value) => {
  try { globalThis.localStorage.setItem(key, JSON.stringify(value)); } catch { /* session only */ }
};

export const loadSyncState = () => {
  const s = read(SYNC_STATE_KEY, null);
  return s && typeof s === 'object' && s.entries ? s : emptyState();
};
export const saveSyncState = (s) => write(SYNC_STATE_KEY, s);
export const loadCalendarId = () => read(SYNC_CALENDAR_KEY, null);
export const saveCalendarId = (id) => write(SYNC_CALENDAR_KEY, id);

/**
 * Apply the local half of a plan to the live schedule.
 *
 * `adopt` uses `upsertTaskFromJSON`, NOT `updateTask` — the whitelist would
 * strip load, routineId, parentId, chunking and history on the way in. See the
 * note on that method.
 */
export function applyLocal(sched, plan) {
  let adopted = 0;
  let removed = 0;
  for (const task of plan.adopt) { sched.upsertTaskFromJSON(task); adopted += 1; }
  for (const id of plan.deleteLocal) { if (sched.removeTask(id)) removed += 1; }
  return { adopted, removed };
}

/**
 * After `applyLocal`: keep each event together with its travel (EVENTS-2026-12
 * §2). Runs once the sync record is saved, so it reads as an ordinary local edit
 * and the next pass sends it.
 *
 * ⚠️ RETURNS THE ENTRIES, with some made to match nothing so they ARE sent: a
 * repair may restore exactly what was last synced, which would look like nothing
 * to send; and an event edited in Google must be told the times it now has
 * (`sc.t`), or dragging it back there would not read as an edit. Only those:
 * resending everything adopted would have two devices answering each other forever.
 * @param before `outingSpans` taken just before `applyLocal`
 */
export function repairAfterSync(sched, before, plan, remoteTasks, entries) {
  const adopted = new Map(plan.adopt.filter((t) => t.outing || t.travelTo).map((t) => [t.id, t]));
  const editedIds = remoteTasks.filter((r) => r.editedInGoogle && adopted.has(r.task.id)).map((r) => r.task.id);
  repairOutings(sched, before, { deletedIds: plan.deleteLocal, editedIds, arrivedIds: plan.adopt.map((t) => t.id) });

  const out = { ...entries };
  for (const [id, was] of adopted) {
    const live = sched.tasks.find((t) => t.id === id);
    if (live && out[id] && (editedIds.includes(id) || taskHash(live.toJSON()) !== taskHash(Task.fromJSON(was).toJSON()))) out[id] = { ...out[id], hash: '' };
  }
  return out;
}

/** Is there anything for `repairAfterSync` to do? Asked first, because changing the
 *  schedule starts another sync. */
export const needsRepair = (sched, before, plan) => plan.adopt.some((t) => t.outing || t.travelTo)
  || plan.deleteLocal.some((id) => before.has(id))
  || strandedTravel(sched, plan.adopt.map((t) => t.id)).length > 0;

/** GS-11. The same, for day notes — through the STORE's door, not the form's. */
export function applyLocalNotes(sched, plan) {
  let adopted = 0;
  let removed = 0;
  for (const note of plan.adopt) { sched.upsertDayNoteFromJSON(note); adopted += 1; }
  for (const id of plan.deleteLocal) { if (sched.removeDayNote(id)) removed += 1; }
  return { adopted, removed };
}

/** Todos (design/TODO-LIST.md §9.4) — through the store's door, like notes. */
export function applyLocalTodos(sched, plan) {
  let adopted = 0;
  let removed = 0;
  for (const todo of plan.adopt) { sched.upsertTodoFromJSON(todo); adopted += 1; }
  for (const id of plan.deleteLocal) { if (sched.removeTodo(id)) removed += 1; }
  return { adopted, removed };
}

/**
 * GS-11. And for blocked days, which are bare date strings rather than objects.
 *
 * `blockDay` / `unblockDay` are the only doors — `blockedDays` is kept sorted
 * and deduped by them, and writing the array directly would quietly break the
 * `includes` lookups that `isDayBlocked` and placement depend on.
 */
export function applyLocalBlocked(sched, plan) {
  let adopted = 0;
  let removed = 0;
  // ⚠️ `blockDay`/`unblockDay` take a DATE; the store speaks in 'YYYY-MM-DD'.
  // `dateFromKey` is the conversion, and it is the one sharp edge #4 exists for
  // — `new Date('2026-12-24')` is UTC midnight and lands on the 23rd for anyone
  // west of Greenwich, which would block the wrong day.
  for (const b of plan.adopt) { if (sched.blockDay(dateFromKey(b.day))) adopted += 1; }
  for (const id of plan.deleteLocal) {
    const day = String(id).replace(/^blocked-/, '');
    if (sched.unblockDay(dateFromKey(day))) removed += 1;
  }
  return { adopted, removed };
}

/**
 * id → human name, for the note on each event.
 *
 * Routines, commitments and project parents are the three things a task can
 * belong to, and they are addressed by `routineId` or `parentId` — which is
 * overloaded, so all three go in one map and the id decides.
 */
export function groupNamesFor(sched) {
  const names = new Map();
  for (const r of sched.routineInstances || []) names.set(r.id, r.label);
  for (const c of sched.commitments || []) names.set(c.id, c.title);
  for (const t of sched.tasks || []) if (t.chunking) names.set(t.id, t.title);
  return names;
}

/** A blocked day as the planner sees it: something with an id and a hash. */
export const blockedRecord = (day) => ({ id: `blocked-${day}`, day });

/**
 * Is this Google saying "we do not know who you are" rather than "that
 * request was wrong"?
 *
 * The two need opposite answers. A 404 or a rate limit is reported or
 * retried; a lost identity can only be fixed by a HUMAN CLICKING, because
 * Google Identity Services has no silent token path — every token comes
 * through a popup, and a popup only survives inside a user gesture. So an
 * auth failure must stop trying and go and ask.
 */
export function isAuthFailure(message) {
  return /popup|consent|expired|\b401\b|access_denied|interaction_required|sign-in/i
    .test(String(message || ''));
}

/**
 * @param enabled   only true for a signed-in session — a guest must never sync
 * @param sched     the live Schedule
 * @param mutate    App's mutate(fn) — applies a change and re-reads
 * @param version   bumps on every engine change; this is the "something moved"
 *                  signal that starts the debounce
 * @param showToast say what happened
 * @param onAuthLost Google no longer knows us, and only a click can fix it —
 *                  App sends the user back to the entry screen rather than
 *                  leaving them on a grid that looks synced and is not
 */
/**
 * ⚠️ HOISTED, not a default parameter. `now = () => Date.now()` in the argument
 * list builds a NEW function on every render, which changes `runSync`'s
 * identity, which re-runs the debounce effect, whose cleanup then cancels the
 * pending timer — so the sync never fired. Nothing errored; it simply never
 * saved. Found by a test that re-renders; every other sync test called the
 * planner directly and passed regardless.
 */
const wallClock = () => Date.now();
// Module-level for the same reason as `wallClock`: a default rebuilt per render
// changes every callback that closes over it.
const noFlush = () => {};

export function useGoogleSync({
  enabled, sched, mutate, version, showToast, onAuthLost, now = wallClock, flush = noFlush,
}) {
  const [calendarId, setCalendarId] = useState(loadCalendarId);
  const [status, setStatus] = useState('idle'); // idle | syncing | error | off
  const [lastError, setLastError] = useState(null);
  // GS-8. null = the two libraries agree, or the calendar has none yet.
  const [libraryState, setLibraryState] = useState(null);
  const stateRef = useRef(loadSyncState());
  /**
   * Save the sync record — AFTER the schedule it describes.
   *
   * ⚠️ The record is written at once and the schedule 1.5s later (useEngine's
   * debounce). Close the tab in between and the record says "I last synced
   * library X / task T at hash H" over a schedule that never received X or T.
   * The next session then reads its own stale copy as a local edit and pushes
   * it over the one it had just adopted. Flushing first makes the two agree.
   */
  const persist = useCallback((st) => { flush(); saveSyncState(st); }, [flush]);
  const runningRef = useRef(false);
  const timerRef = useRef(null);
  // The first render must not be read as "something changed".
  const seenVersion = useRef(version);
  // ═══════════════════════════════════════════════════════════════════════
  // ASKED ONCE PER SESSION. This is the loop fix.
  // ═══════════════════════════════════════════════════════════════════════
  //
  // The library question — adopt, agree, or freeze — was re-decided on EVERY
  // pass. Adopting calls `mutate`, which bumps `version`, which schedules
  // another sync, which asks again. Whenever the answer does not come back
  // identical the second time — an `applyLibrary` round trip that is not
  // byte-for-byte what the blob held, a config gaining a default on the way
  // through — the app either adopts forever at five-second intervals or lands
  // in a freeze it can never leave, having just done the adopting itself.
  //
  // It is a question about THIS SESSION, so it is answered once, at the start,
  // and thereafter this device's schedule is the source of truth. A ref, not
  // state: flipping it must not itself cause a render, and it must not persist
  // — a new session genuinely should ask again.
  //
  // ⚠️ A FREEZE DOES NOT SETTLE IT. That is the whole GS-8 protection: an
  // unresolved conflict has to keep refusing until a human answers it, or the
  // "asked once" rule would quietly wave through the stale device the gate
  // exists to stop. Only agreement, adoption, or one of the two Cabana buttons
  // counts as an answer.
  const librarySettled = useRef(false);
  // The hash of the calendar's library as this session last SAW or WROTE it.
  // "Has another device written since?" is asked against this, not against
  // `libHash`: an adopt that does not round-trip byte for byte (a config gaining
  // a default) leaves `libHash` ≠ the calendar's hash for ever, and asking
  // against `libHash` would re-open the question — and re-adopt — every pass.
  const remoteSeen = useRef(null);
  // ═══════════════════════════════════════════════════════════════════════
  // WHAT THE CALENDAR LOOKED LIKE WHEN THIS SESSION STARTED.
  // ═══════════════════════════════════════════════════════════════════════
  //
  // `{ eventId: updatedMs }`, seeded from the FIRST pull and kept current for
  // every event we write ourselves. It answers the question `lastSyncAt` never
  // could: has this event moved because a human moved it, or because WE did?
  //
  // Google stamps `updated` on our own writes, so a single global timestamp
  // reads our echo as a remote edit — which is exactly how a sync came to take
  // five passes to settle. Per event, with our own writes folded back in, an
  // `updated` newer than what we last knew is a hand edit and nothing else.
  //
  // Per session, like `librarySettled`: it is a record of what we have SEEN, and
  // a new session has seen nothing.
  const baseline = useRef(null);

  // ⚠️ ONE cache, in google.js, shared with sign-in and the calendar picker.
  // A second copy here would go stale independently and would defeat the whole
  // point — the picker needs the token obtained by the sign-in CLICK, because
  // its own request happens in an effect where a popup is blocked. `force` is
  // the 401 path: the held token was rejected, so ask again for real.
  const token = useCallback(
    ({ force = false } = {}) => getAccessToken(readClientId(), { force }),
    [],
  );

  // "We no longer know who you are — go and ask." A ref for the same reason
  // `runRef` is one: the effects below must not re-run because a parent handed
  // down a new function identity.
  const authLostRef = useRef(onAuthLost);
  authLostRef.current = onAuthLost;
  const loseAuth = useCallback((message) => {
    clearAccessToken();
    setStatus('error');
    setLastError(message || 'Google sign-in needed.');
    if (authLostRef.current) authLostRef.current(message);
  }, []);

  /**
   * One full pass: pull, plan, apply both halves, record ONLY what Google
   * confirmed. `advanceState` is given the executor's results and never the
   * plan — see the note in syncPlan.js.
   */
  const runSync = useCallback(async () => {
    if (!enabled || !calendarId || runningRef.current) return null;

    // ═══════════════════════════════════════════════════════════════════════
    // ⚠️ NEVER ASK FOR A TOKEN FROM HERE. ASK FOR A CLICK INSTEAD.
    // ═══════════════════════════════════════════════════════════════════════
    //
    // Every caller of this function is a NON-GESTURE context: the open-once
    // mount effect, and the 5s debounce `setTimeout`. `getAccessToken` opens a
    // Google popup, and a browser blocks a popup with no user gesture behind
    // it — so calling it from either place does not "sometimes fail", it
    // CANNOT succeed. What the user saw was "popup session failed" on every
    // reload, and then the app quietly showing the localStorage copy as though
    // it were their calendar, because App renders the grid the moment a
    // session and a calendar id exist.
    //
    // `CalendarPicker` already learned this and asks for a click when it holds
    // no token (see its `needsClick`). The lesson never crossed to this file.
    // Same shape as the last two bug checks: reusing a function does not reuse
    // the context that made it safe.
    //
    // So: no token in hand → do not try, do not fail, hand it back to the
    // human, who has a button that IS a gesture.
    if (!cachedAccessToken()) {
      loseAuth('Google sign-in needed — the connection has to be renewed from a click.');
      return null;
    }

    runningRef.current = true;
    setStatus('syncing');
    setLastError(null);
    try {
      let api = makeApi(await token());
      let remote;
      try {
        remote = await pull(api, calendarId);
      } catch (err) {
        // GS-9: the token lasts about an hour, so a long afternoon WILL hit
        // this. Retry once, silently, before bothering anyone.
        if (!/expired|401/i.test(err?.message || '')) throw err;
        // ⚠️ `force` skips the cache, so this is ALWAYS a fresh popup — and we
        // are deep inside an async pass, long past any gesture that may have
        // started it. It can only succeed if Google hands one back without
        // opening a window; when it does not, that is not a sync error to
        // report, it is a sign-in to ask for.
        try {
          api = makeApi(await token({ force: true }));
        } catch (again) {
          loseAuth(again?.message || 'Google sign-in expired — connect again.');
          return null;
        }
        remote = await pull(api, calendarId);
      }

      // ═══════════════════════════════════════════════════════════════════════
      // GS-8 — THE LIBRARY GATE. Nothing above this writes; everything below it
      // does, so the decision belongs exactly here.
      // ═══════════════════════════════════════════════════════════════════════
      //
      // FRESH  → adopt the calendar's library and carry on. A device that has
      //          contributed nothing cannot lose anything by taking the store's
      //          copy, and this is the phone-signs-in case.
      // AGREE  → carry on.
      // DIFFER → FREEZE THE WHOLE SYNC. Read-only until a human resolves it.
      //
      // ⚠️ WHY THE FREEZE COVERS TASKS TOO, and not just the library. The
      // obvious reading is that only `pushLibrary` can destroy the library, so
      // only it needs locking. That is wrong, and the reason is `dirtyAt`.
      //
      // A device that has been asleep for a week wakes with stale tasks AND a
      // stale sync record. For every task edited elsewhere since, `planSync`
      // sees localChanged (its hash differs from its own old entry) AND
      // remoteChanged (`updated` is past its old `lastSyncAt`) — a conflict,
      // settled by `dirtyAt` against Google's `updated`. But `dirtyAt` is
      // stamped when this device NOTICES the difference, which is now, not when
      // the edit happened. So the stale copy wins every conflict, and it wins
      // precisely BECAUSE it woke up last. Newest-noticed is not newest-edited
      // and nothing in the model can tell them apart.
      //
      // Two libraries disagreeing is the sharpest available signal that this
      // device is out of step — but only when BOTH sides moved since we last
      // synced. `libHash` is that witness; see `libraryGate`.
      //
      // ⚠️ A LIBRARY THAT IS THERE BUT CANNOT BE READ IS NOT "NO LIBRARY". A
      // failed delete in `pushLibrary` leaves two copies, `decodeLibrary` refuses
      // them, and `remote.library` comes back null — which used to skip this
      // gate entirely and let the next push overwrite whatever was up there.
      //
      // ⚠️ AND NOT ONLY ON THE FIRST PASS. "Settled" means this session answered
      // the question — not that the calendar stopped moving. If another device
      // has written since our last sync (the calendar no longer hashes to
      // `libHash`), the question is open again: pushing our copy over theirs
      // without looking is how one device's bucket was silently lost, and the
      // other device then ADOPTED the loss next session, because by then its
      // own copy matched what it had last synced.
      const localLibrary = libraryFrom(sched.toJSON());
      const remoteHash = remote.library ? taskHash(remote.library) : null;
      const calendarMoved = !!(remoteHash && remoteSeen.current && remoteHash !== remoteSeen.current);
      if (!remote.library && remote.libraryError) {
        const msg = `Sync paused: the setup stored in the calendar cannot be read (${remote.libraryError}). `
          + 'Nothing has been changed on either side. Open the Cabana and choose which one is right.';
        librarySettled.current = false;
        setLibraryState({
          conflict: true, unreadable: remote.libraryError, newer: !!remote.libraryNewer, rows: [],
        });
        setStatus('error');
        setLastError(msg);
        logStopped(msg);
        showToast('Sync paused — the setup in the calendar cannot be read');
        return null;
      }
      if (remote.library && (!librarySettled.current || calendarMoved)) {
        const gate = libraryGate({
          local: localLibrary,
          remote: remote.library,
          libHash: stateRef.current.libHash || null,
          freshHash: freshLibraryHash(),
        });
        if (gate.action === 'agree' || gate.action === 'keep') {
          librarySettled.current = true;
          remoteSeen.current = remoteHash;
          setLibraryState(null);
        } else if (gate.action === 'adopt') {
          librarySettled.current = true;
          remoteSeen.current = remoteHash;
          mutate((s) => applyLibrary(s, remote.library));
          // Re-read rather than hashing what arrived: `applyLibrary` revives
          // through `Schedule.fromJSON`, so the schedule is the authority on
          // what it now holds. Hashing the incoming blob instead would leave
          // this device one round-trip out of step with itself.
          stateRef.current = { ...stateRef.current, libHash: taskHash(libraryFrom(sched.toJSON())) };
          setLibraryState(null);
          showToast(gate.reason === 'fresh'
            ? 'Brought your buckets, zones and settings down from the calendar'
            : 'Brought down setup changes made on another device');
        } else {
          const names = gate.diff.differing.map((r) => r.key).join(', ');
          const msg = `Sync paused: this device and the calendar disagree about your setup (${names}). `
            + 'Nothing has been changed on either side. Open the Cabana and choose which one is right.';
          librarySettled.current = false;
          setLibraryState({ conflict: true, rows: gate.diff.differing });
          setStatus('error');
          setLastError(msg);
          logStopped(msg);
          showToast('Sync paused — this device and the calendar disagree about your setup');
          return null;
        }
      }

      // Seed on the first pull of the session, before anything is decided or
      // written. ⚠️ FROM THE SAVED RECORD, not from this pull — seeding from the
      // calendar as it is now marks every edit made elsewhere while we were
      // closed as already seen. See `seedBaseline`.
      const opening = baseline.current === null;
      // ⚠️ ONE baseline, keyed by EVENT id, covers tasks and todos alike — but it
      // is seeded and asked PER COLLECTION, because `seedBaseline`'s fallback and
      // `outsideEdits`' answer are keyed by the thing's own id, and a todo and a
      // task may share one.
      const todoRecord = { lastSyncAt: stateRef.current.lastSyncAt || 0, entries: stateRef.current.todoEntries || {} };
      if (opening) {
        baseline.current = {
          ...seedBaseline(stateRef.current.seen, remote.tasks, stateRef.current),
          ...seedBaseline(stateRef.current.seen, remote.todos || [], todoRecord),
        };
      }
      const changedOutside = outsideEdits(baseline.current, remote.tasks);

      const t = now();
      const localTasks = sched.toJSON().tasks;
      logPull(remote, localTasks.length);
      if (changedOutside.size) logOutside(changedOutside, remote.tasks);
      // ⚠️ NOT STAMPED "NOW" ON THE OPENING PASS. `dirtyAt` is when this device
      // NOTICED a difference, and on opening that is now — for an edit that may
      // be days old, or no edit at all (a deploy that changes how a task is
      // written makes every task differ). Stamped now, the device that opens
      // LAST wins every conflict, which is how a stale phone beat the laptop.
      // Unknown age means the calendar's version wins, and the conflict is said.
      stateRef.current = markDirty(stateRef.current, localTasks, opening ? 0 : t);
      // `unreadable` is not optional bookkeeping: without it a corrupt event
      // reads as an absent one and this deletes the local task. See planSync.
      const plan = planSync(localTasks, remote.tasks, stateRef.current, {
        unreadable: remote.unreadable,
        changedOutside,
      });

      logPlan(plan);

      // ⚠️ STOP BEFORE EMPTYING THE SCHEDULE. A sync that would delete most of
      // your tasks at once is far likelier to be a bug than an intention — it
      // is what a stale sync record, a re-made calendar and a half-finished
      // restore all look like from here, and one of those really did wipe a
      // restored schedule. Nothing is written or deleted on this pass; the
      // record is left untouched so the next pass can still do the right thing
      // once the cause is dealt with.
      // ⚠️ PLANNED BEFORE ANYTHING IS WRITTEN, all three of them. GS-11 routed
      // day notes and blocked days through this same planner but planned them
      // AFTER the tasks had already been written — so a guard that trips on
      // notes could not honour "nothing is written or deleted on this pass",
      // because by then something had been. Deciding everything first is what
      // makes the guard mean what it says.
      // ⚠️ MARKED DIRTY LIKE A TASK. GS-7 is "newest edit wins", and the only
      // clock either side has is the sync's own `dirtyAt`. `markDirty` was run
      // over tasks and nothing else, so a day note's entry never carried one —
      // and a conflict resolves on `(known && known.dirtyAt) || 0`, which meant
      // 0, which meant REMOTE WON EVERY TIME. Rename a holiday here and
      // anywhere else and yours lost silently, however recent it was.
      //
      // ⚠️ AND NOT STAMPED "NOW" ON THE OPENING PASS, for the reason given for
      // tasks above: a difference found on opening has an unknown age, and
      // stamping it now let whichever device opened LAST win every note conflict.
      const localNotes = sched.dayNotes.map((n) => n.toJSON());
      const noteState = markDirty(
        { lastSyncAt: stateRef.current.lastSyncAt || 0, entries: stateRef.current.noteEntries || {} },
        localNotes,
        opening ? 0 : t,
      );
      // Blocked days need no such stamp: the record is `{ id: 'blocked-<day>',
      // day }`, so its hash is a pure function of its id and it cannot go dirty
      // in place. A day is blocked or it is not — there is no edit to lose.
      const blockedState = { lastSyncAt: stateRef.current.lastSyncAt || 0, entries: stateRef.current.blockedEntries || {} };
      // ⚠️ `unreadable` GOES TO ALL THREE. It was passed only to the tasks, so a
      // corrupt day-note event was dropped from `remote.notes`, which made the
      // note look ABSENT, which reads as "deleted on the other device" — and
      // the note was deleted locally. The check that catches the corruption
      // completing the data loss, which is the precise failure this argument
      // exists to prevent for tasks.
      const notePlan = planSync(localNotes, remote.notes || [], noteState, {
        unreadable: remote.unreadable,
      });
      const blockedPlan = planSync(sched.blockedDays.map(blockedRecord), remote.blockedDays || [], blockedState, {
        unreadable: remote.unreadable,
      });

      // ═══════════════════════════════════════════════════════════════════════
      // TODOS (design/TODO-LIST.md §9.4) — a fourth slice, the same planner.
      // ═══════════════════════════════════════════════════════════════════════
      //
      // Stamped like a TASK on the opening pass (age unknown → 0), and judged
      // against the per-event baseline rather than `lastSyncAt`: that one is
      // this device's clock compared with Google's, so any skew reads our own
      // writes as somebody's edit, or hides a real one.
      const localTodos = sched.todos.map((x) => x.toJSON());
      const todoState = markDirty(todoRecord, localTodos, opening ? 0 : t);
      const todoPlan = planSync(localTodos, remote.todos || [], todoState, {
        unreadable: remote.unreadableTodos || new Set(),
        changedOutside: outsideEdits(baseline.current, remote.todos || []),
      });

      logPlan(notePlan);
      logPlan(blockedPlan);
      logPlan(todoPlan);

      // ⚠️ STOP BEFORE EMPTYING THE SCHEDULE — AND THAT MEANS ALL OF IT. A sync
      // about to delete most of anything at once is far likelier to be a bug
      // than an intention: it is what a stale sync record, a re-made calendar
      // and a half-finished restore all look like from here, and one of those
      // really did wipe a restored schedule.
      //
      // The guard covered TASKS ONLY until 2026-08-25. Day notes and blocked
      // days went through the same planner with none of it, so an emptied
      // calendar took every holiday and every blocked day with it, silently.
      // Proven by `design/probes/probe-bulk-delete-gap.mjs`.
      //
      // ⚠️ TODOS ARE DIFFERENT, and the same rule would trip on ordinary use.
      // Finishing most of a short list — or ALL of it — is what a todo list is
      // for: three of five done on the phone is "≥3 and ≥half", and would have
      // stopped the laptop's whole sync with advice to change calendars.
      //
      // "The calendar came back with no todos" is not the test either, though it
      // was the first one tried: that is exactly what finishing every todo looks
      // like, and it wedged the other device for good — status `error`, the new
      // tasks never arriving, nothing it added ever pushed (bug-check,
      // 2026-10-04). A re-made calendar is not one with no todos; it is one with
      // NOTHING OF OURS, and a finished list always leaves the tasks it became.
      const calendarIsBare = !remote.library && !remote.libraryError
        && (remote.tasks || []).length === 0 && (remote.notes || []).length === 0
        && (remote.blockedDays || []).length === 0 && (remote.dropped || []).length === 0;
      const bulk = [
        ['tasks', plan, localTasks.length, true],
        ['day notes', notePlan, sched.dayNotes.length, true],
        ['blocked days', blockedPlan, sched.blockedDays.length, true],
        ['todos', todoPlan, sched.todos.length, calendarIsBare],
      ].find(([, p, n, also]) => also && isBulkDelete(p, n));

      if (bulk) {
        const [what, p, n] = bulk;
        setStatus('error');
        const msg = `Sync stopped: it was about to remove ${p.deleteLocal.length} of your `
          + `${n} ${what} because they are missing from the calendar. `
          + 'Nothing was changed. If you just restored a backup, use "Use a different calendar" '
          + 'in the Cabana to start the calendar fresh.';
        setLastError(msg);
        logStopped(msg);
        showToast(`Sync stopped — it would have deleted most of your ${what}`);
        return plan;
      }

      // ⚠️ Only when it actually CHANGED. `pushLibrary` deletes and recreates
      // its events, so doing it every pass meant a delete plus an insert every
      // five seconds of editing — pure quota burn for a blob that changes when
      // you add a bucket, not when you drag a card. It also churned the library
      // event's id constantly, which makes a store harder to inspect by hand.
      //
      // ⚠️ BEFORE THE TASKS, not after. A pass that writes a task and then
      // dies before the library leaves another device seeing the task with
      // the setup it came out of still unchanged — the two halves of one edit,
      // published one at a time, in the wrong order.
      const json = sched.toJSON();
      const libNow = taskHash(libraryFrom(json));
      //
      // ⚠️ A FAILED LIBRARY PUSH DOES NOT STOP THE TASKS. Going first must not
      // mean a library that cannot be written (quota, size) blocks every task
      // write behind it; it is reported at the end of the pass instead, and
      // `libHash` stays where it was, so the next pass tries again.
      let libPushError = null;
      if (libNow !== stateRef.current.libHash) {
        try {
          await pushLibrary(api, calendarId, json);
          stateRef.current = { ...stateRef.current, libHash: libNow };
          remoteSeen.current = libNow;
          // Saved now, not at the end: a pass that throws after this point
          // would otherwise leave the record naming a library the calendar no
          // longer holds, and the next session would freeze over nothing.
          persist(stateRef.current);
        } catch (err) {
          if (isAuthFailure(err?.message || '')) throw err;
          libPushError = err?.message || String(err);
        }
      }

      // ⚠️ TODOS BEFORE TASKS. "Do it now" deletes a todo and creates a task. In
      // this order a device that pulls part-way usually sees the todo gone and
      // the task not yet there (it arrives next pass) rather than both. It is
      // not a guarantee — a failed delete is retried next pass while the create
      // goes ahead — and it does not need to be: `placeActivity` will not do a
      // todo twice on one device, and coming back to a tab pulls.
      const todoApplied = await applyPlan(api, calendarId, todoPlan, { encode: encodeTodoParts });
      logApplied(todoApplied);
      Object.assign(baseline.current, todoApplied.wrote || {});

      const applied = await applyPlan(api, calendarId, plan, {
        commitmentIds: new Set((sched.commitments || []).map((c) => c.id)),
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        // What each task BELONGS to, by name, for the event's note. Without
        // this the note falls back to a raw id — still searchable, but a
        // person reading their calendar should see “Laundry”, not `laundry-1-run`.
        groupNames: groupNamesFor(sched),
      });

      logApplied(applied);
      // Fold our own writes back into the baseline, or the very next pass reads
      // them as somebody else's edits — the loop this whole mechanism exists to
      // end. (Replaced wholesale at the end of the pass; this covers a pass that
      // throws before it gets there.)
      Object.assign(baseline.current, applied.wrote || {});

      // ═══════════════════════════════════════════════════════════════════════
      // GS-11 — day notes and blocked days, which are all-day EVENTS now.
      // ═══════════════════════════════════════════════════════════════════════
      //
      // Through the SAME planner as tasks, on their own slice of the sync
      // record. Every guard in `planSync` matters just as much here — a note
      // present locally and absent remotely is the same ambiguity (never pushed,
      // or deleted on your phone?) and answering it wrong either resurrects
      // holidays you deleted or deletes ones you just added.
      //
      // ⚠️ SEPARATE ENTRY MAPS. Notes, blocked days and tasks share an id space
      // only by luck, and one map would let a task and a note with the same id
      // overwrite each other's hash — silently, and only for whoever happened to
      // collide.
      const noteApplied = await applyPlan(api, calendarId, notePlan, { encode: encodeNoteParts });
      const blockedApplied = await applyPlan(api, calendarId, blockedPlan, { encode: encodeBlockedParts });

      logApplied(noteApplied);
      logApplied(blockedApplied);

      if (notePlan.adopt.length || notePlan.deleteLocal.length) mutate((s) => applyLocalNotes(s, notePlan));
      if (blockedPlan.adopt.length || blockedPlan.deleteLocal.length) mutate((s) => applyLocalBlocked(s, blockedPlan));
      if (todoPlan.adopt.length || todoPlan.deleteLocal.length) mutate((s) => applyLocalTodos(s, todoPlan));

      const spansBefore = outingSpans(sched);
      if (plan.adopt.length || plan.deleteLocal.length) {
        mutate((s) => applyLocal(s, plan));
      }


      // ⚠️ AFTER the writes, not before. `t` above is when we started, and
      // Google stamps `updated` on everything we just wrote — so recording `t`
      // as the sync point meant the NEXT pass saw OUR OWN WRITES as a remote
      // edit and adopted them, which called mutate, which bumped the version,
      // which scheduled another sync. Every sync bought a second one, and the
      // app sat on "syncing" for two or three debounce cycles instead of one.
      // ⚠️ `advanceState` returns ONLY `lastSyncAt` and `entries`, so everything
      // else in the record has to be put back by hand — and `libHash` was not,
      // on the one path where it matters: a library push that FAILED. The record
      // then forgot what it had last synced, and the next session, with no
      // witness, fell back to compare-and-freeze over a difference that was only
      // ever this device's own unsaved edit.
      const libHashBefore = stateRef.current.libHash;
      stateRef.current = advanceState(stateRef.current, applied, now());
      // ⚠️ THE LOCAL HALF TOO, for every collection (`recordLocalHalf`). What was
      // taken in from the calendar for the FIRST time is recorded as synced now,
      // not when a later pass echoes it back: until then it read as never-synced,
      // and if the other device deleted it in those few seconds, "here, not
      // there, no entry" was CREATE — the deleted task came back.
      const liveTask = (id) => { const x = sched.tasks.find((k) => k.id === id); return x ? x.toJSON() : null; };
      const liveNote = (id) => { const x = sched.dayNotes.find((k) => k.id === id); return x ? x.toJSON() : null; };
      const liveBlocked = (id) => {
        const day = String(id).replace(/^blocked-/, '');
        return sched.blockedDays.includes(day) ? blockedRecord(day) : null;
      };
      stateRef.current.entries = recordLocalHalf(stateRef.current.entries, plan, liveTask, { onlyNew: true });
      // The two all-day collections keep their own entry maps, advanced by the
      // same rule: what Google CONFIRMED, never what was planned.
      stateRef.current.noteEntries = recordLocalHalf(
        advanceState(noteState, noteApplied, now()).entries, notePlan, liveNote, { onlyNew: true },
      );
      stateRef.current.blockedEntries = recordLocalHalf(
        advanceState(blockedState, blockedApplied, now()).entries, blockedPlan, liveBlocked, { onlyNew: true },
      );
      // Todos record EVERY adoption, edits included, and never echo.
      stateRef.current.todoEntries = recordLocalHalf(
        advanceState(todoState, todoApplied, now()).entries,
        todoPlan,
        (id) => { const live = sched.todos.find((x) => x.id === id); return live ? live.toJSON() : null; },
      );
      stateRef.current.libHash = libPushError ? libHashBefore : libNow;
      // What this pass saw and wrote, carried to the next SESSION as well as
      // the next pass — the record `seedBaseline` reads on opening.
      // ⚠️ Todo events too. Rebuilt from tasks alone, every todo event would drop
      // out of the baseline each pass, read as "never seen", and a rename made in
      // Google would never be adopted.
      baseline.current = {
        ...baselineAfterPass(remote.tasks, applied.wrote),
        ...baselineAfterPass(remote.todos || [], todoApplied.wrote),
      };
      stateRef.current.seen = baseline.current;
      persist(stateRef.current);
      if (needsRepair(sched, spansBefore, plan)) {
        stateRef.current.entries = mutate((s) => repairAfterSync(s, spansBefore, plan, remote.tasks, stateRef.current.entries));
        persist(stateRef.current);
      }
      if (libPushError) {
        setStatus('error');
        setLastError(`Your tasks synced, but your setup could not be saved to the calendar: ${libPushError}`);
        showToast('Tasks synced — your setup did not save, will retry');
      } else {
        setStatus('idle');
      }

      // ⚠️ A conflict is SAID. The losing version is only recoverable if the
      // user is told which task and which side won.
      for (const c of plan.conflicts) {
        showToast(`"${c.title}" changed in both places — kept the ${c.winner === 'local' ? 'version here' : 'version from Google'}`);
      }
      for (const c of todoPlan.conflicts) {
        showToast(`The todo "${c.title}" changed in both places — kept the ${c.winner === 'local' ? 'version here' : 'version from Google'}`);
      }
      const unsaved = applied.failed.length + todoApplied.failed.length;
      if (unsaved) {
        showToast(`${unsaved} didn't save — will retry`);
      }
      if (remote.dropped.length) {
        // Said plainly, including that nothing was touched — a user who sees
        // "could not be read" and no further word would reasonably assume the
        // worst had already happened.
        showToast(`${remote.dropped.length} event(s) could not be read — those tasks were left untouched`);
      }
      const summary = describePlan(plan);
      if (summary !== 'nothing to do') showToast(`Synced · ${summary}`);
      return plan;
    } catch (err) {
      const msg = err?.message || String(err);
      // A lost identity is not a failed sync. Reporting it as one leaves the
      // user on a grid that looks live and is not — which is the whole bug.
      if (isAuthFailure(msg)) {
        loseAuth(msg);
        return null;
      }
      setStatus('error');
      setLastError(msg);
      showToast(msg || 'Sync failed');
      return null;
    } finally {
      runningRef.current = false;
    }
  }, [enabled, calendarId, sched, mutate, showToast, token, now, loseAuth, persist]);

  // ⚠️ The effects below must NOT depend on `runSync`'s identity. It is a
  // useCallback over several values, so it changes whenever any of them does —
  // and an effect that schedules a timer, keyed on a callback, cancels its own
  // pending work on the next unrelated re-render. A ref holding the latest
  // function gives the effects a stable dependency list and always calls the
  // current implementation.
  const runRef = useRef(runSync);
  runRef.current = runSync;

  // Pull once when the app opens signed in (GS-3: Google is truth).
  //
  // ⚠️ AND ONCE AGAIN AFTER RECONNECTING. `enabled` now includes "a token is
  // actually in hand", so it goes false when the hour runs out or a reload
  // lands without one — and the latch has to be re-armed when it does, or the
  // pull that makes Google the truth happens only on the luckiest load of the
  // day. Signing back in must fetch what changed while we were away.
  const opened = useRef(false);
  useEffect(() => {
    if (!enabled || !calendarId) { opened.current = false; return; }
    if (opened.current) return;
    opened.current = true;
    runRef.current();
  }, [enabled, calendarId]);

  // GS-6: debounce. Every engine change restarts the clock, so a burst of
  // dragging writes once, when it stops.
  //
  // ⚠️ NO CLEANUP THAT CLEARS THE TIMER. The pending sync must survive every
  // re-render between the change and the deadline — a toast, a hover, a panel
  // opening. It is cancelled in exactly one place: the top of this effect, when
  // a NEWER change restarts the clock. Unmount is handled separately below.
  useEffect(() => {
    if (!enabled || !calendarId) return;
    if (version === seenVersion.current) return;
    seenVersion.current = version;
    if (timerRef.current) clearTimeout(timerRef.current);
    timerRef.current = setTimeout(() => { runRef.current(); }, DEBOUNCE_MS);
  }, [version, enabled, calendarId]);

  // ═══════════════════════════════════════════════════════════════════════
  // COMING BACK TO THE TAB PULLS (design/TODO-LIST.md §9.12 T-3).
  // ═══════════════════════════════════════════════════════════════════════
  //
  // There was no pull except on opening and 5s after a LOCAL edit. So a device
  // left open and idle went on showing whatever it last saw, for as long as it
  // sat there — a session skipped on the phone at lunch was still on the laptop
  // at five. With todos that is a todo you already did, still offering "Do it
  // now". Returning to the tab is the moment a person looks, so it is the
  // moment to ask.
  //
  // ⚠️ THROTTLED, because focus and visibilitychange both fire on one return and
  // alt-tabbing is constant: at most one such pull per `RETURN_PULL_MS`.
  // ⚠️ SILENT WITHOUT A TOKEN. `runSync` reports a missing token as lost auth,
  // which is right when a sync was owed and wrong for a courtesy pull — it
  // would raise "connect again" every time the window was clicked.
  const lastReturnPull = useRef(0);
  useEffect(() => {
    if (!enabled || !calendarId) return undefined;
    // The opening pull has just happened (or is about to); a focus event that
    // arrives with the page load must not buy a second one.
    lastReturnPull.current = now();
    const onReturn = () => {
      if (typeof document !== 'undefined' && document.hidden) return;
      if (!cachedAccessToken()) return;
      const at = now();
      if (at - lastReturnPull.current < RETURN_PULL_MS) return;
      lastReturnPull.current = at;
      runRef.current();
    };
    window.addEventListener('focus', onReturn);
    document.addEventListener('visibilitychange', onReturn);
    return () => {
      window.removeEventListener('focus', onReturn);
      document.removeEventListener('visibilitychange', onReturn);
    };
  }, [enabled, calendarId, now]);

  // Unmount only — a pending write is abandoned when the app goes away, not
  // when it merely redraws.
  useEffect(() => () => { if (timerRef.current) clearTimeout(timerRef.current); }, []);

  /** GS-5. Refuses a calendar holding anything this app did not write. */
  const chooseCalendar = useCallback(async (id) => {
    const api = makeApi(await token());
    const check = await inspectCalendar(api, id);
    if (!check.safe) {
      const names = check.foreignSample.join(', ');
      throw new Error(
        `That calendar already has ${check.foreign} event(s) that Sandy Cay did not write`
        + `${names ? ` (${names})` : ''}. Pick an empty calendar, or make one for this.`,
      );
    }
    saveCalendarId(id);
    setCalendarId(id);
    // A DIFFERENT calendar is a different question, so it must be asked again.
    // Carrying "settled" across would let a device adopt from one calendar and
    // then never look at the next one it was pointed at.
    librarySettled.current = false;
    remoteSeen.current = null;
    // A fresh calendar means nothing has been synced to it yet.
    stateRef.current = emptyState();
    persist(stateRef.current);
    return check;
  }, [token, persist]);

  /**
   * Forget what was last synced, but keep the calendar.
   *
   * ⚠️ A FOOTLOCKER RESTORE MUST CALL THIS, and not calling it destroyed the
   * restore. The sync record says "these task ids were pushed to Google". After
   * a restore brings those ids back while Google no longer has the events —
   * a re-made calendar, events cleared by hand — the planner reads
   * present-here-plus-absent-there-plus-synced-before as "deleted on another
   * device" and deletes every restored task. Which is exactly what a restore
   * was trying to undo.
   *
   * Clearing the record makes the restored tasks NEW, so they are pushed up
   * instead of deleted. A restore is an assertion about what is true now, and
   * the history of what used to be synced is not evidence against it.
   */
  const resetState = useCallback(() => {
    stateRef.current = emptyState();
    persist(stateRef.current);
  }, [persist]);

  /**
   * GS-8, resolved the local way: THIS device is right. Replace the calendar's
   * library with ours and let the sync go again.
   *
   * Deliberately a button and never automatic. When only ONE side changed
   * since the last sync, `libraryGate` settles it without asking. By the time
   * this button is showing, BOTH sides changed, and the library has no
   * modification time to break the tie (`dirtyAt` records when a difference
   * was NOTICED, which a stale device does last and would therefore win with).
   * A person looking at both lists can tell; the code cannot.
   */
  const pushLibraryNow = useCallback(async () => {
    const api = makeApi(await token());
    const json = sched.toJSON();
    const r = await pushLibrary(api, calendarId, json);
    if (r && r.failedRemoves) {
      throw new Error(`Saved this device's setup, but ${r.failedRemoves} old cop${r.failedRemoves === 1 ? 'y' : 'ies'} `
        + 'in the calendar could not be removed. Try again in a moment.');
    }
    stateRef.current = { ...stateRef.current, libHash: taskHash(libraryFrom(json)) };
    persist(stateRef.current);
    // Answered. Stop asking for the rest of this session.
    librarySettled.current = true;
    remoteSeen.current = stateRef.current.libHash;
    setLibraryState(null);
    setStatus('idle');
    setLastError(null);
    return r;
  }, [token, sched, calendarId, persist]);

  /** GS-8, resolved the other way: the CALENDAR is right. Take its library. */
  const deriveLibraryFromCalendar = useCallback(async () => {
    const api = makeApi(await token());
    const remote = await pull(api, calendarId);
    if (!remote.library) throw new Error('That calendar has no Sandy Cay setup stored in it yet.');
    const r = mutate((s) => applyLibrary(s, remote.library));
    stateRef.current = { ...stateRef.current, libHash: taskHash(libraryFrom(sched.toJSON())) };
    persist(stateRef.current);
    librarySettled.current = true;
    remoteSeen.current = taskHash(remote.library);
    setLibraryState(null);
    setStatus('idle');
    setLastError(null);
    return r;
  }, [token, sched, mutate, calendarId, persist]);

  /**
   * TEMPORARY (2026-10-01) — "this device is right" for TASKS. Overwrites every
   * task Google holds with this device's copy and creates the ones it lacks;
   * deletes nothing. See `forcePushPlan`. Called from a click, so asking for a
   * token here is safe in a way it is not inside `runSync`.
   */
  const pushAllTasksNow = useCallback(async () => {
    if (!calendarId || runningRef.current) return null;
    runningRef.current = true;
    setStatus('syncing');
    setLastError(null);
    try {
      const api = makeApi(await token());
      const remote = await pull(api, calendarId);
      const plan = forcePushPlan(sched.toJSON().tasks, remote.tasks, { unreadable: remote.unreadable });
      logPlan(plan);
      const applied = await applyPlan(api, calendarId, plan, {
        commitmentIds: new Set((sched.commitments || []).map((c) => c.id)),
        timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
        groupNames: groupNamesFor(sched),
      });
      logApplied(applied);
      // `advanceState` returns only `lastSyncAt` and `entries`, so the note and
      // blocked-day maps and the library hash are carried over by hand.
      stateRef.current = { ...stateRef.current, ...advanceState(stateRef.current, applied, now()) };
      // ⚠️ Todo events stay in the baseline even though this button does not
      // write todos. Rebuilt from tasks alone, they dropped out — and the next
      // rename made in Google read as "never seen" and was never adopted.
      baseline.current = {
        ...baselineAfterPass(remote.tasks, applied.wrote),
        ...baselineAfterPass(remote.todos || [], {}),
      };
      stateRef.current.seen = baseline.current;
      persist(stateRef.current);
      setStatus('idle');
      return { sent: applied.synced.length, failed: applied.failed.length };
    } catch (err) {
      const msg = err?.message || String(err);
      if (isAuthFailure(msg)) { loseAuth(msg); return null; }
      setStatus('error');
      setLastError(msg);
      throw err;
    } finally {
      runningRef.current = false;
    }
  }, [token, sched, calendarId, now, loseAuth, persist]);

  const forget = useCallback(() => {
    saveCalendarId(null);
    setCalendarId(null);
    librarySettled.current = false;
    remoteSeen.current = null;
    stateRef.current = emptyState();
    persist(stateRef.current);
  }, [persist]);

  return {
    calendarId,
    status,
    lastError,
    syncNow: runSync,
    pushAllTasksNow,
    chooseCalendar,
    forget,
    resetState,
    // GS-8: null unless this device and the calendar disagree about the setup.
    libraryState,
    pushLibraryNow,
    deriveLibraryFromCalendar,
  };
}
