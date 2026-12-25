// CarryPanel — what to do with the past week's unfinished tasks, asked before
// anything moves (design/CARRY-FORWARD-2026-12.md §2). `carry` was worked out when
// the panel opened and does not change while it is open.
import { useState } from 'react';
import PanelHeader from '../PanelHeader.jsx';
import { carryCounts, dateText, fmtRange, weekSign } from '../../format.js';

const CHOICES = [['move', 'Move'], ['leave', 'Leave'], ['done', 'Did it']];

export default function CarryPanel({ carry, onClose, onConfirm }) {
  const [picked, setPicked] = useState(() => Object.fromEntries(
    carry.rows.map((r) => [r.id, r.type === 'fixed' ? 'leave' : 'move']),
  ));
  const [allFixed, setAllFixed] = useState(false);
  // Unticking the box has to bring the earlier answers back, so it never writes them.
  const answer = (r) => (allFixed && r.type === 'fixed' && picked[r.id] !== 'done' ? 'leave' : picked[r.id]);
  const answers = carry.rows.map(answer);

  const group = (type, heading) => {
    const rows = carry.rows.filter((r) => r.type === type);
    if (!rows.length) return null;
    const locked = allFixed && type === 'fixed';
    return (
      <section aria-label={heading}>
        <div className="flabel">{heading}</div>
        {rows.map((r) => {
          const when = `${dateText(r.startTime)}, ${fmtRange(r)}`;
          return (
            <div className="carryrow" key={r.id}>
              <div className="carryname"><span title={r.title}>{r.title}</span><small>{when}</small></div>
              <div className="chips" role="radiogroup" aria-label={`${r.title}, ${when}`} aria-disabled={locked}>
                {CHOICES.map(([key, label]) => (
                  <label className={`pill sm${answer(r) === key ? ' on' : ''}`} key={key}>
                    <input
                      type="radio"
                      name={`carry-${r.id}`}
                      checked={answer(r) === key}
                      disabled={locked}
                      onChange={() => setPicked((p) => ({ ...p, [r.id]: key }))}
                    />
                    {label}
                  </label>
                ))}
              </div>
            </div>
          );
        })}
        {type === 'fixed' && (
          <label className="carryall">
            <input type="checkbox" checked={allFixed} onChange={(e) => setAllFixed(e.target.checked)} />
            Do this for all fixed appointments
          </label>
        )}
      </section>
    );
  };

  return (
    <>
      <PanelHeader title="Carry forward" sub={`Into ${weekSign(carry.to).range}`} onClose={onClose} />
      <div className="carryrows">
        {group('flexible', 'Flexible')}
        {group('fixed', 'Fixed appointments')}
      </div>
      <button
        className="btn cta carrygo"
        onClick={() => onConfirm(
          Object.fromEntries(carry.rows.map((r, i) => [r.id, { choice: answers[i], type: r.type }])),
          allFixed,
        )}
      >
        {carryCounts([['move'], ['leave'], ['mark', ' done']], CHOICES.map(([key]) => answers.filter((a) => a === key).length))}
      </button>
    </>
  );
}
