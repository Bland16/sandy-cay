// App.jsx — Sandy Cay shell + state (Phase 2, M1 + M2). The engine (src/core) is
// the single source of truth via useEngine(); every mutation calls an engine
// method then re-reads. Layout is a faithful port of design/layout-interactive.html:
// week grid + contextual right panel (closed by default), day view as a
// main-area mode, Cabana as its own full page.
import { useState, useEffect, useCallback, useRef, useMemo } from 'react';
import './ui/styles.css';
import {
  weekStart as weekStartOf, addDays, zeroSeconds, letThemGo, applyCarry, carryCandidates, carryTarget, dateKey, addException, formatHHMM,
  minutesBetween, sameDay, checkRollover, commitRollover,
  protectTime, clearProtected,
} from './core/index.js';
import { useEngine } from './ui/useEngine.js';
import { useViewport, readViewport } from './ui/useViewport.js';
import { loadZoom, saveZoom, zoomIn, zoomOut, DEFAULT_ZOOM } from './ui/zoom.js';
import { loadSession, saveSession, clearSession, SESSION } from './ui/session.js';
import { getAccessToken, readClientId, cachedAccessToken } from './ui/google.js';
import { useGoogleSync } from './ui/useGoogleSync.js';
import LandingScreen from './ui/components/LandingScreen.jsx';
import CalendarPicker from './ui/components/CalendarPicker.jsx';
import { useCardInteraction } from './ui/useCardInteraction.js';
import { MIN_DURATION_MIN } from './ui/interaction.js';
import { backfillCandidates, backfillGap, protectGap, protectSomeRecovery, worthOffering } from './ui/gapActions.js';
import { carriedText, fmtDur, DAY_NAMES, reoptimizedMessage, weekSign } from './ui/format.js';
import TopBar from './ui/components/TopBar.jsx';
import WeekGrid from './ui/components/WeekGrid.jsx';
import DayView from './ui/components/DayView.jsx';
import RightPanel from './ui/components/RightPanel.jsx';
import Cabana from './ui/components/Cabana.jsx';
import TaskCard from './ui/components/TaskCard.jsx';
import ConflictChooser from './ui/components/ConflictChooser.jsx';
import ClearDayPanel, { applyClearDay } from './ui/components/ClearDayPanel.jsx';
import GapToast from './ui/components/GapToast.jsx';
import OccurrenceMenu from './ui/components/OccurrenceMenu.jsx';
import OverpackNotice from './ui/components/OverpackNotice.jsx';
import WrapReport from './ui/components/WrapReport.jsx';
import DayPicker from './ui/components/DayPicker.jsx';
import WeekendDrawer from './ui/components/WeekendDrawer.jsx';
import { DAY_NOTES_MODE, dayNotesIndex } from './ui/components/DayNotes.jsx';
import Icon from './ui/Icon.jsx';

const WEEKDAYS = [0, 1, 2, 3, 4];

const GAP_OFFER_MS = 9000; // long enough to read three options and choose one

/** Which column of `ws` holds `now`, or Monday when the week isn't this one. */
function dayIndexIn(ws, now) {
  for (let i = 0; i < 7; i += 1) if (sameDay(addDays(ws, i), now)) return i;
  return 0;
}

/**
 * Where a task finished early should be cut (§3.9 / 3D), or null if there's
 * nothing to truncate. "Early" means genuinely mid-session: finishing something
 * that hasn't started frees nothing that was ever yours, and finishing after
 * the end is just finishing. The 15-minute floor is OD-1's, the same one the
 * resize borders enforce.
 */
function truncationFor(task, at) {
  const start = task.startTime.getTime();
  const end = task.endTime.getTime();
  const t = at.getTime();
  if (t <= start || t >= end) return null;
  const cut = new Date(Math.max(t, start + MIN_DURATION_MIN * 60000));
  return cut.getTime() < end ? zeroSeconds(cut) : null;
}

export default function App() {
  const { sched, version, mutate, replace, reset, flush, persistence, saveState } = useEngine();
  const now = useRef(new Date()).current;
  const [weekStart, setWeekStart] = useState(() => weekStartOf(now));
  const viewport = useViewport(); // 'phone' | 'tablet' | 'desktop' — SPEC §11
  const isPhone = viewport === 'phone';

  // Grid zoom (design/GRID-ZOOM.md). A 2-minute routine touchpoint is 1.1px at
  // rest, so it renders at the floor and looks nearly as tall as an hour; more
  // pixels per hour is the honest fix. Read from localStorage on first render
  // rather than in an effect, for the same reason the viewport is: settling on
  // the stored zoom a frame later is a visible flash of the wrong grid.
  // Guest or signed in (design/GOOGLE-AS-STORAGE.md GS-3). `null` until chosen,
  // which is what puts the entry screen up. Read on first render rather than in
  // an effect: settling a frame later would flash the wrong screen.
  const [session, setSession] = useState(loadSession);
  const [signingIn, setSigningIn] = useState(false);
  const [signInError, setSignInError] = useState(null);

  // ════════════════════════════════════════════════════════════════════════
  // A SIGNED-IN SESSION IS NOT THE SAME THING AS A TOKEN IN HAND.
  // ════════════════════════════════════════════════════════════════════════
  //
  // `session` says which door you came through, and it persists. The TOKEN
  // does not: it lives in memory in google.js and is gone on every reload, by
  // design. Treating the first as evidence of the second is what put the app's
  // week grid on screen — full of localStorage — while Google had refused us.
  //
  // Google Identity Services has no silent token path, so this can only ever
  // be answered by a click.
  //
  // ⚠️ AND IT IS READ, NEVER COPIED. The first version of this kept a boolean
  // `authed` in state, set in the one place I was looking at — and FOUR doors
  // mint a token: this screen, the calendar picker's "Show me my calendars",
  // `chooseCalendar`, and the Cabana's CalendarCard. Finish the picker and the
  // copy still said "no token" while google.js held a perfectly good one, so
  // the gate below bounced the user off a screen they had just completed.
  //
  // The token lives in ONE place. This reads it. The nonce below exists only to
  // make React look again — its value means nothing.
  const [, bumpAuth] = useState(0);
  const connected = !!cachedAccessToken();

  // The user's escape hatch, and deliberately NOT persisted: "show me the local
  // copy just this once". The session marker stays `google`, so the Cabana keeps
  // its Google panel and the next load asks again — picking this must never
  // quietly convert a synced user into a guest. Local edits are not at risk:
  // GS-8 asks which library is right the next time the two disagree.
  const [localOnly, setLocalOnly] = useState(false);

  // Handed to the sync. It has just discovered Google does not know us, and it
  // has already cleared the token — this only has to make React look again, so
  // the grid stops pretending otherwise.
  const onAuthLost = useCallback(() => bumpAuth((n) => n + 1), []);

  const chooseSession = useCallback(async (choice) => {
    if (choice === SESSION.GUEST) {
      // ⚠️ TWO DIFFERENT QUESTIONS REACH THIS DOOR. On the entry screen it
      // means "I want to be a guest". On the reconnect gate — where the session
      // is ALREADY google and only the token is missing — it means "let me at
      // the local copy for now", which must not rewrite the session marker.
      if (session === SESSION.GOOGLE) {
        setLocalOnly(true);
        return;
      }
      saveSession(SESSION.GUEST);
      setSession(SESSION.GUEST);
      return;
    }
    // Google. The consent popup has to be opened by THIS click — a token
    // request that happens later, off the back of an effect, is a popup the
    // browser blocks.
    setSigningIn(true);
    setSignInError(null);
    try {
      await getAccessToken(readClientId());
      saveSession(SESSION.GOOGLE);
      setSession(SESSION.GOOGLE);
      // ⚠️ `setSession` cannot be relied on to re-render here: on the reconnect
      // gate the session is ALREADY google, so setting it to the same value
      // bails out. The nonce is what makes React re-read the token.
      bumpAuth((n) => n + 1);
      setLocalOnly(false);
    } catch (err) {
      // ⚠️ SAY IT. A door that silently does nothing is the disabled-button
      // bug this project has already had once.
      setSignInError(err?.message || 'Google would not let us in. Try again, or come aboard as a guest.');
    } finally {
      setSigningIn(false);
    }
  }, [session]);

  const [zoom, setZoom] = useState(loadZoom);
  // The transient value a pinch is currently at. `zoom` stays a RUNG at all
  // times — this is the only thing that is allowed to be 2.37×, it lives only
  // while two fingers are down, and it is deliberately never persisted (D-6:
  // the gesture tracks live, then settles on a rung).
  const [pinch, setPinch] = useState(null);
  const gridZoom = pinch ?? zoom;
  useEffect(() => { saveZoom(zoom); }, [zoom]);

  const onZoomPreview = useCallback((z) => setPinch(z), []);
  const onZoomCommit = useCallback((rung) => { setPinch(null); setZoom(rung); }, []);

  // `+` / `-` / `0`. The phone gets pinch instead (GRID-ZOOM §5.2) — it has no
  // keyboard to press.
  useEffect(() => {
    const onKey = (e) => {
      // ⚠️ Ctrl/Cmd +/- is the BROWSER's page zoom. Taking it would break a
      // control the user already has and expects to work everywhere.
      if (e.ctrlKey || e.metaKey || e.altKey) return;
      // ⚠️ Typing `-` in a task title, or `0` in a duration, must not zoom the
      // grid. This guard is the whole reason the handler is not two lines.
      const t = e.target;
      if (t && (t.isContentEditable
        || t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT')) return;
      if (e.key === '+' || e.key === '=') setZoom(zoomIn);
      else if (e.key === '-' || e.key === '_') setZoom(zoomOut);
      else if (e.key === '0') setZoom(DEFAULT_ZOOM);
      else return;
      e.preventDefault();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, []);
  // On a phone the single day is the layout, so we open on one rather than on a
  // seven-column grid nobody can read (§11). readViewport() rather than the hook
  // because this is the FIRST render: the hook's effect hasn't run yet, and
  // opening on the week and then jumping to a day is a flash of the wrong app.
  const [view, setView] = useState(() => (readViewport() === 'phone' ? dayIndexIn(weekStartOf(now), now) : 'week'));
  const [weekend, setWeekend] = useState(false); // tablet: the Sat/Sun drawer
  const [reportWeek, setReportWeek] = useState(null); // which week the report is OF
  const [rollover, setRollover] = useState(null); // { closedWeek } — the R-7 offer
  const [selection, setSelection] = useState(null); // null | 'wtd'|'find'|'add-task'|'add-project' | {taskId}
  const [toast, setToast] = useState(null);
  const [dayMenu, setDayMenu] = useState(null); // { dayIndex, anchor } — the day-header ⋯
  const [clearDay, setClearDay] = useState(null); // { dayIndex, anchor } — OD-7 panel
  const [gapOffer, setGapOffer] = useState(null); // { gap, label } — 3C / 3D
  const [truncations, setTruncations] = useState({}); // taskId → original end (session-only)
  const [overpack, setOverpack] = useState(null); // { weekKey, packedDays } — §7.3
  const toastTimer = useRef(null);
  const gapTimer = useRef(null);

  /**
   * @param {string} msg
   * @param {?{label: string, onClick: Function}} action — an optional single
   *   affordance ("Go there"). It buys a longer dwell, because a toast you are
   *   meant to click can't expire at reading speed.
   */
  const showToast = useCallback((msg, action = null) => {
    setToast({ msg, action });
    clearTimeout(toastTimer.current);
    toastTimer.current = setTimeout(() => setToast(null), action ? 7000 : 2600);
  }, []);
  useEffect(() => () => { clearTimeout(toastTimer.current); clearTimeout(gapTimer.current); }, []);

  // ⚠️ `enabled` is the whole guarantee behind "nothing leaves this device".
  // A guest session must never reach the sync, and this is the gate that keeps
  // that promise honest — the hook itself does nothing when it is false.
  const sync = useGoogleSync({
    // ⚠️ THREE CONDITIONS, AND THE TOKEN IS THE ONE THAT WAS MISSING. "Enabled"
    // has to mean "can actually sync", not "chose Google once" — a session
    // marker survives a reload and the token does not, and treating the first
    // as the second is what let the sync fire into a browser that would never
    // give it a popup. `localOnly` rides along for the guest reason: a session
    // the user has asked to keep on this device must not reach the network.
    enabled: session === SESSION.GOOGLE && !localOnly && connected,
    sched,
    mutate,
    version,
    showToast,
    onAuthLost,
    // The sync record must never be saved ahead of the schedule it describes.
    flush,
  });

  const closePanel = useCallback(() => setSelection(null), []);

  // Carry forward (design/CARRY-FORWARD-2026-12.md). `carry` is the list as it was
  // when it opened; `selection === 'carry'` says whether it is showing. Closing it
  // on purpose sends the focus back to what opened it.
  const [carry, setCarry] = useState(null); // { from, to, by: 'wrap'|'banner', rows }
  const signRef = useRef(null);
  const weekMenuRef = useRef(null);
  const carryButtonRef = useRef(null);
  const focusAfterCarry = useRef(null);
  const closeCarry = useCallback(() => {
    focusAfterCarry.current = carry && carry.by;
    setSelection(null);
  }, [carry]);
  useEffect(() => {
    const by = focusAfterCarry.current;
    if (!by) return;
    focusAfterCarry.current = null;
    const target = by === 'wrap' ? weekMenuRef.current : carryButtonRef.current;
    (target || signRef.current)?.focus();
  }, [selection]);
  const weekShown = weekStart.getTime();
  useEffect(() => { setSelection((s) => (s === 'carry' ? null : s)); }, [weekShown]);

  // A day's notes are a panel mode like any other, so opening one REPLACES
  // whatever the panel held (RightPanel: "one mode at a time"). Clicking the
  // same bar again closes it — the bar is a toggle, not a one-way door, which
  // is how the ⋯ day menu already behaves.
  const openNotes = useCallback((i) => {
    setSelection((s) => (s === `${DAY_NOTES_MODE}${i}` ? null : `${DAY_NOTES_MODE}${i}`));
  }, []);

  /**
   * Clicking a day header. On desktop and tablet this opens the day in the
   * contextual RIGHT PANEL — the week stays visible behind it, which is Layout
   * B+C's own principle ("a panel that opens on what you pick") applied to a
   * day. The full-page day view replaced the whole main area to say the same
   * thing, and the user's verdict on it was that it wasn't good.
   *
   * ⚠️ The phone is NOT the same case and must keep the day view: §11 makes the
   * single day the PRIMARY mobile layout, not a mode you open — there are no
   * seven columns to stay visible behind a panel, and the panel is a full-width
   * sheet there anyway. The day view stays reachable everywhere from the day ⋯
   * menu, so nothing is lost.
   */
  const openDay = useCallback((i) => {
    if (isPhone) { setView(i); setSelection(null); return; }
    openNotes(i);
  }, [isPhone, openNotes]);

  // Narrowing to a phone while the week grid is open drops you into a day —
  // seven columns don't survive the width, and §11 says the day is the answer.
  // Widening does NOT force the reverse: you asked for that day.
  const wasPhone = useRef(isPhone);
  useEffect(() => {
    if (isPhone && !wasPhone.current && view === 'week') setView(dayIndexIn(weekStart, now));
    wasPhone.current = isPhone;
  }, [isPhone, view, weekStart, now]);

  // Drag / resize / conflict-chooser / occurrence-menu physics (M2.1 + M2.2).
  const interaction = useCardInteraction({ sched, mutate, showToast, weekStart });

  // ---- 3C / 3D — the freed-gap offer ------------------------------------
  /** Leave open is the default AND the auto-dismiss, so ignoring this is a real
   *  answer rather than a decision deferred (P-1). */
  const dismissGap = useCallback(() => {
    clearTimeout(gapTimer.current);
    setGapOffer(null);
  }, []);

  const offerGap = useCallback((gap, label) => {
    if (!worthOffering(sched, gap)) return; // §3.8: under 45 min, say nothing
    setGapOffer({ gap, label });
    clearTimeout(gapTimer.current);
    gapTimer.current = setTimeout(() => setGapOffer(null), GAP_OFFER_MS);
  }, [sched]);

  const doBackfill = useCallback(() => {
    const r = mutate((s) => backfillGap(s, gapOffer.gap));
    dismissGap();
    showToast(r ? `Backfilled · ${r.task.title} moved in` : 'Nothing fits that gap on its own');
  }, [gapOffer, mutate, dismissGap, showToast]);

  const doProtect = useCallback(() => {
    mutate((s) => protectGap(s, gapOffer.gap));
    dismissGap();
    showToast('Protected as recovery time');
  }, [gapOffer, mutate, dismissGap, showToast]);

  // ---- 3D — completion ---------------------------------------------------
  const toggleComplete = useCallback((task) => {
    const wasDone = task.completion === 'done';
    const cut = wasDone ? null : truncationFor(task, new Date());
    const originalEnd = new Date(task.endTime.getTime());
    // Un-completing restores the span the early finish truncated — a mis-click
    // must not permanently shorten a task.
    const restore = wasDone ? truncations[task.id] : null;

    mutate((s) => {
      if (task.isOccurrence) {
        const parent = s.tasks.find((t) => t.id === task.parentId);
        if (!parent) return;
        const key = task.occurrenceDate;
        // Through the engine's door (see TaskPanel) so a session's lived data
        // has one writer rather than two.
        s.rateOccurrence(task, { completion: wasDone ? null : 'done' });
        // §4.4: a session that ended early is one session, not a new routine —
        // so the truncation is an exception, never a change to the pattern.
        //
        // addException REPLACES the whole exception for a date, so an existing
        // relocation has to be carried across explicitly: a session already
        // moved to another day must not snap back to its pattern day just
        // because it finished early.
        const newEnd = cut || restore;
        if (newEnd) {
          const prevEx = (parent.recurrence.exceptions || []).find((e) => e.date === key);
          addException(parent, key, 'move', {
            start: formatHHMM(task.startTime),
            end: formatHHMM(newEnd),
            ...(prevEx && prevEx.toDate ? { toDate: prevEx.toDate } : {}),
          });
        }
      } else {
        s.updateTask(task.id, {
          completion: wasDone ? null : 'done',
          ...(cut ? { endTime: cut } : {}),
          ...(restore ? { endTime: restore } : {}),
        });
      }
    });

    if (wasDone) {
      if (restore) setTruncations((m) => { const next = { ...m }; delete next[task.id]; return next; });
      return;
    }
    if (cut) {
      setTruncations((m) => ({ ...m, [task.id]: originalEnd }));
      offerGap({ start: cut, end: originalEnd }, `${task.title} finished early`);
      if (!worthOffering(sched, { start: cut, end: originalEnd })) showToast('Done — how did it fit?');
    } else {
      showToast('Done — how did it fit?');
    }
    if (!task.isOccurrence) setSelection({ taskId: task.id });
  }, [mutate, showToast, offerGap, truncations, sched]);

  /** A task (or a session) whose time just came free — §3.8's other entry. */
  const onGapFreed = useCallback((gap, label) => offerGap(gap, label), [offerGap]);

  // ---- OD-7 — Clear Day --------------------------------------------------
  const commitClearDay = useCallback((plan) => {
    const date = addDays(weekStart, clearDay.dayIndex);
    const r = mutate((s) => applyClearDay(s, date, plan));
    setClearDay(null);
    const bits = [`${r.relocated.length} relocated`];
    if (r.resolved.moved) bits.push(`${r.resolved.moved} rescheduled`);
    if (r.resolved.skipped) bits.push(`${r.resolved.skipped} skipped`);
    if (plan.scope === 'flexibles' && r.needsReview.length) bits.push(`${r.needsReview.filter((t) => !t.travelTo).length} left in place`);
    if (plan.blockDay) bits.push('day blocked');
    showToast(`${DAY_NAMES[clearDay.dayIndex]} cleared · ${bits.join(', ')}`);
  }, [clearDay, weekStart, mutate, showToast]);

  // ---- R-7 — the week-closes moment --------------------------------------
  /**
   * Checked on mount and whenever the tab comes back to the foreground, because
   * this app is one you leave open: a tab that sat through Sunday midnight has
   * rolled over even though it never reloaded. No timer — the engine must never
   * read a clock it wasn't handed (sharp edge #8), and a midnight setTimeout is
   * exactly that with extra steps.
   *
   * Rollover retrains and OFFERS. It does not carry anything over: §3.6's
   * banner already asks that question with a real "Let them go" beside it, and
   * relocating a real person's week while they were away is the surprise P-1
   * exists to prevent.
   */
  useEffect(() => {
    const check = () => {
      const at = new Date();
      const r = checkRollover(sched, at);
      if (r.firstRun) {
        // Nothing closed — just remember where we came in. A wrap report on a
        // week the user has never used is an empty page with a title.
        mutate((s) => s.markWeekSeen(at));
        return;
      }
      if (!r.rolled) return;
      // Retrain BEFORE the report exists to be read (R-7's stated order), so
      // its insights are this week's rather than last week's.
      const done = mutate((s) => commitRollover(s, at));
      setRollover({ closedWeek: done.closedWeek });
    };
    check();
    const onVisible = () => { if (!document.hidden) check(); };
    window.addEventListener('focus', check);
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.removeEventListener('focus', check);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [sched, mutate]);

  // ---- §7.3 — overpack ---------------------------------------------------
  const weekKey = dateKey(weekStart);
  const showOverpack = overpack && overpack.weekKey === weekKey;
  const doRecovery = useCallback(() => {
    const blocker = mutate((s) => protectSomeRecovery(s, weekStart, now));
    setOverpack(null);
    showToast(
      blocker
        ? `Recovery time blocked · ${DAY_NAMES[(blocker.startTime.getDay() + 6) % 7]} ${formatHHMM(blocker.startTime)}`
        : 'No opening this week to protect — the week is genuinely full',
    );
  }, [mutate, weekStart, now, showToast]);

  // Esc: a live drag, an open chooser or an open occurrence menu owns Escape
  // first (they cancel their own operation); then the transient overlays,
  // newest-first; then the panel; then the view.
  useEffect(() => {
    const onKey = (e) => {
      if (e.key !== 'Escape') return;
      if (interaction.busy) return;
      if (clearDay) setClearDay(null);
      else if (dayMenu) setDayMenu(null);
      else if (gapOffer) dismissGap();
      else if (selection === 'carry') closeCarry();
      else if (selection) setSelection(null);
      else if (view !== 'week') setView('week');
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [selection, view, interaction.busy, clearDay, dayMenu, gapOffer, dismissGap, closeCarry]);

  const onSelect = useCallback((mode) => {
    if (mode === 'cabana') { setView('cabana'); setSelection(null); return; }
    setSelection((prev) => (prev === mode ? null : mode));
  }, []);

  // A drag ends with a click event on the card; that must not also open the panel.
  const openTask = useCallback((task) => {
    if (interaction.shouldSuppressClick()) return;
    setSelection({ taskId: task.id });
  }, [interaction]);

  // Week-level ops.
  const reoptimize = () => {
    const r = mutate((s) => s.autoSchedule({ weekStart }));
    showToast(reoptimizedMessage(r));
    // §7.3: the notice fires on full autoSchedule runs ONLY, never on a drag,
    // and a fresh run replaces (or clears) whatever the last one said.
    setOverpack(
      r.overpack && r.overpack.overpacked
        ? { weekKey: dateKey(weekStart), packedDays: r.overpack.packedDays }
        : null,
    );
  };
  const runCarry = ({ from, to }, choices, at, leaveAllFixed) => {
    const r = mutate((s) => applyCarry(s, from, to, choices, { now: at, leaveAllFixed }));
    const landed = carryTarget(to, at);
    showToast(carriedText(r, landed.getTime() === to.getTime() ? null : weekSign(landed).range));
  };
  const openCarry = (by) => {
    if (selection === 'carry') { setCarry({ ...carry, by }); return; }
    const at = new Date(); // the page can have been open for days
    const { flexible, fixed } = carryCandidates(sched, weekStart, at);
    const plan = {
      from: weekStart,
      to: carryTarget(by === 'wrap' ? addDays(weekStart, 7) : at, at),
      by,
      rows: [...flexible, ...fixed].map(({ id, title, type, startTime, endTime }) => ({ id, title, type, startTime, endTime })),
    };
    if (!plan.rows.length) { runCarry(plan, {}, at); return; }
    setCarry(plan);
    setSelection('carry');
  };
  const confirmCarry = (choices, leaveAllFixed) => {
    runCarry(carry, choices, new Date(), leaveAllFixed);
    closeCarry();
  };
  const openReport = useCallback((ws) => {
    setReportWeek(ws);
    setView('report');
    setSelection(null);
    setDayMenu(null);
    setRollover(null);
  }, []);
  const wrapReport = () => openReport(weekStart);
  const blockDays = (from, to, label) => { const r = mutate((s) => s.blockRange(from, to, label)); showToast(`Blocked ${r.length || ''} day(s)`.trim()); };

  const letGo = () => { const r = mutate((s) => letThemGo(s, weekStart)); showToast(`Released ${r.length} — guilt-free`); };

  const gotoWeek = (deltaWeeks) => {
    setWeekStart((w) => addDays(w, deltaWeeks * 7));
    setView('week');
    setDayMenu(null);
    setClearDay(null);
  };

  // Reads (version keeps this fresh after every mutation).
  void version;
  const weekTasks = sched.getTasksForWeek(weekStart);
  const resolvedTask = selection && typeof selection === 'object'
    ? weekTasks.find((t) => t.id === selection.taskId) || null
    : null;
  const panelSelection = selection && typeof selection === 'object' ? (resolvedTask ? selection : null) : selection;
  // Which day's bar reads as selected. Derived from the panel mode rather than
  // held as its own state, so the bar and the panel cannot disagree.
  const notesDay = dayNotesIndex(panelSelection);

  const isPastWeek = weekStart.getTime() < weekStartOf(now).getTime();
  const hasCarryable = isPastWeek && Object.values(carryCandidates(sched, weekStart, now)).some((list) => list.length);

  // What Backfill would actually do, named before it's clicked (P-1: an action
  // that can't be previewed is an action you can't consent to).
  // `version` is a real dependency, not a cache-buster: sched is a mutable
  // instance held in a ref, so the bump is the only signal that its contents
  // changed and the candidate list needs recomputing.
  const backfillPick = useMemo(
    () => (gapOffer ? backfillCandidates(sched, gapOffer.gap)[0] : null),
    [gapOffer, sched, version],
  );

  const notice = showOverpack ? (
    <OverpackNotice
      packedDays={overpack.packedDays}
      onProtect={doRecovery}
      onDismiss={() => setOverpack(null)}
    />
  ) : null;

  // ⚠️ THE GATE. Rendered BEFORE the app, and after every hook above, because
  // hooks cannot be called conditionally — an early return placed higher would
  // change the hook count between renders and React would tear the tree down.
  //
  // `session === null` means nobody has chosen yet, which is the only state
  // that shows this. Choosing "guest" keeps every task already in this browser:
  // the entry screen is a question about where the schedule LIVES, never a wall
  // between a user and data they already have.
  if (session === null) {
    return (
      <LandingScreen
        busy={signingIn}
        error={signInError}
        onChoose={chooseSession}
      />
    );
  }

  // Step two of signing in: WHERE the account lives. Nothing can sync until
  // this is answered, and a signed-in app that silently saves nothing until you
  // find a panel in the Cabana is worse than one that asks.
  //
  // Being a gate rather than a one-off wizard is what makes "Use a different
  // calendar" work: the Cabana clears the stored id and you land back here, so
  // there is only ONE picker in the codebase.
  if (session === SESSION.GOOGLE && !sync.calendarId) {
    return (
      <CalendarPicker
        onPick={sync.chooseCalendar}
        /* Never a dead end — the guest door is still a real way to use this. */
        onBack={() => {
          clearSession();
          setSession(null);
          setSignInError(null);
        }}
      />
    );
  }

  // ════════════════════════════════════════════════════════════════════════
  // THE RECONNECT GATE — signed in, calendar chosen, but no token in hand.
  // ════════════════════════════════════════════════════════════════════════
  //
  // This is the state a reload always lands in, and the state an afternoon
  // reaches when the hour runs out. Falling through it put the localStorage
  // copy on screen dressed as the user's calendar, with the only word about it
  // a toast and a line in the Cabana.
  //
  // It reuses the entry screen rather than adding a fourth: the chest IS the
  // reconnect — it asks for a token from a click, which is the one context a
  // popup survives — and the bottle is already the "keep it on this device"
  // door. `chooseSession` reads the session to tell the two meanings apart.
  //
  // `localOnly` is the way past, so this is a gate and never a wall.
  if (session === SESSION.GOOGLE && !connected && !localOnly) {
    return (
      <LandingScreen
        busy={signingIn}
        error={signInError}
        notice="Sandy Cay needs to reconnect to Google — open the chest to sign back in, or sail on to work from this device for now."
        onChoose={chooseSession}
      />
    );
  }

  return (
    <div className="stage">
      <header className="masthead">
        <h1>Sandy&nbsp;Cay</h1>
        <p>A schedule that never guilts — week grid, a panel that opens on what you pick, day views, and the Cabana.</p>
      </header>

      <div className="frame">
        <div className="filmstrip" aria-hidden="true" />

        {view !== 'cabana' && view !== 'report' && (
          <TopBar
            sched={sched}
            weekStart={weekStart}
            now={now}
            selection={panelSelection}
            onSelect={onSelect}
            onPrev={() => gotoWeek(-1)}
            onNext={() => gotoWeek(1)}
            onToday={() => { setWeekStart(weekStartOf(now)); setView('week'); }}
            onJump={(d) => { setWeekStart(weekStartOf(d)); setView('week'); }}
            onReoptimize={reoptimize}
            onWrapUp={() => openCarry('wrap')}
            signRef={signRef}
            menuRef={weekMenuRef}
            onWrapReport={wrapReport}
            onBlock={blockDays}
            onProtect={(span) => { mutate((s) => protectTime(s, span.start, span.end)); showToast('Protected · Re-optimize will leave it alone'); }}
            onUnprotect={(span) => { mutate((s) => clearProtected(s, span.start)); showToast('No longer protected'); }}
          />
        )}

        {/* R-7's offer. An offer, not an interruption: the week is right there
            behind it, and "Not now" is a real answer that doesn't come back. */}
        {rollover && view !== 'cabana' && view !== 'report' && (
          <div className="banner">
            <span className="grow">
              Last week wrapped up. Want to read how it went?
            </span>
            <button className="cta" onClick={() => openReport(rollover.closedWeek)}>Read the wrap report</button>
            <button onClick={() => setRollover(null)}>Not now</button>
          </div>
        )}

        {isPastWeek && hasCarryable && view !== 'cabana' && view !== 'report' && (
          <div className="banner">
            <span className="grow">This week has passed. Carry unfinished tasks forward, or let them go?</span>
            <button ref={carryButtonRef} className="cta" onClick={() => openCarry('banner')}>Carry forward</button>
            <button onClick={letGo}>Let them go</button>
          </div>
        )}

        {view === 'report' ? (
          <WrapReport
            sched={sched}
            weekStart={reportWeek || weekStart}
            version={version}
            mutate={mutate}
            showToast={showToast}
            onBack={() => setView('week')}
            onOpenTask={(taskId) => {
              // "Change the pattern" lives in the task's own editor, not in a
              // report — so the report hands off rather than growing a second
              // recurrence UI that could disagree with the first.
              setWeekStart(weekStartOf(reportWeek || weekStart));
              setView('week');
              setSelection({ taskId });
            }}
          />
        ) : view === 'cabana' ? (
          <Cabana
            sched={sched}
            mutate={mutate}
            weekStart={weekStart}
            onBack={() => setView('week')}
            /* ⚠️ A RESTORE MUST FORGET WHAT WAS SYNCED, and not doing so undid
               the restore completely. The sync record says "these ids were
               pushed to Google"; a restore brings those ids back while Google
               may no longer have the events, and the planner reads that as
               "deleted on another device" and deletes every restored task.
               Clearing the record makes them new, so they are pushed up. */
            onReplace={(blob) => {
              replace(blob);
              sync.resetState();
            }}
            onReset={reset}
            showToast={showToast}
            session={session}
            sync={sync}
            /* Forgets the choice and drops back to the entry screen. It does
               NOT touch the schedule — changing where your week lives must
               never be a way to lose it. */
            onChangeSession={() => {
              clearSession();
              // ⚠️ The CALENDAR goes too. Changing how you sign in without this
              // cleared the session but kept the stored calendar, so signing
              // back in with Google skipped the picker and silently reused the
              // old one — you could never re-choose it without clearing browser
              // storage. Forgetting it means the picker asks again, which is
              // the whole point of coming back through this door.
              //
              // The SCHEDULE is untouched: changing where your week lives must
              // never be a way to lose it.
              sync.forget();
              setSession(null);
              setSignInError(null);
              setView('week');
            }}
          />
        ) : (
          <div className={`body${isPhone ? ' phone' : ''}`}>
            <div className="main">
              {/* The phone's primary navigation, above whichever view — it is
                  how you change day, and (via its last control) how you reach
                  the week overview at all. */}
              {isPhone && (
                <DayPicker
                  sched={sched}
                  weekStart={weekStart}
                  active={typeof view === 'number' ? view : null}
                  today={now}
                  onPick={(i) => { setView(i); setSelection(null); }}
                  onWeek={() => { setView('week'); setSelection(null); }}
                />
              )}
              {typeof view === 'number' ? (
                <DayView
                  sched={sched}
                  weekStart={weekStart}
                  dayIndex={view}
                  /* No ✕ on a phone: the day isn't a mode there, it's the
                     layout, and there's no week behind it to return to. */
                  onBack={isPhone ? undefined : () => setView('week')}
                  onOpenTask={openTask}
                  onToggleComplete={toggleComplete}
                  interaction={interaction}
                  truncations={truncations}
                  zoom={gridZoom}
                  onZoomPreview={onZoomPreview}
                  onZoomCommit={onZoomCommit}
                />
              ) : (
                <div className="weekwrap">
                  <WeekGrid
                    sched={sched}
                    weekStart={weekStart}
                    today={now}
                    onOpenTask={openTask}
                    onToggleComplete={toggleComplete}
                    onOpenDay={openDay}
                    onDayMenu={(dayIndex, anchor) => {
                      setClearDay(null);
                      setDayMenu((m) => (m && m.dayIndex === dayIndex ? null : { dayIndex, anchor }));
                    }}
                    onOpenNotes={openNotes}
                    notesDay={notesDay}
                    interaction={interaction}
                    truncations={truncations}
                    notice={notice}
                    /* Tablet: Mon–Fri here, the weekend in the drawer (§11). */
                    days={viewport === 'tablet' ? WEEKDAYS : undefined}
                    zoom={gridZoom}
                    onZoomPreview={onZoomPreview}
                    onZoomCommit={onZoomCommit}
                  />
                  {viewport === 'tablet' && (
                    <WeekendDrawer
                      open={weekend}
                      onToggle={() => setWeekend((w) => !w)}
                      sched={sched}
                      weekStart={weekStart}
                      today={now}
                      onOpenTask={openTask}
                      onToggleComplete={toggleComplete}
                      onOpenDay={openDay}
                      onOpenNotes={openNotes}
                      notesDay={notesDay}
                      interaction={interaction}
                      truncations={truncations}
                      /* Spread into the drawer's real <WeekGrid>, so the weekend
                         columns zoom with the weekdays. They must: a drag can
                         cross from Friday into the drawer, and two columns at
                         different scales would mis-place that drop. */
                      zoom={gridZoom}
                      onZoomPreview={onZoomPreview}
                      onZoomCommit={onZoomCommit}
                    />
                  )}
                </div>
              )}
            </div>
            {panelSelection && (
              <RightPanel
                selection={typeof panelSelection === 'string' ? panelSelection : null}
                resolvedTask={resolvedTask}
                sched={sched}
                mutate={mutate}
                weekStart={weekStart}
                now={now}
                onClose={selection === 'carry' ? closeCarry : closePanel}
                carry={carry}
                onCarry={confirmCarry}
                onOpenTask={openTask}
                showToast={showToast}
                onGapFreed={onGapFreed}
                onJump={(d) => { setWeekStart(weekStartOf(d)); setView('week'); }}
                onClearDay={(dayIndex, anchor) => {
                  setDayMenu(null);
                  setClearDay({ dayIndex, anchor });
                }}
              />
            )}
          </div>
        )}

        <div className="footer">
          <span className="statusdot">
            <span className={`dot ${persistence}`} />
            {persistence === 'persistent' ? 'Saved to this device' : 'Session only'}
            {saveState === 'dirty' ? ' · saving…' : ''}
            {/* A write failed after startup (quota, private mode). Say so, and
                point at the durable copy rather than quietly losing the week. */}
            {saveState === 'unsaved' ? ' · couldn’t save — export from the Cabana to keep it' : ''}
          </span>
          <span className="grow" />
          <span>{weekTasks.filter((t) => !t.travelTo).length} items this week</span>
        </div>
      </div>

      {/* Day-header ⋯ (3A / OD-7). Fixed to the viewport: the grid scrolls, and
          a menu clipped by its own scroll container is a menu you can't use. */}
      {dayMenu && (
        <div
          className="dropdown daymenu"
          role="menu"
          style={{ left: Math.min(dayMenu.anchor.left, window.innerWidth - 188), top: dayMenu.anchor.bottom + 4 }}
        >
          <button
            className="menu-item"
            role="menuitem"
            onClick={() => { setClearDay({ dayIndex: dayMenu.dayIndex, anchor: dayMenu.anchor }); setDayMenu(null); }}
          >
            <Icon name="umbrella" size={15} /> Clear this day…
          </button>
          <button
            className="menu-item"
            role="menuitem"
            onClick={() => { setView(dayMenu.dayIndex); setSelection(null); setDayMenu(null); }}
          >
            <Icon name="cal" size={15} /> Open day view
          </button>
          {/* Blocking on its own, without Clear Day's evacuation — "keep the
              scheduler off Christmas" and "move everything already on it" are
              different intentions, and only one of them is destructive. */}
          <button
            className="menu-item"
            role="menuitem"
            onClick={() => {
              const d = addDays(weekStart, dayMenu.dayIndex);
              const nowBlocked = mutate((s) => (s.isDayBlocked(d) ? !s.unblockDay(d) : s.blockDay(d)));
              showToast(nowBlocked
                ? 'Blocked — the scheduler stays off this day. You can still put things here yourself.'
                : 'Unblocked — this day is back in play.');
              setDayMenu(null);
            }}
          >
            <Icon name="lock" size={15} />
            {sched.isDayBlocked(addDays(weekStart, dayMenu.dayIndex)) ? 'Unblock this day' : 'Block this day'}
          </button>
        </div>
      )}

      {clearDay && (
        <ClearDayPanel
          sched={sched}
          date={addDays(weekStart, clearDay.dayIndex)}
          dayIndex={clearDay.dayIndex}
          anchor={clearDay.anchor}
          onCommit={commitClearDay}
          onCancel={() => setClearDay(null)}
        />
      )}

      {/* Drag ghost — fixed to the viewport, above the grid, solid card face. */}
      {interaction.ghost && (
        <TaskCard
          ghost
          task={interaction.ghost.task}
          tint={sched.tintForTask(interaction.ghost.task)}
          compact={interaction.ghost.compact}
          style={{
            position: 'fixed',
            left: `${interaction.ghost.rect.left}px`,
            top: `${interaction.ghost.rect.top}px`,
            width: `${interaction.ghost.rect.width}px`,
            height: `${interaction.ghost.rect.height}px`,
          }}
          phase={interaction.ghost.phase}
        />
      )}

      {/* Ripple ⟺ Displace chooser (OD-8) — anchored to the card that landed. */}
      {interaction.chooser && (
        <ConflictChooser
          anchor={interaction.chooser.anchor}
          def={interaction.chooser.def}
          rippleEnabled={interaction.chooser.rippleEnabled}
          label={interaction.chooserLabel}
          deltaMin={interaction.chooser.rippleDelta}
          downstreamCount={interaction.chooser.dayState.downstreamCount}
          onRipple={interaction.chooseRipple}
          onDisplace={interaction.chooseDisplace}
          onCancel={interaction.cancelChooser}
        />
      )}

      {/* Drop onto a recurring session (4C) — mutually exclusive with the
          chooser: a drop is one question at a time. */}
      {interaction.occMenu && (
        <OccurrenceMenu
          anchor={interaction.occMenu.anchor}
          occurrence={interaction.occMenu.occurrence}
          moveTo={interaction.occMenu.moveTo}
          onMove={interaction.chooseOccurrenceMove}
          onSkip={interaction.chooseOccurrenceSkip}
          onCancel={interaction.cancelOccurrenceMenu}
        />
      )}

      {/* One fixed stack, so a gap offer and a plain toast can never land on
          top of each other. */}
      {(toast || gapOffer) && (
        <div className="toastwrap">
          {gapOffer && (
            <GapToast
              label={gapOffer.label}
              minutes={minutesBetween(gapOffer.gap.start, gapOffer.gap.end)}
              canBackfill={!!backfillPick}
              backfillHint={backfillPick ? `${backfillPick.task.title} · ${fmtDur(backfillPick.task.getDuration())}` : ''}
              onLeave={dismissGap}
              onBackfill={doBackfill}
              onProtect={doProtect}
            />
          )}
          {toast && (
            <div className="toast" role="status">
              <span className="grow">{toast.msg}</span>
              {toast.action && (
                <button
                  type="button"
                  className="toastgo"
                  onClick={() => { toast.action.onClick(); setToast(null); }}
                >
                  {toast.action.label}
                </button>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
