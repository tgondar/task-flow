#!/usr/bin/env node
// Security tests for run corrigir-achados-low T5: closeRun now runs the loop step on every
// already-closed close, and recordLoops skips the starts that already have a taskflow row of
// THIS run. A cloned repository can plant both files it reads - <stateDir>/<run>/loop-events.jsonl
// and <stateDir>/loops.jsonl - so: thousands of planted starts must stay inside the close budget
// on the first close AND on every repeat; a repeat writes no key twice; rows of another run or
// another source with the same agent id never count as "this loop is measured"; hostile lines
// (__proto__, broken JSON) are skipped; a history that is a folder or a link is never written
// and the close still answers already-closed. Everything under a throwaway HOME.
//
// Run: node tests/metrics.reclose.security.test.js

const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'taskflow-reclose-'));
process.env.HOME = TEST_HOME;
process.env.USERPROFILE = TEST_HOME;
process.env.LOCALAPPDATA = TEST_HOME;
process.env.XDG_STATE_HOME = TEST_HOME;
delete process.env.TASK_FLOW_METRICS;
delete process.env.TASK_FLOW_GATE;

let passed = 0;
const failures = [];
function check(name, condition, detail) {
  if (condition) { passed += 1; console.log(`  ok  ${name}`); }
  else { failures.push(name); console.log(`FAIL  ${name}${detail ? ` - ${String(detail).slice(0, 300)}` : ''}`); }
}

const metrics = require('../plugin/scripts/metrics.js');
const { closeRun, unmeasuredLoops, readLoops } = metrics;

const PROJECT = path.join(TEST_HOME, 'work', 'proj');
const STATE = path.join(PROJECT, '.claude', 'task-flow');
const SLUG = 'my-run';
const EVENTS = path.join(STATE, SLUG, 'loop-events.jsonl');
const LOOPS = path.join(STATE, 'loops.jsonl');
const put = (file, content) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content)); };
const start = (agent) => ({ v: 1, kind: 'start', agent, type: 'general-purpose', phase: 'build', task: 'T1', at: '2026-01-01T10:00:00.000Z' });
const text = () => (fs.existsSync(LOOPS) && fs.statSync(LOOPS).isFile() ? fs.readFileSync(LOOPS, 'utf8') : '');
const rows = () => text().split('\n').filter(Boolean);
const parsed = () => rows().map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
const keys = () => parsed().map((r) => `${r.source}|${r.run}|${r.id}`);
const close = () => closeRun({ projectDir: PROJECT, slug: SLUG, env: {} });
const timed = (fn) => { const t = Date.now(); const r = fn(); return [r, Date.now() - t]; };

function doneRun(events) {
  fs.rmSync(PROJECT, { recursive: true, force: true });
  put(path.join(PROJECT, '.claude', 'task-flow.json'), { docsDir: 'docs', language: 'EN', tasksFile: 'tasks.md' });
  put(path.join(PROJECT, 'docs', 'tasks.md'), '# tasks\n');
  put(path.join(PROJECT, 'docs', 'plans', 'p.plan.md'), '# Plan\n\n## T1 · first\n- [x] **Done** — built\n');
  put(path.join(STATE, SLUG, 'state.json'), {
    task: SLUG, mode: 'auto', phase: 'done', status: 'done', approvedBy: 'x', created: '2026-01-01',
    updated: '2026-01-01T13:00:00Z', phaseChangedAt: '2026-01-01T13:00:00Z', startedAt: '2026-01-01T09:00:00Z',
    size: { points: 3 }, artifacts: { plan: 'plans/p.plan.md' },
  });
  put(EVENTS, events);
}

// --- 1. a planted loop-events.jsonl at its 1 MiB ceiling: thousands of starts ---------------
{
  const lines = [];
  let size = 0;
  for (let i = 0; size < 1024 * 1024 - 200; i += 1) {
    const line = `${JSON.stringify(start(`a${String(i).padStart(7, '0')}`))}\n`;
    size += line.length;
    lines.push(line);
  }
  doneRun(`${lines.join('')}{"__proto__":{"kind":"start"}}\nnot json\n`);
  const [first, ms1] = timed(close);
  check(`planted ${lines.length} starts: first close within budget (${ms1} ms)`, first.ok && ms1 < 8000, JSON.stringify(first));
  check('first close: no key twice', new Set(keys()).size === rows().length, String(rows().length));
  const before = text();
  const [again, ms2] = timed(close);
  check(`repeat close: already-closed within budget (${ms2} ms)`, again.code === 'already-closed' && ms2 < 8000, JSON.stringify(again));
  check('repeat close: no key twice, earlier rows untouched', new Set(keys()).size === rows().length && text().startsWith(before));
  const [left, ms3] = timed(() => unmeasuredLoops(PROJECT, STATE, SLUG, { startedAt: '2026-01-01T09:00:00Z' }, readLoops(PROJECT, STATE).rows));
  check(`unmeasuredLoops over the planted file: a count, fast (${left}, ${ms3} ms)`, Number.isInteger(left) && left >= 0 && ms3 < 3000);
  check('nothing of the planted file reaches loops.jsonl (no __proto__, no raw text)', !/__proto__|not json/.test(text()));
}

// --- 2. rows of another run / another source with the same agent ids are not "measured" -----
{
  const events = `${JSON.stringify(start('bbb1'))}\n${JSON.stringify(start('bbb2'))}\n`;
  doneRun(events);
  close(); // only to get a valid row shape
  const model = parsed()[0];
  const other = { ...model, run: 'other-run', id: 'bbb1' };
  const paper = { ...model, source: 'paperclip', id: 'bbb2', model: null };
  doneRun(events);
  const planted = `${[JSON.stringify(other), JSON.stringify(paper), '{"__proto__":{"source":"taskflow","run":"my-run","id":"bbb1"}}', '{"source":"taskflow","run":"my-run","id":"bbb2"}', 'garbage'].join('\n')}\n`;
  put(LOOPS, planted);
  const first = close();
  const mine = parsed().filter((r) => r.source === 'taskflow' && r.run === SLUG && r.reason !== undefined);
  check("rows of another run/source and hostile lines do not hide this run's loops", first.code === 'closed' && mine.length === 2 && new Set(mine.map((r) => r.id)).size === 2, JSON.stringify({ first, mine: mine.map((r) => r.id) }));
  check('planted lines left byte for byte', text().startsWith(planted));
  const before = text();
  for (let i = 0; i < 3; i += 1) close();
  check('three more closes: nothing written', text() === before);
}

// --- 3. a history that is a folder or a link: never written, close still already-closed -----
{
  doneRun(`${JSON.stringify(start('ccc1'))}\n`);
  close();
  fs.rmSync(LOOPS, { force: true });
  fs.mkdirSync(LOOPS);
  let r;
  let thrown = null;
  try { r = close(); } catch (e) { thrown = e; }
  check('loops.jsonl a folder: already-closed, no throw, nothing inside', !thrown && r && r.code === 'already-closed' && fs.readdirSync(LOOPS).length === 0, JSON.stringify(r));
  fs.rmSync(LOOPS, { recursive: true, force: true });
  const outside = path.join(TEST_HOME, 'outside.jsonl');
  put(outside, '');
  let linked = true;
  try { fs.symlinkSync(outside, LOOPS, 'file'); } catch { linked = false; }
  if (linked) {
    r = close();
    check('loops.jsonl a link: already-closed, the target never written', r.code === 'already-closed' && fs.readFileSync(outside, 'utf8') === '', JSON.stringify(r));
  } else console.log('  --  symlink case skipped (no privilege)');
}

fs.rmSync(TEST_HOME, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);
