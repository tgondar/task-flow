#!/usr/bin/env node
// Tests for plan T7 (spec 6.3, RF-030..RF-032): the run page gains a "Loops" section built
// from <stateDir>/loops.jsonl. What they hold: the section sits right after "Run health" (or
// where it would be), in en and pt-PT with any other language in English; one row per loop in
// start order with phase, task, round, agent, model, effort, duration, tokens and result; the
// split by phase (sums of tokens and durations, with the fixed note that durations overlap);
// a run with no rows keeps a page byte-identical to the one without this feature (also with
// TASK_FLOW_METRICS=off); a paperclip run (plan/blocked) shows the same section; and rows of
// an older run that used the same folder name (startedAt before the state's) are left out.
// Everything is synthetic under a throwaway HOME.
//
// Run: node tests/metrics.loops.render.test.js

const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'taskflow-lrender-'));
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
  else { failures.push(`${name}${detail ? ` - ${detail}` : ''}`); console.log(`FAIL  ${name}${detail ? ` - ${detail}` : ''}`); }
}

const { renderAll, buildDocument } = require('../plugin/scripts/render-run.js');

const PROJECT = path.join(TEST_HOME, 'work', 'proj');
const DOCS = path.join(PROJECT, 'docs');
const STATE = path.join(PROJECT, '.claude', 'task-flow');
const LOOPS = path.join(STATE, 'loops.jsonl');
const SLUG = 'my-run';
const PAGE = path.join(DOCS, 'runs', `260929_${SLUG}.md`);
const PAGE_DONE = path.join(DOCS, 'runs', 'finished', `260929_${SLUG}.md`);
const CLOSED = '2026-09-29T12:00:00Z';
const MODEL = 'claude-opus-5-5';
const PAPERCLIP_ID = '0f8e2c1a-3b4d-4e5f-8a9b-0c1d2e3f4a5b';

const put = (file, content) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content)); };
const config = (language) => put(path.join(PROJECT, '.claude', 'task-flow.json'), { docsDir: 'docs', language, tasksFile: 'tasks.md' });
put(path.join(DOCS, 'tasks.md'), '# tasks\n');
put(path.join(DOCS, 'plans', 'p.plan.md'), '# Plan\n\n## T1 · first\n- [x] **Done** — built\n\n## T2 · second\n- [x] **Done** — built\n');

const state = (extra) => ({
  task: SLUG, mode: 'auto', phase: 'done', status: 'done', approvedBy: 'x', created: '2026-09-29',
  updated: CLOSED, phaseChangedAt: CLOSED, startedAt: '2026-09-29T09:00:00Z', size: { points: 3 },
  artifacts: { plan: 'plans/p.plan.md' }, outcome: 'merged', ...extra,
});
function reset(s, language = 'PT-PT') {
  fs.rmSync(STATE, { recursive: true, force: true });
  fs.rmSync(path.join(DOCS, 'runs'), { recursive: true, force: true });
  config(language);
  put(path.join(STATE, SLUG, 'state.json'), s);
}
const page = () => (fs.existsSync(PAGE) ? fs.readFileSync(PAGE, 'utf8') : fs.existsSync(PAGE_DONE) ? fs.readFileSync(PAGE_DONE, 'utf8') : null);
const seed = (rows) => put(LOOPS, `${rows.map((x) => JSON.stringify(x)).join('\n')}\n`);

function loop(over = {}) {
  return {
    v: 1, source: 'taskflow', run: SLUG, id: 'a1', agentType: 'task-flow:security-auditor', phase: 'build', task: 'T1',
    round: null, model: MODEL, effort: 'low', startedAt: '2026-09-29T09:10:00Z', durationS: 125,
    tokens: { input: 100, cacheCreate: 200, cacheRead: 5000, output: 50 }, costCents: null,
    outcome: 'ok', tests: 'green', critical: 0, required: 1, reason: null, backfill: false, ...over,
  };
}
const ROWS = [
  // written out of start order on purpose: the page sorts by startedAt
  loop({ id: 'b2', agentType: 'general-purpose', task: 'T2', effort: 'high', startedAt: '2026-09-29T09:20:00Z', durationS: 3725, tokens: { input: 1000, cacheCreate: 0, cacheRead: 0, output: 234 }, outcome: 'retry', tests: 'red', critical: null, required: null }),
  loop(),
  loop({ id: 'c3', agentType: 'task-flow:code-reviewer', phase: 'review', task: '', round: 2, model: null, effort: null, startedAt: '2026-09-29T10:00:00Z', durationS: null, tokens: null, reason: 'no-transcript', outcome: null, tests: null, critical: null, required: null }),
];
function rendered(rows, language = 'PT-PT', stateExtra = {}) {
  reset(state(stateExtra), language);
  if (rows) seed(rows);
  renderAll({ projectDir: PROJECT });
  return page();
}
const loopsPart = (text) => {
  const from = text.indexOf('## Loops');
  const next = text.indexOf('\n## ', from + 1);
  return from < 0 ? '' : text.slice(from, next < 0 ? undefined : next);
};

// --- 1. the section, pt-PT, after "Saúde da run" (RF-030) -----------------------------------
let text = rendered(ROWS);
let part = loopsPart(text);
check('pt-PT: the section exists', part !== '', text);
check('pt-PT: right after "Saúde da run", before "Desfecho"', text.indexOf('## Saúde da run') >= 0 && text.indexOf('## Saúde da run') < text.indexOf('## Loops') && text.indexOf('## Loops') < text.indexOf('## Desfecho'), text);
check('pt-PT: the column header', part.includes('| Fase | Tarefa | Ronda | Agente | Modelo | Effort | Duração | Tokens frescos | Resultado |'), part);
const tableRows = part.split('\n').filter((line) => line.startsWith('| build') || line.startsWith('| review'));
check('one row per loop, by start order', tableRows.length >= 3 && tableRows[0].includes('`task-flow:security-auditor`') && tableRows[1].includes('`general-purpose`') && tableRows[2].includes('`task-flow:code-reviewer`'), part);
check('row: phase, task, no round, agent and model in code spans, effort, duration, fresh tokens', tableRows[0] === `| build | T1 | — | \`task-flow:security-auditor\` | \`${MODEL}\` | low | 2 min 05 s | 350 | ok · testes verdes · critical 0 · required 1 |`, tableRows[0]);
check('row: an hour-long loop, the result in pt-PT', tableRows[1] === `| build | T2 | — | \`general-purpose\` | \`${MODEL}\` | high | 1 h 02 min | 1234 | repetir · testes vermelhos |`, tableRows[1]);
check('row: nulls are dashes, the reason a fixed phrase, the round shown', tableRows[2] === '| review | — | 2 | `task-flow:code-reviewer` | — | — | — | — (sem transcript) | — |', tableRows[2]);
check('pt-PT: the split by phase with the overlap note', part.includes('### Por fase') && part.includes('As durações sobrepõem-se'), part);
check('split: build sums tokens and durations of its loops', part.includes('| build | 2 | 1584 | 1 h 04 min |'), part);
check('split: review with no tokens and no duration shows dashes', part.includes('| review | 1 | — | — |'), part);

// --- 2. en and the fallback ----------------------------------------------------------------
text = rendered(ROWS, 'EN');
part = loopsPart(text);
check('en: header and after "Run health"', part.includes('| Phase | Task | Round | Agent | Model | Effort | Duration | Fresh tokens | Result |') && text.indexOf('## Run health') < text.indexOf('## Loops'), part);
check('en: result and reason phrases', part.includes('ok · tests green · critical 0 · required 1') && part.includes('retry · tests red') && part.includes('— (no transcript)'), part);
check('en: split heading and note', part.includes('### By phase') && part.includes('Durations overlap'), part);
text = rendered(ROWS, 'FR');
check('fr falls back to English', loopsPart(text).includes('Fresh tokens') && !text.includes('Tokens frescos'));

// --- 3. no rows: the page of today, byte for byte (RF-031) ---------------------------------
const without = rendered(null);
check('no loops.jsonl: no section', !without.includes('## Loops'));
fs.rmSync(path.join(DOCS, 'runs'), { recursive: true, force: true });
seed([loop({ run: 'another-run' })]);
renderAll({ projectDir: PROJECT });
check('rows of another run only: page identical byte for byte', page() === without);
fs.rmSync(path.join(DOCS, 'runs'), { recursive: true, force: true });
put(LOOPS, '');
renderAll({ projectDir: PROJECT });
check('an empty loops.jsonl: page identical byte for byte', page() === without);

process.env.TASK_FLOW_METRICS = 'off';
const offWithout = rendered(null);
const offWith = rendered(ROWS);
delete process.env.TASK_FLOW_METRICS;
check('TASK_FLOW_METRICS=off: no section, identical to the page without rows', !offWith.includes('## Loops') && offWith === offWithout);

// --- 4. a paperclip run: phase plan, status blocked (RF-032) -------------------------------
const PAPERCLIP_ROWS = [loop({ source: 'paperclip', id: PAPERCLIP_ID, agentType: 'unknown', phase: 'build', task: '', effort: null, costCents: 42, tokens: { input: 10, cacheCreate: 0, cacheRead: 0, output: 5 } })];
text = rendered(PAPERCLIP_ROWS, 'PT-PT', { phase: 'plan', status: 'blocked' });
part = loopsPart(text);
check('paperclip run (plan/blocked): the same section, no health', part !== '' && !text.includes('## Saúde da run'), text);
check('paperclip row: unknown agent in a code span, tokens counted', part.includes('| build | — | — | `unknown` |') && part.includes('| 15 |'), part);
check('a running run shows its loops too', loopsPart(rendered(ROWS, 'PT-PT', { phase: 'build', status: 'running' })) !== '');

// --- 5. a reused folder name: rows from before the state's startedAt are not this run's ----
text = rendered([loop({ id: 'old1', startedAt: '2026-09-20T09:00:00Z' }), loop({ id: 'nostart', startedAt: null }), loop()]);
part = loopsPart(text);
check('older rows of the same folder name are left out', part.split('\n').filter((line) => line.startsWith('| build | T1 |')).length === 1 && part.includes('| build | 1 | 350 | 2 min 05 s |'), part);
check('only older rows: no section at all', !rendered([loop({ startedAt: '2026-09-20T09:00:00Z' })]).includes('## Loops'));
const noStart = state(); delete noStart.startedAt;
reset(noStart);
seed([loop({ id: 'nostart', task: 'T2', startedAt: null }), loop({ id: 'old1', startedAt: '2026-09-20T09:00:00Z' })]);
renderAll({ projectDir: PROJECT });
const shown = loopsPart(page()).split('\n').filter((line) => /^\| build \| T[12] \|/.test(line));
check('state without startedAt: every row of the folder is shown, nulls last', shown.length === 2 && shown[0].startsWith('| build | T1 |') && shown[1].startsWith('| build | T2 |'), loopsPart(page()));

// --- 6. buildDocument: rows passed in are checked again; nothing else prints --------------
const args = { state: state(), slug: SLUG, tasks: [], questions: null, openQuestions: 0, depth: 1, artifacts: {}, created: '2026-09-29', lang: 'en' };
check('buildDocument without loops: no section', !buildDocument(args).includes('## Loops'));
check('buildDocument with a row out of shape only: no section', !buildDocument({ ...args, loops: [{ ...loop(), phase: 'nope' }] }).includes('## Loops'));
check('buildDocument with loops on a running run: the section', buildDocument({ ...args, state: state({ phase: 'build' }), loops: [loop()] }).includes('## Loops'));

// --- 7. a close in the same render shows its fresh loop rows -------------------------------
// (the cache of loops.jsonl is dropped after a close, as the history's is)
reset(state());
// a run listed before this one reads loops.jsonl first, so the cache is warm at the close
put(path.join(STATE, 'a-run', 'state.json'), state({ task: 'a-run', phase: 'build', status: 'running' }));
seed([loop({ run: 'a-run' })]);
const metrics = require('../plugin/scripts/metrics.js');
const realClose = metrics.closeRun;
metrics.closeRun = (options) => {
  const result = realClose(options);
  metrics.appendLoopRows(PROJECT, STATE, [loop({ id: 'late1' })]);
  return result;
};
renderAll({ projectDir: PROJECT });
metrics.closeRun = realClose;
check('rows appended by the close are on the page of the same render', loopsPart(page()).includes('| build | T1 |'), page());

// --- 8. one definition of the run window (run corrigir-achados-low, A6; FR-008) -------------
// runWindowOf(state, nowMs) -> { startMs, endMs }; inRunWindow(row, window). The summary uses it
// now, the page (render-run's loopsFor) next: a row counts only when it started inside the window.
{
  const { runWindowOf, inRunWindow } = metrics;
  check('runWindowOf and inRunWindow are exported', typeof runWindowOf === 'function' && typeof inRunWindow === 'function');
  if (typeof runWindowOf === 'function' && typeof inRunWindow === 'function') {
    const NOW = Date.parse('2026-09-29T15:00:00Z');
    const W = (s) => JSON.stringify(runWindowOf(s, NOW));
    const started = Date.parse('2026-09-29T09:00:00Z');
    const closed = Date.parse(CLOSED);
    check('window: done run ends at phaseChangedAt', W(state()) === JSON.stringify({ startMs: started, endMs: closed }), W(state()));
    check('window: open run ends now', W(state({ phase: 'build', status: 'running' })) === JSON.stringify({ startMs: started, endMs: NOW }));
    check('window: done without a valid phaseChangedAt has no end', W(state({ phaseChangedAt: 'later' })) === JSON.stringify({ startMs: started, endMs: null }));
    check('window: no valid startedAt has no start', W(state({ startedAt: 'yesterday' })) === JSON.stringify({ startMs: null, endMs: closed }));
    check('window: not an object, or nowMs not a number: never a throw', [null, 'x', 42, []].every((s) => W(s) === JSON.stringify({ startMs: null, endMs: NOW })) && runWindowOf(state({ phase: 'build' }), 'now').endMs === null);
    const w = runWindowOf(state(), NOW);
    const inside = (startedAt) => inRunWindow(loop({ startedAt }), w);
    check('inRunWindow: inside, and both edges, count', inside('2026-09-29T09:10:00Z') && inside('2026-09-29T09:00:00Z') && inside(CLOSED));
    check('inRunWindow: before the start or after the end does not count', !inside('2026-09-29T08:59:59Z') && !inside('2026-09-29T12:00:01Z'));
    check('inRunWindow: a row without startedAt counts only when the run has none', !inside(null) && inRunWindow(loop({ startedAt: null }), runWindowOf(state({ startedAt: null }), NOW)));
    check('inRunWindow: no end means no upper limit', inRunWindow(loop({ startedAt: '2027-01-01T00:00:00Z' }), runWindowOf(state({ phaseChangedAt: null }), NOW)));
    check('inRunWindow: a row or window out of shape does not count, never a throw', [[null, w], ['x', w], [loop(), null], [loop({ startedAt: 'soon' }), w]].every(([r, win]) => inRunWindow(r, win) === false));
  }
}

// --- 9. the summary filters its rows by the same window (A6; History 4 scenario 4) ----------
{
  const cp = require('child_process');
  const METRICS = path.resolve(__dirname, '../plugin/scripts/metrics.js');
  const env = { ...process.env, HOME: TEST_HOME, USERPROFILE: TEST_HOME, LOCALAPPDATA: TEST_HOME, XDG_STATE_HOME: TEST_HOME, CLAUDE_PROJECT_DIR: PROJECT };
  delete env.TASK_FLOW_METRICS;
  const summary = () => cp.spawnSync(process.execPath, [METRICS, 'summary', '--slug', SLUG], { encoding: 'utf8', shell: false, timeout: 60000, env });
  const late = { id: 'late1', task: 'T2', tokens: { input: 1000, cacheCreate: 0, cacheRead: 0, output: 0 } };

  reset(state());
  seed([loop(), loop({ ...late, startedAt: '2026-09-29T13:00:00Z' })]);
  let r = summary();
  check('summary, done run: a row after phaseChangedAt is out of the block and the sums',
    r.status === 0 && r.stdout.includes('| build | 1 | 350 | 2 min 05 s |') && r.stdout.includes('| **Total** | 1 | 350 |'), `\n${r.stdout}`);

  const iso = (ms) => new Date(ms).toISOString();
  const now = Date.now();
  reset(state({ phase: 'build', status: 'running', startedAt: iso(now - 2 * 3600000), phaseChangedAt: iso(now - 3600000) }));
  seed([loop({ startedAt: iso(now - 1800000) }), loop({ ...late, startedAt: iso(now + 3600000) })]);
  r = summary();
  check('summary, open run: a row of the phase in progress counts, one in the future does not',
    r.status === 0 && r.stdout.includes('| build | 1 | 350 | 2 min 05 s |') && r.stdout.includes('| **Total** | 1 | 350 |'), `\n${r.stdout}`);

  reset(state());
  seed([loop({ ...late, startedAt: '2026-09-29T13:00:00Z' })]);
  r = summary();
  check('summary: only rows outside the window: the fixed no-loops line', r.status === 0 && r.stdout === 'metrics: no-loops summary\n', JSON.stringify(r));

  reset(state({ phaseChangedAt: 'later' }));
  seed([loop()]);
  r = summary();
  check('summary: done run without a valid phaseChangedAt: no-window, as before', r.status === 0 && r.stdout === 'metrics: no-window summary\n', JSON.stringify(r));
}

// --- 10. the page filters its rows by the same window (A6; FR-008) -------------------------
{
  const late = (startedAt) => loop({ id: 'late1', task: 'T2', startedAt });
  part = loopsPart(rendered([loop(), late('2026-09-29T13:00:00Z')]));
  check('page, done run: a row after phaseChangedAt is not shown nor summed', part.split('\n').filter((line) => /^\| build \| T[12] \|/.test(line)).length === 1 && part.includes('| build | 1 | 350 | 2 min 05 s |'), part);
  check('page, done run: only rows after the end -> no section', !rendered([late('2026-09-29T13:00:00Z')]).includes('## Loops'));

  const iso = (ms) => new Date(ms).toISOString();
  const now = Date.now();
  part = loopsPart(rendered([loop({ startedAt: iso(now - 1800000) }), late(iso(now + 3600000))], 'PT-PT',
    { phase: 'build', status: 'running', startedAt: iso(now - 2 * 3600000), phaseChangedAt: iso(now - 3600000) }));
  check('page, open run: a row of the phase in progress is shown, one in the future is not', part.split('\n').filter((line) => /^\| build \| T[12] \|/.test(line)).length === 1 && part.includes('| build | T1 |'), part);

  // the window's end is unknown (done, no valid phaseChangedAt): no upper limit, as runWindowOf
  // says - the rows the page and unmeasuredLoops count stay the same set (plan log, Build T7)
  part = loopsPart(rendered([loop(), late('2026-09-29T13:00:00Z')], 'PT-PT', { phaseChangedAt: 'later' }));
  check('page, done run without a valid phaseChangedAt: no upper limit', part.includes('| build | 2 |'), part);
}

// --- 11. the "still to measure" note (A2/Q2; FR-006) ----------------------------------------
{
  const cp = require('child_process');
  const METRICS = path.resolve(__dirname, '../plugin/scripts/metrics.js');
  // the script's name only (plan D1): the docs folder is synced/shared, and an absolute plugin
  // path would put the local user name in it and go stale on the next plugin update
  const COMMAND = `metrics.js close --slug ${SLUG}`;
  const PLUGIN = path.resolve(__dirname, '../plugin');
  const noPath = (text) => [PLUGIN, PLUGIN.split(path.sep).join('/'), os.userInfo().homedir, os.userInfo().homedir.split(path.sep).join('/'), 'plugins/cache', 'node "']
    .every((bad) => !text.includes(bad));
  const EVENTS = path.join(STATE, SLUG, 'loop-events.jsonl');
  const start = (agent, at = '2026-09-29T09:30:00.000Z') => JSON.stringify({ v: 1, kind: 'start', agent, type: 'general-purpose', phase: 'build', task: 'T1', at });
  // first render closes the run (metrics.jsonl gets its row); the starts arrive after, so the
  // next render does not close again and they stay without a row - the state a cut close leaves
  const cutRun = (language, lines) => {
    rendered(null, language);
    put(EVENTS, `${lines.join('\n')}\n`);
    fs.rmSync(path.join(DOCS, 'runs'), { recursive: true, force: true });
    renderAll({ projectDir: PROJECT });
    return page();
  };

  text = cutRun('PT-PT', [start('aaa1'), start('bbb2'), start('aaa1')]);
  part = loopsPart(text);
  check('pt-PT: done run with starts without rows: a Loops section with the count and the command', part.includes('Loops por medir: 2.') && part.includes(`\`${COMMAND}\``) && part.includes('na pasta do projeto') && noPath(part), text);
  check('no rows at all: the note alone, no table', !part.includes('| Fase |'), part);

  text = cutRun('EN', [start('aaa1'), start('bbb2'), start('old9', '2026-09-20T09:00:00.000Z'), start('late1', '2026-09-29T13:00:00.000Z')]);
  part = loopsPart(text);
  check('en: the count (only starts inside the window) and the command', part.includes('Loops still to measure: 2.') && part.includes(`\`${COMMAND}\``) && part.includes('in the project folder') && noPath(part), text);

  const env = { ...process.env, CLAUDE_PROJECT_DIR: PROJECT };
  delete env.TASK_FLOW_METRICS;
  const closed = cp.spawnSync(process.execPath, [METRICS, 'close', '--slug', SLUG], { cwd: PROJECT, encoding: 'utf8', shell: false, timeout: 60000, env });
  fs.rmSync(path.join(DOCS, 'runs'), { recursive: true, force: true });
  renderAll({ projectDir: PROJECT });
  text = page();
  check('after close --slug measured them: the note is gone, the rows are shown', closed.status === 0 && !text.includes('still to measure') && loopsPart(text).includes('| build | T1 |'), `${closed.stdout}${closed.stderr}\n${text}`);

  // hostile event lines: only the number of valid starts reaches the page
  const MARK = 'EVTMARK';
  text = cutRun('EN', [start('aaa1'), `{"v":1,"kind":"start","agent":"${MARK}|[[x]]","type":"general-purpose","phase":"build","task":"T1","at":"2026-09-29T09:30:00Z"}`,
    start('bbb2', `${MARK}`), `${MARK} <img src=x onerror=alert(1)>`, JSON.stringify({ v: 1, kind: 'start', agent: 'ccc3', type: 'general-purpose', phase: 'build', task: 'T1', at: '2026-09-29T09:30:00Z', extra: MARK })]);
  check('hostile loop-events.jsonl: only the count of valid starts, nothing of the file', text.includes('Loops still to measure: 1.') && !text.includes(MARK) && !text.includes('<img'), loopsPart(text));

  // everything measured: no note, page as before
  check('a done run with every start measured: no note', !rendered(ROWS).includes('still to measure') && !rendered(ROWS, 'PT-PT').includes('por medir'));

  // TASK_FLOW_METRICS=off: no note, and the events file is never opened
  process.env.TASK_FLOW_METRICS = 'off';
  const realOpen = fs.openSync;
  const realReadFile = fs.readFileSync;
  let eventsOpened = 0;
  const watch = (file) => { if (String(file).includes('loop-events')) eventsOpened += 1; };
  try {
    rendered(null, 'EN');
    put(EVENTS, `${start('aaa1')}\n`);
    fs.openSync = (file, ...rest) => { watch(file); return realOpen(file, ...rest); };
    fs.readFileSync = (file, ...rest) => { watch(file); return realReadFile(file, ...rest); };
    fs.rmSync(path.join(DOCS, 'runs'), { recursive: true, force: true });
    renderAll({ projectDir: PROJECT });
  } finally {
    fs.openSync = realOpen;
    fs.readFileSync = realReadFile;
    delete process.env.TASK_FLOW_METRICS;
  }
  check('TASK_FLOW_METRICS=off: no note and no events file read', !page().includes('still to measure') && eventsOpened === 0, String(eventsOpened));

  // buildDocument checks the number it is handed
  const doc = (unmeasured, lang = 'en') => buildDocument({ ...args, lang, unmeasured });
  check('buildDocument: a positive safe integer prints the note with the command', doc(3).includes('Loops still to measure: 3.') && doc(3).includes(`\`${COMMAND}\``) && doc(3, 'pt-PT').includes('Loops por medir: 3.') && noPath(doc(3)) && noPath(doc(3, 'pt-PT')));
  check('buildDocument: 0, negative, fraction, huge, string, NaN or missing: no note', [0, -1, 1.5, 2 ** 60, '3', NaN, undefined, null, {}].every((n) => !doc(n).includes('to measure')));
}

fs.rmSync(TEST_HOME, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) process.exit(1);
