// syncPlan.js — decide what to send, fetch and delete. PURE; no network.
// design/GOOGLE-AS-STORAGE.md P3.
//
// Every decision that can DESTROY DATA lives here, in a function with no I/O,
// so it can be exhaustively tested without an account. The executor in
// `src/ui/googleSync.js` only carries out what this returns.
//
// ════════════════════════════════════════════════════════════════════════════
// THE PROBLEM THAT MAKES THIS MORE THAN A DIFF
// ════════════════════════════════════════════════════════════════════════════
//
// A task present locally but absent remotely is AMBIGUOUS. It is either:
//   - brand new here and never pushed        → CREATE it there
//   - or pushed before and deleted there     → DELETE it here
//
// The two are identical from a snapshot. Telling them apart needs a record of
// what was last synced, which is what `state.entries` is. Without it, a sync
// either resurrects everything you delete or deletes everything you add — and
// which of those you get is a coin toss on ordering.
//
// ════════════════════════════════════════════════════════════════════════════
// AND WHY "NEWEST WINS" NEEDED A WORKAROUND (GS-7)
// ════════════════════════════════════════════════════════════════════════════
//
// The decision was "newest edit wins". But `Task` HAS NO MODIFICATION TIME —
// `Schedule#_touch` bumps one schedule-wide counter and nothing records when a
// particular task changed. Adding `updatedAt` would mean stamping it in every
// mutator in Schedule, and missing one would be invisible.
//
// So the sync layer keeps its own: when it first notices a task's content no
// longer matches what was last pushed, it stamps `dirtyAt`. With the 5-second
// debounce that is within seconds of the real edit, which is far finer than the
// gap between two devices being used. It costs no model change and it cannot
// fall out of step with a mutator nobody remembered to update.

/**
 * FNV-1a over the task's serialisation. Detects "has this changed since we last
 * pushed it" without storing a second copy of every task.
 */
export function taskHash(taskJson) {
  const str = JSON.stringify(taskJson);
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i += 1) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193) >>> 0;
  }
  return h.toString(16).padStart(8, '0');
}

export function emptyState() {
  return { lastSyncAt: 0, entries: {} };
}

/**
 * Note that a task's content has changed, stamping WHEN — the local half of
 * "newest wins". Called by the debounced writer before it plans.
 *
 * `now` is a parameter, never `Date.now()`: core must not read the wall clock
 * (sharp edge #8), and a fixture that does goes flaky on the day it runs.
 */
export function markDirty(state, localTasks, now) {
  const entries = { ...state.entries };
  for (const t of localTasks) {
    const e = entries[t.id];
    if (!e) continue;                     // never synced; CREATE will handle it
    const hash = taskHash(t);
    if (hash === e.hash) {
      // Back to what was pushed — an edit and an undo. No longer dirty.
      if (e.dirtyAt) entries[t.id] = { ...e, dirtyAt: 0 };
      continue;
    }
    // Stamp only the FIRST time it goes dirty, so an edit at 09:00 still reads
    // as 09:00 after five more keystrokes. Re-stamping would let a slow typist
    // beat a remote edit that genuinely came later.
    if (!e.dirtyAt) entries[t.id] = { ...e, dirtyAt: now };
  }
  return { ...state, entries };
}

/**
 * What to do, given both sides and what was last synced.
 *
 * @param local   task JSON, as `Schedule#toJSON().tasks`
 * @param remote  `[{ task, googleEventId, updated }]` — `updated` in epoch ms,
 *                from Google's own `updated` field on the event
 * @param state   `{ lastSyncAt, entries: { id: { hash, eventId, dirtyAt } } }`
 */
/**
 * The Google event ids for one task. A task is usually one event, but a
 * repeating task with different times on different days is one event PER TIME
 * (see `encodeTaskParts`), so this is always a list.
 */
function eventIdsOf(r) {
  if (Array.isArray(r.googleEventIds)) return r.googleEventIds;
  return r.googleEventId ? [r.googleEventId] : [];
}

/**
 * What in the calendar has moved WITHOUT this app moving it.
 *
 * ⚠️ THE PROBLEM THIS SOLVES. `remoteChanged` was `r.updated > lastSyncAt` — a
 * single timestamp against every event. Google stamps `updated` on everything
 * WE write, so our own writes read as remote edits on the following pass. That
 * is what made a sync take five passes to settle in session 9, and it is why
 * "has anything changed there" and "did WE change it" were indistinguishable.
 *
 * A baseline taken at the start of the session, and kept current for the events
 * we ourselves write, tells them apart per event: an `updated` newer than what
 * we last saw for THAT event, and not put there by us, is a human's hand.
 *
 * @param baseline `{ [eventId]: updatedMs }` — what we last knew of each event
 * @returns a Set of TASK ids touched outside this app
 */
export function outsideEdits(baseline, remote) {
  const out = new Set();
  if (!baseline) return out;
  const seen = baseline instanceof Map ? baseline : new Map(Object.entries(baseline));
  for (const r of remote || []) {
    if (!r || !r.task || r.task.id == null) continue;
    for (const eventId of eventIdsOf(r)) {
      const known = Number(seen.get(eventId) ?? seen.get(String(eventId))) || 0;
      // Unknown to the baseline is NOT an outside edit: it is an event this
      // session has not seen before, which the create/adopt branches already
      // handle. Calling it an edit would make every first pull look like a
      // calendar full of hand edits.
      if (known && (r.updated || 0) > known) { out.add(r.task.id); break; }
    }
  }
  return out;
}

/**
 * The baseline a session STARTS from — what we last knew of each event.
 *
 * ⚠️ IT USED TO BE THE FIRST PULL ITSELF, and that hid every edit made while
 * this device was closed. Seeding from the calendar as it is NOW records the
 * other device's changes as "already seen", so `outsideEdits` found nothing on
 * opening: skip a gym session on the laptop, open the phone, and the phone kept
 * its old copy. Its next local change then pushed that stale copy over the
 * laptop's, and the laptop adopted it back — skipped sessions reappearing, and
 * edits to existing tasks never reaching the phone at all.
 *
 * So the baseline is SAVED with the sync record and carried between sessions.
 * Where nothing was saved for an event (a record from before this was kept), an
 * event we have synced before falls back to `lastSyncAt` — anything Google
 * stamped after our last sync was changed elsewhere. Only an event we have never
 * synced is taken at face value; it is the create/adopt branches' business.
 *
 * @param saved  `{ [eventId]: updatedMs }` from the stored record, or null
 * @param remote the pulled tasks, `[{ task, googleEventIds, updated }]`
 * @param state  the stored sync record
 */
export function seedBaseline(saved, remote, state = emptyState()) {
  const known = saved || {};
  const entries = state.entries || {};
  const lastSyncAt = state.lastSyncAt || 0;
  const out = {};
  for (const r of remote || []) {
    const id = r && r.task && r.task.id;
    for (const eventId of eventIdsOf(r)) {
      if (known[eventId] != null) out[eventId] = known[eventId];
      else if (id != null && entries[id] && lastSyncAt) out[eventId] = Math.min(r.updated || 0, lastSyncAt);
      else out[eventId] = r.updated || 0;
    }
  }
  return out;
}

/**
 * What we know of each event once a pass has FINISHED: everything pulled has
 * now been acted on — adopted, overwritten, or left as it was — and what we
 * wrote ourselves carries the `updated` Google stamped on it. Rebuilt from the
 * pull each pass, so deleted events fall out instead of piling up in storage.
 */
export function baselineAfterPass(remote, wrote) {
  const out = {};
  for (const r of remote || []) for (const eventId of eventIdsOf(r)) out[eventId] = r.updated || 0;
  return Object.assign(out, wrote || {});
}

export function planSync(local, remote, state = emptyState(), { unreadable, changedOutside } = {}) {
  const entries = state.entries || {};
  const lastSyncAt = state.lastSyncAt || 0;
  // ⚠️ Tasks whose remote event EXISTS but could not be decoded. They must be
  // left completely alone: they are not absent, they are unreadable, and the
  // two look identical from `remote` alone.
  //
  // Without this, corruption becomes DATA LOSS — the event fails its checksum,
  // so it is dropped from `remote`, so the task looks deleted-on-the-other-
  // device, so this deletes your local copy. The guard that detects the damage
  // would be the thing that finishes it.
  const blocked = unreadable instanceof Set ? unreadable : new Set(unreadable || []);

  const localById = new Map(local.map((t) => [t.id, t]));
  const remoteById = new Map();
  for (const r of remote) {
    if (r && r.task && r.task.id != null) remoteById.set(r.task.id, r);
  }

  const plan = {
    create: [], update: [], deleteRemote: [], adopt: [], deleteLocal: [], conflicts: [], unchanged: [], blocked: [],
    // ⚠️ One row per task saying WHAT was decided and WHY. This is not
    // decoration: every sync bug in this file's history was diagnosed by
    // working out which of localChanged/remoteChanged/known was wrong, and
    // until now that reasoning existed only inside this function and had to be
    // reconstructed from the outside each time. It is plain data, so the logger
    // stays dumb and this stays testable.
    decisions: [],
  };
  const decide = (id, title, decision, why = {}) => {
    plan.decisions.push({ id, title, decision, ...why });
  };
  // ⚠️ This planner is used for TASKS, DAY NOTES and BLOCKED DAYS (GS-11). The
  // decisions are identical for all three — the ambiguity that needs a sync
  // record, the conflict rule, the unreadable guard — and the only thing that
  // differs is what the row is CALLED in the log. A day note has a `label`, a
  // blocked day has only a date. Falling back keeps one planner instead of
  // three, which is the point: every one of this file's hard-won guards would
  // otherwise need copying, and a copy is a place to forget one.
  const nameOf = (o) => (o && (o.title ?? o.label)) || (o && o.day) || (o && o.id) || '(unnamed)';

  for (const [id, task] of localById) {
    const r = remoteById.get(id);
    const known = entries[id];

    // Unreadable, not absent. Touch nothing until a human has looked.
    if (blocked.has(id)) {
      plan.blocked.push(id);
      decide(id, nameOf(task), 'blocked', { reason: 'its event exists but could not be read' });
      continue;
    }

    if (!r) {
      // ⚠️ THE AMBIGUOUS CASE. Seen before means it was deleted on the other
      // device; never seen means it is new here.
      if (known) {
        plan.deleteLocal.push(id);
        decide(id, nameOf(task), 'delete-local', { reason: 'synced before, now missing from the calendar' });
      } else {
        plan.create.push(task);
        decide(id, nameOf(task), 'create', { reason: 'never synced' });
      }
      continue;
    }

    const localChanged = !known || taskHash(task) !== known.hash;
    // ⚠️ PER EVENT when a baseline was supplied, and only then. `changedOutside`
    // knows the difference between the calendar moving and US moving it;
    // `lastSyncAt` cannot, because Google stamps our own writes too. The old
    // path is kept for callers that pass no baseline — every existing test —
    // rather than silently changing what they assert.
    const remoteChanged = changedOutside
      ? changedOutside.has(id)
      : (r.updated || 0) > lastSyncAt;

    if (!localChanged && !remoteChanged) {
      plan.unchanged.push(id);
      decide(id, nameOf(task), 'unchanged', { localChanged, remoteChanged });
      continue;
    }
    // ⚠️ eventIdS. One task can be several Google events — a repeating task with
    // different times on different days is one event per time — so an update
    // has to know about all of them, not just the first one seen.
    if (localChanged && !remoteChanged) {
      plan.update.push({ task, eventIds: eventIdsOf(r) });
      decide(id, nameOf(task), 'update', { localChanged, remoteChanged, eventIds: eventIdsOf(r) });
      continue;
    }
    if (!localChanged && remoteChanged) {
      plan.adopt.push(r.task);
      decide(id, nameOf(task), 'adopt', { localChanged, remoteChanged, remoteAt: r.updated, lastSyncAt });
      continue;
    }

    // Both moved. GS-7: the newer edit wins, and it is SAID rather than done
    // quietly — the loser is only recoverable if the user is told which task
    // and when.
    const localAt = (known && known.dirtyAt) || 0;
    const remoteAt = r.updated || 0;
    const winner = localAt >= remoteAt ? 'local' : 'remote';
    plan.conflicts.push({ id, title: nameOf(task), winner, localAt, remoteAt });
    decide(id, nameOf(task), `conflict -> ${winner}`, { localAt, remoteAt });
    if (winner === 'local') plan.update.push({ task, eventIds: eventIdsOf(r) });
    else plan.adopt.push(r.task);
  }

  for (const [id, r] of remoteById) {
    if (localById.has(id)) continue;
    // Mirror of the ambiguity above, the other way round.
    if (entries[id]) {
      plan.deleteRemote.push({ id, eventIds: eventIdsOf(r) });
      decide(id, nameOf(r.task), 'delete-remote', { reason: 'deleted here since the last sync' });
    } else {
      plan.adopt.push(r.task);
      decide(id, nameOf(r.task), 'adopt', { reason: 'in the calendar but never seen here' });
    }
  }

  return plan;
}

/**
 * TEMPORARY (2026-10-01) — "this device is right" for TASKS, from a button.
 *
 * Every local task goes up: overwriting its event where Google has one,
 * created where it has none. It DELETES NOTHING, on either side — a task that
 * exists only in Google may be one the phone added, and the ordinary sync is
 * the right judge of that. Unreadable events are left alone, as `planSync`
 * leaves them.
 *
 * Exists to repair the damage of the stale-baseline bug once (see
 * `seedBaseline`): the phone had pushed old copies over the laptop's skips.
 */
export function forcePushPlan(local, remote, { unreadable } = {}) {
  const blocked = unreadable instanceof Set ? unreadable : new Set(unreadable || []);
  const remoteById = new Map();
  for (const r of remote || []) if (r && r.task && r.task.id != null) remoteById.set(r.task.id, r);
  const plan = {
    create: [], update: [], deleteRemote: [], adopt: [], deleteLocal: [], conflicts: [], unchanged: [], blocked: [], decisions: [],
  };
  for (const task of local) {
    const name = task.title ?? task.id;
    if (blocked.has(task.id)) {
      plan.blocked.push(task.id);
      plan.decisions.push({ id: task.id, title: name, decision: 'blocked', reason: 'its event exists but could not be read' });
      continue;
    }
    const r = remoteById.get(task.id);
    if (r) {
      plan.update.push({ task, eventIds: eventIdsOf(r) });
      plan.decisions.push({ id: task.id, title: name, decision: 'update', reason: 'this device is right' });
    } else {
      plan.create.push(task);
      plan.decisions.push({ id: task.id, title: name, decision: 'create', reason: 'this device is right' });
    }
  }
  return plan;
}

/**
 * The state to store once a plan has actually been carried out.
 *
 * ⚠️ Takes what SUCCEEDED, not what was planned. A half-finished sync that
 * recorded the whole plan would believe it had pushed things it had not, and
 * the next run would see them as "unchanged" and never send them — silent,
 * permanent divergence. The executor passes only what the API confirmed.
 */
export function advanceState(state, applied, now) {
  const entries = { ...state.entries };
  for (const { task, eventId } of applied.synced || []) {
    // ⚠️ `eventId` here is DIAGNOSTIC ONLY — nothing reads it back, and it must
    // not be treated as authoritative. `planSync` always takes the id from the
    // freshly-pulled remote event (`r.googleEventId`), because that is the one
    // Google actually has; a stored copy could be stale after the event was
    // recreated or moved between calendars. Kept because it makes a broken
    // store readable by hand, and recorded here so nobody "fixes" a bug by
    // trusting it. Found by mutation: corrupting it changes no behaviour.
    entries[task.id] = { hash: taskHash(task), eventId: eventId || null, dirtyAt: 0 };
  }
  for (const id of applied.forgotten || []) delete entries[id];
  return { lastSyncAt: now, entries };
}

/**
 * Fold a plan's LOCAL half into the record: what was adopted from the calendar
 * is, by definition, in step with it — and what was removed here is gone.
 *
 * ⚠️ `advanceState` records only what was WRITTEN to Google, so an item taken
 * FROM Google had no entry until a later pass pushed it straight back up as an
 * "update" — an echo. Until that echo ran, the item read as never-synced: if
 * the other device deleted it in the meantime, "present here, absent there, no
 * entry" is the CREATE branch, and it was put back. For a todo, that is a
 * finished todo returning (found by the two-device test, 2026-10-04).
 *
 * `liveById` gives the item AS THIS DEVICE NOW HOLDS IT, and that is what is
 * hashed — not the JSON that arrived. They are the same thing in two spellings
 * when revival normalises a field, and hashing the arrival would read the
 * difference as a local edit on the next pass.
 *
 * `onlyNew` records an adoption ONLY where there was no entry at all — which
 * is the whole of the re-create window: an item already known is correctly read
 * as "deleted elsewhere" when its event goes missing. Tasks, day notes and
 * blocked days use it, so an EDIT adopted from the calendar still echoes back up
 * once, exactly as before. That echo is not waste for a task: it re-encodes an
 * event a person changed by hand in Google, so the payload and every part of a
 * multi-part task agree again with what was adopted. Todos, single events that
 * decode exactly, record every adoption and never echo.
 *
 * ⚠️ AND A LOCAL DELETE FORGETS THE ENTRY. Left behind, it said "synced before"
 * about an id that no longer existed here — so the same id appearing in the
 * calendar again (ids are a per-page-load counter, and two devices do mint the
 * same one) read as "deleted here since" and was removed from the calendar.
 */
export function recordLocalHalf(entries, plan, liveById, { onlyNew = false } = {}) {
  const out = { ...entries };
  for (const id of plan.deleteLocal || []) delete out[id];
  for (const adopted of plan.adopt || []) {
    if (onlyNew && out[adopted.id]) continue;
    const live = liveById(adopted.id);
    if (live) out[adopted.id] = { hash: taskHash(live), eventId: null, dirtyAt: 0 };
  }
  return out;
}

/**
 * Is this plan about to delete so much of your schedule that it is more likely
 * a bug than an intention?
 *
 * ⚠️ WRITTEN AFTER A RESTORE WAS SILENTLY UNDONE. Importing a footlocker while
 * signed in brought back task ids the sync remembered pushing; Google no longer
 * had those events, so every one read as "deleted on another device" and the
 * sync deleted the lot. The user watched their schedule empty itself.
 *
 * Deleting one or two tasks is ordinary — you removed them on your phone.
 * Deleting MOST OF THE SCHEDULE at once is not something a person does one task
 * at a time on another device, and it is exactly what several different bugs
 * all look like from here. So it stops and says so instead.
 *
 * Deliberately a floor AND a proportion: three of four tasks is alarming, three
 * of two hundred is a Tuesday.
 */
export const BULK_DELETE_FLOOR = 3;
export const BULK_DELETE_SHARE = 0.5;

export function isBulkDelete(plan, localCount) {
  const n = plan.deleteLocal.length;
  if (n < BULK_DELETE_FLOOR) return false;
  if (!localCount) return true;
  return n / localCount >= BULK_DELETE_SHARE;
}

/** A one-line summary for the toast. Says what happened, never just "synced". */
export function describePlan(plan) {
  const bits = [];
  if (plan.create.length) bits.push(`${plan.create.length} added`);
  if (plan.update.length) bits.push(`${plan.update.length} updated`);
  if (plan.adopt.length) bits.push(`${plan.adopt.length} pulled in`);
  if (plan.deleteRemote.length) bits.push(`${plan.deleteRemote.length} removed there`);
  if (plan.deleteLocal.length) bits.push(`${plan.deleteLocal.length} removed here`);
  return bits.length ? bits.join(' · ') : 'nothing to do';
}
