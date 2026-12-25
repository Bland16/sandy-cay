// TimesEditor — "happens at set times" for one activity (REVIVAL-2026-12 §4).
//
// A row being typed is held HERE and reaches the activity only once both of its
// times are valid. The model drops an invalid row, so saving per keystroke would
// delete the row under the cursor.
import { useRef, useState } from 'react';
import { DAY_KEYS, DAY_FULL } from '../format.js';

const isComplete = (r) => !!r.start && !!r.end && r.start !== r.end;
const pick = ({ day, start, end }) => ({ day, start, end });
let nextKey = 0;
const asRow = (t) => { nextKey += 1; return { ...t, key: nextKey, saved: t.start ? t : null }; };

export default function TimesEditor({ activity, patch }) {
  const [rows, setRows] = useState(() => (activity.times || []).map(asRow));

  const addRef = useRef(null);

  const update = (next) => {
    const settled = next.map((r) => (isComplete(r) ? { ...r, saved: pick(r) } : r));
    setRows(settled);
    patch({ times: settled.map((r) => r.saved).filter(Boolean) });
  };
  const change = (key, field) => (e) => update(rows.map((r) => (r.key === key ? { ...r, [field]: e.target.value } : r)));

  return (
    <div className="field stack">
      <span className="flabel">happens at set times</span>
      {rows.map((r, i) => {
        const n = `Time ${i + 1}`;
        return (
          <div className="fctl" key={r.key} role="group" aria-label={n}>
            <select className="control" value={r.day} onChange={change(r.key, 'day')} aria-label={`${n} day`}>
              {DAY_KEYS.map((k, d) => <option key={k} value={k}>{DAY_FULL[d]}</option>)}
            </select>
            <input className="control" type="time" value={r.start} onChange={change(r.key, 'start')} aria-label={`${n} start`} />
            <span className="rdash">–</span>
            <input className="control" type="time" value={r.end} onChange={change(r.key, 'end')} aria-label={`${n} end`} />
            <button type="button" className="btn2 ghost timeremove" onClick={() => { update(rows.filter((x) => x.key !== r.key)); addRef.current.focus(); }} aria-label={`Remove ${n.toLowerCase()}`}>
              remove
            </button>
            {!isComplete(r) && <span className="field-help">Saved once both times are set and different.</span>}
          </div>
        );
      })}
      <button ref={addRef} type="button" className="btn2 ghost" onClick={() => setRows([...rows, asRow({ day: 'mon', start: '', end: '' })])}>
        ＋ Add a time
      </button>
      {activity.times && (
        <>
          <div className="fctl">
            <label className="runit" htmlFor="times-until">last date (optional)</label>
            <input id="times-until" className="control" type="date" defaultValue={activity.timesUntil || ''} onChange={(e) => patch({ timesUntil: e.target.value || null })} />
          </div>
          <div className="fctl">
            <label className="runit" htmlFor="times-hide">stop offering</label>
            <input
              id="times-hide"
              className="control num"
              type="number"
              min="0"
              step="5"
              defaultValue={activity.hideBeforeEndMin ?? 90}
              onChange={(e) => patch({ hideBeforeEndMin: e.target.value === '' ? null : Number(e.target.value) })}
            />
            <span className="runit">minutes before it ends</span>
          </div>
          <div className="field-help">Something To Do offers it on those days only.</div>
        </>
      )}
    </div>
  );
}
