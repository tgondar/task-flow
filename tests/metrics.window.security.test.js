'use strict';
// Security tests for the run window (run corrigir-achados-low, T6, A6): runWindowOf/inRunWindow
// read state.json and loop rows, both repository data a clone can plant. Hostile values must
// give null ends or false, never a throw, never a prototype lookup, never a planted row counted.
// Pure functions: nothing is written, so no HOME redirection is needed.

const metrics = require('../plugin/scripts/metrics.js');
const { runWindowOf, inRunWindow } = metrics;

let failed = 0;
function check(name, ok, detail) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${name}${ok || detail === undefined ? '' : ` -- ${detail}`}`);
  if (!ok) failed++;
}

const NOW = Date.parse('2026-11-29T12:00:00Z');
const START = '2026-11-29T09:00:00Z';
const END = '2026-11-29T10:00:00Z';
const done = (extra) => ({ phase: 'done', status: 'done', startedAt: START, phaseChangedAt: END, ...extra });
const J = (v) => JSON.stringify(v);

// --- hostile phaseChangedAt / startedAt values: never a number from them ---
for (const [label, bad] of [
  ['number', Date.parse(END)], ['non-ISO', 'tomorrow'], ['huge string', '2'.repeat(100000)],
  ['date-only', '2026-11-29'], ['object', { toString: () => END }], ['array', [END]],
  ['overflowing ISO', '2026-13-45T99:99:99Z'],
]) {
  check(`phaseChangedAt ${label}: done run has no end`, runWindowOf(done({ phaseChangedAt: bad }), NOW).endMs === null);
  check(`startedAt ${label}: no start`, runWindowOf(done({ startedAt: bad }), NOW).startMs === null);
}

// --- prototype: a value only on the prototype never counts ---
{
  const s = JSON.parse('{"__proto__": {"phase": "done", "phaseChangedAt": "2030-01-01T00:00:00Z", "startedAt": "2000-01-01T00:00:00Z"}}');
  const w = runWindowOf(s, NOW);
  check('__proto__ keys are not the state fields', w.startMs === null && w.endMs === NOW, J(w));
  const inherited = Object.create({ phase: 'done', phaseChangedAt: '2030-01-01T00:00:00Z' });
  check('inherited phase/phaseChangedAt are ignored', runWindowOf(inherited, NOW).endMs === NOW);
  const row = Object.create({ startedAt: '2026-11-29T09:30:00Z' });
  check('inherited row startedAt does not count', inRunWindow(row, runWindowOf(done(), NOW)) === false);
}

// --- getters that throw: never a throw out ---
{
  const evil = { get phase() { throw new Error('x'); } };
  let ok = true;
  try { runWindowOf(evil, NOW); inRunWindow({ get startedAt() { throw new Error('y'); } }, { startMs: 0, endMs: 1 }); } catch { ok = false; }
  check('throwing getters never escape', ok);
}

// --- planted rows against a valid done window (A6) ---
{
  const w = runWindowOf(done(), NOW);
  const at = (startedAt) => inRunWindow({ startedAt }, w);
  check('row after phaseChangedAt does not count', !at('2026-11-29T10:00:01Z'));
  check('far-future row does not count', !at('9999-12-31T23:59:59Z'));
  check('far-past row does not count', !at('0001-01-01T00:00:00Z'));
  check('row startedAt as number does not count', !inRunWindow({ startedAt: Date.parse('2026-11-29T09:30:00Z') }, w));
  check('row startedAt huge string does not count', !at('2026-11-29T09:30:00Z' + ' '.repeat(100000)));
}

// --- inverted window: nothing inside, and runWindow's no-window guard sees it ---
{
  const w = runWindowOf(done({ startedAt: END, phaseChangedAt: START }), NOW);
  check('inverted window: startMs > endMs', w.startMs > w.endMs, J(w));
  check('inverted window counts no row', !inRunWindow({ startedAt: '2026-11-29T09:30:00Z' }, w) && !inRunWindow({ startedAt: START }, w) && !inRunWindow({ startedAt: END }, w));
}

// --- lead: a done run with no valid end (endMs null) - see the plan log, "Segurança T6".
// runWindow (time, summary) refuses it as no-window; only unmeasuredLoops' count and the page
// (T7) see the open end. Recorded here so a change to that contract is a visible decision.
check('done run without valid end: endMs null (summary/time refuse it as no-window)', runWindowOf(done({ phaseChangedAt: undefined }), NOW).endMs === null);

if (failed) { console.error(`${failed} failed`); process.exit(1); }
console.log('all passed');
