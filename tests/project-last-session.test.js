// A project's last session has to end before the project's own deadline.
import { describe, it, expect, beforeEach } from 'vitest';
import { Schedule, resetIds } from '../src/core/index.js';

const at = (d, h = 0) => new Date(2027, 0, 4 + d, h); // d=0 is Mon 4 Jan 2027
const build = (total, fromDay, untilDay, now = at(0, 7)) => new Schedule({}).addProject({
  title: 'P', now, chunking: { totalMinutes: total, minChunk: 60, maxChunk: 120, range: { from: at(fromDay), until: at(untilDay) } },
});
beforeEach(() => resetIds());

describe('the last session of a project', () => {
  for (const [total, from, until] of [[240, 0, 10], [360, 1, 4], [480, 0, 2], [600, 0, 13]]) {
    it(`${total / 60}h over ${until - from} days ends in time, unflagged`, () => {
      const { parent, children } = build(total, from, until);
      expect(children.reduce((n, t) => n + t.getDuration(), 0)).toBe(total);
      expect(children.filter((t) => t.endTime > at(until) || t.schedulingWarning)).toEqual([]);
      expect(parent.schedulingWarning).toBe(false);
    });
  }
  it('still flags work there is truly no time for, and never loses it', () => {
    const { parent, children } = build(240, 0, 0);
    expect(children.reduce((n, t) => n + t.getDuration(), 0)).toBe(240);
    expect(parent.schedulingWarning).toBe(true);
  });
});
