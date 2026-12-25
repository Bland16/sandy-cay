// ComingUp — events in the next 7 days, under the picks (EVENTS-2026-12 §4).
// A list, not a nudge: it says what is on, and adds one only when asked.
import { useRef } from 'react';
import { dateKey } from '../../../core/index.js';
import { dateText, fmtTime } from '../../format.js';

export default function ComingUp({ entries, onAdd }) {
  const rows = useRef(new Map());
  if (!entries.length) return null;

  const days = new Map();
  for (const e of entries) {
    const key = dateKey(e.start);
    days.set(key, [...(days.get(key) || []), e]);
  }

  return (
    <section className="comingup" aria-label="Coming up">
      <div className="flabel">Coming up</div>
      {[...days.values()].map((list) => (
        <div key={dateKey(list[0].start)}>
          <h4>{dateText(list[0].start)}</h4>
          <ul>
            {list.map((e) => {
              const { activity, start, end, leaveAt, arriveAt, clash, booked } = e;
              const key = `${activity.id}:${start.getTime()}`;
              const blocked = clash && !clash.movable;
              const facts = [
                `${activity.openHours ? 'open ' : ''}${fmtTime(start)}–${fmtTime(end)}`,
                activity.place,
                leaveAt < arriveAt ? `leave ${fmtTime(leaveAt)}` : null,
                clash && `${blocked ? 'in the way:' : 'would move'} ${clash.titles.join(', ')}`,
              ].filter(Boolean);
              return (
                <li key={key} tabIndex={-1} ref={(el) => { if (el) rows.current.set(key, el); else rows.current.delete(key); }}>
                  <div>
                    <b>{activity.label}</b>
                    <span>{facts.join(' · ')}</span>
                  </div>
                  {booked && <em>on your calendar</em>}
                  {!booked && !blocked && (
                    <button
                      type="button"
                      aria-label={`Add ${activity.label}, ${dateText(start)}`}
                      // The button goes once it is booked, so hand focus to its row.
                      onClick={() => { onAdd(e); rows.current.get(key)?.focus(); }}
                    >
                      Add
                    </button>
                  )}
                </li>
              );
            })}
          </ul>
        </div>
      ))}
    </section>
  );
}
