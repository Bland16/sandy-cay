// @vitest-environment jsdom
// The week menu's "Protect time…" form, its list, and the band it draws.
import { describe, it, expect, afterEach, vi } from 'vitest';
import { render, cleanup, screen, fireEvent } from '@testing-library/react';
import { Schedule, protectTime } from '../src/core/index.js';
import TopBar from '../src/ui/components/TopBar.jsx';
import { protectedBands } from '../src/ui/layout.js';

const at = (d, h = 0) => new Date(2027, 0, 4 + d, h);
afterEach(cleanup);

const open = (s) => {
  const onProtect = vi.fn(); const onUnprotect = vi.fn(); const noop = () => {};
  render(<TopBar sched={s} weekStart={at(0)} onSelect={noop} onPrev={noop} onNext={noop} onToday={noop} onJump={noop} onReoptimize={noop} onWrapUp={noop} onWrapReport={noop} onBlock={noop} onProtect={onProtect} onUnprotect={onUnprotect} />);
  fireEvent.click(screen.getByLabelText('Week menu'));
  fireEvent.click(screen.getByText(/Protect time/));
  return { onProtect, onUnprotect };
};

describe('protect time form', () => {
  it('protects whole grid days, and refuses an end before the start', () => {
    const { onProtect } = open(new Schedule({}));
    fireEvent.change(screen.getByLabelText('To day'), { target: { value: '2027-01-02' } });
    fireEvent.click(screen.getByRole('button', { name: 'Protect' }));
    expect(onProtect).not.toHaveBeenCalled();
    expect(screen.getByRole('alert').textContent).toMatch(/after the start/);
    fireEvent.change(screen.getByLabelText('To day'), { target: { value: '2027-01-06' } });
    fireEvent.click(screen.getByRole('button', { name: 'Protect' }));
    expect(onProtect).toHaveBeenCalledWith({ start: at(0, 5), end: at(3, 5) });
  });

  it('takes focus on opening and hands it back on closing', () => {
    open(new Schedule({}));
    expect(document.activeElement).toBe(screen.getByRole('group', { name: 'Protect time' }));
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    expect(document.activeElement).toBe(screen.getByLabelText('Week menu'));
  });

  it("lists this week's spans only, each with its own Clear", () => {
    const s = new Schedule({});
    protectTime(s, at(1, 5), at(2, 5)); protectTime(s, at(9, 5), at(10, 5));
    const { onUnprotect } = open(s);
    const clears = screen.getAllByRole('button', { name: /^Clear / });
    expect(clears).toHaveLength(1);
    fireEvent.click(clears[0]);
    expect(onUnprotect).toHaveBeenCalledWith({ start: at(1, 5), end: at(2, 5) });
  });

  it('cuts a long span across the columns it crosses', () => {
    const spans = [{ start: at(0, 14), end: at(1, 7) }];
    expect(protectedBands(spans, at(0), 5, 10)).toMatchObject([{ top: 90, height: 150 }]);
    expect(protectedBands(spans, at(1), 5, 10)).toMatchObject([{ top: 0, height: 20 }]);
    expect(protectedBands(spans, at(2), 5, 10)).toEqual([]);
  });
});
