// @vitest-environment jsdom
// Events, travel and places on screen (design/EVENTS-2026-12.md §2-§6).
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { useState } from 'react';
import { render, cleanup, screen, fireEvent, within } from '@testing-library/react';
import { Schedule, resetIds, placeTimedActivity, travelFor, formatHHMM } from '../src/core/index.js';
import WhatToDoPanel from '../src/ui/components/panels/WhatToDoPanel.jsx';
import TaskPanel from '../src/ui/components/panels/TaskPanel.jsx';
import ActivityEditor from '../src/ui/components/ActivityEditor.jsx';
import { timesText } from '../src/ui/format.js';

const at = (d, h = 9, mi = 0) => new Date(2027, 0, 4 + d, h, mi); // Mon 4 Jan 2027
const NOW = at(0, 9);
let s; let toast; let gap;
beforeEach(() => {
  resetIds(); s = new Schedule({}); toast = vi.fn(); gap = vi.fn();
  vi.useFakeTimers({ toFake: ['Date'] }); vi.setSystemTime(NOW);
});
afterEach(() => { cleanup(); vi.useRealTimers(); });

function Host({ children }) {
  const [, setV] = useState(0);
  return children((fn) => { const r = fn(s); setV((v) => v + 1); return r; });
}
const add = (over = {}) => s.addActivity({ label: 'Class', tags: [], travelMin: 45, place: 'Hall & Co, Park St', notes: 'Bring water', times: [{ day: 'mon', start: '18:00', end: '21:00' }], ...over });
const change = (label, value) => fireEvent.change(screen.getByLabelText(label), { target: { value } });

describe('Something To Do', () => {
  const panel = (now = NOW) => render(<Host>{(mutate) => <WhatToDoPanel sched={s} now={now} mutate={mutate} onOpenTask={() => {}} onClose={() => {}} showToast={toast} />}</Host>);
  const comingUp = () => screen.queryByRole('region', { name: 'Coming up' });

  it('says when to leave and where, and books both', () => {
    add();
    panel();
    expect(screen.getByText('Mon 18:00–21:00 · Hall & Co, Park St')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Add it — leave 17:15' }));
    expect(s.tasks.map((t) => t.title)).toEqual(['Class', 'Travel to Class']);
  });

  it('Coming up: adds a session, keeps focus on its row, and names what moved', () => {
    add({ times: [{ day: 'wed', start: '18:00', end: '21:00' }] });
    s.addFlexible({ title: 'Reading', tags: [], startTime: at(2, 17), endTime: at(2, 18), completion: null });
    panel();
    const row = within(comingUp()).getByRole('listitem');
    expect(row.textContent).toContain('18:00–21:00 · Hall & Co, Park St · leave 17:15 · would move Reading');
    fireEvent.click(within(row).getByRole('button', { name: 'Add Class, Wed, Jan 6' }));
    expect(toast.mock.calls[0][0]).toBe('Class → Wed 18:00–21:00 · moved Reading');
    expect(row.textContent).toContain('on your calendar');
    expect(within(row).queryByRole('button')).toBeNull();
    expect(document.activeElement).toBe(row);
  });

  it('Coming up: no button when something fixed is in the way; hidden by the todos filter, and when empty', () => {
    panel();
    expect(comingUp()).toBeNull();
    cleanup();
    add({ times: [{ day: 'wed', start: '18:00', end: '21:00' }] });
    s.addFixed({ title: 'Dentist', tags: [], startTime: at(2, 20), endTime: at(2, 21) });
    s.addTodo({ label: 'Email' });
    panel();
    expect(comingUp().textContent).toContain('in the way: Dentist');
    expect(within(comingUp()).queryByRole('button')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /^Todos/ }));
    expect(comingUp()).toBeNull();
  });

  it('an open-hours place shows its hours today', () => {
    add({ label: 'Museum', openHours: true, durationMin: 30, durationMax: 60 , times: [{ day: 'mon', start: '09:30', end: '17:00' }] });
    panel();
    expect(screen.getByText(/^Open Mon 09:30–17:00 · Hall & Co, Park St/)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Do it now/ }));
    expect(s.tasks).toHaveLength(2);
  });
});

describe('the task panel', () => {
  const open = (which) => render(<Host>{(mutate) => <TaskPanel task={which} sched={s} mutate={mutate} weekStart={at(0, 0)} onClose={() => {}} showToast={toast} onGapFreed={gap} />}</Host>);
  const span = (t) => `${formatHHMM(t.startTime)}-${formatHHMM(t.endTime)}`;
  let task; let travel;
  beforeEach(() => { ({ task } = placeTimedActivity(s, add().id, NOW)); travel = travelFor(s, task.id); });

  it('shows leaving, arriving, hours, place and notes, for either block', () => {
    for (const t of [task, travel]) {
      open(t);
      const text = document.querySelector('.outinginfo').textContent;
      expect(text).toContain('Leave 17:15 · arrive 18:00');
      expect(text).toContain('Runs Mon 18:00–21:00');
      expect(text).toContain('Bring water');
      expect(screen.getByRole('link', { name: /Map of Hall/ }).getAttribute('href')).toBe('https://www.google.com/maps/search/?api=1&query=Hall%20%26%20Co%2C%20Park%20St');
      cleanup();
    }
  });

  it('a typed start applies when finished with, and moves the other block; Escape drops it', () => {
    open(travel);
    const start = screen.getByLabelText('Start');
    fireEvent.change(start, { target: { value: '01:00' } });
    fireEvent.change(start, { target: { value: '19:00' } });
    expect(span(travel)).toBe('17:15-18:00');
    fireEvent.keyDown(start, { key: 'Enter' });
    expect([span(travel), span(task)]).toEqual(['19:00-19:45', '19:45-21:00']);
    fireEvent.change(start, { target: { value: '12:00' } });
    fireEvent.keyDown(start, { key: 'Escape' });
    fireEvent.blur(start);
    expect(span(travel)).toBe('19:00-19:45');
  });

  it('length: travel keeps its end, the slider applies when let go, and buttons at once', () => {
    open(travel);
    const number = screen.getByLabelText('Duration in minutes');
    fireEvent.change(number, { target: { value: '20' } });
    fireEvent.blur(number);
    expect([span(travel), span(task)]).toEqual(['17:40-18:00', '18:00-21:00']);
    cleanup();
    open(task);
    const slider = screen.getByLabelText('Duration');
    fireEvent.change(slider, { target: { value: '60' } });
    fireEvent.change(slider, { target: { value: '120' } });
    expect(span(task)).toBe('18:00-21:00');
    fireEvent.pointerUp(slider);
    expect(span(task)).toBe('18:00-20:00');
    fireEvent.click(screen.getByRole('button', { name: '1h' }));
    expect(span(task)).toBe('18:00-19:00');
  });

  it('says why a time is refused, and changes nothing', () => {
    s.addFixed({ title: 'Dentist', tags: [], startTime: at(0, 12), endTime: at(0, 13) });
    open(task);
    const start = screen.getByLabelText('Start');
    fireEvent.change(start, { target: { value: '12:00' } });
    fireEvent.blur(start);
    expect(toast).toHaveBeenCalledWith('Conflicts with fixed: Dentist');
    expect(span(task)).toBe('18:00-21:00');
    expect(start.value).toBe('18:00');
  });

  it('finds another time for the two together', () => {
    open(travel);
    fireEvent.click(screen.getByRole('button', { name: /Find another time/ }));
    const slots = [...document.querySelectorAll('.slot')];
    expect(slots.length).toBeGreaterThan(0);
    fireEvent.click(slots[0]);
    expect(travel.endTime).toEqual(task.startTime);
    expect(formatHHMM(travel.startTime)).not.toBe('17:15');
  });

  it('offers neither block a repeat, and travel no name, rating or copy', () => {
    open(task);
    expect(screen.queryByRole('button', { name: /Make repeating/ })).toBeNull();
    expect(screen.getByRole('button', { name: 'Duplicate' })).toBeTruthy();
    cleanup();
    open(travel);
    for (const gone of ['How did it fit?', 'Tags', 'Title', 'Duplicate', 'Recurrence']) expect(screen.queryByText(gone)).toBeNull();
  });

  it('deleting the event deletes both, and offers the time as one', () => {
    open(task);
    fireEvent.click(screen.getByRole('button', { name: 'Delete' }));
    fireEvent.click([...screen.getAllByRole('button', { name: /delete|yes/i })].pop());
    expect(s.tasks).toEqual([]);
    expect(gap.mock.calls[0][0]).toEqual({ start: at(0, 17, 15), end: at(0, 21) });
  });
});

describe('the editor', () => {
  let a;
  const edit = (over) => { a = s.addActivity({ label: 'Class', ...over }); render(<Host>{(mutate) => <ActivityEditor sched={s} mutate={mutate} activityId={a.id} onBack={() => {}} />}</Host>); };
  const addTime = () => fireEvent.click(screen.getByRole('button', { name: /Add a time/ }));

  it('certain weeks: held until one is ticked', () => {
    edit();
    addTime();
    change('Time 1 start', '19:30'); change('Time 1 end', '22:00');
    change('Time 1 day', 'thu'); change('Time 1 repeats', 'weeks');
    expect(screen.getByText('Saved once a week is ticked.')).toBeTruthy();
    expect(a.times).toEqual([{ day: 'thu', start: '19:30', end: '22:00' }]);
    fireEvent.click(screen.getByLabelText('4th')); fireEvent.click(screen.getByLabelText('2nd'));
    expect(a.times).toEqual([{ day: 'thu', start: '19:30', end: '22:00', weeks: [2, 4] }]);
    expect(timesText(a)).toBe('2nd & 4th Thu 19:30–22:00');
  });

  it('one date: held until the year is typed in full', () => {
    edit();
    addTime();
    change('Time 1 repeats', 'date'); change('Time 1 start', '19:30'); change('Time 1 end', '22:00');
    change('Time 1 date', '0202-02-01');
    expect(screen.getByText('Saved once the date is set.')).toBeTruthy();
    expect(a.dates).toBeNull();
    change('Time 1 date', '2027-02-01');
    expect(a.dates).toEqual([{ date: '2027-02-01', start: '19:30', end: '22:00' }]);
    expect(timesText(a)).toBe('Mon, Feb 1 19:30–22:00');
  });

  it('first and last date: held while they are the wrong way round or half typed', () => {
    edit({ timesFrom: '2027-01-10', timesUntil: '2027-02-10' });
    change('first date (optional)', '2027-03-01');
    expect(screen.getByRole('status').textContent).toBe('Saved once the first date is before the last.');
    // Half a date reads as '' in a browser, and must not erase the saved one.
    const until = screen.getByLabelText('last date (optional)');
    const savedUntil = s.activities[0].timesUntil;
    Object.defineProperty(until, 'validity', { configurable: true, value: { badInput: true } });
    fireEvent.change(until, { target: { value: '' } });
    expect([s.activities[0].timesUntil, screen.getByRole('status').textContent]).toEqual([savedUntil, 'Saved once the date is typed in full.']);
    const from = screen.getByLabelText('first date (optional)');
    const savedFrom = s.activities[0].timesFrom;
    change('first date (optional)', '2027-01-02'); // the other one is still half typed
    expect([s.activities[0].timesUntil, s.activities[0].timesFrom]).toEqual([savedUntil, savedFrom]);
    fireEvent.change(from, { target: { value: savedFrom || '' } });
    delete until.validity; // the rest of it cleared too: '' before and after, so no change event
    fireEvent.keyUp(until, { key: 'Backspace' });
    expect([s.activities[0].timesUntil, screen.queryByRole('status')]).toEqual([null, null]);
    change('last date (optional)', savedUntil);
    change('first date (optional)', '0020-01-01');
    expect(screen.getByRole('status').textContent).toBe('Saved once the year is typed in full.');
    expect([a.timesFrom, a.timesUntil]).toEqual(['2027-01-10', '2027-02-10']);
    change('first date (optional)', '');
    expect([a.timesFrom, a.timesUntil]).toEqual([null, '2027-02-10']);
  });

  it('open hours: brings back the length and hides the cutoff', () => {
    edit({ times: [{ day: 'thu', start: '17:00', end: '21:00' }] });
    expect(screen.getByLabelText('stop offering').value).toBe('');
    expect(screen.queryByLabelText('Class minimum minutes')).toBeNull();
    fireEvent.click(screen.getByLabelText(/Open hours/));
    expect(a.openHours).toBe(true);
    expect(screen.queryByLabelText('stop offering')).toBeNull();
    expect(screen.getByLabelText('Class minimum minutes')).toBeTruthy();
    expect(timesText(a)).toBe('open Thu 17:00–21:00');
  });

  it('travel, place and notes', () => {
    edit();
    change('travel before', '45');
    for (const [label, value] of [['place and stop', ' Hall '], ['notes', 'Shoes']]) { change(label, value); fireEvent.blur(screen.getByLabelText(label)); }
    expect(a).toMatchObject({ travelMin: 45, place: 'Hall', notes: 'Shoes' });
  });
});
