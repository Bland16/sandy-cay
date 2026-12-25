// TimesEditor — when one activity happens (REVIVAL-2026-12 §4, EVENTS-2026-12 §6).
//
// Anything incomplete is held HERE, with a message, and reaches the activity only
// once it is valid. The model drops an invalid row, so saving per keystroke would
// delete the row under the cursor.
import { useRef, useState } from 'react';
import { DAY_KEYS, DAY_FULL } from '../format.js';

const FIRST_YEAR = '2000'; // a year being typed passes through 0002 and 0020
const WEEKS = [[1, '1st'], [2, '2nd'], [3, '3rd'], [4, '4th'], [5, '5th'], ['last', 'last']];

/** What is still missing from a row, or null when it can be saved. */
function rowProblem(r) {
  if (!r.start || !r.end || r.start === r.end) return 'Saved once both times are set and different.';
  if (r.repeats === 'weeks' && !r.weeks.length) return 'Saved once a week is ticked.';
  if (r.repeats === 'date' && r.date < FIRST_YEAR) return 'Saved once the date is set.';
  return null;
}
const toSaved = ({ repeats, day, date, weeks, start, end }) => (repeats === 'date'
  ? { date, start, end }
  : { day, start, end, ...(repeats === 'weeks' ? { weeks } : {}) });

let nextKey = 0;
const asRow = (saved) => {
  nextKey += 1;
  return {
    day: 'mon', date: '', weeks: [], start: '', end: '', ...saved,
    repeats: saved && saved.date ? 'date' : saved && saved.weeks ? 'weeks' : 'every',
    key: nextKey,
    saved,
  };
};

export default function TimesEditor({ activity, patch }) {
  const [rows, setRows] = useState(() => [...(activity.times || []), ...(activity.dates || [])].map(asRow));
  const [range, setRange] = useState({ from: activity.timesFrom || '', until: activity.timesUntil || '', partial: false });
  const addRef = useRef(null);
  const fromRef = useRef(null);
  const untilRef = useRef(null);

  const update = (next) => {
    const settled = next.map((r) => (rowProblem(r) ? r : { ...r, saved: toSaved(r) }));
    setRows(settled);
    const saved = settled.map((r) => r.saved).filter(Boolean);
    patch({ times: saved.filter((t) => t.day), dates: saved.filter((t) => t.date) });
  };
  const set = (key, changes) => update(rows.map((r) => (r.key === key ? { ...r, ...changes } : r)));
  const toggleWeek = (r, w) => set(r.key, { weeks: r.weeks.includes(w) ? r.weeks.filter((x) => x !== w) : [...r.weeks, w] });

  const rangeProblem = ({ from, until, partial }) => {
    if (partial) return 'Saved once the date is typed in full.';
    if ((from && from < FIRST_YEAR) || (until && until < FIRST_YEAR)) return 'Saved once the year is typed in full.';
    return from && until && from > until ? 'Saved once the first date is before the last.' : null;
  };
  // A half-typed date and an empty one both read as '', and React reports no change
  // between them. So both fields are read afresh, and on more than onChange.
  const readRange = () => {
    const fields = [fromRef.current, untilRef.current];
    const [from, until] = fields.map((f) => f.value);
    const next = { from, until, partial: fields.some((f) => f.validity.badInput) };
    if (['from', 'until', 'partial'].every((k) => next[k] === range[k])) return;
    setRange(next);
    if (!rangeProblem(next)) patch({ timesFrom: from || null, timesUntil: until || null });
  };
  const readOn = { onChange: readRange, onKeyUp: readRange, onBlur: readRange };

  return (
    <div className="field stack">
      <span className="flabel">when</span>
      <div className="fctl">
        <label className="runit" htmlFor="times-from">first date (optional)</label>
        <input id="times-from" className="control" type="date" ref={fromRef} value={range.from} {...readOn} />
      </div>
      <div className="fctl">
        <label className="runit" htmlFor="times-until">last date (optional)</label>
        <input id="times-until" className="control" type="date" ref={untilRef} value={range.until} {...readOn} />
      </div>
      {rangeProblem(range) && <div className="field-help" role="status">{rangeProblem(range)}</div>}

      <span className="flabel">happens at set times</span>
      {rows.map((r, i) => {
        const n = `Time ${i + 1}`;
        const problem = rowProblem(r);
        return (
          <div className="fctl" key={r.key} role="group" aria-label={n}>
            <select className="control" value={r.repeats} onChange={(e) => set(r.key, { repeats: e.target.value })} aria-label={`${n} repeats`}>
              <option value="every">every week</option>
              <option value="weeks">certain weeks</option>
              <option value="date">one date</option>
            </select>
            {r.repeats === 'date' ? (
              <input className="control" type="date" value={r.date} onChange={(e) => set(r.key, { date: e.target.value })} aria-label={`${n} date`} />
            ) : (
              <select className="control" value={r.day} onChange={(e) => set(r.key, { day: e.target.value })} aria-label={`${n} day`}>
                {DAY_KEYS.map((k, d) => <option key={k} value={k}>{DAY_FULL[d]}</option>)}
              </select>
            )}
            {r.repeats === 'weeks' && (
              <div className="weekticks" role="group" aria-label={`${n} weeks of the month`}>
                {WEEKS.map(([w, label]) => (
                  <label key={w}>
                    <input type="checkbox" checked={r.weeks.includes(w)} onChange={() => toggleWeek(r, w)} /> {label}
                  </label>
                ))}
              </div>
            )}
            <input className="control" type="time" value={r.start} onChange={(e) => set(r.key, { start: e.target.value })} aria-label={`${n} start`} />
            <span className="rdash">–</span>
            <input className="control" type="time" value={r.end} onChange={(e) => set(r.key, { end: e.target.value })} aria-label={`${n} end`} />
            <button type="button" className="btn2 ghost timeremove" onClick={() => { update(rows.filter((x) => x.key !== r.key)); addRef.current.focus(); }} aria-label={`Remove ${n.toLowerCase()}`}>
              remove
            </button>
            {problem && <span className="field-help">{problem}</span>}
          </div>
        );
      })}
      <button ref={addRef} type="button" className="btn2 ghost" onClick={() => setRows([...rows, asRow(null)])}>
        ＋ Add a time
      </button>
      {activity.hasRows && (
        <>
          <label className="openhours">
            <input type="checkbox" checked={activity.openHours} onChange={(e) => patch({ openHours: e.target.checked })} /> Open hours: drop in any time
          </label>
          {!activity.openHours && (
            <>
              <div className="fctl">
                <label className="runit" htmlFor="times-hide">stop offering</label>
                <input
                  id="times-hide"
                  className="control num"
                  type="number"
                  min="0"
                  step="5"
                  defaultValue={activity.hideBeforeEndMin ?? ''}
                  onChange={(e) => patch({ hideBeforeEndMin: e.target.value === '' ? null : Number(e.target.value) })}
                />
                <span className="runit">minutes before it ends</span>
              </div>
              <div className="field-help">Left blank: 90 minutes before the end, or when it is time to leave if that is later.</div>
            </>
          )}
        </>
      )}
    </div>
  );
}
