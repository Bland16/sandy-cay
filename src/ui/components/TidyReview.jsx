// TidyReview — "Tidy weeks you were away" (design/REVIVAL-2026-12.md §2).
//
// Lives inside the Footlocker card because it needs the same backup button, and
// because it is the one place here that deletes history on purpose. Nothing is
// changed until a backup has been saved from this review and the second button
// is pressed. A browser cannot tell us a download FINISHED, which is why the
// second button asks the reader to say so.
import { useEffect, useRef, useState } from 'react';
import {
  suggestStretch, planTidy, applyTidy, dateKey, dateFromKey, gridDayOf, formatHHMM, expandRecurrence,
  weekStart as weekStartOf,
} from '../../core/index.js';
import { Field } from './Drill.jsx';

const dayLabel = (date) => date.toLocaleDateString(undefined, { weekday: 'short', day: 'numeric', month: 'short' });
const plural = (n, one, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;

/** Why these dates can't be used, or null. */
function dateProblem(first, last, now) {
  if (!first || !last) return 'Choose the first and last day you were away.';
  // A year being typed passes through 0002 and 0020: a plan over a century.
  if (first < '2000' || last < '2000') return 'Finish typing both dates.';
  if (first > last) return 'The first day is after the last day.';
  if (last >= dateKey(gridDayOf(now))) return 'The last day has to be before today.';
  return null;
}

/** Title and time for a kept id, which may name one session of a repeat. */
function describe(sched, id) {
  const [parentId, key] = id.split('@');
  const task = sched.tasks.find((t) => t.id === parentId);
  if (!task) return null;
  if (!key) return { title: task.title, start: task.startTime };
  const moved = ((task.recurrence && task.recurrence.exceptions) || []).find((e) => e.date === key && e.toDate);
  const day = dateFromKey(moved ? moved.toDate : key.split('#')[0]);
  const shown = expandRecurrence(task, weekStartOf(day)).find((o) => o.id === id);
  return { title: task.title, start: shown ? shown.startTime : day };
}

export default function TidyReview({ sched, mutate, onExport, showToast }) {
  const [open, setOpen] = useState(false);
  const [first, setFirst] = useState('');
  const [last, setLast] = useState('');
  // Ids the user changed from their default tick.
  const [flipped, setFlipped] = useState(() => new Set());
  const [backedUp, setBackedUp] = useState(false);

  // Opening and closing each remove the focused button, so hand focus on.
  const reviewRef = useRef(null);
  const openerRef = useRef(null);
  const wasOpen = useRef(false);
  useEffect(() => {
    if (open !== wasOpen.current) (open ? reviewRef : openerRef).current.focus();
    wasOpen.current = open;
  }, [open]);

  const reset = () => { setFlipped(new Set()); setBackedUp(false); };
  const start = () => {
    const s = suggestStretch(sched, new Date());
    setFirst(s ? s.firstDay : ''); setLast(s ? s.lastDay : '');
    reset(); setOpen(true);
  };
  const changeDate = (set) => (e) => { set(e.target.value); reset(); };

  if (!open) {
    return (
      <button ref={openerRef} className="btn2 ghost" style={{ marginTop: 6 }} onClick={start}>
        Tidy weeks you were away
      </button>
    );
  }

  const problem = dateProblem(first, last, new Date());
  const plan = problem ? null : planTidy(sched, first, last);
  const isOn = (id) => flipped.has(id) === (!!plan && plan.resumed.includes(id));
  const flip = (id) => setFlipped((prev) => {
    const next = new Set(prev);
    if (next.has(id)) next.delete(id); else next.add(id);
    return next;
  });
  const removeIds = plan ? plan.remove.filter(isOn) : [];
  const endIds = plan ? plan.endRepeats.filter(isOn) : [];

  const apply = () => {
    const r = mutate((s) => applyTidy(s, plan, { removeIds, endIds }));
    showToast(`Removed ${plural(r.removed, 'task')} · ended ${plural(r.ended, 'repeat')}`
      + `${r.skipped ? ` · ${r.skipped} left alone` : ''}`);
    setOpen(false);
  };

  const row = (id, note) => {
    const d = describe(sched, id);
    if (!d) return null;
    return (
      <label className="calrow" key={id}>
        <input type="checkbox" checked={isOn(id)} onChange={() => flip(id)} />
        <span className="calname" title={d.title}>{d.title}</span>
        <span className="calmeta">{note || dayLabel(d.start)}</span>
      </label>
    );
  };
  const kept = plan ? plan.keep.map((id) => ({ id, ...describe(sched, id) })).filter((k) => k.title) : [];

  return (
    <section ref={reviewRef} tabIndex={-1} className="tidyreview" aria-label="Tidy weeks you were away">
      <p className="insight"><b>Tidy weeks you were away.</b> Nothing changes until the last button.</p>
      <Field label="first day">
        <input className="control" type="date" aria-label="First day away" value={first} onChange={changeDate(setFirst)} />
      </Field>
      <Field label="last day">
        <input className="control" type="date" aria-label="Last day away" value={last} onChange={changeDate(setLast)} />
      </Field>
      {problem && <p className="insight" role="status">{problem}</p>}

      {plan && (
        <>
          <p className="insight"><b>Remove</b> · {plural(plan.remove.length, 'task')} never marked done</p>
          <div className="callist tidyrows">{plan.remove.map((id) => row(id))}</div>

          <p className="insight"><b>End on {dayLabel(dateFromKey(first))}</b> · {plural(plan.endRepeats.length, 'repeat')}</p>
          <div className="callist tidyrows">
            {plan.endRepeats.map((id) => row(id, plan.resumed.includes(id) ? 'picked up again since' : 'repeat'))}
          </div>

          <p className="insight">
            <b>Keep</b> · {kept.length ? '' : 'nothing else in these days'}
            {kept.map((k) => `${k.title} (${dayLabel(k.start)}, ${formatHHMM(k.start)})`).join(' · ')}
          </p>
          <p className="insight">
            Everything before {dayLabel(dateFromKey(first))} stays. Ratings from {dayLabel(dateFromKey(first))}
            {' '}to {dayLabel(dateFromKey(last))} are kept but no longer used for learning.
          </p>
        </>
      )}

      <div className="chest">
        {plan && (backedUp
          ? <button className="btn2" onClick={apply}>I have the file, tidy now</button>
          : <button className="btn2" onClick={() => setBackedUp(onExport())}>Save backup</button>)}
        <button className="btn2 ghost" onClick={() => setOpen(false)}>Cancel</button>
      </div>
    </section>
  );
}
