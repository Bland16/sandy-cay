// @vitest-environment jsdom
// The tidy review: nothing changes before a backup, and only what is ticked goes.
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { render, cleanup, screen, fireEvent } from '@testing-library/react';
import { Schedule, resetIds } from '../src/core/index.js';
import Cabana from '../src/ui/components/Cabana.jsx';

const at = (m, d, h = 9) => new Date(2026, m - 1, d, h);
let s; let toast;

const once = (title, start, extra = {}) => Object.assign(
  s.addFixed({ title, tags: ['x'], startTime: start, endTime: new Date(start.getTime() + 3600000) }), extra,
);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'], now: at(12, 24, 17) });
  resetIds();
  s = new Schedule({});
  toast = vi.fn();
  for (let w = 0; w < 3; w += 1) for (let d = 0; d < 3; d += 1) once(`Done ${w}${d}`, at(9, 21 + 7 * w + d), { completion: 'done' });
  once('Missed exam', at(11, 2)); once('Missed talk', at(11, 9));
  s.addFixed({
    title: 'Lecture', startTime: at(9, 21, 12), endTime: at(9, 21, 13),
    recurrence: { periods: [{ windows: [{ day: 'mon', start: '12:00', end: '13:00' }], interval: 1, effectiveFrom: at(9, 21, 0), effectiveUntil: null }], anchorDate: at(9, 21, 0), exceptions: [] },
  });
  URL.createObjectURL = vi.fn(() => 'blob:x'); URL.revokeObjectURL = vi.fn();
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
});
afterEach(() => { cleanup(); vi.useRealTimers(); vi.restoreAllMocks(); });

const open = () => {
  render(<Cabana sched={s} mutate={(fn) => fn(s)} weekStart={at(12, 21, 0)} onBack={() => {}} onReplace={() => {}} onReset={() => {}} showToast={toast} />);
  fireEvent.click(screen.getByRole('button', { name: 'Tidy weeks you were away' }));
};
const titles = () => s.tasks.map((t) => t.title);

describe('tidy review', () => {
  it('prefills the dates, and removes only ticked items, only after a backup', () => {
    open();
    expect(screen.getByLabelText('First day away').value).toBe('2026-10-08');
    expect(screen.getByLabelText('Last day away').value).toBe('2026-12-23');
    expect(screen.queryByRole('button', { name: /tidy now/ })).toBeNull();
    fireEvent.click(screen.getByRole('checkbox', { name: /Missed talk/ }));
    fireEvent.click(screen.getByRole('button', { name: 'Save backup' }));
    expect(titles()).toContain('Missed exam');
    fireEvent.click(screen.getByRole('button', { name: /tidy now/ }));
    expect(titles()).not.toContain('Missed exam');
    expect(titles()).toContain('Missed talk');
    expect(toast).toHaveBeenLastCalledWith('Removed 1 task · ended 1 repeat');
  });

  it('a failed backup leaves the tidy button out of reach', () => {
    URL.createObjectURL = () => { throw new Error('no'); };
    open();
    fireEvent.click(screen.getByRole('button', { name: 'Save backup' }));
    expect(screen.queryByRole('button', { name: /tidy now/ })).toBeNull();
    expect(titles()).toContain('Missed exam');
  });

  it('refuses blank, reversed and not-yet-over dates, and lists nothing', () => {
    open();
    const set = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
    for (const [a, b, msg] of [['', '2026-12-01', /Choose/], ['0020-12-01', '2026-12-01', /Finish typing/], ['2026-12-02', '2026-12-01', /after the last/], ['2026-12-01', '2026-12-24', /before today/]]) {
      set('First day away', a); set('Last day away', b);
      expect(screen.getByRole('status').textContent).toMatch(msg);
      expect(screen.queryByRole('button', { name: 'Save backup' })).toBeNull();
      expect(screen.queryByText('Missed exam')).toBeNull();
    }
  });

  it('changing a date after the backup asks for another', () => {
    open();
    fireEvent.click(screen.getByRole('button', { name: 'Save backup' }));
    fireEvent.change(screen.getByLabelText('First day away'), { target: { value: '2026-11-05' } });
    expect(screen.queryByRole('button', { name: /tidy now/ })).toBeNull();
  });

  it('a repeat picked up again starts unticked and says so', () => {
    const t = s.tasks.find((x) => x.title === 'Lecture');
    t.occurrenceData = { '2026-12-28': { completion: 'done' } };
    open();
    const box = screen.getByRole('checkbox', { name: /Lecture.*picked up again/ });
    expect(box.checked).toBe(false);
    fireEvent.click(box);
    expect(box.checked).toBe(true);
  });
});
