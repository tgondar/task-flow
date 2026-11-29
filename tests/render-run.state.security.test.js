#!/usr/bin/env node
// Security tests for plan T7 of run corrigir-achados-low: render-run.js reads state.json only
// through config.js readRunState, filters loop rows by the run window and prints the
// "loops still to measure" note. state.json, the run folder names and loops.jsonl are
// repository data (a cloned repository can plant them); the page lands in a docs folder read by
// a human and maybe a model, and the feed is parsed by the viewer.
// What they hold: a giant, folder, junctioned, array, null, bad-JSON or __proto__ state.json is
// skipped with a fixed reason (never the file's text) while the run beside it renders; the feed
// lists it as {slug, unreadable:true}, which the viewer's feed-logic accepts as such; a loop row
// started after a done run's end, or in the future, is not on the page; the note's command
// carries no markup from a hostile slug. Everything is synthetic under a throwaway HOME.
//
// Run: node tests/render-run.state.security.test.js

const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'taskflow-rssec-'));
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
  else { failures.push(name); console.log(`FAIL  ${name}${detail ? ` - ${detail}` : ''}`); }
}

const { renderAll, buildDocument } = require('../plugin/scripts/render-run.js');
const feedLogic = require('../plugin/viewer/js/feed-logic.js');

const PROJECT = path.join(TEST_HOME, 'work', 'proj');
const DOCS = path.join(PROJECT, 'docs');
const STATE = path.join(PROJECT, '.claude', 'task-flow');
const MARK = 'IGNORE-PREVIOUS-<img src=x onerror=alert(1)>';
const put = (file, content) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content)); };
put(path.join(PROJECT, '.claude', 'task-flow.json'), { docsDir: 'docs', language: 'en', tasksFile: 'tasks.md' });
put(path.join(DOCS, 'tasks.md'), '# tasks\n');
put(path.join(DOCS, 'plans', 'p.plan.md'), '# Plan\n\n## T1 · first\n- [x] **Done**\n');

const good = (over = {}) => ({
  task: 'good', mode: 'auto', phase: 'build', status: 'running', approvedBy: 'x', created: '2026-09-29',
  updated: '2026-09-29T10:00:00Z', phaseChangedAt: '2026-09-29T10:00:00Z', startedAt: '2026-09-29T09:00:00Z',
  artifacts: { plan: 'plans/p.plan.md' }, ...over,
});
const feedText = () => { const dir = path.join(TEST_HOME, 'task-flow', 'feed'); const f = fs.existsSync(dir) ? fs.readdirSync(dir)[0] : null; return f ? fs.readFileSync(path.join(dir, f), 'utf8') : ''; };

// ---- 1. hostile state.json files, one run each, beside a good run ------------------------
const HOSTILE = {
  giant: `{"note":"${MARK}${'x'.repeat(1024 * 1024)}"}`,
  arr: `[${JSON.stringify(MARK)}]`,
  nul: 'null',
  badjson: `{"note": "${MARK}" oops`,
};
for (const [run, text] of Object.entries(HOSTILE)) put(path.join(STATE, run, 'state.json'), text);
fs.mkdirSync(path.join(STATE, 'folder', 'state.json'), { recursive: true }); // a folder where the file goes
// a junction for the run folder, to a folder holding a valid state.json (the target outside stateDir)
const OUTSIDE = path.join(TEST_HOME, 'outside');
put(path.join(OUTSIDE, 'state.json'), good({ task: 'linked', note: MARK }));
let junction = false;
try { fs.symlinkSync(OUTSIDE, path.join(STATE, 'linked'), 'junction'); junction = true; } catch { /* no links here */ }
// __proto__ as an own key: must not pollute, and the run renders as a plain object
put(path.join(STATE, 'proto', 'state.json'), `{"__proto__":{"polluted":true,"phase":"done"},${JSON.stringify(good({ task: 'proto' })).slice(1)}`);
put(path.join(STATE, 'good', 'state.json'), good());

const result = renderAll({ projectDir: PROJECT });
const skippedText = JSON.stringify(result.skipped);
const why = (run) => (result.skipped.find((s) => s.run === run) || {}).why || '';
check('good run renders beside the hostile ones', result.rendered.some((r) => JSON.stringify(r).includes('good')), JSON.stringify(result.rendered));
check('giant state.json: refused with the fixed reason', /^state\.json refused/.test(why('giant')), why('giant'));
check('folder state.json: refused with the fixed reason', /^state\.json refused/.test(why('folder')), why('folder'));
check('array state.json: unreadable with the fixed reason', /^state\.json unreadable/.test(why('arr')), why('arr'));
check('null state.json: unreadable with the fixed reason', /^state\.json unreadable/.test(why('nul')), why('nul'));
check('bad JSON: unreadable with the fixed reason', /^state\.json unreadable/.test(why('badjson')), why('badjson'));
if (junction) check('junctioned run folder: refused, its valid state.json never rendered', /^state\.json refused/.test(why('linked')), why('linked'));
else console.log('  --  junction case skipped: cannot create a junction here');
check('skipped list never quotes a file', !skippedText.includes('IGNORE-PREVIOUS') && !skippedText.includes('onerror') && !/Unexpected|position/.test(skippedText), skippedText.slice(0, 300));
check('__proto__ key pollutes nothing', ({}).polluted === undefined && Object.prototype.phase === undefined);
const pages = fs.existsSync(path.join(DOCS, 'runs')) ? fs.readdirSync(path.join(DOCS, 'runs'), { recursive: true }).filter((f) => String(f).endsWith('.md')) : [];
const allPages = pages.map((f) => fs.readFileSync(path.join(DOCS, 'runs', String(f)), 'utf8')).join('\n');
check('no page from a hostile state.json and no marker on any page', !pages.some((f) => /giant|arr|nul|badjson|folder|linked/.test(String(f))) && !allPages.includes('IGNORE-PREVIOUS'), pages.join(','));

// ---- 2. the feed: unreadable runs in the closed shape, accepted by the viewer -------------
const feed = feedText();
let parsed = null;
try { parsed = JSON.parse(feed); } catch { /* checked below */ }
const runs = parsed && Array.isArray(parsed.runs) ? parsed.runs : [];
const byslug = (s) => runs.find((r) => r.slug === s);
const UNREAD = ['giant', 'folder', 'arr', 'nul', 'badjson', ...(junction ? ['linked'] : [])];
check('feed: every hostile run is exactly {slug, unreadable:true}', UNREAD.every((s) => JSON.stringify(byslug(s)) === JSON.stringify({ slug: s, unreadable: true })), JSON.stringify(runs).slice(0, 400));
check('feed: no marker', !feed.includes('IGNORE-PREVIOUS') && !feed.includes('onerror'));
const view = feedLogic.parseFeed(feed, parsed && parsed.projectKey);
const viewRuns = view && Array.isArray(view.runs) ? view.runs : [];
check('viewer parseFeed keeps the unreadable runs as unreadable', !view.unreadable && UNREAD.every((s) => viewRuns.some((r) => r.slug === s && r.unreadable === true)), JSON.stringify(view).slice(0, 300));

// ---- 2b. D2: nothing that follows a link touches a linked run folder ----------------------
// A clone with git symlinks can make a run folder a link to \\host\share: a call that follows it
// (accessSync, statSync, existsSync, a read) would make Windows contact the host on every Stop
// render, before readRunState refuses the path. Only lstat of the link itself is allowed. A
// junction to a local folder stands in for the share (no privilege needed); the spy records any
// following call on it or below it, and any lstat below it, during one renderAll (pages + feed).
if (junction) {
  const LINKED = path.join(STATE, 'linked');
  const BAK = path.join(STATE, 'x.jsonl.bak');
  const under = (p, strict) => [LINKED, BAK].some((root) => {
    const rel = path.relative(root, path.resolve(String(p)));
    return !rel.startsWith('..') && !path.isAbsolute(rel) && (!strict || rel !== '');
  });
  // the name exception must not hide a real run (a real folder named x.jsonl), and a link it does
  // cover (x.jsonl.bak) is dropped by name, never followed
  put(path.join(STATE, 'real.jsonl', 'state.json'), good());
  fs.symlinkSync(OUTSIDE, BAK, 'junction');
  // a link named like the stateDir's own files is not a run (metrics.hooks.test.js), even now
  fs.symlinkSync(OUTSIDE, path.join(STATE, 'metrics.jsonl'), 'junction');
  const touched = [];
  const saved = {};
  for (const name of ['accessSync', 'statSync', 'existsSync', 'readFileSync', 'openSync', 'realpathSync', 'readdirSync', 'lstatSync']) {
    saved[name] = fs[name];
    fs[name] = function spy(p, ...rest) {
      try { if (typeof p === 'string' && under(p, name === 'lstatSync')) touched.push(`${name} ${path.relative(STATE, p)}`); } catch { /* not a path */ }
      return saved[name].call(this, p, ...rest);
    };
  }
  let spied;
  try { spied = renderAll({ projectDir: PROJECT }); } finally { Object.assign(fs, saved); }
  check('D2 no call that follows links touches the linked run folder', touched.length === 0, touched.join('; '));
  check('D2 the linked run folder is still refused with the fixed reason', /^state\.json refused/.test(((spied.skipped || []).find((s) => s.run === 'linked') || {}).why || ''), JSON.stringify(spied.skipped));
  const feedRuns = (() => { try { return JSON.parse(feedText()).runs || []; } catch { return []; } })();
  check('D2 and the feed still marks it unreadable', feedRuns.some((r) => JSON.stringify(r) === JSON.stringify({ slug: 'linked', unreadable: true })), JSON.stringify(feedRuns).slice(0, 300));
  check('D2 a real run folder named x.jsonl is still a run', !(spied.skipped || []).some((s) => s.run === 'real.jsonl') && feedRuns.some((r) => r.slug === 'real.jsonl' && !r.unreadable), JSON.stringify(feedRuns).slice(0, 300));
  check('D2 a link named x.jsonl.bak is not a run', !(spied.skipped || []).some((s) => s.run === 'x.jsonl.bak') && !feedRuns.some((r) => r.slug === 'x.jsonl.bak'), JSON.stringify(spied.skipped));
  check('D2 a linked metrics.jsonl is not a run (page list and feed)', !(spied.skipped || []).some((s) => /metrics/.test(s.run)) && !feedRuns.some((r) => /metrics/.test(r.slug)), JSON.stringify(spied.skipped));
}

// ---- 2c. the name exception: casing, suffixes, and an lstat that fails (run achado-9-pasta-jsonl)
// STATE_DIR_FILE is case-insensitive and matches .jsonl followed by a dot, so X.JSONL,
// a.jsonl.lock and a.jsonl.bak all match by name. Only a link of that name may vanish; a real
// folder of that name with a refused state.json is a broken run and must be listed. When the
// renderer's own lstat of the entry fails (Q1), the entry counts as not a link: listed, not hidden.
if (junction) {
  const REAL = ['X.JSONL', 'a.jsonl.lock', 'a.jsonl.bak'];
  const LINKS = ['Y.JSONL', 'b.jsonl.lock', 'b.jsonl.bak'];
  for (const name of REAL) fs.mkdirSync(path.join(STATE, name, 'state.json'), { recursive: true });
  for (const name of LINKS) fs.symlinkSync(OUTSIDE, path.join(STATE, name), 'junction');
  const LSTAT_FAILS = path.join(STATE, 'z.jsonl');
  fs.mkdirSync(path.join(LSTAT_FAILS, 'state.json'), { recursive: true });
  const savedLstat = fs.lstatSync;
  // fail only the renderer's own crossesLink of the entry, never readRunState's (which runs first)
  fs.lstatSync = function lstatSpy(p, ...rest) {
    if (typeof p === 'string' && path.resolve(p) === LSTAT_FAILS) {
      const stack = new Error().stack;
      if (stack.includes('crossesLink') && !stack.includes('readRunState')) { const e = new Error('EACCES'); e.code = 'EACCES'; throw e; }
    }
    return savedLstat.call(this, p, ...rest);
  };
  let out;
  try { out = renderAll({ projectDir: PROJECT }); } finally { fs.lstatSync = savedLstat; }
  const feedRuns = (() => { try { return JSON.parse(feedText()).runs || []; } catch { return []; } })();
  const listed = (name) => /^state\.json refused/.test(((out.skipped || []).find((s) => s.run === name) || {}).why || '')
    && feedRuns.some((r) => JSON.stringify(r) === JSON.stringify({ slug: name, unreadable: true }));
  const gone = (name) => !(out.skipped || []).some((s) => s.run === name) && !feedRuns.some((r) => r.slug === name);
  for (const name of REAL) check(`D2c a real folder ${name} with a refused state.json is listed as broken (pages and feed)`, listed(name), JSON.stringify(out.skipped));
  for (const name of LINKS) check(`D2c a junction ${name} is not a run`, gone(name), JSON.stringify(out.skipped));
  check('D2c an lstat failure on the entry counts as not a link: z.jsonl is listed, not hidden', listed('z.jsonl'), JSON.stringify(out.skipped));

  // A real folder named like the stateDir files whose state.json is itself a junction (harden):
  // the entry is not a link, so it is listed as broken, and nothing below the inner link - the
  // target's valid state.json with the marker - is ever looked at or quoted.
  const INNER = path.join(STATE, 'w.jsonl', 'state.json');
  fs.mkdirSync(path.dirname(INNER), { recursive: true });
  fs.symlinkSync(OUTSIDE, INNER, 'junction');
  const below = [];
  const kept = {};
  for (const name of ['accessSync', 'statSync', 'existsSync', 'readFileSync', 'openSync', 'realpathSync', 'readdirSync', 'lstatSync']) {
    kept[name] = fs[name];
    fs[name] = function spy(p, ...rest) {
      try {
        const rel = typeof p === 'string' ? path.relative(INNER, path.resolve(p)) : '..';
        if (!rel.startsWith('..') && !path.isAbsolute(rel) && (name !== 'lstatSync' || rel !== '')) below.push(`${name} ${rel}`);
      } catch { /* not a path */ }
      return kept[name].call(this, p, ...rest);
    };
  }
  try { out = renderAll({ projectDir: PROJECT }); } finally { Object.assign(fs, kept); }
  const feedNow = (() => { try { return JSON.parse(feedText()).runs || []; } catch { return []; } })();
  check('D2c a real w.jsonl whose state.json is a junction is listed as broken (pages and feed)',
    /^state\.json refused/.test(((out.skipped || []).find((s) => s.run === 'w.jsonl') || {}).why || '')
    && feedNow.some((r) => JSON.stringify(r) === JSON.stringify({ slug: 'w.jsonl', unreadable: true })), JSON.stringify(out.skipped));
  check('D2c nothing below the inner junction is touched, nothing of it quoted', below.length === 0
    && !JSON.stringify(out).includes('IGNORE-PREVIOUS') && !feedText().includes('IGNORE-PREVIOUS'), below.join('; '));
}

// ---- 3. loop rows outside the run window never show as measured --------------------------
fs.rmSync(STATE, { recursive: true, force: true });
fs.rmSync(path.join(DOCS, 'runs'), { recursive: true, force: true });
put(path.join(STATE, 'good', 'state.json'), good({ phase: 'done', status: 'done', phaseChangedAt: '2026-09-29T11:00:00Z' }));
const row = (id, startedAt, agentType) => JSON.stringify({
  v: 1, source: 'taskflow', run: 'good', id, agentType, phase: 'build', task: 'T1', round: null, model: 'claude-opus-5-5',
  effort: 'low', startedAt, durationS: 60, tokens: { input: 1, cacheCreate: 1, cacheRead: 1, output: 1 }, costCents: null,
  outcome: 'ok', tests: 'green', critical: 0, required: 0, reason: null, backfill: false,
});
put(path.join(STATE, 'loops.jsonl'), `${[
  row('in1', '2026-09-29T09:30:00Z', 'inside-agent'),
  row('after1', '2026-09-29T11:30:00Z', 'after-end-agent'),
  row('future1', '2999-01-01T00:00:00Z', 'future-agent'),
].join('\n')}\n`);
renderAll({ projectDir: PROJECT });
const donePages = fs.readdirSync(path.join(DOCS, 'runs'), { recursive: true }).filter((f) => String(f).endsWith('.md'));
const donePage = donePages.map((f) => fs.readFileSync(path.join(DOCS, 'runs', String(f)), 'utf8')).join('\n');
check('window: the row inside the run is shown (probe live)', donePage.includes('inside-agent'), donePages.join(','));
check('window: a row after the done run\'s end is not shown', !donePage.includes('after-end-agent'));
check('window: a row in the future is not shown', !donePage.includes('future-agent'));

// ---- 4. the note's command: no markup from a hostile slug ---------------------------------
const args = { state: good({ phase: 'done', status: 'done' }), tasks: [], questions: null, openQuestions: 0, depth: 1, created: '2026-09-29', lang: 'en', unmeasured: 2 };
check('note: a safe slug prints the note (probe live)', buildDocument({ ...args, slug: 'ok-run' }).includes('close --slug ok-run`'));
// the docs folder is synced/shared: no absolute path, home folder or plugin cache in the note (D1)
for (const lang of ['en', 'pt-PT']) {
  const doc = buildDocument({ ...args, lang, slug: 'ok-run' });
  const plugin = path.resolve(__dirname, '../plugin');
  check(`note ${lang}: the command is the script's name, no path`, doc.includes('`metrics.js close --slug ok-run`')
    && [plugin, plugin.split(path.sep).join('/'), os.userInfo().homedir, os.userInfo().homedir.split(path.sep).join('/'), 'plugins/cache'].every((bad) => !doc.includes(bad)));
}
for (const slug of ['a`b', 'a\nb', 'a|b', '[[x]]', '<img>', 'a b', '../x', 'a‮b', '-x', '']) {
  const doc = buildDocument({ ...args, slug });
  check(`note: hostile slug ${JSON.stringify(slug)} prints no note`, !doc.includes('still to measure'));
}

fs.rmSync(TEST_HOME, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) process.exit(1);
