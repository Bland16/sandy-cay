// RightPanel — the single slim contextual panel. One mode at a time; opening a
// new mode replaces the current (App owns `selection`). Closed by default.
import { useEffect, useRef } from 'react';
import TaskPanel from './panels/TaskPanel.jsx';
import AddTaskPanel from './panels/AddTaskPanel.jsx';
import AddProjectPanel from './panels/AddProjectPanel.jsx';
import FindPanel from './panels/FindPanel.jsx';
import WhatToDoPanel from './panels/WhatToDoPanel.jsx';
import CarryPanel from './panels/CarryPanel.jsx';
import { DayNotesPanel, dayNotesIndex } from './DayNotes.jsx';
import { addDays, dateKey, instantiateRoutine, suggestRoutineStart } from '../../core/index.js';
import { DAY_FULL } from '../format.js';

export default function RightPanel({ selection, resolvedTask, sched, mutate, weekStart, now, onClose, onOpenTask, showToast, onGapFreed, onJump, onClearDay, carry, onCarry }) {
  // Carry forward answers a press elsewhere on the page, so it takes the focus.
  const carrying = selection === 'carry' && !!carry;
  const panelRef = useRef(null);
  useEffect(() => {
    if (!carrying) return;
    panelRef.current.focus({ preventScroll: true }); // beside the week it is in view already
    panelRef.current.querySelector('.carrygo').scrollIntoView?.({ block: 'nearest' }); // under the day it may not be
  }, [carrying, carry]);
  if (carrying) {
    return (
      <aside ref={panelRef} className="panel carrypanel" tabIndex={-1} aria-label="Carry forward">
        <CarryPanel carry={carry} onClose={onClose} onConfirm={onCarry} />
      </aside>
    );
  }
  let body = null;
  const notesDay = dayNotesIndex(selection);
  if (notesDay !== null) {
    body = (
      <DayNotesPanel
        sched={sched}
        date={addDays(weekStart, notesDay)}
        dayName={DAY_FULL[notesDay]}
        onClose={onClose}
        onToggleBlock={(d) => {
          const nowBlocked = mutate((s) => (s.isDayBlocked(d) ? !s.unblockDay(d) : s.blockDay(d)));
          showToast(nowBlocked
            ? 'Blocked — the scheduler stays off this day.'
            : 'Unblocked — this day is back in play.');
        }}
        onClearDay={onClearDay ? (rect) => onClearDay(notesDay, rect) : undefined}
        onAddNote={(text) => {
          const key = dateKey(addDays(weekStart, notesDay));
          mutate((s) => s.addDayNote({ label: text, from: key, to: key, kind: 'note' }));
          showToast(`Noted on ${DAY_FULL[notesDay]}`);
        }}
      />
    );
  } else if (selection === 'add-task') {
    body = (
      <AddTaskPanel
        sched={sched}
        mutate={mutate}
        weekStart={weekStart}
        onClose={onClose}
        showToast={showToast}
        onJump={onJump}
        /* Typing a routine's name into Add task offers to RUN the procedure
           rather than making a bare task (the user's shape, 2026-08-17). The
           panel asks; this only carries out the yes. */
        onRunRoutine={(routine) => {
          const clock = now || new Date();
          const when = suggestRoutineStart(sched, routine, clock, { withinDays: 6 });
          if (!when) { showToast(`No room for ${routine.label} in the next week`); return; }
          const r = mutate((s) => instantiateRoutine(s, routine, when));
          showToast(
            `${routine.label} started · ${r.touchpoints.length} touchpoint${r.touchpoints.length === 1 ? '' : 's'}`
            + (r.clashes.length ? ` · ${r.clashes.length} overlap${r.clashes.length === 1 ? '' : 's'}` : ''),
          );
          if (onJump && r.touchpoints[0]) onJump(r.touchpoints[0].startTime);
        }}
      />
    );
  } else if (selection === 'add-project') {
    body = <AddProjectPanel mutate={mutate} weekStart={weekStart} onClose={onClose} showToast={showToast} />;
  } else if (selection === 'find') {
    body = <FindPanel sched={sched} weekStart={weekStart} onClose={onClose} showToast={showToast} />;
  } else if (selection === 'wtd') {
    body = <WhatToDoPanel sched={sched} now={now} mutate={mutate} onOpenTask={onOpenTask} onClose={onClose} showToast={showToast} />;
  } else if (resolvedTask) {
    body = (
      <TaskPanel
        key={resolvedTask.id}
        task={resolvedTask}
        sched={sched}
        mutate={mutate}
        weekStart={weekStart}
        onClose={onClose}
        showToast={showToast}
        onGapFreed={onGapFreed}
      />
    );
  } else {
    return null;
  }
  return <aside className="panel">{body}</aside>;
}
