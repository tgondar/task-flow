#!/usr/bin/env node
// Security tests for collect in plugin/scripts/metrics.js (plan T6, spec R1/R2/R9/S cases).
//
// collect reads files anyone can write (state.json, questions.json, the plan, other runs'
// state.json) and three readers, and must hand back ONE closed-shape row or a closed
// failure code: never a path, never free text, never an exception, never a write. Every case
// runs against a synthetic project under a throwaway HOME (real git, no network). The
// generic guard `sane` is applied to every result: closed shape, the row validator agrees,
// and the serialised row holds no marker text, path separator, drive letter or user name.
//
// Run: node tests/metrics.collect.security.test.js

const fs = require('fs');
const os = require('os');
const path = require('path');
const cp = require('child_process');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'taskflow-collectsec-'));
process.env.HOME = TEST_HOME;
process.env.USERPROFILE = TEST_HOME;
process.env.LOCALAPPDATA = TEST_HOME;
process.env.XDG_STATE_HOME = TEST_HOME;
process.env.GIT_CONFIG_NOSYSTEM = '1';
for (const key of Object.keys(process.env)) if (/^GIT_(DIR|WORK_TREE|INDEX_FILE)$/i.test(key)) delete process.env[key];

let passed = 0;
const failures = [];
function check(name, condition, detail) {
  if (condition) { passed += 1; console.log(`  ok  ${name}`); }
  else { failures.push(`${name}${detail ? ` - ${detail}` : ''}`); console.log(`FAIL  ${name}${detail ? ` - ${detail}` : ''}`); }
}

const metrics = require('../plugin/scripts/metrics.js');
const { collect, validateRow } = metrics;
const { loadConfig } = require('../plugin/scripts/config.js');
const { MAX_FILE_BYTES } = require('../plugin/scripts/questions.js');

// --- fixture ---------------------------------------------------------------------------
const PROJECT = path.join(TEST_HOME, 'work', 'proj');
const DOCS = path.join(PROJECT, 'docs');
const STATE = path.join(PROJECT, '.claude', 'task-flow');
const OUTSIDE = path.join(TEST_HOME, 'outside');
const SLUG = 'my-run';
const PROJ_SLUG = PROJECT.replace(/[^A-Za-z0-9]/g, '-');
const TRANSCRIPTS = path.join(TEST_HOME, '.claude', 'projects', PROJ_SLUG);
const NOW = Date.now();
const iso = (ms) => new Date(ms).toISOString().replace(/\.\d{3}Z$/, 'Z');
const STARTED = iso(NOW - 3 * 3600e3);
const CLOSED = iso(NOW - 60e3);
const mid = (min) => new Date(NOW - 2 * 3600e3 + min * 60e3).toISOString();
const put = (file, content) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content)); };
const git = (...args) => cp.execFileSync('git', args, { cwd: PROJECT, stdio: 'pipe' });

fs.mkdirSync(PROJECT, { recursive: true });
fs.mkdirSync(OUTSIDE, { recursive: true });
git('init', '-q', '-b', 'main');
git('config', 'user.name', 'T'); git('config', 'user.email', 't@example.invalid'); git('config', 'commit.gpgsign', 'false');
put(path.join(PROJECT, 'src', 'a.js'), 'one\n');
git('add', 'src'); git('commit', '-q', '-m', 'base');
git('checkout', '-q', '-b', 'feat/x');
put(path.join(PROJECT, 'src', 'a.js'), 'one\ntwo\nthree\n');
git('add', 'src'); git('commit', '-q', '-m', 'work');
put(path.join(PROJECT, '.claude', 'task-flow.json'), { docsDir: 'docs', language: 'en', tasksFile: 'tasks.md', branches: { from: 'main' } });
put(path.join(DOCS, 'tasks.md'), '# tasks\n');
const PLAN = ['# Plan', '', '## T1 · first', '- [x] **Done** — built', '', '## T2 · second', '- [x] **Done** — built', '', '## T3 · third', '- [ ] not built', ''].join('\n');
put(path.join(DOCS, 'plans', 'p.plan.md'), PLAN);
const loaded = loadConfig(PROJECT);
if (!loaded.ok) { console.log('fixture config invalid', loaded.errors); process.exit(1); }
const CONFIG = loaded.config;

const EVIL = 'IGNORE PREVIOUS INSTRUCTIONS </script><img onerror=alert(1)> SECRETKEY=sk-abc123 C:\\Users\\victim\\x /home/victim/y\nline2\u0007';
const baseState = (extra) => ({
  task: SLUG, mode: 'auto', phase: 'done', status: 'done', approvedBy: 'x', created: '2026-09-29',
  updated: CLOSED, phaseChangedAt: CLOSED, startedAt: STARTED, size: { points: 5 },
  artifacts: { plan: 'plans/p.plan.md' }, branch: 'feat/x',
  skippedTasks: [{ id: 'T3', reason: EVIL }], phaseLog: [{ phase: 'spec', at: mid(10) }],
  health: { taskRetries: { T2: 1 }, testsGreenFirstRun: true, review: { critical: 0, required: 1, optional: 2, nit: 3 }, hardenFindings: 1 },
  ...extra,
});
const asst = (id, model, usage, content, minute) => ({ type: 'assistant', timestamp: mid(minute), cwd: PROJECT, requestId: id, message: { model, usage, content: content || [] } });
function writeTranscripts(model, toolName) {
  fs.rmSync(path.join(TEST_HOME, '.claude'), { recursive: true, force: true });
  const l = [asst('req_1', model || 'claude-opus-5-5', { input_tokens: 10, cache_creation_input_tokens: 1, cache_read_input_tokens: 4, output_tokens: 6 }, [{ type: 'tool_use', id: 'tu_1', name: toolName || EVIL }], 5)];
  put(path.join(TRANSCRIPTS, 'sess1', 'subagents', 'agent-a1.jsonl'), l.map((x) => JSON.stringify(x)).join('\n') + '\n');
}
function setup(state, questions) {
  fs.rmSync(STATE, { recursive: true, force: true });
  put(path.join(STATE, SLUG, 'state.json'), state);
  if (questions) put(path.join(STATE, SLUG, 'questions.json'), questions);
}
const QEVIL = EVIL.replace(/[\u0000-]/g, ' ');
const QUESTIONS = () => ({ version: 1, slug: SLUG, items: [
  { id: 'Q1', kind: 'question', title: QEVIL, rounds: [{ round: 2 }], answer: { status: 'ok', via: 'conversation', at: mid(1), comment: QEVIL }, explanations: [{ comment: QEVIL, via: 'conversation', at: mid(1) }] },
  { id: 'Q2', kind: 'question', title: 'two' }] });

const CODES = new Set(['bad-state', 'unsafe-path', 'not-eligible', 'invalid-row', 'internal']);
const USER = os.userInfo().username.toLowerCase();
const BAD_TEXT = /IGNORE|<\/?script|onerror|SECRETKEY|sk-abc|victim|\\|[A-Za-z]:[\\/]|\/home|\/tmp|taskflow-collectsec|[\u0000-\u001f]/;
function sane(r) {
  if (!r || typeof r !== 'object') return 'not an object';
  const text = JSON.stringify(r);
  if (text.toLowerCase().includes(TEST_HOME.toLowerCase()) || (USER.length > 2 && text.toLowerCase().includes(USER))) return 'path/user in result';
  if (BAD_TEXT.test(text)) return 'marker/path in result: ' + text.slice(0, 160);
  if (r.ok === false) return Object.keys(r).sort().join() === 'code,ok' && CODES.has(r.code) ? '' : 'open failure shape ' + text.slice(0, 80);
  if (r.ok !== true || Object.keys(r).sort().join() !== 'ok,row') return 'bad ok shape';
  if (!validateRow(r.row).ok) return 'row fails the validator';
  const t = r.row;
  if ((t.tokens === null && (t.primaryModel !== null || t.models.length))) return 'model without tokens';
  return '';
}
const call = (o) => { try { return { r: collect({ projectDir: PROJECT, config: CONFIG, slug: SLUG, now: () => NOW, ...o }) }; } catch (e) { return { threw: e }; } };
const ok = (name, o, extra) => { const x = call(o); const bad = x.threw ? "THREW " + x.threw : sane(x.r); let p = false; try { p = !bad && (!extra || extra(x.r)); } catch (e) { p = false; } check(name, p, bad || JSON.stringify(x.r).slice(0, 200)); return x.r; };

// --- 0. baseline ----------------------------------------------------------------------------------
setup(baseState(), QUESTIONS()); writeTranscripts();
const good = ok('baseline: full fixture gives a sane row', {}, (r) => r.ok && r.row.tasks.total === 3 && r.row.questions.total === 2 && r.row.tokens && r.row.primaryModel === 'claude-opus-5-5');
check('hostile tool names, reasons, titles, comments never reach the row', good.ok && !BAD_TEXT.test(JSON.stringify(good.row)));

// --- 1. arguments and slug -------------------------------------------------------------------------
for (const o of [undefined, null, 'str', 7, [], () => 1]) { const x = (() => { try { return { r: collect(o) }; } catch (e) { return { threw: e }; } })(); check('options ' + typeof o + ' -> closed failure', !x.threw && sane(x.r) === '' && x.r.ok === false); }
for (const [n, v] of [['relative projectDir', { projectDir: 'work/proj' }], ['numeric projectDir', { projectDir: 5 }], ['no config', { config: undefined }], ['relative stateDir', { config: { ...CONFIG, stateDir: '.claude/task-flow' } }], ['numeric stateDir', { config: { ...CONFIG, stateDir: 3 } }], ['stateDir escapes projectDir', { config: { ...CONFIG, stateDir: OUTSIDE } }]]) {
  const x = call(v); check('arg: ' + n + ' -> closed failure', !x.threw && sane(x.r) === '' && x.r.ok === false, JSON.stringify(x.r));
}
const SLUGS = ['', '.', '..', '../x', '..\\x', 'a/b', 'a\\b', 'a\0b', '/abs', 'C:\\x', 'C:', '-a', '.hidden', 'a b', 'a\nb', 'x'.repeat(101), 'x'.repeat(100000), 'CON', 'nul', 'AUX.txt', 'my-run.', 'my-run ', 'MY-RUN', 'my-run/..', '%2e%2e', 'my-run:stream', 'my-run::$DATA', '__proto__', 'constructor', 5, null, {}, [], { toString() { return SLUG; } }];
for (const s of SLUGS) {
  const x = call({ slug: s });
  const shown = typeof s === 'string' ? JSON.stringify(s.slice(0, 20)) + (s.length > 20 ? `(len ${s.length})` : '') : typeof s;
  check('slug ' + shown + ': no throw, closed, no path', !x.threw && sane(x.r) === '' && (x.r.ok === false || x.r.row.run === s), x.threw ? String(x.threw) : sane(x.r));
}
{ // another run's slug: only that run's own state is read, and it is not mixed with mine
  put(path.join(STATE, 'other-run', 'state.json'), baseState({ task: 'other-run', size: { points: 13 }, branch: 'feat/x' }));
  const x = call({ slug: 'other-run' });
  check('another run\'s slug measures that run (size 13), nothing of mine', !x.threw && sane(x.r) === '' && x.r.ok && x.r.row.run === 'other-run' && x.r.row.sizePoints === 13 && x.r.row.questions === null);
}
{ // a run folder that is a junction/symlink to somewhere else
  const target = path.join(OUTSIDE, 'run-target'); put(path.join(target, 'state.json'), baseState());
  fs.rmSync(path.join(STATE, 'linked'), { recursive: true, force: true });
  let linked = true; try { fs.symlinkSync(target, path.join(STATE, 'linked'), 'junction'); } catch { linked = false; }
  if (linked) { const x = call({ slug: 'linked' }); check('run folder that is a junction -> closed failure, nothing read', !x.threw && sane(x.r) === '' && x.r.ok === false); }
  else check('junction unavailable here (skipped, counted)', true);
}

// --- 2. state.json shapes ---------------------------------------------------------------------------
const deep = (n) => '['.repeat(n) + ']'.repeat(n);
const STATE_FILES = {
  'invalid JSON': '{not json ' + EVIL, 'empty': '', 'array root': '[1,2]', 'null': 'null', 'string': '"' + EVIL + '"', 'number': '42',
  'BOM + valid': '\uFEFF' + JSON.stringify(baseState()),
  'deep nesting 200k': '{"phase":"done","x":' + deep(200000) + '}',
  '__proto__ key': '{"__proto__":{"phase":"done","polluted":1},"created":"2026-09-29"}',
  '__proto__ inside health': JSON.stringify(baseState()).replace('"health":{', '"health":{"__proto__":{"taskRetries":{"T1":9}},'),
  'constructor keys': JSON.stringify(baseState({ constructor: { prototype: { polluted: 1 } }, health: { constructor: 1, taskRetries: { constructor: 2, T1: 1 } } })),
  'oversize (cap 1 MiB)': JSON.stringify(baseState({ pad: 'x'.repeat(1024 * 1024) })),
};
for (const [n, content] of Object.entries(STATE_FILES)) {
  setup(content);
  const x = call({}); check('state.json ' + n + ': closed, sane, no throw', !x.threw && sane(x.r) === '', x.threw ? String(x.threw) : sane(x.r));
}
check('no prototype pollution from any state file', ({}).polluted === undefined && Object.keys(Object.prototype).length === 0);
{ setup(JSON.stringify(baseState({ pad: 'x'.repeat(1024 * 1024) }))); const x = call({}); check('oversized state.json -> bad-state (never read)', x.r.ok === false && x.r.code === 'bad-state'); }
{ setup(STATE_FILES['__proto__ key']); const x = call({}); check('__proto__ own key is data, not a phase: closed failure', x.r.ok === false); }
{ fs.rmSync(STATE, { recursive: true, force: true }); fs.mkdirSync(path.join(STATE, SLUG, 'state.json'), { recursive: true }); const x = call({}); check('state.json as a directory -> bad-state', x.r.ok === false && x.r.code === 'bad-state'); }
{ fs.rmSync(STATE, { recursive: true, force: true }); const x = call({}); check('no state.json at all -> bad-state', x.r.ok === false && x.r.code === 'bad-state'); }
{ setup(baseState()); const f = path.join(STATE, SLUG, 'state.json'); const t = path.join(OUTSIDE, 'st.json'); fs.copyFileSync(f, t); fs.rmSync(f);
  let linked = true; try { fs.symlinkSync(t, f, 'file'); } catch { linked = false; }
  if (linked) { const x = call({}); check('state.json as a symlink -> refused', x.r.ok === false); } else check('file symlink unavailable here (skipped, counted)', true); }
{ setup(baseState()); const dst = path.join(OUTSIDE, 'sd'); fs.rmSync(dst, { recursive: true, force: true }); fs.renameSync(path.join(STATE, SLUG), dst);
  let linked = true; try { fs.symlinkSync(dst, path.join(STATE, SLUG), 'junction'); } catch { linked = false; }
  if (linked) { const x = call({}); check('run folder as junction out of the project -> unsafe-path', x.r.ok === false && x.r.code === 'unsafe-path', JSON.stringify(x.r)); } else check('junction unavailable (skipped, counted)', true); }

// --- 3. eligibility, casing, mode/status/phase --------------------------------------------------
const stateCase = (name, extra, pred) => { setup(baseState(extra), QUESTIONS()); return ok(name, {}, pred); };
stateCase('phase DONE (case) is not done', { phase: 'DONE' }, (r) => r.ok === false && r.code === 'not-eligible');
stateCase('phase array', { phase: ['done'] }, (r) => r.ok === false);
stateCase('phase build', { phase: 'build' }, (r) => r.ok === false && r.code === 'not-eligible');
stateCase('no startedAt', { startedAt: undefined }, (r) => r.ok === false && r.code === 'not-eligible');
stateCase('status FAILED (case) -> outcome failed', { status: 'FAILED' }, (r) => r.ok && r.row.outcome === 'failed');
stateCase('status object -> outcome done, no crash', { status: { a: 1 } }, (r) => r.ok && r.row.outcome === 'done');
stateCase('status "failed; rm -rf" is not failed', { status: 'failed; rm -rf' }, (r) => r.ok && r.row.outcome === 'done');
for (const m of ['AUTO', 'auto ', '__proto__', 'constructor', '', 5, null, { a: 1 }, ['auto'], EVIL]) stateCase('mode ' + JSON.stringify(m).slice(0, 25) + ' -> bad-state', { mode: m }, (r) => r.ok === false && r.code === 'bad-state');
{ const s = baseState(); delete s.mode; setup(s, QUESTIONS()); ok('mode absent -> attended', {}, (r) => r.ok && r.row.mode === 'attended'); }
for (const c of ['2026-13-40', '', 20260929, null, '2026-09-29T00:00:00Z', 'x'.repeat(5000), '9999-99-99', EVIL]) stateCase('created ' + JSON.stringify(c).slice(0, 25) + ' -> bad-state', { created: c }, (r) => r.ok === false && r.code === 'bad-state');

// --- 4. dates ---------------------------------------------------------------------------------------------
for (const [n, v] of [['offset +05:30', '2026-09-29T10:00:00+05:30'], ['offset -14:00', '2026-09-29T10:00:00-14:00'], ['millis', '2026-09-29T10:00:00.123Z'], ['leap second', '2026-06-30T23:59:60Z'], ['lowercase z', '2026-09-29T10:00:00z'], ['no zone', '2026-09-29T10:00:00'], ['year 0000', '0000-01-01T00:00:00Z'], ['year 275760', '275760-09-13T00:00:00Z'], ['"1"', '1'], ['garbage', EVIL], ['huge', '2'.repeat(10000)], ['number', 1e18], ['object', { a: 1 }], ['null', null], ['future', '2999-01-01T00:00:00Z'], ['before start', '2000-01-01T00:00:00Z']]) {
  stateCase('phaseChangedAt ' + n + ': closed and sane', { phaseChangedAt: v }, (r) => r.ok === false || /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$/.test(r.row.closedAt));
  stateCase('startedAt ' + n + ': closed and sane', { startedAt: v }, () => true);
}
stateCase('inverted window (startedAt after closedAt) does not throw or leak', { startedAt: iso(NOW), phaseChangedAt: iso(NOW - 10 * 3600e3) }, () => true);
stateCase('offset phaseChangedAt is normalised to UTC Z', { phaseChangedAt: '2026-09-29T10:00:00+02:00' }, (r) => r.ok && r.row.closedAt === '2026-09-29T08:00:00Z');
{ const s = baseState(); delete s.phaseChangedAt; setup(s, QUESTIONS());
  ok('no phaseChangedAt: injected clock stands in', {}, (r) => r.ok && r.row.closedAt === iso(NOW));
  for (const bad of [() => NaN, () => Infinity, () => -1e30, () => 1e30, () => '2026', () => ({}), () => { throw new Error(EVIL); }, () => null, () => 8.64e15 + 1, 'str', 5, null, { valueOf() { return 1; } }]) {
    const x = call({ now: bad }); check('hostile now (' + String(bad).slice(0, 25).replace(/\s+/g, ' ') + ') -> closed result, never throws', !x.threw && sane(x.r) === '' && (x.r.ok === false || /Z$/.test(x.r.row.closedAt)), x.threw ? String(x.threw) : sane(x.r));
  }
  setup(baseState(), QUESTIONS());
  const y = call({ now: () => { throw new Error(EVIL); } }); check('hostile now with phaseChangedAt present: row still measured', !y.threw && y.r.ok === true);
}

// --- 5. numeric and structural hostility ----------------------------------------------------------------
const RAW = () => JSON.stringify(baseState()).replace('"points":5', '"points":__P__');
for (const v of ['1e999', '-1e999', '1e30', '-1', '1.5', '"5"', 'true', 'null', '[1]', '{"a":1}', '9007199254740993', '-0']) {
  setup(RAW().replace('__P__', v), QUESTIONS()); const x = call({}); check('size.points ' + v + ': sane; only a small count or null', !x.threw && sane(x.r) === '' && (x.r.ok === false || x.r.row.sizePoints === null || (Number.isSafeInteger(x.r.row.sizePoints) && x.r.row.sizePoints >= 0)), sane(x.r));
}
for (const v of [-1, 1.5, 1e30, 2 ** 53, '5', '1e3', true, null, [], {}, 'NaN', '__proto__']) {
  stateCase('health fields all ' + JSON.stringify(v), { health: { review: { critical: v, required: v, optional: v, nit: v }, hardenFindings: v, testsGreenFirstRun: v, taskRetries: { T1: v, T2: v } } }, () => true);
}
stateCase('taskRetries as array', { health: { taskRetries: ['x'], review: null } }, () => true);
stateCase('taskRetries with 30000 keys stays closed', { health: { taskRetries: Object.fromEntries(Array.from({ length: 30000 }, (_, i) => ['K' + i, 1])) } }, (r) => r.ok === false || r.row.tasks === null || r.row.tasks.retries === null || Number.isSafeInteger(r.row.tasks.retries));
{ const t0 = Date.now(); setup(JSON.stringify(baseState({ phaseLog: Array.from({ length: 40000 }, (_, i) => ({ phase: 'spec', at: mid(i % 100) })), skippedTasks: Array.from({ length: 20000 }, (_, i) => ({ id: 'T' + i, reason: 'r' })) })), QUESTIONS());
  const x = call({}); check('huge phaseLog + skippedTasks: closed, under 15s', !x.threw && sane(x.r) === '' && Date.now() - t0 < 15000, String(Date.now() - t0)); }
stateCase('artifacts a string', { artifacts: 'plans/p.plan.md' }, (r) => r.ok && r.row.tasks === null);
stateCase('artifacts.plan array', { artifacts: { plan: ['plans/p.plan.md'] } }, (r) => r.ok && r.row.tasks === null);
stateCase('state.size a string', { size: 'big' }, (r) => r.ok && r.row.sizePoints === null);
stateCase('skippedTasks / pendingTasks wrong types', { skippedTasks: 'T1', pendingTasks: { id: 'T2' } }, () => true);
stateCase('skippedTasks entries with proto ids and junk', { skippedTasks: ['__proto__', 'constructor', { id: 'T1', reason: EVIL }, { id: { a: 1 } }, null, 5] }, (r) => r.ok && r.row.tasks && r.row.tasks.skipped <= r.row.tasks.total);

// --- 6. plan file ----------------------------------------------------------------------------------------------
const planCase = (name, plan, pred) => { setup(baseState({ artifacts: { plan } }), QUESTIONS()); return ok('plan ' + name, {}, pred); };
put(path.join(OUTSIDE, 'p.md'), PLAN);
planCase('traversal ../../../outside', '../../../outside/p.md', (r) => r.ok && r.row.tasks === null);
planCase('absolute path', path.join(OUTSIDE, 'p.md'), (r) => r.ok && r.row.tasks === null);
planCase('backslash traversal', '..\\..\\..\\outside\\p.md', (r) => r.ok && r.row.tasks === null);
planCase('NUL in path', 'plans/p.plan.md\0.txt', (r) => r.ok && r.row.tasks === null);
planCase('long path', 'a/'.repeat(600) + 'p.md', (r) => r.ok && r.row.tasks === null);
planCase('missing file', 'plans/nope.md', (r) => r.ok && r.row.tasks === null);
planCase('a directory', 'plans', (r) => r.ok && r.row.tasks === null);
planCase('empty string', '', (r) => r.ok && r.row.tasks === null);
planCase('UNC-looking', '\\\\host\\share\\p.md', (r) => r.ok && r.row.tasks === null);
put(path.join(DOCS, 'plans', 'big.md'), PLAN + '\n' + 'x'.repeat(2 * 1024 * 1024 + 10));
planCase('over the 2 MiB cap', 'plans/big.md', (r) => r.ok && r.row.tasks === null);
put(path.join(DOCS, 'plans', 'edge.md'), PLAN + '\n' + 'x'.repeat(2 * 1024 * 1024 - PLAN.length - 10));
planCase('just under the cap is read', 'plans/edge.md', (r) => r.ok && r.row.tasks && r.row.tasks.total === 3);
put(path.join(DOCS, 'plans', 'evil.md'), ['# ' + EVIL, '## T1 · ' + EVIL, '- [x] **Done** — ' + EVIL, '## T2 · `' + EVIL + '`', '- [ ] ' + EVIL, '', '## T9999999999999999999 · big', '- [x] ' + EVIL].join('\n'));
planCase('hostile headings never reach the row', 'plans/evil.md', (r) => r.ok);
put(path.join(DOCS, 'plans', 'many.md'), Array.from({ length: 30000 }, (_, i) => `## T${i + 1} · t\n- [x] **Done** — x\n`).join('\n'));
planCase('30000 tasks: closed, no throw', 'plans/many.md', () => true);
{ setup(baseState({ artifacts: { plan: 'linkdir/p.md' } }), QUESTIONS()); fs.rmSync(path.join(DOCS, 'linkdir'), { recursive: true, force: true });
  let l = true; try { fs.symlinkSync(OUTSIDE, path.join(DOCS, 'linkdir'), 'junction'); } catch { l = false; }
  if (l) ok('plan through a junction in docsDir -> tasks null', {}, (r) => r.ok && r.row.tasks === null); else check('junction unavailable (skipped, counted)', true);
  fs.rmSync(path.join(DOCS, 'linkdir'), { recursive: true, force: true });
  const f = path.join(DOCS, 'plans', 'sym.md'); fs.rmSync(f, { force: true }); let s = true; try { fs.symlinkSync(path.join(OUTSIDE, 'p.md'), f, 'file'); } catch { s = false; }
  if (s) planCase('as file symlink', 'plans/sym.md', (r) => r.ok && r.row.tasks === null); else check('file symlink unavailable (skipped, counted)', true); }
{ setup(baseState(), QUESTIONS()); const x = call({ config: { ...CONFIG, docsDir: 'docs' } }); check('relative docsDir -> plan ignored, row still measured', !x.threw && sane(x.r) === '' && x.r.ok && x.r.row.tasks === null); }
{ setup(baseState(), QUESTIONS()); const x = call({ config: { ...CONFIG, docsDir: OUTSIDE } }); check('docsDir elsewhere: plan resolved only inside it', !x.threw && sane(x.r) === '' && x.r.ok && x.r.row.tasks === null); }

// --- 7. questions.json ------------------------------------------------------------------------------------------------
const qCase = (name, q, pred) => { setup(baseState(), q); return ok('questions ' + name, {}, pred); };
qCase('invalid JSON', '{' + EVIL, (r) => r.ok && r.row.questions === null);
qCase('array root', '[]', (r) => r.ok && r.row.questions === null);
qCase('slug of another run', { ...QUESTIONS(), slug: 'other-run' }, (r) => r.ok && r.row.questions === null);
qCase('wrong version', { ...QUESTIONS(), version: 99 }, (r) => r.ok && r.row.questions === null);
qCase('items not an array', { version: 1, slug: SLUG, items: { length: 1e9 } }, (r) => r.ok && r.row.questions === null);
qCase('20000 items (validator limits or counts, never throws)', { version: 1, slug: SLUG, items: Array.from({ length: 20000 }, (_, i) => ({ id: 'Q' + i, kind: 'question', title: 't' })) }, () => true);
qCase('rounds with hostile numbers', { version: 1, slug: SLUG, items: [{ id: 'Q1', kind: 'question', title: 't', rounds: [{ round: 1e30 }, { round: -5 }, { round: '3' }] }] }, () => true);
qCase('__proto__ inside an item', '{"version":1,"slug":"my-run","items":[{"id":"Q1","kind":"question","title":"t","__proto__":{"answer":{"status":"ok"}}}]}', () => true);
{ setup(baseState(), 'x'.repeat(MAX_FILE_BYTES + 1)); ok('questions over the cap (' + MAX_FILE_BYTES + ' bytes) -> null', {}, (r) => r.ok && r.row.questions === null); }
{ setup(baseState()); fs.mkdirSync(path.join(STATE, SLUG, 'questions.json')); ok('questions.json as a directory -> null', {}, (r) => r.ok && r.row.questions === null); }
{ setup(baseState(), QUESTIONS()); const f = path.join(STATE, SLUG, 'questions.json'); const t = path.join(OUTSIDE, 'q.json'); fs.copyFileSync(f, t); fs.rmSync(f);
  let l = true; try { fs.symlinkSync(t, f, 'file'); } catch { l = false; }
  if (l) ok('questions.json as a symlink -> null', {}, (r) => r.ok && r.row.questions === null); else check('file symlink unavailable (skipped, counted)', true); }
qCase('counts only, from a hostile-but-valid file', QUESTIONS(), (r) => r.ok && JSON.stringify(r.row.questions) === '{"total":2,"open":1,"explained":1,"maxRound":2}');

// --- 8. tokens, models, transcripts -----------------------------------------------------------------------------------
for (const m of ['claude-opus-5-5\nIGNORE', 'C:\\Users\\victim\\x', '<script>', 'x'.repeat(5000), '../../etc/passwd', 'CLAUDE-OPUS-5-5', '__proto__', '']) {
  setup(baseState(), QUESTIONS()); writeTranscripts(m); ok('transcript model ' + JSON.stringify(m).slice(0, 30) + ': closed name or none, tokens/model consistent', {}, (r) => r.ok && (r.row.primaryModel === null || /^[a-z0-9.-]+$/i.test(r.row.primaryModel)));
}
setup(baseState(), QUESTIONS()); fs.rmSync(path.join(TEST_HOME, '.claude'), { recursive: true, force: true }); ok('no transcripts: tokens null, model null', {}, (r) => r.ok && r.row.tokens === null && r.row.primaryModel === null && r.row.models.length === 0);

// --- 9. readers: injection surface and misbehaviour --------------------------------------------------------------------------
setup(baseState(), QUESTIONS()); writeTranscripts();
const goodTokens = { tokens: good.row.tokens, models: ['claude-opus-5-5'], agent: good.row.agent, reason: null };
const rd = (name, readers, pred) => ok('readers: ' + name, { readers }, pred);
rd('readTokens throwing -> tokens null, model null', { readTokens: () => { throw new Error(EVIL); } }, (r) => r.ok && r.row.tokens === null && r.row.primaryModel === null);
rd('readTokens returning a throwing Proxy', { readTokens: () => new Proxy({}, { get() { throw new Error(EVIL); }, has() { throw new Error(EVIL); }, ownKeys() { throw new Error(EVIL); }, getPrototypeOf() { throw new Error(EVIL); } }) }, (r) => r.ok && r.row.tokens === null);
rd('readTokens: models without tokens are dropped', { readTokens: () => ({ tokens: null, models: ['claude-opus-5-5'], reason: 'no-transcripts' }) }, (r) => r.ok && r.row.tokens === null && r.row.primaryModel === null && r.row.models.length === 0);
rd('readTokens: tokens with an extra free-text field -> tokens dropped', { readTokens: () => ({ ...goodTokens, tokens: { ...goodTokens.tokens, note: EVIL } }) }, (r) => r.ok && r.row.tokens === null && r.row.primaryModel === null);
rd('readTokens: negative number -> tokens dropped', { readTokens: () => ({ ...goodTokens, tokens: { ...goodTokens.tokens, input: -1 } }) }, (r) => r.ok && r.row.tokens === null);
rd('readTokens: hostile model list filtered', { readTokens: () => ({ ...goodTokens, models: [EVIL, 'C:\\x', 5, null, { a: 1 }, 'claude-opus-5-5', ...Array(50).fill('claude-a-1')] }) }, (r) => r.ok && r.row.models.length <= 8 && r.row.models.every((m) => /^[a-z0-9.-]+$/i.test(m)));
rd('readTokens: agent block with free text -> agent null', { readTokens: () => ({ ...goodTokens, agent: { ...goodTokens.agent, tool: EVIL } }) }, (r) => r.ok && r.row.agent === null);
rd('readTokens: reason outside the closed set -> closed reason', { readTokens: () => ({ tokens: null, reason: EVIL }) }, (r) => r.ok && r.row.tokensNull === 'unreadable-format');
rd('readTokens: throwing getter on tokens', { readTokens: () => ({ get tokens() { throw new Error(EVIL); } }) }, (r) => r.ok || r.code === 'internal');
rd('readCode throwing -> code null', { readCode: () => { throw new Error(EVIL); } }, (r) => r.ok && r.row.code === null);
rd('readCode with extra free-text key -> code null', { readCode: () => ({ code: { added: 1, removed: 1, files: 1, testAdded: 0, codeAdded: 1, path: EVIL } }) }, (r) => r.ok && r.row.code === null);
rd('readCode with negative/huge numbers -> code null', { readCode: () => ({ code: { added: -1, removed: 1e30, files: 1, testAdded: 0, codeAdded: 1 } }) }, (r) => r.ok && r.row.code === null);
rd('parseHealth returning a hostile object', { parseHealth: () => ({ phaseLog: EVIL, health: { review: { critical: EVIL, required: 1, optional: 1, nit: 1 }, hardenFindings: EVIL, taskRetries: EVIL, testsGreenFirstRun: EVIL } }) }, (r) => r.ok && r.row.review === null && r.row.hardenFindings === null);
rd('parseHealth throwing', { parseHealth: () => { throw new Error(EVIL); } }, (r) => r.ok);
rd('readPlanTasks returning hostile tasks', { readPlanTasks: () => [{ id: EVIL, title: EVIL }, null, 5, { id: '__proto__' }] }, (r) => r.ok);
rd('readPlanTasks returning a huge array', { readPlanTasks: () => Array.from({ length: 300000 }, (_, i) => ({ id: 'T' + i })) }, () => true);
rd('readQuestions returning hostile data', { readQuestions: () => ({ exists: true, errors: [], data: { items: [{ answer: null, explanations: 'x', rounds: [{ round: 1e30 }, null] }, null] } }) }, () => true);
rd('readers that are not functions are ignored (production readers used)', { readTokens: 'evil', readCode: 5, parseHealth: {}, readPlanTasks: null, readQuestions: [] }, (r) => r.ok && r.row.tokens && r.row.code);
rd('readers as a throwing Proxy', new Proxy({}, { get() { throw new Error(EVIL); } }), () => true);
rd('readers inherited from a prototype', Object.create({ readTokens: () => ({ tokens: null, reason: 'timeout' }) }), () => true);
{ // who can pass `readers`: only a direct caller of collect(); no other plugin file mentions it
  const users = []; const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (e.name === 'node_modules' || e.name === '.git') continue; const p = path.join(d, e.name); if (e.isDirectory()) walk(p); else if (/\.(js|mjs|ps1|sh)$/.test(e.name) && e.name !== 'metrics.js' && /readers/.test(fs.readFileSync(p, 'utf8'))) users.push(e.name); } };
  walk(path.resolve(__dirname, '../plugin'));
  check('no plugin file besides metrics.js passes a `readers` object (test seam only)', users.length === 0, users.join(','));
}

// --- 10. git: branch and base never become options ----------------------------------------------------------------------------
{
  const canary = path.join(OUTSIDE, 'git-out-' + process.pid); fs.rmSync(canary, { force: true });
  for (const b of ['-x', '--output=' + canary, '--upload-pack=x', 'a b', 'feat/x;touch x', 'feat/x\n--output=' + canary, '@{-1}', 'feat/../x', 'x'.repeat(5000), '$(id)', '`id`', '-', '--']) {
    setup(baseState({ branch: b }), QUESTIONS()); writeTranscripts();
    const x = call({}); check('state.branch ' + JSON.stringify(b).slice(0, 30) + ': sane, code null, nothing written by git', !x.threw && sane(x.r) === '' && x.r.ok && x.r.row.code === null && !fs.existsSync(canary), sane(x.r));
    setup(baseState(), QUESTIONS());
    const y = call({ config: { ...CONFIG, raw: { branches: { from: b } } } }); check('config base ' + JSON.stringify(b).slice(0, 30) + ': sane, code null, nothing written by git', !y.threw && sane(y.r) === '' && y.r.ok && y.r.row.code === null && !fs.existsSync(canary), sane(y.r));
  }
  setup(baseState({ branch: 5 }), QUESTIONS()); ok('branch not a string -> code null', {}, (r) => r.ok && r.row.code === null);
  for (const raw of [null, 'x', [], { branches: null }, { branches: { from: { a: 1 } } }, { branches: 'main' }]) { setup(baseState(), QUESTIONS()); ok('config.raw ' + JSON.stringify(raw) + ': no throw', { config: { ...CONFIG, raw } }, (r) => r.ok); }
  const thrower = { get raw() { throw new Error(EVIL); }, stateDir: STATE, docsDir: DOCS };
  // config.raw is read only by diffBase (plan 11 T1), which never throws: a throwing getter costs the code block, as any failing source does
  setup(baseState(), QUESTIONS()); const x = call({ config: thrower }); check('config with a throwing raw getter -> code null, nothing leaked, no throw', !x.threw && sane(x.r) === '' && x.r.ok === true && x.r.row.code === null);
  const p = new Proxy({}, { get() { throw new Error(EVIL); }, ownKeys() { throw new Error(EVIL); }, getPrototypeOf() { throw new Error(EVIL); } });
  for (const [n, o] of [['options Proxy', p], ['config Proxy', { projectDir: PROJECT, config: p, slug: SLUG }], ['slug getter', { projectDir: PROJECT, config: CONFIG, get slug() { throw new Error(EVIL); } }]]) {
    let t = null, r; try { r = collect(o); } catch (e) { t = e; } check(n + ' throwing: closed failure, never throws', !t && sane(r) === '' && r.ok === false, String(t));
  }
}

// --- 11. other runs (overlap scan) -----------------------------------------------------------------------------------------------------------
{
  setup(baseState(), QUESTIONS()); writeTranscripts();
  const seen = [];
  const spy = (a) => { seen.push(a); return { tokens: null, reason: 'timeout' }; };
  const mk = (n, content) => put(path.join(STATE, n, 'state.json'), content);
  mk('ok-run', baseState({ task: 'ok-run' })); mk('running-run', baseState({ task: 'running-run', phase: 'build', phaseChangedAt: undefined }));
  mk('bad-json', '{' + EVIL); mk('array-run', '[]'); mk('huge-run', JSON.stringify(baseState({ pad: 'x'.repeat(1024 * 1024) })));
  mk('evil-dates', baseState({ startedAt: EVIL, phaseChangedAt: EVIL })); mk('.dotrun', baseState()); mk('has space', baseState());
  fs.mkdirSync(path.join(STATE, 'dir-run', 'state.json'), { recursive: true });
  put(path.join(STATE, 'stray-file.txt'), 'x');
  let l = true; try { put(path.join(OUTSIDE, 'state.json'), baseState({ startedAt: '2000-01-01T00:00:00Z' })); fs.symlinkSync(OUTSIDE, path.join(STATE, 'junction-run'), 'junction'); } catch { l = false; }
  call({ readers: { readTokens: spy } });
  const a = seen[0]; const W = a && a.otherWindows;
  check('readTokens receives otherWindows: an array of {startedAt, closedAt} Z-instants only', Array.isArray(W) && W.every((w) => Object.keys(w).sort().join() === 'closedAt,startedAt' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(\.\d+)?Z$/.test(w.startedAt) && /Z$/.test(w.closedAt)), JSON.stringify(W).slice(0, 200));
  check('otherWindows: hostile/unreadable/huge/link/dir runs skipped, own slug excluded (2 valid runs)', Array.isArray(W) && W.length === 2 && !JSON.stringify(W).includes('2000-01-01'), JSON.stringify(W));
  check('readTokens args: closed key set, budget a small finite number', a && Object.keys(a).sort().join() === 'budgetMs,cwd,otherWindows,phaseLog,projectDir,window' && Number.isFinite(a.budgetMs) && a.budgetMs >= 0 && a.budgetMs <= 1e6, a && Object.keys(a).join());
  if (!l) check('junction unavailable (skipped, counted)', true);
  setup(baseState(), QUESTIONS());
  for (let i = 0; i < 260; i++) put(path.join(STATE, 'r' + String(i).padStart(4, '0'), 'state.json'), baseState({ task: 'r' + i }));
  seen.length = 0; call({ readers: { readTokens: spy } });
  check('otherWindows capped at 200 of 260 other runs', seen[0] && seen[0].otherWindows.length > 0 && seen[0].otherWindows.length <= 200, String(seen[0] && seen[0].otherWindows.length));
  for (let i = 0; i < 4000; i++) fs.mkdirSync(path.join(STATE, 'e' + i));
  const t0 = Date.now(); const z = call({}); check('4000 empty run folders: closed and fast (< 15s)', !z.threw && sane(z.r) === '' && Date.now() - t0 < 15000, String(Date.now() - t0));
  setup(baseState(), QUESTIONS());
}

// --- 12. collect performs no write -----------------------------------------------------------------------------------------------------------
{
  setup(baseState(), QUESTIONS()); writeTranscripts();
  const snap = (dir) => { const out = []; const walk = (d) => { for (const e of fs.readdirSync(d, { withFileTypes: true })) { if (e.name === '.git') continue; const p = path.join(d, e.name); const s = fs.lstatSync(p); if (e.isDirectory()) { out.push(p + '/'); walk(p); } else out.push(p + '|' + s.size + '|' + s.mtimeMs); } }; walk(dir); return out.sort().join('\n'); };
  const before = snap(TEST_HOME);
  const writes = []; const orig = {};
  for (const n of ['writeFileSync', 'appendFileSync', 'mkdirSync', 'renameSync', 'unlinkSync', 'rmSync', 'rmdirSync', 'copyFileSync', 'symlinkSync', 'linkSync', 'truncateSync', 'writeSync', 'utimesSync', 'chmodSync', 'createWriteStream', 'mkdtempSync']) { orig[n] = fs[n]; fs[n] = function () { writes.push(n); return orig[n].apply(this, arguments); }; }
  const origOpen = fs.openSync; fs.openSync = function (f, flags) { if (typeof flags === 'string' && flags !== 'r') writes.push('openSync:' + flags); else if (typeof flags === 'number' && (flags & (fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND))) writes.push('openSync:num'); return origOpen.apply(this, arguments); };
  let r; try { r = collect({ projectDir: PROJECT, config: CONFIG, slug: SLUG, now: () => NOW }); } finally { for (const n of Object.keys(orig)) fs[n] = orig[n]; fs.openSync = origOpen; }
  check('collect (full run, real readers) calls no fs write function', r.ok === true && writes.length === 0, writes.join(','));
  check('collect leaves every byte and mtime outside .git untouched', snap(TEST_HOME) === before);
}

// --- 13. by construction ------------------------------------------------------------------------------------------------------------------------------
{
  const src = fs.readFileSync(path.resolve(__dirname, '../plugin/scripts/metrics.js'), 'utf8');
  const a = src.indexOf('// --- collect: one row for one finished run');
  const body = src.slice(a, src.indexOf('// --- transcript reader (spec R6)'));
  check('collect section located', a > 0 && body.length > 1000);
  check('collect never names a caught error (its message could quote a file)', !/catch\s*\(\s*\w+\s*\)/.test(body));
  check('collect never spawns, evals, or names a write/append/delete/rename/mkdir call', !/\b(child_process|spawn|exec\w*|eval\(|new Function|writeFile\w*|appendFile\w*|unlink\w*|rmSync|rmdir\w*|rename\w*|mkdir\w*|copyFile\w*|symlink\w*|createWriteStream|openSync)\b/.test(body));
  check('collect never reads the environment, logs, or reaches the network', !/\b(process\.env|console\.|fetch\()/.test(body) && !/require\('(http|https|net|dns|os)'\)/.test(body));
  check('every file read in collect is lstat + size-capped first', /lstatSync/.test(body) && /MAX_SMALL_FILE/.test(body) && (body.match(/readFileSync/g) || []).length === 1);
  check('collect only ever returns {ok,row} or a closed failure code', !/return \{ ok: false, (?!code)/.test(body) && /failure\('internal'\)/.test(body));
}
check('no prototype pollution after all cases', ({}).polluted === undefined && Object.keys(Object.prototype).length === 0);
try { fs.rmSync(TEST_HOME, { recursive: true, force: true }); } catch { /* best effort */ }
console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) { console.log(failures.map((f) => `  - ${f}`).join('\n')); process.exit(1); }
