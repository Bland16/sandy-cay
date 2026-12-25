// The data promises of design/REVIVAL-2026-12.md §1 and §7.
import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import { Schedule, planTidy, applyTidy } from '../src/core/index.js';
import { libraryFrom, libraryGate, applyLibrary } from '../src/core/googleLibrary.js';
import { taskHash } from '../src/core/syncPlan.js';

// Written by the build before this work (cba6e20); every item is invented.
const saved = readFileSync(new URL('./fixtures/save-before-revival.json', import.meta.url), 'utf8').trim();
const load = () => Schedule.fromJSON(JSON.parse(saved));

describe('a schedule that uses none of the new features', () => {
  it('saves byte for byte as it did before them', () => {
    expect(JSON.stringify(load().toJSON())).toBe(saved);
  });
});

describe('two devices, one tidied', () => {
  it('the other adopts it, with no conflict, and then they agree', () => {
    const [a, b] = [load(), load()];
    const lib = (s) => libraryFrom(s.toJSON());
    const lastSynced = taskHash(lib(b));
    applyTidy(a, planTidy(a, '2026-09-14', '2026-10-04'));
    const gate = () => libraryGate({ local: lib(b), remote: lib(a), libHash: lastSynced });
    expect(gate().action).toBe('adopt');
    applyLibrary(b, lib(a));
    expect(b.config.history.inactiveSpans).toEqual([{ first: '2026-09-14', last: '2026-10-04' }]);
    expect(gate().action).toBe('agree');
  });
});
