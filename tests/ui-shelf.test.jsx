// @vitest-environment jsdom
// The Shelf card, and the order of the Cabana's cards.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { useState } from 'react';
import { render, cleanup, screen, fireEvent, within } from '@testing-library/react';
import { Schedule, resetIds } from '../src/core/index.js';
import Cabana from '../src/ui/components/Cabana.jsx';
import { SESSION } from '../src/ui/session.js';

const at = (d, h = 9) => new Date(2027, 0, 4 + d, h);
let s; let toast;
beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: at(0, 8) });
  resetIds(); s = new Schedule({}); toast = vi.fn();
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

function Page({ session }) {
  const [, setV] = useState(0);
  const mutate = (fn) => { const r = fn(s); setV((v) => v + 1); return r; };
  return <Cabana sched={s} mutate={mutate} weekStart={at(0, 0)} onBack={() => {}} onReplace={() => {}} onReset={() => {}} showToast={toast} session={session} onChangeSession={() => {}} />;
}
const btn = (name) => screen.getByRole('button', { name });
const lastToast = () => toast.mock.calls.at(-1)[0];
const project = () => s.addProject({
  title: 'Website', now: at(0, 8), chunking: { totalMinutes: 240, minChunk: 60, maxChunk: 120, range: { from: at(0, 0), until: at(10, 0) } },
}).parent;
const signs = () => [...document.querySelectorAll('.cabsign')].map((e) => e.textContent);

describe('card order', () => {
  it('follows the spec, with and without a landing card', () => {
    const { unmount } = render(<Page session={SESSION.GUEST} />);
    const order = signs();
    expect(order.slice(4, 6)).toEqual(['Standing commitments', 'Shelf']);
    expect(order[0]).toBe('Tuning');
    expect(order[2]).toMatch(/Energy/);
    expect(order.indexOf('Your landing')).toBe(7);
    expect(order[8]).toMatch(/Zones/);
    unmount();
    render(<Page />);
    expect(signs()[7]).toMatch(/Calendar/);
    expect(signs()[8]).toMatch(/Zones/);
  });
});

describe('projects', () => {
  it('goes on the shelf after a confirm naming its sessions, and comes back', () => {
    const p = project();
    const ask = vi.spyOn(window, 'confirm').mockReturnValueOnce(false).mockReturnValue(true);
    render(<Page />);
    fireEvent.click(btn('Put Website on the shelf'));
    expect(s.tasks.filter((t) => t.parentId === p.id)).toHaveLength(2);
    expect(ask.mock.calls[0][0]).toMatch(/· 2h\n.*· 2h/);
    fireEvent.click(btn('Put Website on the shelf'));
    expect(s.tasks.filter((t) => t.parentId === p.id)).toHaveLength(0);
    expect(screen.getByText(/On shelf/)).toBeTruthy();

    fireEvent.click(btn('Bring back Website'));
    fireEvent.change(screen.getByLabelText('Last date'), { target: { value: '2027-01-04' } });
    fireEvent.click(btn('Bring back'));
    expect(screen.getByRole('alert').textContent).toMatch(/after today/);
    fireEvent.change(screen.getByLabelText('Last date'), { target: { value: '2027-01-20' } });
    fireEvent.click(btn('Bring back'));
    expect(lastToast()).toBe('Website · 2 sessions placed');
    expect(screen.getByText(/· Active/)).toBeTruthy();
  });

  it('with nothing left, offers a new one instead', () => {
    const p = project();
    s.tasks.filter((t) => t.parentId === p.id).forEach((t) => { t.completion = 'done'; });
    p.chunking.shelvedAt = 1;
    render(<Page />);
    fireEvent.click(btn('Bring back Website'));
    fireEvent.click(btn('Bring back'));
    fireEvent.click(btn('Add a new one instead'));
    fireEvent.click(btn('Add project'));
    expect(s.tasks.filter((t) => t.chunking)).toHaveLength(2);
  });
});

describe('commitments', () => {
  it('Add on either card opens the new one in the commitments editor, focused', () => {
    s.addCommitment({ title: 'Maths', from: '2026-09-01', until: '2026-12-12' });
    render(<Page />);
    fireEvent.click(btn('Add another commitment like Maths'));
    expect(s.commitments).toHaveLength(2);
    const name = screen.getByLabelText('Commitment name');
    expect(document.activeElement).toBe(name);
    expect(screen.getByLabelText('Commitment start date').value).toBe('2027-01-04');
    fireEvent.click(btn('All commitments'));
    fireEvent.click(screen.getAllByRole('button', { name: 'Add another Maths' })[0]);
    expect(s.commitments).toHaveLength(3);
    expect(document.activeElement).toBe(screen.getByLabelText('Commitment name'));
  });
});

describe('repeats', () => {
  it('adds a session this week at the usual length', () => {
    s.addFixed({
      title: 'Gym', tags: [], startTime: at(0, 7), endTime: at(0, 8),
      recurrence: { periods: [{ windows: [{ day: 'mon', start: '07:00', end: '08:00' }], interval: 1, effectiveFrom: at(0, 0), effectiveUntil: null }], anchorDate: at(0, 0), exceptions: [] },
    });
    render(<Page />);
    fireEvent.click(btn('Add a session of Gym'));
    const card = screen.getByText('Add a session').closest('.cabcard');
    fireEvent.change(within(card).getByLabelText('Day'), { target: { value: '2027-01-06' } });
    fireEvent.click(btn('Add session'));
    expect(lastToast()).toBe('Gym added Wednesday 6 Jan 07:00');
  });
});
