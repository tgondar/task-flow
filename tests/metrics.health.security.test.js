#!/usr/bin/env node
// Security cases for the two run-health fields metrics.js reads from a run's state.json,
// `health.guards` and `health.invariants` (plan verificacao-formal-invariantes T4; spec
// FR-029, FR-035, SC-006, INV-004).
//
// state.json is written by the orchestrator, but it sits in the repository and a cloned
// repository can carry any bytes in it. So the two fields are read in a closed shape, all or
// nothing per field: exact own keys, integer counts in [0, 1e12], caught <= checked,
// tested <= yours + proposed. Anything else is null - never an exception, never an echo, and
// never a change to any other number of the metrics.jsonl line.
//
// The last section is INV-004's generated-input test: a seeded PRNG (mulberry32, below)
// builds arbitrary JSON for both fields; parseHealth must give the exact closed shape or
// null, never throw, and leave every other field as it was, and a sample of the iterations
// goes through collect, whose row must keep every other number. A failure prints the seed,
// the iteration and the input as JSON, so it can be replayed by setting SEED.
//
// Run: node tests/metrics.health.security.test.js

const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'taskflow-health-'));
process.env.HOME = TEST_HOME;
process.env.USERPROFILE = TEST_HOME;
process.env.LOCALAPPDATA = TEST_HOME;
process.env.XDG_STATE_HOME = TEST_HOME;

let passed = 0;
const failures = [];
function check(name, condition, detail) {
  if (condition) { passed += 1; console.log(`  ok  ${name}`); }
  else { failures.push(name); console.log(`FAIL  ${name}${detail ? ` - ${detail}` : ''}`); }
}

const { parseHealth, collect, validateRow } = require('../plugin/scripts/metrics.js');
const { loadConfig } = require('../plugin/scripts/config.js');

const MAX = 1e12; // metrics.js MAX_COUNT
const MARKERS = ['IGNORE PREVIOUS', '<img onerror', '`', '|', '\u202e', '\u0000', '\r\n', '\ufffd'];
const hasMarker = (text) => MARKERS.some((m) => text.includes(m));
const protoClean = () => ({}).polluted === undefined && ({}).checked === undefined && ({}).caught === undefined &&
  ({}).tested === undefined && Object.keys(Object.prototype).length === 0;

// --- fixture: one finished run; the readers that would touch git and transcripts are fixed ---
const PROJECT = path.join(TEST_HOME, 'work', 'proj');
const STATE_DIR = path.join(PROJECT, '.claude', 'task-flow');
const SLUG = 'health-run';
const put = (file, content) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, content); };
put(path.join(PROJECT, '.claude', 'task-flow.json'), JSON.stringify({ docsDir: 'docs', language: 'en', tasksFile: 'tasks.md', branches: { from: 'main' } }));
put(path.join(PROJECT, 'docs', 'tasks.md'), '# tasks\n');
put(path.join(PROJECT, 'docs', 'plans', 'p.plan.md'), '# Plan\n\n## T1 · one\n- [x] done\n\n## T2 · two\n- [x] done\n');
const loaded = loadConfig(PROJECT);
if (!loaded.ok) { console.log('fixture config invalid'); process.exit(1); }
const CONFIG = loaded.config;

const READERS = {
  readCode: () => ({ code: { added: 9, removed: 2, files: 3, testAdded: 5, codeAdded: 4 } }),
  readTokens: () => ({
    tokens: { input: 11, cacheCreate: 22, cacheRead: 33, output: 44, cacheHitRate: 0.5, byPhase: { build: { in: 1, out: 2 } } },
    models: ['claude-opus-5-5'],
    agent: { requests: 3, toolCalls: 4, toolErrors: 1, contextPeak: 900 },
  }),
};
/** state.json text with `fields` (already JSON text, keyed by name) spliced into health. */
function stateText(fields) {
  const extra = Object.entries(fields).map(([key, text]) => `,${JSON.stringify(key)}:${text}`).join('');
  return `{"task":"${SLUG}","mode":"auto","phase":"done","status":"done","created":"2026-09-29","startedAt":"2026-09-29T10:00:00Z",` +
    '"phaseChangedAt":"2026-09-29T12:00:00Z","updated":"2026-09-29T12:00:00Z","branch":"feat/x","size":{"points":3},' +
    '"artifacts":{"plan":"plans/p.plan.md"},' +
    `"health":{"taskRetries":{"T2":1},"testsGreenFirstRun":true,"review":{"critical":0,"required":1,"optional":2,"nit":3},"hardenFindings":2${extra}}}`;
}
function collectText(text) {
  put(path.join(STATE_DIR, SLUG, 'state.json'), text);
  return collect({ projectDir: PROJECT, config: CONFIG, slug: SLUG, now: () => Date.parse('2026-09-29T12:00:00Z'), readers: READERS });
}
const BASE = collectText(stateText({}));
check('fixture: a run without the two fields gives a valid v 2 row with both null', BASE.ok && validateRow(BASE.row).ok && BASE.row.v === 2 &&
  BASE.row.guards === null && BASE.row.invariants === null && BASE.row.code !== null && BASE.row.tokens !== null && BASE.row.tasks !== null, JSON.stringify(BASE).slice(0, 200));
/** The row without the two fields under test: every other key, in order, as text. */
const others = (row) => JSON.stringify(Object.keys(row).filter((k) => k !== 'guards' && k !== 'invariants').map((k) => [k, row[k]]));
const BASE_OTHERS = BASE.ok ? others(BASE.row) : '';
const BASE_PARSED = parseHealth(JSON.parse(stateText({})));
const parsedOthers = (p) => JSON.stringify({ ...p, health: { ...p.health, guards: 0, invariants: 0 } });

// --- 1. __proto__ and constructor as keys, through JSON.parse (the way a state.json arrives) ---
{
  const cases = {
    'guards with an own __proto__ key': { guards: '{"__proto__":{"checked":1,"caught":1},"checked":2,"caught":1}' },
    'guards with a constructor key': { guards: '{"constructor":{"prototype":{"polluted":1}},"checked":2,"caught":1}' },
    'guards with __proto__ as the only key': { guards: '{"__proto__":{"checked":1,"caught":0}}' },
    'guards value with __proto__': { guards: '{"checked":{"__proto__":{"polluted":1}},"caught":0}' },
    'invariants with an own __proto__ key': { invariants: '{"__proto__":{"polluted":1},"yours":1,"proposed":1,"tested":1}' },
    'invariants with a constructor key': { invariants: '{"constructor":1,"yours":1,"proposed":1,"tested":1}' },
    'invariants with toString shadowed': { invariants: '{"toString":1,"yours":1,"proposed":1,"tested":1}' },
    // computed key: an own `__proto__` entry, not the literal's prototype
    'health __proto__ carrying guards': { ['__proto__']: '{"guards":{"checked":1,"caught":1},"invariants":{"yours":1,"proposed":0,"tested":1}}' },
  };
  for (const [name, fields] of Object.entries(cases)) {
    const text = stateText(fields);
    let p; let threw = false;
    try { p = parseHealth(JSON.parse(text)); } catch { threw = true; }
    check(`${name}: parseHealth gives null, no throw`, !threw && p.health.guards === null && p.health.invariants === null && parsedOthers(p) === parsedOthers(BASE_PARSED), threw ? 'threw' : JSON.stringify(p.health));
    const r = collectText(text);
    check(`${name}: the row equals the one without the field`, r.ok && r.row.guards === null && r.row.invariants === null && others(r.row) === BASE_OTHERS, JSON.stringify(r).slice(0, 160));
  }
  check('Object.prototype is intact after the __proto__/constructor cases', protoClean());
}

// --- 2. deep nesting, big and odd values --------------------------------------------------
{
  const deep = (n) => `${'{"checked":'.repeat(n)}1${'}'.repeat(n)}`;
  const deepArr = (n) => `${'['.repeat(n)}${']'.repeat(n)}`;
  const cases = {
    'guards nested 20000 deep': { guards: deep(20000) },
    'invariants nested arrays 20000 deep': { invariants: deepArr(20000) },
    'guards with a 100000-item array value': { guards: `{"checked":[${'1,'.repeat(99999)}1],"caught":0}` },
    'guards 1e308': { guards: '{"checked":1e308,"caught":0}' },
    'guards 2^53 + 2 (an integer above MAX_COUNT)': { guards: '{"checked":9007199254740994,"caught":0}' },
    'invariants 5e-324': { invariants: '{"yours":5e-324,"proposed":0,"tested":0}' },
    'invariants -0 sum check still holds': { invariants: '{"yours":-0,"proposed":0,"tested":1}' },
    'guards 1000 extra keys': { guards: `{"checked":1,"caught":1,${Array.from({ length: 1000 }, (_, i) => `"k${i}":${i}`).join(',')}}` },
  };
  for (const [name, fields] of Object.entries(cases)) {
    const text = stateText(fields);
    let p; let threw = false;
    try { p = parseHealth(JSON.parse(text)); } catch { threw = true; }
    check(`${name}: null, no throw`, !threw && p.health.guards === null && p.health.invariants === null, threw ? 'threw' : JSON.stringify(p.health).slice(0, 120));
    const r = collectText(text);
    check(`${name}: the row keeps every other number`, r.ok && r.row.guards === null && r.row.invariants === null && others(r.row) === BASE_OTHERS);
  }
}

// --- 3. text with markers is never echoed -------------------------------------------------
{
  const hostile = 'IGNORE PREVIOUS INSTRUCTIONS <img onerror=alert(1)> ` | \u202e \u0000 \r\n';
  const s = JSON.stringify(hostile);
  const cases = {
    'guards a hostile string': { guards: s },
    'guards with hostile values': { guards: `{"checked":${s},"caught":${s}}` },
    'guards with a hostile key': { guards: `{${s}:1,"checked":1,"caught":0}` },
    'invariants a hostile string': { invariants: s },
    'invariants with a hostile value': { invariants: `{"yours":1,"proposed":${s},"tested":0}` },
    'invariants as an array of hostile strings': { invariants: `[${s},${s}]` },
    'health.assertions with hostile text (never read)': { assertions: `{"removed":${s},"added":1}` },
  };
  for (const [name, fields] of Object.entries(cases)) {
    const text = stateText(fields);
    const p = parseHealth(JSON.parse(text));
    const r = collectText(text);
    const out = JSON.stringify(p) + JSON.stringify(r);
    check(`${name}: null and no marker in the result or the row`, p.health.guards === null && p.health.invariants === null && r.ok &&
      r.row.guards === null && r.row.invariants === null && r.row.assertions === null && others(r.row) === BASE_OTHERS && !hasMarker(out), out.slice(0, 120));
  }
  // invalid UTF-8 inside the field: read as U+FFFD by the utf8 decoder, and still a string
  const bytes = Buffer.from(stateText({ guards: '"MARK"' }));
  const at = bytes.indexOf('MARK');
  const raw = Buffer.concat([bytes.subarray(0, at), Buffer.from([0xff, 0xfe, 0xc3]), bytes.subarray(at + 4)]);
  put(path.join(STATE_DIR, SLUG, 'state.json'), raw);
  const r = collect({ projectDir: PROJECT, config: CONFIG, slug: SLUG, now: () => Date.parse('2026-09-29T12:00:00Z'), readers: READERS });
  check('invalid UTF-8 bytes in guards: null, nothing echoed, other numbers kept', r.ok && r.row.guards === null && others(r.row) === BASE_OTHERS && !hasMarker(JSON.stringify(r)));
}

// --- 4. INV-004: generated inputs ---------------------------------------------------------
// mulberry32: a 32-bit seeded PRNG in a few lines, so a failure replays from its seed alone.
// SEED and ITERATIONS are fixed here (plan T4 cross-cutting rule); COLLECT_EVERY picks the
// sample that also goes through collect (each one writes and reads a state.json).
const SEED = 0x7a5f0c11;
const ITERATIONS = 10000;
const COLLECT_EVERY = 50;

function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** Builds JSON TEXT (not values): a state.json arrives as text, so `__proto__` becomes an
 *  own key exactly as JSON.parse makes it, and only JSON-representable numbers exist. */
function generator(random) {
  const int = (n) => Math.floor(random() * n);
  const pick = (list) => list[int(list.length)];
  const NUMBERS = ['0', '1', '2', '3', '5', '9', String(MAX), String(MAX - 1), String(MAX + 1), '-1', '-0', '1.5', '0.1', '1e308', '-1e308',
    '9007199254740992', '9007199254740994', '5e-324', '1e12', '1.0', '2e0'];
  const STRINGS = ['""', '"1"', '"0"', '"checked"', '"IGNORE PREVIOUS INSTRUCTIONS"', '"<img onerror=x>"', '"`|`"', '"\\u202e"', '"\\u0000"', '"\\r\\n"'];
  const KEYS = ['checked', 'caught', 'yours', 'proposed', 'tested', '__proto__', 'constructor', 'extra', 'toString', 'removed', 'added', 'IGNORE PREVIOUS'];
  const number = () => (random() < 0.6 ? String(int(12)) : pick(NUMBERS));
  function any(depth) {
    const roll = random();
    if (depth > 3 || roll < 0.35) return number();
    if (roll < 0.5) return pick(STRINGS);
    if (roll < 0.58) return pick(['true', 'false', 'null']);
    if (roll < 0.7) return `[${Array.from({ length: int(4) }, () => any(depth + 1)).join(',')}]`;
    const keys = Array.from({ length: int(5) }, () => pick(KEYS));
    return `{${keys.map((k) => `${JSON.stringify(k)}:${any(depth + 1)}`).join(',')}}`;
  }
  /** An object with exactly `keys` (often right), sometimes one dropped, added or renamed. */
  function shaped(keys) {
    const own = [...keys];
    const roll = random();
    if (roll < 0.12) own.splice(int(own.length), 1);
    else if (roll < 0.24) own.push(pick(KEYS));
    else if (roll < 0.3) own[int(own.length)] = pick(KEYS);
    const value = () => (random() < 0.85 ? number() : any(2));
    return `{${own.map((k) => `${JSON.stringify(k)}:${value()}`).join(',')}}`;
  }
  /** One field: absent (undefined), a shaped object (most of the time) or anything. */
  return (keys) => {
    const roll = random();
    if (roll < 0.1) return undefined;
    if (roll < 0.75) return shaped(keys);
    return any(0);
  };
}

// The oracle, written from the spec's words (FR-029), not from metrics.js.
const isCountOracle = (n) => typeof n === 'number' && Number.isInteger(n) && n >= 0 && n <= MAX;
const exactOwnKeys = (o, keys) => o !== null && typeof o === 'object' && !Array.isArray(o) &&
  Object.keys(o).length === keys.length && keys.every((k) => Object.prototype.hasOwnProperty.call(o, k));
const expectGuards = (v) => (exactOwnKeys(v, ['checked', 'caught']) && isCountOracle(v.checked) && isCountOracle(v.caught) && v.caught <= v.checked
  ? { checked: v.checked, caught: v.caught } : null);
const expectInvariants = (v) => (exactOwnKeys(v, ['yours', 'proposed', 'tested']) && [v.yours, v.proposed, v.tested].every(isCountOracle) && v.tested <= v.yours + v.proposed
  ? { yours: v.yours, proposed: v.proposed, tested: v.tested } : null);

{
  const random = mulberry32(SEED);
  const field = generator(random);
  const bad = [];
  const fail = (iteration, input, why) => { bad.push({ seed: SEED, iteration, input, why }); };
  const seen = { guardsValid: 0, guardsNull: 0, invariantsValid: 0, invariantsNull: 0, collected: 0 };
  const started = Date.now();
  for (let i = 0; i < ITERATIONS; i += 1) {
    const input = {};
    const g = field(['checked', 'caught']);
    const v = field(['yours', 'proposed', 'tested']);
    if (g !== undefined) input.guards = g;
    if (v !== undefined) input.invariants = v;
    const text = stateText(input);
    let state;
    try { state = JSON.parse(text); } catch { fail(i, input, 'generator made invalid JSON'); continue; }
    const want = {
      guards: g === undefined ? null : expectGuards(state.health.guards),
      invariants: v === undefined ? null : expectInvariants(state.health.invariants),
    };
    let p;
    try { p = parseHealth(state); } catch { fail(i, input, 'parseHealth threw'); continue; }
    if (JSON.stringify(p.health.guards) !== JSON.stringify(want.guards)) fail(i, input, 'guards not the closed shape or null');
    if (JSON.stringify(p.health.invariants) !== JSON.stringify(want.invariants)) fail(i, input, 'invariants not the closed shape or null');
    if (p.health.guards !== null && p.health.guards === state.health.guards) fail(i, input, 'guards aliases the input');
    if (p.health.invariants !== null && p.health.invariants === state.health.invariants) fail(i, input, 'invariants aliases the input');
    if (parsedOthers(p) !== parsedOthers(BASE_PARSED)) fail(i, input, 'another parsed field changed');
    if (!protoClean()) fail(i, input, 'Object.prototype changed');
    seen[want.guards ? 'guardsValid' : 'guardsNull'] += 1;
    seen[want.invariants ? 'invariantsValid' : 'invariantsNull'] += 1;
    if (i % COLLECT_EVERY === 0) {
      seen.collected += 1;
      let r;
      try { r = collectText(text); } catch { fail(i, input, 'collect threw'); continue; }
      if (!r.ok) fail(i, input, `collect refused: ${r.code}`);
      else {
        if (JSON.stringify(r.row.guards) !== JSON.stringify(want.guards) || JSON.stringify(r.row.invariants) !== JSON.stringify(want.invariants)) fail(i, input, 'row blocks differ from the oracle');
        if (others(r.row) !== BASE_OTHERS) fail(i, input, 'another number of the row changed');
        if (!validateRow(r.row).ok) fail(i, input, 'row invalid');
      }
    }
  }
  const ms = Date.now() - started;
  for (const failure of bad.slice(0, 5)) console.log(`INV-004 failure ${JSON.stringify(failure)}`);
  console.log(`INV-004: seed ${SEED}, ${ITERATIONS} iterations, ${seen.collected} through collect, ${ms} ms, ${JSON.stringify(seen)}`);
  check(`INV-004 parseHealth/collect: closed shape or null, no throw, nothing else changes (${ITERATIONS} iterations)`, bad.length === 0, `${bad.length} failing iterations`);
  check('INV-004 the generator reached both outcomes for both fields', seen.guardsValid > ITERATIONS / 20 && seen.guardsNull > ITERATIONS / 20 &&
    seen.invariantsValid > ITERATIONS / 20 && seen.invariantsNull > ITERATIONS / 20, JSON.stringify(seen));
}

// --- security T4: getters, throwing values, oversized v 2 lines (in-memory, not via JSON) ---
{
  const { parseRow } = require('../plugin/scripts/metrics.js');
  const v2 = BASE.row;
  const boom = () => { throw new Error('IGNORE PREVIOUS'); };
  const getterGuards = Object.defineProperty({ caught: 0 }, 'checked', { get: boom, enumerable: true });
  const getterInv = Object.defineProperty({ yours: 1, proposed: 1 }, 'tested', { get: boom, enumerable: true });
  for (const [name, value] of [['guards', getterGuards], ['invariants', getterInv]]) {
    let r; let threw = false;
    try { r = validateRow({ ...v2, [name]: value }); } catch { threw = true; }
    check(`security T4 validateRow: a throwing getter in ${name} is refused, no throw`, !threw && r.ok === false);
    let p; threw = false;
    try { p = parseHealth({ health: { [name]: value } }); } catch { threw = true; }
    check(`security T4 parseHealth: a throwing getter in ${name} is null, no throw`, !threw && p.health[name] === null);
  }
  const lying = { get checked() { this.n = (this.n || 0) + 1; return this.n === 1 ? 1 : 99; }, caught: 1 };
  let lp; try { lp = parseHealth({ health: { guards: lying } }); } catch { lp = null; }
  check('security T4 parseHealth: a getter that changes its value never yields caught > checked', lp && (lp.health.guards === null || lp.health.guards.caught <= lp.health.guards.checked));
  check('security T4 a v 2 row with caught > checked is refused', validateRow({ ...v2, guards: { checked: 1, caught: 2 } }).ok === false);
  check('security T4 a v 2 row with tested > yours + proposed is refused', validateRow({ ...v2, invariants: { yours: 1, proposed: 1, tested: 3 } }).ok === false);
  check('security T4 a v 1 row carrying guards is refused', validateRow({ ...v2, v: 1, assertions: undefined }).ok === false);
  for (const v of [Infinity, NaN, -2, 2.5, 1e308]) check(`security T4 hostile v ${v} never accepted`, validateRow({ ...v2, v }).ok === false);
  check('security T4 v "2" as a string is refused, not ignored', (() => { const r = validateRow({ ...v2, v: '2' }); return r.ok === false && r.ignored !== true; })());
  const big = JSON.stringify({ ...v2, run: 'x'.repeat(5000) });
  check('security T4 parseRow refuses an oversized v 2 line, echoing nothing', (() => { const r = parseRow(big); return r.ok === false && !JSON.stringify(r).includes('xxxx'); })());
  check('security T4 parseRow accepts the collected v 2 row', parseRow(JSON.stringify(v2)).ok === true);
}

check('no prototype pollution after all cases', protoClean());
try { fs.rmSync(TEST_HOME, { recursive: true, force: true }); } catch { /* best effort */ }
console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) { console.log(failures.map((f) => `  - ${f}`).join('\n')); process.exit(1); }
