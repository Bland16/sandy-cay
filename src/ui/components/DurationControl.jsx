// DurationControl — the mockup's slider + manual minute input + quick chips.
// Controlled: parent owns `minutes`, we report changes up. Slider caps at 240
// for ergonomics; the number field accepts 5–600 so long tasks aren't clipped.
import { fmtDur } from '../format.js';
import { useDraft } from '../useDraft.js';

const CHIPS = [
  { label: '30m', v: 30 },
  { label: '1h', v: 60 },
  { label: '90m', v: 90 },
  { label: '2h', v: 120 },
];

/** `onRelease`: apply the slider when let go and the number when finished with,
 *  for a length whose every step would move other work. */
export default function DurationControl({ minutes: saved, onChange, onRelease = false }) {
  const set = (v) => {
    let n = Math.round(Number(v));
    if (!Number.isFinite(n)) n = 5;
    onChange(Math.max(5, Math.min(600, n)));
  };
  const draft = useDraft(saved, set);
  const minutes = draft.value;
  const step = onRelease ? draft.hold : set;
  const finish = onRelease ? { onBlur: draft.commit, onKeyDown: draft.onKeyDown } : {};
  return (
    <div className="dur">
      <div className="durtop">
        <span className="durval">{fmtDur(Number(minutes))}</span>
        <span className="durhint">drag or type</span>
      </div>
      <input
        type="range"
        className="durrange"
        min="15"
        max="240"
        step="15"
        value={Math.max(15, Math.min(240, Number(minutes)))}
        onChange={(e) => step(e.target.value)}
        {...finish}
        {...(onRelease ? { onPointerUp: draft.commit, onKeyUp: draft.commit } : {})}
        aria-label="Duration"
      />
      <div className="durmanual">
        <input
          type="number"
          className="durnum"
          min="5"
          max="600"
          step="5"
          value={minutes}
          onChange={(e) => step(e.target.value)}
          {...finish}
          aria-label="Duration in minutes"
        />
        <span className="u">min</span>
        <div className="durchips">
          {CHIPS.map((c) => (
            <button key={c.v} type="button" className="pill" onClick={() => set(c.v)}>{c.label}</button>
          ))}
        </div>
      </div>
    </div>
  );
}
