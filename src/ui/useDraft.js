// useDraft.js — a field that is applied when you finish with it, not on each key.
// For times that move other work: typing "19:00" passes through 01:00.
import { useRef, useState } from 'react';

/**
 * @param saved the applied value
 * @param apply called with a new value on Enter or on leaving the field; Escape drops it
 */
export function useDraft(saved, apply) {
  const [draft, setDraft] = useState(null);
  const held = useRef(null); // read by handlers that run before the next render
  const hold = (v) => { held.current = v; setDraft(v); };
  const commit = () => {
    const v = held.current;
    hold(null);
    if (v !== null && v !== '' && String(v) !== String(saved)) apply(v);
  };
  const onKeyDown = (e) => {
    if (e.key === 'Enter') commit();
    if (e.key === 'Escape') hold(null);
  };
  return { value: draft ?? saved, hold, commit, onKeyDown };
}
