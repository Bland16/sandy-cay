// ShelfCard — everything current, each with a way to add another
// (design/REVIVAL-2026-12.md §5): projects, standing commitments, and the repeats
// running in the week being viewed.
import { useEffect, useRef, useState } from 'react';
import {
  isOpenProject, projectStatus, unfinishedSessions, shelveProject, unshelveProject, copyProject, repeatsInWeek,
  addRepeatSession, dateKey, dateFromKey, addDays, formatHHMM,
} from '../../core/index.js';
import { fmtDur, DAY_FULL, MONTHS } from '../format.js';
import { DrillEditor, Field } from './Drill.jsx';

const STATE_LABEL = { shelved: 'On shelf', ended: 'Ended', active: 'Active' };
const dayName = (d) => `${DAY_FULL[(d.getDay() + 6) % 7]} ${d.getDate()} ${MONTHS[d.getMonth()]}`;
const sessionsText = (n) => `${n} session${n === 1 ? '' : 's'}`;

function ShelfRow({ title, meta, children }) {
  return (
    <div className="editrow shelfrow">
      <b className="ername" title={title}>{title}</b>
      {meta && <span className="ermeta">{meta}</span>}
      <span className="shelfacts">{children}</span>
    </div>
  );
}

function RowButton({ name, onClick, children }) {
  return <button type="button" className="btn2 ghost" onClick={onClick} aria-label={name}>{children}</button>;
}

/** Dates for "Bring back" and for a copy; the engine says what is wrong. */
function DatesForm({ title, intro, submitLabel, defaults, onSubmit, onBack, extra }) {
  const [from, setFrom] = useState(defaults.from);
  const [until, setUntil] = useState(defaults.until);
  const [problem, setProblem] = useState(null);
  return (
    <DrillEditor title={title} backLabel="Shelf" onBack={onBack}>
      <p>{intro}</p>
      <Field label="first date">
        <input autoFocus className="control" type="date" value={from} onChange={(e) => setFrom(e.target.value)} aria-label="First date" />
      </Field>
      <Field label="last date">
        <input className="control" type="date" value={until} onChange={(e) => setUntil(e.target.value)} aria-label="Last date" />
      </Field>
      {problem && <p className="insight" role="alert">{problem}</p>}
      <div className="chest">
        <button type="button" className="btn2" onClick={() => setProblem(onSubmit({ from, until }) || null)}>{submitLabel}</button>
        {problem && extra}
      </div>
    </DrillEditor>
  );
}

function RepeatForm({ repeat, onSubmit, onBack }) {
  const [day, setDay] = useState(repeat.day);
  const [start, setStart] = useState(repeat.start || '');
  const [minutes, setMinutes] = useState(Math.max(15, repeat.minutes)); // the grid's shortest block
  const [problem, setProblem] = useState(null);
  return (
    <DrillEditor title="Add a session" backLabel="Shelf" onBack={onBack}>
      <p>One extra session of <b>{repeat.task.title}</b>. The repeat itself does not change.</p>
      <Field label="day">
        <select autoFocus className="control" value={day} onChange={(e) => setDay(e.target.value)} aria-label="Day">
          {repeat.days.map((k) => <option key={k} value={k}>{dayName(dateFromKey(k))}</option>)}
        </select>
      </Field>
      <Field label="starts">
        <input className="control" type="time" value={start} onChange={(e) => setStart(e.target.value)} aria-label="Start time" />
      </Field>
      <Field label="length">
        <input className="control num" type="number" min="15" step="5" value={minutes} onChange={(e) => setMinutes(Number(e.target.value))} aria-label="Length in minutes" />
        <span className="runit">min</span>
      </Field>
      {problem && <p className="insight" role="alert">{problem}</p>}
      <div className="chest">
        <button type="button" className="btn2" onClick={() => setProblem(onSubmit({ day, start, minutes }) || null)}>Add session</button>
      </div>
    </DrillEditor>
  );
}

export default function ShelfCard({ sched, mutate, weekStart, showToast, onAddCommitment }) {
  const [form, setForm] = useState(null); // { kind: 'back' | 'copy' | 'repeat', id }
  const now = new Date();
  const close = () => setForm(null);
  // Closing a form removes the focused control; keep a keyboard user in the card.
  const cardRef = useRef(null);
  const hadForm = useRef(false);
  useEffect(() => {
    if (hadForm.current && !form && cardRef.current) cardRef.current.focus();
    hadForm.current = !!form;
  }, [form]);

  const projects = sched.tasks.filter(isOpenProject);
  const repeats = repeatsInWeek(sched, weekStart);
  const project = form && projects.find((p) => p.id === form.id);
  const repeat = form && repeats.find((r) => r.task.id === form.id);

  if (form && project && form.kind !== 'repeat') {
    const { range } = project.chunking;
    const days = Math.max(1, Math.round((range.until - range.from) / 86400000)) || 13;
    const defaults = { from: dateKey(now), until: dateKey(addDays(now, days)) };
    const back = form.kind === 'back';
    const submit = (dates) => {
      const r = mutate((s) => (back ? unshelveProject : copyProject)(s, project.id, dates, new Date()));
      if (r.problem) return r.problem;
      if (r.nothingLeft) return 'Every hour of this project is already used, so there is nothing to bring back. You can add a new one like it.';
      showToast(`${project.title} · ${sessionsText(r.sessions.length)} placed`);
      close();
      return null;
    };
    return (
      <DatesForm
        key={`${form.kind}:${project.id}`}
        title={back ? 'Bring back' : 'Add another'}
        intro={back
          ? <>Choose new dates for <b>{project.title}</b>. The time left is spread between them.</>
          : <>A new project like <b>{project.title}</b>: {fmtDur(project.chunking.totalMinutes)} in sessions of {fmtDur(project.chunking.minChunk)}–{fmtDur(project.chunking.maxChunk)}.</>}
        submitLabel={back ? 'Bring back' : 'Add project'}
        defaults={defaults}
        onSubmit={submit}
        onBack={close}
        extra={back && <button type="button" className="btn2 ghost" onClick={() => setForm({ kind: 'copy', id: project.id })}>Add a new one instead</button>}
      />
    );
  }
  if (form && form.kind === 'repeat' && repeat) {
    const submit = (session) => {
      const r = mutate((s) => addRepeatSession(s, repeat.task.id, session));
      if (r.problem) return r.problem;
      showToast(`${repeat.task.title} added ${dayName(r.start)} ${formatHHMM(r.start)}`
        + (r.overlaps.length ? ` · overlaps ${r.overlaps.join(', ')}` : ''));
      close();
      return null;
    };
    return <RepeatForm key={repeat.task.id} repeat={repeat} onSubmit={submit} onBack={close} />;
  }

  const shelve = (p) => {
    const sessions = unfinishedSessions(sched, p);
    const lines = sessions.map((t) => `  ${dayName(t.startTime)} ${formatHHMM(t.startTime)} · ${fmtDur(t.getDuration())}${t.placedBy === 'user' ? ' (placed by you)' : ''}`);
    if (!window.confirm([
      `Put "${p.title}" on the shelf?`,
      '',
      sessions.length ? `These unfinished sessions come off your calendar:\n${lines.join('\n')}` : 'It has no unfinished sessions to remove.',
      '',
      'Finished and skipped sessions stay. You can bring it back with new dates.',
    ].join('\n'))) return;
    const gone = mutate((s) => shelveProject(s, p.id, new Date()));
    showToast(`${p.title} is on the shelf · ${sessionsText(gone.length)} removed`);
  };

  return (
    <div className="cabcard" ref={cardRef} tabIndex={-1} role="region" aria-label="Shelf">
      <div className="cabsign">Shelf</div>
      <p>What you have going. Put a project aside, or add another of anything here.</p>

      <p className="insight"><b>Projects</b></p>
      {projects.length === 0 && <p className="insight">No projects.</p>}
      {projects.map((p) => {
        const { doneMin, skippedMin, totalMin, state } = projectStatus(sched, p, now);
        const meta = `${doneMin ? fmtDur(doneMin) : '0h'} of ${fmtDur(totalMin)} done`
          + `${skippedMin ? ` · ${fmtDur(skippedMin)} skipped` : ''} · ${STATE_LABEL[state]}`;
        return (
          <ShelfRow key={p.id} title={p.title} meta={meta}>
            {state === 'shelved'
              ? <RowButton name={`Bring back ${p.title}`} onClick={() => setForm({ kind: 'back', id: p.id })}>Bring back</RowButton>
              : <RowButton name={`Put ${p.title} on the shelf`} onClick={() => shelve(p)}>Put on shelf</RowButton>}
            <RowButton name={`Add another project like ${p.title}`} onClick={() => setForm({ kind: 'copy', id: p.id })}>Add</RowButton>
          </ShelfRow>
        );
      })}

      <p className="insight"><b>Standing commitments</b></p>
      {sched.commitments.length === 0 && <p className="insight">No commitments.</p>}
      {sched.commitments.map((c) => (
        <ShelfRow key={c.id} title={c.title} meta={`${fmtDur(c.amountMinPerWeek)}/week${c.until < dateKey(now) ? ' · Ended' : ''}`}>
          <RowButton name={`Add another commitment like ${c.title}`} onClick={() => onAddCommitment(c.id)}>Add</RowButton>
        </ShelfRow>
      ))}

      <p className="insight"><b>Repeating this week</b></p>
      {repeats.length === 0 && <p className="insight">Nothing repeats in this week.</p>}
      {repeats.map((r) => (
        <ShelfRow key={r.task.id} title={r.task.title} meta={r.start ? `${r.start} · ${fmtDur(r.minutes)}` : ''}>
          {r.days.length > 0 && (
            <RowButton name={`Add a session of ${r.task.title}`} onClick={() => setForm({ kind: 'repeat', id: r.task.id })}>Add</RowButton>
          )}
        </ShelfRow>
      ))}
    </div>
  );
}
