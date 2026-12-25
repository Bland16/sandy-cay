// @vitest-environment jsdom
// Timed activities in Something To Do, and the editor that sets the times.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { useState } from 'react';
import { render, cleanup, screen, fireEvent } from '@testing-library/react';
import { Schedule, resetIds } from '../src/core/index.js';
import WhatToDoPanel from '../src/ui/components/panels/WhatToDoPanel.jsx';
import ActivityEditor from '../src/ui/components/ActivityEditor.jsx';

const at = (d, h = 9, mi = 0) => new Date(2027, 0, 4 + d, h, mi);
let s; let toast;
beforeEach(() => { resetIds(); s = new Schedule({}); toast = vi.fn(); });
afterEach(cleanup);

function Host({ children }) {
  const [, setV] = useState(0);
  return children((fn) => { const r = fn(s); setV((v) => v + 1); return r; });
}
const panel = (now) => render(<Host>{(mutate) => <WhatToDoPanel sched={s} now={now} mutate={mutate} onOpenTask={() => {}} onClose={() => {}} showToast={toast} />}</Host>);
const dance = () => s.addActivity({ label: 'Line dancing', times: [{ day: 'mon', start: '19:00', end: '21:00' }] });
const fixed = (title, h) => s.addFixed({ title, tags: [], startTime: at(0, h), endTime: at(0, h + 1) });

describe('Something To Do', () => {
  it('shows it with its time, adds it, and names what moved', () => {
    dance();
    s.addFlexible({ title: 'Reading', tags: [], startTime: at(0, 19), endTime: at(0, 20), completion: null });
    panel(at(0, 10));
    fireEvent.click(screen.getByRole('button', { name: /^Line dancing/ }));
    expect(screen.getByText(/Mon 19:00–21:00 · would move Reading/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Add it — 19:00/ }));
    expect(toast.mock.calls[0][0]).toBe('Line dancing → 19:00 · moved Reading');
    // Next Monday's is still under Coming up.
    expect(screen.queryByRole('button', { name: /^Line dancing/ })).toBeNull();
  });

  it('names what is in the way, with no button', () => {
    dance(); fixed('Dinner', 20);
    panel(at(0, 10));
    expect(screen.getByText(/in the way: Dinner/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Add it|Do it now/ })).toBeNull();
  });

  it('sits after due todos and before the rest of the library, and the todos filter hides it', () => {
    dance();
    s.addActivity({ label: 'Sketch', durationMin: 15, durationMax: 60 });
    s.addTodo({ label: 'Email registrar', deadline: '2027-01-04' });
    panel(at(0, 10));
    const order = ['Email registrar', 'Line dancing', 'Sketch'].map((t) => document.body.textContent.indexOf(t));
    expect(order.every((x) => x >= 0) && order[0] < order[1] && order[1] < order[2]).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: /^Todos/ }));
    expect(screen.queryByText(/Line dancing/)).toBeNull();
  });
});

describe('the editor', () => {
  it('saves a row only once both times are in, and keeps it while it is retyped', () => {
    const a = s.addActivity({ label: 'Class' });
    render(<Host>{(mutate) => <ActivityEditor sched={s} mutate={mutate} activityId={a.id} onBack={() => {}} />}</Host>);
    const type = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
    fireEvent.click(screen.getByRole('button', { name: /Add a time/ }));
    type('Time 1 start', '19:00');
    expect(a.times).toBeNull();
    expect(screen.getByLabelText('Class minimum minutes')).toBeTruthy();
    type('Time 1 end', '21:00');
    expect(a.times).toEqual([{ day: 'mon', start: '19:00', end: '21:00' }]);
    expect(screen.queryByLabelText('Class minimum minutes')).toBeNull();
    type('stop offering', '45');
    type('Time 1 end', '');
    expect(a.times).toHaveLength(1);
    expect(a.hideBeforeEndMin).toBe(45);
    type('Time 1 end', '22:00');
    expect(a.times[0].end).toBe('22:00');
    fireEvent.click(screen.getByRole('button', { name: 'Remove time 1' }));
    expect(a.times).toBeNull();
    expect(a.hideBeforeEndMin).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: /Add a time/ }));
  });
});
