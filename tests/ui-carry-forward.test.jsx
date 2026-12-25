// @vitest-environment jsdom
// Carry forward on screen (design/CARRY-FORWARD-2026-12.md §2).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import App from '../src/App.jsx';
import Cabana from '../src/ui/components/Cabana.jsx';
import { STORAGE_KEY } from '../src/ui/useEngine.js';
import { carriedText, carryCounts } from '../src/ui/format.js';
import { Schedule, resetIds } from '../src/core/index.js';

const at = (d, h = 10, mi = 0) => new Date(2026, 6, 6 + d, h, mi); // d 0 = Mon 6 Jul 2026
const NOW = at(9, 13, 2); // Wed of the next week
let s;
beforeEach(() => {
  localStorage.clear(); localStorage.setItem('sandycay.session', 'guest');
  resetIds(); s = new Schedule({});
  window.matchMedia = () => ({ matches: false, addEventListener() {}, removeEventListener() {} });
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(NOW);
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

const flex = (title, d, over = {}) => s.addFlexible({ title, tags: [], startTime: at(d), endTime: at(d, 11), ...over });
const fix = (title, d, over = {}) => s.addFixed({ title, tags: [], startTime: at(d), endTime: at(d, 11), ...over });
const press = (name) => fireEvent.click(screen.getByRole('button', { name }));
const start = ({ past = true } = {}) => {
  localStorage.setItem(STORAGE_KEY, JSON.stringify(s.toJSON()));
  render(<App />);
  if (past) press('Previous week');
};
const wrap = () => { press('Week menu'); press('Wrap up week'); };
const panel = () => screen.queryByRole('complementary', { name: 'Carry forward' });
const row = (name) => within(panel()).getByRole('radiogroup', { name });
const choose = (name, choice) => fireEvent.click(within(row(name)).getByRole('radio', { name: choice }));
const chosen = (name) => within(row(name)).getAllByRole('radio').find((r) => r.checked).parentElement.textContent;
const go = () => panel().querySelector('.carrygo');
const toast = () => document.querySelector('.toastwrap')?.textContent || '';
const banner = () => screen.queryByRole('button', { name: 'Carry forward' });
const sign = () => document.querySelector('.weeksign');

describe('carry forward', () => {
  it('asks from the banner, starts on Move and Leave, and says what it will do', () => {
    flex('Read', 0); flex('Laundry', 1); fix('Dentist', 2);
    start();
    press('Carry forward');
    expect(document.activeElement).toBe(panel());
    expect(panel().textContent).toContain('Into Jul 13 – 19');
    expect([chosen(/^Read, Mon, Jul 6/), chosen(/^Dentist/)]).toEqual(['Move', 'Leave']);
    expect(go().textContent).toBe('Move 2, leave 1');
    choose(/^Laundry/, 'Did it');
    expect(go().textContent).toBe('Move 1, leave 1, mark 1 done');
    fireEvent.click(go());
    expect(panel()).toBeNull();
    expect(toast()).toContain('Moved 1, left 1, marked 1 done');
    expect(banner()).toBeNull(); // everything is settled
    expect(document.activeElement).toBe(sign());
  });

  it('from Wrap: Escape and the close button change nothing and give the focus back', () => {
    flex('Read', 0);
    start();
    const before = document.querySelector('.grid').textContent;
    wrap();
    fireEvent.keyDown(window, { key: 'Escape' });
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(screen.getByRole('button', { name: 'Week menu' }));
    press('Carry forward');
    press('Close panel');
    expect(document.activeElement).toBe(banner());
    expect(document.querySelector('.grid').textContent).toBe(before);
    press('Carry forward');
    expect(chosen(/^Read/)).toBe('Move');
  });

  it('the box locks every fixed row but keeps "Did it", and unticking brings the answers back', () => {
    fix('A', 0); fix('B', 1); fix('C', 2);
    start();
    press('Carry forward');
    choose(/^A/, 'Move'); choose(/^B/, 'Did it');
    const box = within(panel()).getByRole('checkbox', { name: 'Do this for all fixed appointments' });
    fireEvent.click(box);
    expect(['A', 'B', 'C'].map((n) => chosen(new RegExp(`^${n}`)))).toEqual(['Leave', 'Did it', 'Leave']);
    expect(within(panel()).getAllByRole('radio').every((r) => r.disabled)).toBe(true);
    expect(go().textContent).toBe('Leave 2, mark 1 done');
    fireEvent.click(box);
    expect(['A', 'B', 'C'].map((n) => chosen(new RegExp(`^${n}`)))).toEqual(['Move', 'Did it', 'Leave']);
    fireEvent.click(box);
    fireEvent.click(go());
    expect(banner()).toBeNull();
  });

  it('opens no list for a missed deadline alone, flags it, and keeps "Let them go"', () => {
    flex('Late', 0, { deadline: at(3) });
    start();
    press('Carry forward');
    expect(panel()).toBeNull();
    expect(toast()).toContain('1 missed its deadline');
    press('Let them go');
    expect(banner()).toBeNull();
  });

  it('Wrap with nothing to ask says so, and no banner shows for what is settled', () => {
    flex('Left', 0, { leftOn: '2026-07-06' }); flex('Wash', 1, { routineId: 'r', stepIndex: 0 });
    s.config.carry = { leaveFixed: true }; fix('Dentist', 2);
    start();
    expect(banner()).toBeNull();
    wrap();
    expect(panel()).toBeNull();
    expect(toast()).toContain('Nothing to carry forward');
  });

  it('closes when the week changes or something else opens, and leaves the focus alone', () => {
    flex('Read', 0);
    start();
    press('Carry forward');
    const next = screen.getByRole('button', { name: 'Next week' });
    next.focus(); fireEvent.click(next);
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(next);
    press('Previous week');
    expect(panel()).toBeNull();
    press('Carry forward');
    const find = screen.getByRole('button', { name: 'Find times' });
    find.focus(); fireEvent.click(find);
    expect(panel()).toBeNull();
    expect(document.activeElement).toBe(find);
    press('Carry forward');
    press('Cabana settings'); press('Back to week');
    expect(panel()).toBeNull();
  });

  it('uses the time of the press, and names the week when it is no longer the one shown', () => {
    flex('Read', 0);
    start();
    press('Carry forward');
    vi.setSystemTime(at(14, 9, 1)); // left open until the following Monday
    fireEvent.click(go());
    expect(toast()).toContain('Moved 1 to Jul 20 – 26');
  });

  it('gives way to the rating panel when a listed task is ticked, and then lists the rest', () => {
    flex('Read', 0); flex('Laundry', 1);
    start();
    press('Carry forward');
    press('Mark "Read" done');
    expect(panel()).toBeNull();
    press('Carry forward');
    expect(within(panel()).getAllByRole('radiogroup')).toHaveLength(1);
  });
});

describe('the setting and the words', () => {
  it('the Cabana switch turns the question off and on, leaving no trace', () => {
    const before = JSON.stringify(s.toJSON());
    const view = () => <Cabana sched={s} mutate={(fn) => fn(s)} weekStart={at(0)} onBack={() => {}} onReplace={() => {}} onReset={() => {}} showToast={() => {}} />;
    const { rerender } = render(view());
    const sw = () => screen.getByRole('switch', { name: 'Ask about past fixed appointments when carrying forward' });
    expect(sw().getAttribute('aria-checked')).toBe('true');
    fireEvent.click(sw()); rerender(view());
    expect([sw().getAttribute('aria-checked'), s.config.carry]).toEqual(['false', { leaveFixed: true }]);
    fireEvent.click(sw());
    expect(JSON.stringify(s.toJSON())).toBe(before);
  });

  it('leaves out zeros', () => {
    const words = [['move'], ['leave'], ['mark', ' done']];
    expect([carryCounts(words, [4, 2, 1]), carryCounts(words, [0, 0, 3]), carryCounts(words, [0, 1, 0])]).toEqual(['Move 4, leave 2, mark 1 done', 'Mark 3 done', 'Leave 1']);
    const say = (carried, left, done, missed, gone) => carriedText({ carried: Array(carried), left: Array(left), done: Array(done), missedDeadline: Array(missed), gone });
    expect([say(4, 2, 1, 1, 1), say(0, 0, 0, 2, 0), say(0, 0, 0, 0, 1), say(0, 0, 0, 0, 0)]).toEqual([
      'Moved 4, left 2, marked 1 done · 1 missed its deadline · 1 had changed', '2 missed their deadline', '1 had changed', 'Nothing to carry forward',
    ]);
  });
});
