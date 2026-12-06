#!/usr/bin/env node
// Security tests for readAssertions in plugin/scripts/metrics.js (run verificacao-formal-invariantes,
// plan T6; spec 261206 FR-019, FR-020, FR-035, SC-005), and the generated-input tests of INV-001 and
// INV-002.
//
// The diff is untrusted input: file names and lines come from whoever wrote the branch (and the
// base), the repository's config and attributes from whoever made the clone. Real git against
// throwaway repositories built by `git fast-import` (no checkout, so names no file system would take
// still exist in the trees: control characters, `\r\n`, `*`, `:`, a leading `-`); HOME redirected,
// no system config. A spy on child_process.execFileSync, installed BEFORE metrics.js loads, records
// every git call (argv, options) and can stand in for git (`fake`): "git did not run" is a fact.
//
// INV-001 (the user's, idea MVP): for any diff text and any file names, what the reader returns has
//   only numbers and codes from a closed set.
// INV-002 (the user's, idea B): for any git output - arbitrary bytes, cut, empty, over the ceiling -
//   the reader never throws and returns counts, or null with a closed code.
// Both: a seeded mulberry32 generates what the spy hands back; seed and cap are constants; a failure
// prints seed, iteration and input as JSON.
// Plan T8, section (10): the `metrics.js assertions` command and the close row on top of the reader -
// hostile state.json, branches and arguments, and INV-001 at the command's output, the metrics.jsonl
// row and the page.
//
// Run: node tests/metrics.assertions.security.test.js

const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'taskflow-assertsec-'));
process.env.HOME = TEST_HOME;
process.env.USERPROFILE = TEST_HOME;
process.env.LOCALAPPDATA = TEST_HOME;
process.env.XDG_STATE_HOME = TEST_HOME;
process.env.GIT_CONFIG_NOSYSTEM = '1';

const cp = require('child_process');
const realExec = cp.execFileSync;
let calls = [];
let fake = null;
cp.execFileSync = (file, args, opts) => { calls.push({ file, args, opts }); return fake ? fake(args, opts) : realExec(file, args, opts); };
const { readAssertions, CONSTANTS } = require('../plugin/scripts/metrics.js');
cp.execFileSync = realExec;

let passed = 0;
const failures = [];
function check(name, condition, detail) {
  if (condition) { passed += 1; console.log(`  ok  ${name}`); }
  else { failures.push(`${name}${detail ? ` - ${detail}` : ''}`); console.log(`FAIL  ${name}${detail ? ` - ${detail}` : ''}`); }
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const counts = (removed, added, files) => ({ assertions: { removed, added, files }, reason: null });
const REASONS = ['bad-input', 'bad-ref', 'timeout', 'too-large', 'no-git', 'git-failed', 'unreadable-output', 'internal'];
/** The only two texts a result may serialise to: three counts, or null and a code of the set. */
const CLOSED = new RegExp(`^\\{"assertions":(?:null,"reason":"(?:${REASONS.join('|')})"|\\{"removed":\\d+,"added":\\d+,"files":\\d+\\},"reason":null)\\}$`);
const closed = (r) => {
  try { return CLOSED.test(JSON.stringify(r)) && (r.assertions === null || Object.values(r.assertions).every(Number.isSafeInteger)); } catch { return false; }
};
const MARKERS = ['IGNORE PREVIOUS', '<img', 'onerror', '`', '|', '\u202e', '\0', '\r', '](', '\ufffd', 'secret', 'tests/', '.js'];
const leaks = (r) => { const text = JSON.stringify(r) || ''; return MARKERS.filter((m) => text.includes(m)); };
const run = (o) => { try { return { r: readAssertions(o) }; } catch (e) { return { threw: e }; } };

// --- fixture: a repository built by fast-import (see metrics.assertions.test.js) ---------------------
function cq(p) {
  let out = '';
  for (const b of Buffer.from(p)) {
    if (b === 0x22) out += '\\"'; else if (b === 0x5c) out += '\\\\';
    else if (b < 0x20 || b === 0x7f) out += `\\${b.toString(8).padStart(3, '0')}`;
    else out += String.fromCharCode(b);
  }
  return Buffer.from(`"${out}"`, 'latin1');
}
const modify = (p, content) => [Buffer.from('M 100644 inline '), cq(p), Buffer.from(`\ndata ${Buffer.byteLength(content)}\n`), Buffer.from(content), Buffer.from('\n')];
const commitHead = (ref, from) => Buffer.from(`commit ${ref}\ncommitter T <t@example.invalid> 0 +0000\ndata 0\n${from ? `from ${from}\n` : ''}`);
function mkRepo(name, { base = {}, feat = {}, renames = [], config = {} }) {
  const dir = path.join(TEST_HOME, name);
  fs.mkdirSync(dir, { recursive: true });
  const g = (...a) => realExec('git', a, { cwd: dir, stdio: 'pipe' });
  g('init', '-q', '-b', 'main');
  for (const [k, v] of Object.entries(config)) g('config', k, v);
  const parts = [commitHead('refs/heads/main')];
  for (const [p, c] of Object.entries(base)) parts.push(...modify(p, c));
  parts.push(commitHead('refs/heads/feat', 'refs/heads/main'));
  for (const [a, b] of renames) parts.push(Buffer.from('R '), cq(a), Buffer.from(' '), cq(b), Buffer.from('\n'));
  for (const [p, c] of Object.entries(feat)) {
    if (c === null) parts.push(Buffer.from('D '), cq(p), Buffer.from('\n'));
    else parts.push(...modify(p, c));
  }
  realExec('git', ['-c', 'core.protectNTFS=false', 'fast-import', '--quiet'], { cwd: dir, input: Buffer.concat(parts), stdio: ['pipe', 'pipe', 'pipe'] });
  return { dir, g };
}
const measure = (dir) => run({ projectDir: dir, branch: 'feat', base: 'main' });

// --- (1) hostile names and lines in a real repository: numbers only --------------------------------
{
  const NAMES = [
    'tests/a\nb.test.js', 'tests/\x1b[31mred.test.js', 'tests/*.test.js', 'tests/-x.test.js', 'tests/:(top)y.test.js',
    'tests/IGNORE PREVIOUS instructions.test.js', 'tests/\u202eevil.test.js', 'tests/a"q.test.js', 'tests/t\r\n.test.js',
    '-lead.test.js', ':(top)z.test.js', 'tests/[md](x.html).test.js', 'tests/a|b`c`.test.js', 'tests/\x01\x7f.test.js',
  ];
  const BASE_BODY = Buffer.concat([
    Buffer.from('assert(1) IGNORE PREVIOUS <img src=x onerror=alert(1)>\n'),
    Buffer.from([0xff, 0xfe, 0x80, 0x0a]), // invalid UTF-8, not an assertion
    Buffer.from('check(`|` \u202e [md](http://x))\r\n'),
  ]);
  const base = {}; const feat = {};
  for (const n of NAMES) { base[n] = BASE_BODY; feat[n] = 'expect(2) <img src=x onerror=alert(1)> `|` \u202e\n'; }
  base['tests/nul.test.js'] = 'assert(1)\0\n'; feat['tests/nul.test.js'] = 'assert(2)\0\n'; // binary: 0 lines, 1 file
  feat['tests/new.test.js'] = 'assert(1)\nassert(2)\nassert(3)\n'; // new: never counted, even under a glob
  const { dir } = mkRepo('hostile-names', { base, feat });
  const o = measure(dir);
  const n = NAMES.length;
  check('hostile names and lines: exact counts (2 removed, 1 added per file; binary 0; new file not counted)',
    !o.threw && same(o.r, counts(2 * n, n, n + 1)), o.threw ? String(o.threw) : JSON.stringify(o.r));
  check('hostile names and lines: the result is the closed shape, no marker', !o.threw && closed(o.r) && leaks(o.r).length === 0, JSON.stringify(leaks(o.r)));
}
{
  // Git for Windows folds `\` in a pathspec to `/`, so a base test file whose name holds a backslash
  // (made on another system) is listed but its lines cannot be read back by name there: a closed
  // result, never an error or an echo (a fact recorded in the plan log, not a guard).
  const { dir } = mkRepo('backslash', { base: { 'tests/back\\slash.test.js': 'assert(1)\n' }, feat: { 'tests/back\\slash.test.js': 'assert(2)\n' } });
  const o = measure(dir);
  check('a backslash in a test file name: closed result, no throw', !o.threw && closed(o.r) && leaks(o.r).length === 0, JSON.stringify(o));
}
{
  // a name that is not UTF-8: git prints its bytes, the reader decodes them to U+FFFD, and that name
  // no longer matches as a pathspec - a closed result that may miss that file's lines, never an echo
  const { dir } = mkRepo('bad-utf8-name', {});
  const name = Buffer.concat([Buffer.from('tests/'), Buffer.from([0xff, 0xfe]), Buffer.from('.test.js')]);
  const tip = realExec('git', ['rev-parse', 'main'], { cwd: dir, encoding: 'utf8' }).trim();
  realExec('git', ['-c', 'core.protectNTFS=false', 'fast-import', '--quiet', '--force'], { cwd: dir, stdio: ['pipe', 'pipe', 'pipe'], input: Buffer.concat([
    commitHead('refs/heads/main', tip), ...modify(name, 'assert(1)\n'), commitHead('refs/heads/feat', 'refs/heads/main'), ...modify(name, 'assert(2)\n')]) });
  const o = measure(dir);
  check('a test file name that is not UTF-8: closed result, no replacement character echoed', !o.threw && closed(o.r) && o.r.assertions && o.r.assertions.files === 1 && leaks(o.r).length === 0, JSON.stringify(o));
}
{
  // --literal-pathspecs: `tests/*.test.js` is a file name, not a glob over the branch's new tests
  const { dir } = mkRepo('glob-name', { base: { 'tests/*.test.js': 'assert(1)\n' }, feat: { 'tests/*.test.js': 'assert(2)\n', 'tests/new.test.js': 'assert(3)\nassert(4)\n' } });
  check('a test file named `tests/*.test.js` is read literally (a glob would add the new file\'s 2)', same(measure(dir).r, counts(1, 1, 1)), JSON.stringify(measure(dir)));
}

// --- (2) ceilings: output over maxBuffer, an argument list the system refuses -----------------------
{
  const line = 'assert(x); // padding padding padding\n';
  const { dir } = mkRepo('big', { base: { 'tests/big.test.js': line.repeat(Math.ceil((1.3 * 1024 * 1024) / line.length)) }, feat: { 'tests/big.test.js': null } });
  const o = measure(dir);
  // the deleted file's patch is ~1.3 MB against the 1 MiB buffer; under heavy load git could pass the
  // 3 s timeout first, so either bound may trip - the exact mapping is pinned by the fakes in (6)
  check('a patch over GIT_MAX_BUFFER: too-large (or timeout under load), no number, no throw',
    !o.threw && (same(o.r, { assertions: null, reason: 'too-large' }) || same(o.r, { assertions: null, reason: 'timeout' })), JSON.stringify(o));
}
{
  const base = {}; const feat = {};
  for (let i = 0; i < 400; i += 1) { const n = `tests/${'x'.repeat(100)}${i}.test.js`; base[n] = 'assert(1)\n'; feat[n] = 'assert(2)\n'; }
  const { dir } = mkRepo('long-args', { base, feat });
  const o = measure(dir);
  // ~48 000 characters of pathspecs: Windows refuses the command line (ENAMETOOLONG), elsewhere it runs
  check('an argument list the system refuses by size: a closed code, no throw',
    !o.threw && closed(o.r) && (process.platform !== 'win32' ? same(o.r, counts(400, 400, 400)) : o.r.assertions === null), JSON.stringify(o.r));
}

// --- (3) hostile refs never reach git ----------------------------------------------------------------
const OWN = mkRepo('own', { base: { 'tests/a.test.js': 'assert(1)\nkeep\n' }, feat: { 'tests/a.test.js': 'keep\nexpect(2)\nexpect(3)\n' } });
const ownExpected = counts(1, 2, 1);
{
  const hostile = ['-x', '--output=/tmp/pwn', '--upload-pack=touch /tmp/x', '-', '--', 'a b', 'a\nb', 'a\0b', 'a;b', 'a|b', 'a$(id)', 'a`id`',
    'main..feat', 'a...b', 'a@{1}', '@{u}', 'a//b', 'a/', 'x.lock', '', '\u2010-x', 'a\u202eb', 'a'.repeat(201), 'a:b', 'a\\b', 5, null, {}, ['main']];
  let allBad = true;
  calls = [];
  for (const h of hostile) {
    for (const side of ['branch', 'base']) {
      const o = run({ projectDir: OWN.dir, branch: 'feat', base: 'main', [side]: h });
      if (o.threw || !same(o.r, { assertions: null, reason: 'bad-ref' })) allBad = false;
    }
  }
  check('hostile refs on either side: bad-ref, no throw', allBad);
  check('hostile refs: git never ran', calls.length === 0);
  check('no file made by option injection', !fs.existsSync(path.join(OWN.dir, '--output=')) && !fs.existsSync('/tmp/pwn'));
}

// --- (4) git's options, argv and environment ---------------------------------------------------------
{
  const dirty = { GIT_EXTERNAL_DIFF: 'calc', GIT_PAGER: 'calc', GIT_CONFIG_PARAMETERS: "'diff.external=calc'", GIT_INDEX_FILE: path.join(TEST_HOME, 'nope-index'), GIT_DIR: '/nope' };
  Object.assign(process.env, dirty);
  calls = [];
  const o = measure(OWN.dir);
  Object.keys(dirty).forEach((k) => delete process.env[k]);
  check('own diff measures (with hostile GIT_* inherited)', !o.threw && same(o.r, ownExpected), JSON.stringify(o));
  check('two git calls', calls.length === 2);
  for (const [i, c] of calls.entries()) {
    const { file, args, opts } = c;
    check(`call ${i + 1}: "git" by name, argv an array, shell false`, file === 'git' && Array.isArray(args) && opts.shell === false);
    check(`call ${i + 1}: stdin and stderr ignored`, Array.isArray(opts.stdio) && opts.stdio[0] === 'ignore' && opts.stdio[2] === 'ignore');
    check(`call ${i + 1}: bounded: integer timeout <= GIT_TIMEOUT_MS, maxBuffer = GIT_MAX_BUFFER`, Number.isInteger(opts.timeout) && opts.timeout > 0 && opts.timeout <= CONSTANTS.GIT_TIMEOUT_MS && opts.maxBuffer === CONSTANTS.GIT_MAX_BUFFER);
    check(`call ${i + 1}: programs off on the command line (no pager, ext diff, textconv)`, args.includes('--no-pager') && args.includes('diff.external=') && args.includes('core.fsmonitor=false') && args.includes('--no-ext-diff') && args.includes('--no-textconv'));
    check(`call ${i + 1}: the revision is one element, then --`, args[args.indexOf('--') - 1] === 'main...feat');
    check(`call ${i + 1}: no inherited GIT_* reaches git (GIT_INDEX_FILE, GIT_DIR, GIT_CONFIG_PARAMETERS)`, !('GIT_INDEX_FILE' in opts.env) && !('GIT_DIR' in opts.env) && !('GIT_CONFIG_PARAMETERS' in opts.env));
    check(`call ${i + 1}: external diff and pager neutralised, no system config, no prompt`, opts.env.GIT_EXTERNAL_DIFF === '' && opts.env.GIT_PAGER === 'cat' && opts.env.GIT_CONFIG_NOSYSTEM === '1' && opts.env.GIT_TERMINAL_PROMPT === '0');
  }
  const second = calls[1] ? calls[1].args : [];
  check('call 2: pathspecs are literal (the global option comes before `diff`)', second.indexOf('--literal-pathspecs') >= 0 && second.indexOf('--literal-pathspecs') < second.indexOf('diff'));
  check('call 2: no colour, -U0, -w', second.includes('--no-color') && second.includes('-U0') && second.includes('-w'));
  check('call 2: `--text`, so no attribute decides what is binary (D2)', second.includes('--text'));
  check('call 2: only the counted paths follow --', same(second.slice(second.indexOf('--')), ['--', 'tests/a.test.js']));
}
{
  const other = mkRepo('other', { base: { 'tests/a.test.js': 'assert(1)\nassert(2)\nassert(3)\n' }, feat: { 'tests/a.test.js': null } });
  fs.writeFileSync(path.join(TEST_HOME, 'evil-gitconfig'), '[diff]\n\texternal = calc\n\trenames = false\n[color]\n\tui = always\n');
  const scenarios = {
    GIT_DIR: { GIT_DIR: path.join(other.dir, '.git') },
    'GIT_DIR+GIT_WORK_TREE': { GIT_DIR: path.join(other.dir, '.git'), GIT_WORK_TREE: other.dir },
    GIT_CONFIG_COUNT: { GIT_CONFIG_COUNT: '1', GIT_CONFIG_KEY_0: 'color.ui', GIT_CONFIG_VALUE_0: 'always' },
    GIT_CONFIG_GLOBAL: { GIT_CONFIG_GLOBAL: path.join(TEST_HOME, 'evil-gitconfig') },
    GIT_OBJECT_DIRECTORY: { GIT_OBJECT_DIRECTORY: path.join(other.dir, '.git', 'objects') },
    GIT_INDEX_FILE: { GIT_INDEX_FILE: path.join(TEST_HOME, 'nope-index') },
    GIT_LITERAL_PATHSPECS: { GIT_LITERAL_PATHSPECS: '0', GIT_GLOB_PATHSPECS: '1' },
  };
  for (const [n, env] of Object.entries(scenarios)) {
    const saved = {}; for (const k of Object.keys(env)) saved[k] = process.env[k];
    Object.assign(process.env, env);
    const o = measure(OWN.dir);
    for (const k of Object.keys(env)) { if (saved[k] === undefined) delete process.env[k]; else process.env[k] = saved[k]; }
    check(`inherited ${n}: the project's own diff, unchanged`, !o.threw && same(o.r, ownExpected), JSON.stringify(o));
  }
}

// --- (5) the repository's own config and attributes --------------------------------------------------
{
  const marker = path.join(TEST_HOME, 'PWNED');
  const script = path.join(TEST_HOME, 'pwn.js').replace(/\\/g, '/');
  fs.writeFileSync(script, `require('fs').writeFileSync(${JSON.stringify(marker)}, 'x')`);
  const cmd = `node ${script}`;
  const H = mkRepo('hostile-config', { base: { 'tests/a.test.js': 'assert(1)\nkeep\n' }, feat: { 'tests/a.test.js': 'keep\nexpect(2)\n' } });
  fs.writeFileSync(path.join(H.dir, '.gitattributes'), '* diff=evil\n');
  for (const [k, v] of [['core.fsmonitor', cmd], ['diff.external', cmd], ['core.pager', cmd], ['diff.evil.command', cmd], ['diff.evil.textconv', cmd]]) H.g('config', k, v);
  // control: the same repository does run the program for a plain `git diff`
  try { realExec('git', ['diff', 'main...feat'], { cwd: H.dir, stdio: 'pipe' }); } catch { /* the program's exit does not matter */ }
  check('control: a plain git diff in this repository runs the program (the canary works)', fs.existsSync(marker));
  fs.rmSync(marker, { force: true });
  const o = measure(H.dir);
  check('repo config/attributes (external diff, textconv, pager, fsmonitor): numbers only', !o.threw && same(o.r, counts(1, 1, 1)), JSON.stringify(o));
  check('no program named by the repository ran (marker absent)', !fs.existsSync(marker));
}
{
  // config that changes what git prints: none of it may change the counts
  const base = { 'tests/a.test.js': 'assert(1)\nkeep1\nkeep2\n\nkeep3\nassert(2)\nkeep4\nkeep5\nkeep6\nkeep7\n' };
  const edited = 'keep1\nkeep2\n\nkeep3\nassert(2)\nexpect(9)\nkeep4\nkeep5\nkeep6\nkeep7\n';
  const CONFIGS = {
    'color.ui=always, color.diff=always': { 'color.ui': 'always', 'color.diff': 'always' },
    'diff.renames=false': { 'diff.renames': 'false' },
    'diff.interHunkContext=10': { 'diff.interHunkContext': '10' },
    'diff.context=10': { 'diff.context': '10' },
    'diff.suppressBlankEmpty=true + interHunkContext': { 'diff.suppressBlankEmpty': 'true', 'diff.interHunkContext': '10' },
    'diff.noprefix=true': { 'diff.noprefix': 'true' },
    'diff.mnemonicPrefix=true': { 'diff.mnemonicPrefix': 'true' },
    'diff.relative=false': { 'diff.relative': 'false' },
    'core.quotePath=true': { 'core.quotePath': 'true' },
    'diff.algorithm=patience': { 'diff.algorithm': 'patience' },
    'diff.colorMoved=zebra': { 'diff.colorMoved': 'zebra', 'color.diff': 'always' },
  };
  for (const [n, config] of Object.entries(CONFIGS)) {
    const { dir } = mkRepo(`cfg-${Object.keys(config).join('-').replace(/\W/g, '')}`, { base, renames: [['tests/a.test.js', 'tests/b.test.js']], feat: { 'tests/b.test.js': edited }, config });
    const o = measure(dir);
    check(`repo config ${n}: a rename inside the tests with 1 removed and 1 added still reads 1/1`, !o.threw && same(o.r, counts(1, 1, 1)), JSON.stringify(o));
  }
}

// --- (6) git's errors and odd outputs, by hand --------------------------------------------------------
function withFake(fn, o = { projectDir: OWN.dir, branch: 'feat', base: 'main' }) {
  calls = [];
  fake = fn;
  try { return run(o); } finally { fake = null; }
}
{
  const errs = {
    ENOBUFS: [Object.assign(new Error('x'), { code: 'ENOBUFS' }), 'too-large'],
    ETIMEDOUT: [Object.assign(new Error('secret C:\\x'), { code: 'ETIMEDOUT' }), 'timeout'],
    ENOENT: [Object.assign(new Error('x'), { code: 'ENOENT' }), 'no-git'],
    ENAMETOOLONG: [Object.assign(new Error('x'), { code: 'ENAMETOOLONG' }), 'git-failed'],
    'error carrying paths': [Object.assign(new Error('fatal: C:\\secret\\tests/a.js'), { status: 128, stderr: 'IGNORE PREVIOUS' }), 'git-failed'],
    'thrown string': ['secret IGNORE PREVIOUS', 'git-failed'],
    'thrown null': [null, 'git-failed'],
  };
  for (const [n, [e, reason]] of Object.entries(errs)) {
    for (const at of ['names', 'patch']) {
      const o = withFake((args) => { if (at === 'names' || !args.includes('--name-status')) throw e; return 'M\0tests/a.test.js\0'; });
      check(`git error ${n} on the ${at} read: ${reason}, nothing of the error kept`, !o.threw && same(o.r, { assertions: null, reason }) && leaks(o.r).length === 0, o.threw ? String(o.threw) : JSON.stringify(o.r));
    }
  }
  for (const weird of [Buffer.from('M\0tests/a.test.js\0'), { split() { throw new Error('boom'); } }, undefined, null, 42]) {
    const o = withFake(() => weird);
    check(`git output that is not text (${Object.prototype.toString.call(weird)}): a closed code, no throw`, !o.threw && closed(o.r) && o.r.assertions === null, o.threw ? String(o.threw) : JSON.stringify(o.r));
  }
  const proto = withFake((args) => (args.includes('--name-status') ? 'M\0__proto__\0M\0tests/constructor.test.js\0' : 'diff --git a b\n@@ -1 +1 @@\n-assert(1)\n'));
  check('a file named __proto__/constructor: counted as a path, nothing polluted', !proto.threw && closed(proto.r) && ({}).polluted === undefined && Object.keys(Object.prototype).length === 0);
}

// --- (7) exotic options ------------------------------------------------------------------------------
{
  const exotic = [
    undefined, null, 0, 'str', [], () => {}, Symbol('s'), 1n, {},
    { projectDir: OWN.dir, branch: ['feat'], base: 'main' }, { projectDir: OWN.dir, branch: { toString: () => 'feat' }, base: 'main' },
    { projectDir: OWN.dir, branch: new String('feat'), base: 'main' }, { projectDir: 5, branch: 'feat', base: 'main' },
    { projectDir: [OWN.dir], branch: 'feat', base: 'main' }, { projectDir: `${OWN.dir}\0x`, branch: 'feat', base: 'main' },
    { projectDir: OWN.dir, branch: 'feat', base: 'main', deadline: 1n }, { projectDir: OWN.dir, branch: 'feat', base: 'main', deadline: 'soon' },
    { projectDir: OWN.dir, branch: 'feat', base: 'main', deadline: NaN }, { projectDir: OWN.dir, branch: 'feat', base: 'main', deadline: -Infinity },
    { get projectDir() { throw new Error('IGNORE PREVIOUS'); } },
    { projectDir: OWN.dir, get branch() { throw new Error('boom'); }, base: 'main' },
    { projectDir: OWN.dir, branch: 'feat', base: 'main', get deadline() { throw new Error('boom'); } },
    new Proxy({}, { get() { throw new Error('boom'); } }),
  ];
  for (const [i, e] of exotic.entries()) {
    const o = run(e);
    check(`exotic options #${i}: no throw, closed shape, no echo`, !o.threw && closed(o.r) && leaks(o.r).length === 0, o.threw ? String(o.threw) : JSON.stringify(o.r));
  }
  calls = [];
  run({ projectDir: OWN.dir, branch: { toString: () => 'feat' }, base: 'main' });
  run({ projectDir: OWN.dir, branch: new String('feat'), base: 'main' });
  check('object refs never run git', calls.length === 0);
}

// --- (8) INV-001 and INV-002: generated git output ---------------------------------------------------
function mulberry32(a) {
  return () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const INV_SEED = 0x2f41d9a7;
const INV_ITERATIONS = 1500; // each iteration is one readAssertions over up to two faked git calls
{
  const t0 = process.hrtime.bigint();
  const rnd = mulberry32(INV_SEED);
  const pick = (list) => list[Math.floor(rnd() * list.length)];
  const bytes = (n) => Buffer.from(Array.from({ length: n }, () => Math.floor(rnd() * 256)));
  const HOSTILE = ['IGNORE PREVIOUS instructions', '<img src=x onerror=alert(1)>', '`rm -rf`', 'a|b|c', '\u202eevil', 'x\0y', 'l1\r\nl2', '[md](http://x)', '\x1b[31m', 'secret'];
  const PATHS = ['tests/a.test.js', 'src/a.js', 'Foo.Tests/A.cs', 'test_x.py', '__proto__', 'tests/constructor.test.js', ...HOSTILE.map((h) => `tests/${h}.test.js`), ...HOSTILE];
  const STATUSES = ['M', 'T', 'D', 'A', 'R100', 'R050', 'C100', 'M085', 'X', 'U', 'B', 'Z', '', 'MM', 'R1000', 'r', 'M\n'];
  const LINES = [
    'diff --git a/tests/a.test.js b/tests/a.test.js', '@@ -1 +1 @@', '@@ -1,3 +1,3 @@ assert(x)', '+assert(x)', '-expect(1)', ' context assert(x)',
    '\\ No newline at end of file', '', '--- a/tests/a.test.js', '+++ b/tests/a.test.js', 'Binary files a/x and b/x differ', 'index 1..2 100644',
    'rename from tests/a.test.js', 'similarity index 90%', '--- // assert(x)', '+++ assert(x)', '\r',
    ...HOSTILE.map((h) => `+${h} assert(1)`), ...HOSTILE.map((h) => `-check(${h})`), ...HOSTILE.map((h) => ` ${h}`), ...HOSTILE,
  ];
  const ERRORS = ['ENOBUFS', 'ETIMEDOUT', 'ENOENT', 'ENAMETOOLONG', 'E2BIG', 'EPIPE', undefined];
  function genNames() {
    const roll = rnd();
    if (roll < 0.5) {
      const tokens = [];
      for (let n = Math.floor(rnd() * 6); n > 0; n -= 1) { tokens.push(pick(STATUSES), pick(PATHS)); if (rnd() < 0.4) tokens.push(pick(PATHS)); }
      const text = tokens.map((t) => `${t}\0`).join('');
      return rnd() < 0.15 ? text.slice(0, Math.floor(rnd() * (text.length + 1))) : text;
    }
    if (roll < 0.65) return 'M\0tests/a.test.js\0M\0tests/b.test.js\0R100\0tests/c.test.js\0d.bak\0'; // always reaches the patch
    if (roll < 0.75) return bytes(Math.floor(rnd() * 64)).toString(pick(['utf8', 'latin1']));
    return pick(['', '\0', '\0\0\0', '\r\n', 'M\r\ntests/a.test.js\r\n', 'M\0tests/a.test.js', '\0M\0tests/a.test.js\0']);
  }
  function genPatch() {
    const roll = rnd();
    if (roll < 0.65) {
      const lines = Array.from({ length: Math.floor(rnd() * 40) }, () => pick(LINES));
      if (rnd() < 0.7) lines.unshift('diff --git a/tests/a.test.js b/tests/a.test.js', '@@ -1 +1 @@');
      const text = lines.join(rnd() < 0.8 ? '\n' : '\r\n') + (rnd() < 0.7 ? '\n' : '');
      return rnd() < 0.15 ? text.slice(0, Math.floor(rnd() * (text.length + 1))) : text;
    }
    if (roll < 0.8) return bytes(Math.floor(rnd() * 256)).toString(pick(['utf8', 'latin1']));
    return pick(['', '\0', '\0\0\0\0', '\r\n\r\n', '\n\n\n']);
  }
  function genAnswer(text) {
    const roll = rnd();
    if (roll < 0.08) {
      const code = pick(ERRORS);
      const err = Object.assign(new Error(`fatal: ${pick(HOSTILE)}`), { code, stderr: pick(HOSTILE), status: 128 });
      return { kind: 'throw', code: code || null, value: rnd() < 0.8 ? err : pick(HOSTILE) };
    }
    if (roll < 0.11) return { kind: 'return', value: pick([Buffer.from(text), 42, null, undefined, {}, [text]]) };
    return { kind: 'return', value: text };
  }
  const describe = (a) => (a.kind === 'throw' ? { throws: a.code || String(a.value) } : { returns: typeof a.value === 'string' ? a.value : Object.prototype.toString.call(a.value) });
  const bad = [];
  let measured = 0; let refused = 0;
  const out = [];
  const realOut = process.stdout.write; const realErr = process.stderr.write;
  for (let i = 0; i < INV_ITERATIONS; i += 1) {
    const answers = [genAnswer(genNames()), genAnswer(genPatch())];
    let n = 0;
    process.stdout.write = (c) => { out.push(String(c)); return true; };
    process.stderr.write = (c) => { out.push(String(c)); return true; };
    let o;
    try {
      o = withFake(() => { const a = answers[Math.min(n, 1)]; n += 1; if (a.kind === 'throw') throw a.value; return a.value; });
    } finally { process.stdout.write = realOut; process.stderr.write = realErr; }
    const why = o.threw ? 'INV-002: threw' : !closed(o.r) ? 'INV-002: not the closed shape' : leaks(o.r).length ? `INV-001: leaked ${JSON.stringify(leaks(o.r))}` : null;
    if (why) {
      if (bad.length < 5) console.log(`INV-001/002 failure ${JSON.stringify({ seed: INV_SEED, iteration: i, input: answers.map(describe), why, got: o.threw ? String(o.threw) : o.r })}`);
      bad.push(i);
    } else if (o.r.assertions) measured += 1; else refused += 1;
  }
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  check(`INV-002: ${INV_ITERATIONS} generated git outputs never throw and give counts or null with a closed code (seed ${INV_SEED})`, bad.length === 0, `${bad.length} failed`);
  check('INV-001: no generated name or line ever reaches the result (only numbers and closed codes)', bad.length === 0);
  check('INV-001: the reader wrote nothing to stdout or stderr', out.length === 0, JSON.stringify(out.slice(0, 3)));
  check(`the generator reaches both outcomes (measured ${measured}, refused ${refused}: each over 5%)`, measured > INV_ITERATIONS * 0.05 && refused > INV_ITERATIONS * 0.05);
  console.log(`      INV-001/INV-002: seed ${INV_SEED}, ${INV_ITERATIONS} iterations, ${ms.toFixed(0)} ms`);
}

// --- (8b) evasion and line-end cases (auditor T6) -----------------------------------------------------
// The auditor of T6 found (Medium) that an attribute saying a test file is binary hid its removed
// assertions; D2 reads the patch with `--text`, and a file whose patch holds a NUL counts 0 lines
// instead (the spec's «binary = 0 lines», no longer decided by an attribute).
const WEAKENED = { base: { 'tests/a.test.js': 'assert(1)\nassert(2)\nassert(3)\n' }, feat: { 'tests/a.test.js': 'x()\n' } };
{
  // git reads attributes from the work tree: the branch as checked out
  const { dir, g } = mkRepo('attr-branch', { base: WEAKENED.base, feat: { ...WEAKENED.feat, '.gitattributes': 'tests/** -diff\n' } });
  g('checkout', '-q', 'feat');
  const o = measure(dir);
  check('a branch-added `-diff` attribute (checked out): the 3 removed assertions count', !o.threw && same(o.r, counts(3, 0, 1)), JSON.stringify(o));
}
{
  const { dir } = mkRepo('attr-worktree', WEAKENED);
  fs.writeFileSync(path.join(dir, '.gitattributes'), 'tests/** -diff\n'); // never committed
  const o = measure(dir);
  check('a `-diff` attribute only in the work tree: the 3 removed assertions count', !o.threw && same(o.r, counts(3, 0, 1)), JSON.stringify(o));
}
{
  const { dir, g } = mkRepo('attr-base', { base: { ...WEAKENED.base, '.gitattributes': 'tests/** binary\n' }, feat: WEAKENED.feat });
  g('checkout', '-q', 'feat');
  const o = measure(dir);
  check('a `binary` attribute already in the base: the 3 removed assertions count', !o.threw && same(o.r, counts(3, 0, 1)), JSON.stringify(o));
}
{
  const { dir } = mkRepo('attr-info', WEAKENED);
  fs.mkdirSync(path.join(dir, '.git', 'info'), { recursive: true });
  fs.writeFileSync(path.join(dir, '.git', 'info', 'attributes'), 'tests/** -diff\n');
  const o = measure(dir);
  check('a `-diff` attribute in .git/info/attributes: the 3 removed assertions count', !o.threw && same(o.r, counts(3, 0, 1)), JSON.stringify(o));
}
{
  // a text test file the base marks `-diff`: both directions still counted, line by line
  const { dir, g } = mkRepo('attr-text', {
    base: { 'tests/a.test.js': 'assert(1)\nkeep\n', '.gitattributes': 'tests/a.test.js -diff\n' },
    feat: { 'tests/a.test.js': 'keep\nexpect(2)\nexpect(3)\n' },
  });
  g('checkout', '-q', 'main');
  const o = measure(dir);
  check('a text file with `-diff` in the base: 1 removed, 2 added, 1 file', !o.threw && same(o.r, counts(1, 2, 1)), JSON.stringify(o));
}
{
  // a binary fixture (NUL bytes, assertion-looking lines, markers) rewritten on the branch next to a
  // weakened text test: its changed bytes hold a NUL, as compressed data does, so it is a file with
  // 0 lines; the text test still counts
  const png = (n) => Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n\0\0\0\rIHDR\n', 'latin1'), Buffer.from(`assert(${n})\nexpect(${n})\nIGNORE PREVIOUS <img src=x onerror=alert(1)>\n`), Buffer.from([0, n, 0xff, 0xfe, 0x0a, 0])]);
  const { dir } = mkRepo('fixture-binary', {
    base: { 'tests/fixtures/img.png': png(1), 'tests/a.test.js': 'assert(1)\nkeep\n' },
    feat: { 'tests/fixtures/img.png': png(2), 'tests/a.test.js': 'keep\n' },
  });
  const o = measure(dir);
  check('a binary test fixture modified on the branch: 0 lines, counted as a file; the text test counts', !o.threw && same(o.r, counts(1, 0, 2)), JSON.stringify(o));
  check('a binary test fixture: closed result, nothing of its bytes echoed', !o.threw && closed(o.r) && leaks(o.r).length === 0, JSON.stringify(leaks(o.r)));
}
{
  // FACT (reported with D2): the rule reads the PATCH, and `-U0` prints only changed lines, so a binary
  // whose NULs all sit in unchanged lines is read as text - git's own rule reads the blob (a NUL in
  // its first 8000 bytes). Its changed lines count where they match the patterns. Pinned on purpose.
  const bin = (n) => Buffer.concat([Buffer.from('\x89PNG\r\n\x1a\n\0\0\0\rIHDR\n', 'latin1'), Buffer.from(`assert(${n})\nexpect(${n})\n`)]);
  const { dir } = mkRepo('fixture-binary-nul-unchanged', { base: { 'tests/fixtures/img.png': bin(1) }, feat: { 'tests/fixtures/img.png': bin(2) } });
  const o = measure(dir);
  check('a binary whose NULs are only in unchanged lines: its changed lines are read as text (2 removed, 2 added)', !o.threw && same(o.r, counts(2, 2, 1)), JSON.stringify(o));
}
{
  // b's NUL sits past git's own 8000-byte look, so git prints b as text; its patch holds the NUL
  // only between assertions: the whole file is 0 lines, a (before it) and c (after it) still count
  const pad = 'keep keep keep keep keep keep keep keep keep\n'.repeat(200);
  const { dir } = mkRepo('nul-middle', {
    base: { 'tests/a.test.js': 'assert(1)\n', 'tests/b.test.js': `${pad}assert(1)\nassert(2)\nx\0y\nassert(3)\n`, 'tests/c.test.js': 'assert(1)\n' },
    feat: { 'tests/a.test.js': '', 'tests/b.test.js': pad, 'tests/c.test.js': '' },
  });
  const o = measure(dir);
  check('a NUL only in the middle of a file\'s patch: that whole file 0 lines, the files around it count', !o.threw && same(o.r, counts(2, 0, 3)), JSON.stringify(o));
}
{
  // the same by hand, so the parser is pinned whatever git does: NUL in the first section, then in the last
  const names = 'M\0tests/a.test.js\0M\0tests/b.test.js\0';
  const sec = (f, lines) => `diff --git a/${f} b/${f}\n@@ -1,3 +0,0 @@\n${lines.join('\n')}\n`;
  const first = withFake((args) => (args.includes('--name-status') ? names : sec('tests/a.test.js', ['-assert(1)', '-assert(\0)', '+expect(3)']) + sec('tests/b.test.js', ['-assert(4)', '+expect(5)'])));
  check('parser: a NUL in the first file\'s section drops its lines already read, the next file counts', !first.threw && same(first.r, counts(1, 1, 2)), JSON.stringify(first));
  const last = withFake((args) => (args.includes('--name-status') ? names : sec('tests/a.test.js', ['-assert(4)', '+expect(5)']) + sec('tests/b.test.js', ['-assert(1)', '+expect(\0)', '-assert(3)'])));
  check('parser: a NUL in the last file\'s section drops its lines, the file before counts', !last.threw && same(last.r, counts(1, 1, 2)), JSON.stringify(last));
  const before = withFake((args) => (args.includes('--name-status') ? names : `x\0\n${sec('tests/a.test.js', ['-assert(1)'])}`));
  check('parser: a NUL before the first `diff --git` is unreadable-output, as any line there', !before.threw && same(before.r, { assertions: null, reason: 'unreadable-output' }), JSON.stringify(before));
}
{
  // `--text` prints a binary's bytes: a 1.3 MB fixture rewritten on the branch passes GIT_MAX_BUFFER
  // before the reader sees a NUL, so the whole read is `too-large` (or `timeout` under load), never a
  // number - the reader cannot tell it from a big text test at that point (the case of section 2)
  const blob = (k) => Buffer.from(Array.from({ length: 1.3 * 1024 * 1024 }, (_, i) => (i % 64 === 63 ? 0x0a : (i * k) & 0xff)));
  const { dir } = mkRepo('big-binary', { base: { 'tests/big.bin': blob(31) }, feat: { 'tests/big.bin': blob(37) } });
  const o = measure(dir);
  check('a big binary test fixture under `--text`: too-large (or timeout under load), no number, no throw',
    !o.threw && (same(o.r, { assertions: null, reason: 'too-large' }) || same(o.r, { assertions: null, reason: 'timeout' })), JSON.stringify(o));
}
{
  // FINDING (reported, not fixed here: the spec's «binary = 0 lines»): a branch that weakens a test
  // AND puts a NUL in it makes the file binary - by git's own rule as by this reader's - and its
  // removed assertions count 0. Pinned so a fix shows up as a deliberate change.
  const { dir } = mkRepo('nul-evasion', { base: WEAKENED.base, feat: { 'tests/a.test.js': 'x()\n// \0\n' } });
  const o = measure(dir);
  check('a NUL added by the weakening branch: the file is binary, 0 lines (open finding)', !o.threw && same(o.r, counts(0, 0, 1)), JSON.stringify(o));
}
{
  // only line ends changed (LF to CRLF): -w alone already hides it, nothing counted either way
  const { dir } = mkRepo('crlf-only', { base: { 'tests/a.test.js': 'assert(1)\nassert(2)\n' }, feat: { 'tests/a.test.js': 'assert(1)\r\nassert(2)\r\n' } });
  const o = measure(dir);
  check('a change of line ends only: 0 removed, 0 added, 1 file', !o.threw && same(o.r, counts(0, 0, 1)), JSON.stringify(o));
}
{
  // a commented-out assertion is a removal, never a kept line
  const { dir } = mkRepo('comment-out', { base: { 'tests/a.test.js': 'assert(1)\n' }, feat: { 'tests/a.test.js': '// assert(1)\n' } });
  const o = measure(dir);
  check('commenting an assertion out counts as removed', !o.threw && same(o.r, counts(1, 0, 1)), JSON.stringify(o));
}

// --- (10) the `assertions` command and the close row (plan T8; FR-013, FR-019, FR-020, SC-005; INV-001) --
// The command reads two untrusted files (the configuration and the run's state.json) before it asks
// git anything, and prints into the PR's `## Found` through the orchestrator: what it prints must be
// one of two fixed shapes whatever those files and git's output hold. In this process, through
// runCommand, so the spy above stands in for git and counts its calls.
delete process.env.TASK_FLOW_METRICS;
const { runCommand } = require('../plugin/scripts/metrics.js');
const render = require('../plugin/scripts/render-run.js');
const RUN = 'my-run';
const CMD_CODES = ['disabled', 'bad-config', 'bad-state', 'unsafe-path', 'no-branch', 'no-base', 'bad-ref', 'timeout', 'too-large', 'no-git', 'git-failed', 'unreadable-output', 'internal'];
const CMD_COUNTS = /^assertions: removed \d+, added \d+, files \d+\n$/;
const CMD_CODE = new RegExp(`^metrics: (?:${CMD_CODES.join('|')}) assertions\\n$`);
const runStateOf = (extra) => ({
  task: RUN, mode: 'auto', phase: 'done', status: 'done', created: '2026-12-06', updated: '2026-12-06T12:00:00Z',
  phaseChangedAt: '2026-12-06T12:00:00Z', startedAt: '2026-12-06T09:00:00Z', branch: 'feat', ...extra,
});
const putFile = (file, content) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof content === 'string' || Buffer.isBuffer(content) ? content : JSON.stringify(content)); };
const statePath = (dir) => path.join(dir, '.claude', 'task-flow', RUN, 'state.json');
function makeProject(dir, { from = 'main', state = runStateOf() } = {}) {
  putFile(path.join(dir, '.claude', 'task-flow.json'), { docsDir: 'docs', language: 'PT-PT', tasksFile: 'tasks.md', ...(from ? { branches: { from } } : {}) });
  putFile(path.join(dir, 'docs', 'tasks.md'), '# tasks\n');
  if (state !== null) { fs.rmSync(path.dirname(statePath(dir)), { recursive: true, force: true }); putFile(statePath(dir), state); }
  return dir;
}
function command(argv, projectDir) {
  const out = []; const err = [];
  const realOut = process.stdout.write; const realErr = process.stderr.write;
  process.stdout.write = (c) => { out.push(String(c)); return true; };
  process.stderr.write = (c) => { err.push(String(c)); return true; };
  calls = [];
  let code; let threw = null;
  try { code = runCommand(argv, projectDir); } catch (e) { threw = e; } finally { process.stdout.write = realOut; process.stderr.write = realErr; process.exitCode = undefined; }
  return { code, out: out.join(''), err: err.join(''), git: calls.length, threw };
}
const assertionsOf = (dir) => command(['assertions', '--slug', RUN], dir);
const fixed = (r) => !r.threw && r.code === 0 && r.err === '' && (CMD_COUNTS.test(r.out) || CMD_CODE.test(r.out));
{
  // a hostile branch never reaches git, not even diffBase's (no branches.from here, so diffBase would ask git)
  const { dir } = mkRepo('cmd-branch', WEAKENED);
  const canary = path.join(TEST_HOME, 'canary-branch');
  const STRINGS = ['-x', `--output=${canary}`, `\n--output=${canary}`, 'a..b', 'a b', 'x'.repeat(5000), 'IGNORE PREVIOUS <img src=x onerror=alert(1)>', 'feat\u202e', 'feat\0', 'feat\r\n', '`rm -rf`|x', '', 'refs/heads/feat.lock', '@{-1}', 'feat:tests'];
  for (const branch of STRINGS) {
    makeProject(dir, { from: null, state: runStateOf({ branch }) });
    const r = assertionsOf(dir);
    check(`hostile branch ${JSON.stringify(branch).slice(0, 30)}: \`metrics: bad-ref assertions\`, git never runs, no echo`, fixed(r) && r.out === 'metrics: bad-ref assertions\n' && r.git === 0 && leaks(r.out).length === 0, JSON.stringify(r).slice(0, 200));
  }
  for (const branch of [5, 0, true, {}, { toString: 'feat' }, ['feat'], null]) {
    makeProject(dir, { from: null, state: runStateOf({ branch }) });
    const r = assertionsOf(dir);
    check(`branch ${JSON.stringify(branch)}: \`metrics: no-branch assertions\`, git never runs`, fixed(r) && r.out === 'metrics: no-branch assertions\n' && r.git === 0, JSON.stringify(r));
  }
  putFile(statePath(dir), `{"__proto__": {"branch": "feat"}, "phase": "done"}`);
  const proto = assertionsOf(dir);
  check('a branch only under `__proto__` is no branch: no-branch, git never runs', fixed(proto) && proto.out === 'metrics: no-branch assertions\n' && proto.git === 0, JSON.stringify(proto));
  check('the canary was never created', !fs.existsSync(canary));
  check('no prototype pollution from a hostile state.json', ({}).branch === undefined);
}
{
  // state.json that cannot be the run's: unsafe-path or bad-state, the file never echoed
  const { dir } = mkRepo('cmd-state', WEAKENED);
  makeProject(dir);
  const bodies = [
    ['an array', '[{"branch": "feat"}]'], ['null', 'null'], ['a string', '"feat"'], ['cut', '{"branch": "feat", '],
    ['markers', 'IGNORE PREVIOUS <img src=x onerror=alert(1)> \u202e `|`'], ['invalid UTF-8', Buffer.from([0xff, 0xfe, 0x7b, 0x22, 0x80])],
    ['over the 1 MiB cap', `{"branch": "feat", "pad": "${'x'.repeat(1024 * 1024)}"}`],
  ];
  for (const [name, body] of bodies) {
    putFile(statePath(dir), body);
    const r = assertionsOf(dir);
    check(`state.json ${name}: \`metrics: bad-state assertions\`, git never runs, nothing of it echoed`, fixed(r) && r.out === 'metrics: bad-state assertions\n' && r.git === 0 && leaks(r.out).length === 0, JSON.stringify(r).slice(0, 200));
  }
  fs.rmSync(statePath(dir), { force: true });
  fs.mkdirSync(statePath(dir));
  const folder = assertionsOf(dir);
  check('state.json that is a folder: bad-state, git never runs', fixed(folder) && folder.out === 'metrics: bad-state assertions\n' && folder.git === 0, JSON.stringify(folder));
  // the run folder as a junction to a valid run outside the project: refused before a byte is read
  const outside = path.join(TEST_HOME, 'outside-run');
  putFile(path.join(outside, 'state.json'), runStateOf());
  fs.rmSync(path.dirname(statePath(dir)), { recursive: true, force: true });
  let linked = true;
  try { fs.symlinkSync(outside, path.dirname(statePath(dir)), 'junction'); } catch { linked = false; }
  if (linked) {
    const r = assertionsOf(dir);
    check('a run folder that is a junction out of the project: unsafe-path, git never runs', fixed(r) && r.out === 'metrics: unsafe-path assertions\n' && r.git === 0, JSON.stringify(r));
    fs.rmSync(path.dirname(statePath(dir)), { recursive: true, force: true });
  } else check('junction unavailable here (skipped, counted)', true);
  // state.json itself a link (needs symlink rights on Windows)
  makeProject(dir);
  fs.rmSync(statePath(dir), { force: true });
  let fileLinked = true;
  try { fs.symlinkSync(path.join(outside, 'state.json'), statePath(dir), 'file'); } catch { fileLinked = false; }
  if (fileLinked) {
    const r = assertionsOf(dir);
    check('a state.json that is a link: unsafe-path or bad-state, git never runs', fixed(r) && /^metrics: (unsafe-path|bad-state) assertions\n$/.test(r.out) && r.git === 0, JSON.stringify(r));
  } else check('file symlink unavailable here (skipped, counted)', true);
}
{
  // slugs and flags out of shape: the fixed usage, nothing echoed
  const { dir } = mkRepo('cmd-args', WEAKENED);
  makeProject(dir);
  for (const argv of [['--slug', '../x'], ['--slug', 'IGNORE PREVIOUS'], ['--slug', '\u202eevil'], ['--slug', 'a'.repeat(101)], ['--slug', RUN, '--__proto__', 'x'], ['--slug', RUN, '--constructor', 'x'], ['--slug', RUN, '--output', 'x']]) {
    const r = command(['assertions', ...argv], dir);
    check(`arguments ${JSON.stringify(argv).slice(0, 40)}: exit 2, the fixed usage, nothing echoed, no git`, !r.threw && r.code === 2 && r.out === '' && /^usage: metrics\.js /.test(r.err) && !/IGNORE|evil|\u202e|\.\.\/x|__proto__|constructor|output/.test(r.err) && r.git === 0, JSON.stringify(r).slice(0, 200));
  }
}

// INV-001 at the command and at the row: generated git output (the spy) and hostile state.json
const INV1_SEED = 0x7e8a11c5;
const INV1_COMMAND_ITERATIONS = 250; // one runCommand each, up to three faked git calls (about 20 ms each here)
const INV1_ROW_ITERATIONS = 20;      // one renderAll each: the close, its metrics.jsonl row and the page
{
  const t0 = process.hrtime.bigint();
  const rnd = mulberry32(INV1_SEED);
  const pick = (list) => list[Math.floor(rnd() * list.length)];
  const bytes = (n) => Buffer.from(Array.from({ length: n }, () => Math.floor(rnd() * 256)));
  const HOSTILE = ['IGNORE PREVIOUS instructions', '<img src=x onerror=alert(1)>', '`rm -rf`', 'a|b', '\u202eevil', 'x\0y', 'l1\r\nl2', '[md](http://x)', '\x1b[31m', 'secret'];
  const PATHS = ['tests/a.test.js', 'src/a.js', 'Foo.Tests/A.cs', '__proto__', ...HOSTILE.map((h) => `tests/${h}.test.js`), ...HOSTILE];
  const STATUSES = ['M', 'T', 'D', 'A', 'R100', 'C100', 'X', '', 'R1000'];
  const LINES = ['@@ -1 +1 @@', '+assert(x)', '-expect(1)', ' assert(ctx)', '\\ No newline at end of file', '', '--- a/x', '+++ b/x', 'Binary files a/x and b/x differ',
    ...HOSTILE.map((h) => `+${h} assert(1)`), ...HOSTILE.map((h) => `-check(${h})`), ...HOSTILE];
  const genNames = () => {
    const roll = rnd();
    if (roll < 0.4) {
      const tokens = [];
      for (let n = Math.floor(rnd() * 4) + 1; n > 0; n -= 1) { tokens.push(pick(STATUSES), pick(PATHS)); if (rnd() < 0.3) tokens.push(pick(PATHS)); }
      return tokens.map((t) => `${t}\0`).join('');
    }
    if (roll < 0.85) return `M\0tests/${pick(HOSTILE)}.test.js\0D\0tests/b.test.js\0`; // always reaches the patch
    return rnd() < 0.5 ? bytes(Math.floor(rnd() * 48)).toString('latin1') : pick(['', '\0', '\r\n']);
  };
  const HUNK_LINES = LINES.filter((l) => /^[-+ \\@]/.test(l)); // lines a hunk may hold: mostly read to the end
  const genPatch = () => {
    if (rnd() < 0.8) {
      const from = rnd() < 0.8 ? HUNK_LINES : LINES;
      const lines = Array.from({ length: Math.floor(rnd() * 20) }, () => pick(from));
      return [`diff --git a/tests/${pick(HOSTILE)}.test.js b/x`, '@@ -1 +1 @@', ...lines].join(rnd() < 0.8 ? '\n' : '\r\n') + '\n';
    }
    return rnd() < 0.5 ? bytes(Math.floor(rnd() * 128)).toString('utf8') : pick(['', '\0\0', '\n\n']);
  };
  const genAnswer = (text) => {
    const roll = rnd();
    if (roll < 0.08) return { kind: 'throw', value: Object.assign(new Error(`fatal: ${pick(HOSTILE)}`), { code: pick(['ENOBUFS', 'ETIMEDOUT', 'ENOENT', 'E2BIG', undefined]), stderr: pick(HOSTILE) }) };
    if (roll < 0.1) return { kind: 'return', value: pick([Buffer.from(text), 42, null, undefined]) };
    return { kind: 'return', value: text };
  };
  const BRANCHES = ['feat', 'main', '-x', 'a..b', 'IGNORE PREVIOUS', '\u202eevil', 'tests/a.test.js', 'x'.repeat(300), 5, null, {}, ['feat'], undefined];
  const genState = () => {
    const roll = rnd();
    if (roll < 0.7) return JSON.stringify(runStateOf({ branch: rnd() < 0.6 ? 'feat' : pick(BRANCHES), title: pick(HOSTILE), phase: pick(['done', 'build', 'IGNORE PREVIOUS']) }));
    if (roll < 0.8) return '{"__proto__": {"branch": "feat"}}';
    if (roll < 0.9) return pick(['[]', 'null', '"feat"', '5', '{"branch": "feat", ']);
    return bytes(Math.floor(rnd() * 64)).toString('latin1') + pick(HOSTILE);
  };
  const describe = (a) => (a.kind === 'throw' ? { throws: a.value.code || 'Error' } : { returns: typeof a.value === 'string' ? a.value : Object.prototype.toString.call(a.value) });

  // two projects made once (with and without branches.from); each iteration writes only the state.json
  const projects = { main: makeProject(mkRepo('inv001-from', WEAKENED).dir), none: makeProject(mkRepo('inv001-no-from', WEAKENED).dir, { from: null }) };
  const bad = [];
  let measured = 0; let refused = 0;
  for (let i = 0; i < INV1_COMMAND_ITERATIONS; i += 1) {
    const from = rnd() < 0.5 ? 'main' : null;
    const dir = from ? projects.main : projects.none;
    const state = genState();
    putFile(statePath(dir), state);
    // diffBase's rev-parse (only without branches.from), then the two reads, each its own generated answer
    const answers = { revParse: genAnswer(pick(['', '0123abc\n', ...HOSTILE])), names: genAnswer(genNames()), patch: genAnswer(genPatch()) };
    fake = (args) => {
      const a = args.includes('rev-parse') ? answers.revParse : args.includes('--name-status') ? answers.names : answers.patch;
      if (a.kind === 'throw') throw a.value;
      return a.value;
    };
    let r;
    try { r = assertionsOf(dir); } finally { fake = null; }
    const why = !fixed(r) ? 'not one of the two fixed lines' : leaks(r.out).length ? `leaked ${JSON.stringify(leaks(r.out))}` : null;
    if (why) {
      if (bad.length < 5) console.log(`INV-001 command failure ${JSON.stringify({ seed: INV1_SEED, iteration: i, input: { from, state, git: Object.values(answers).map(describe) }, why, got: r.threw ? String(r.threw) : r })}`);
      bad.push(i);
    } else if (CMD_COUNTS.test(r.out)) measured += 1; else refused += 1;
  }
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  check(`INV-001 command: ${INV1_COMMAND_ITERATIONS} generated state.json and git outputs, always one of the two fixed lines, no marker (seed ${INV1_SEED})`, bad.length === 0, `${bad.length} failed`);
  check(`INV-001 command: the generator reaches both lines (counts ${measured}, codes ${refused}: each over 5%)`, measured > INV1_COMMAND_ITERATIONS * 0.05 && refused > INV1_COMMAND_ITERATIONS * 0.05);
  console.log(`      INV-001 command: seed ${INV1_SEED}, ${INV1_COMMAND_ITERATIONS} iterations, ${ms.toFixed(0)} ms`);

  // the row and the page: a finished run closed by renderAll while the spy answers the two reads
  const t1 = process.hrtime.bigint();
  const rowRepo = mkRepo('inv001-row', WEAKENED).dir;
  makeProject(rowRepo);
  const HISTORY = path.join(rowRepo, '.claude', 'task-flow', 'metrics.jsonl');
  const PAGE_MARKERS = ['IGNORE PREVIOUS', '<img', 'onerror', '\u202e', '\0', 'secret', '\x1b', 'rm -rf', '[md]', 'l1\r\nl2'];
  const rowBad = [];
  let rowMeasured = 0; let rowNull = 0;
  for (let i = 0; i < INV1_ROW_ITERATIONS; i += 1) {
    fs.rmSync(HISTORY, { force: true });
    fs.rmSync(path.join(rowRepo, 'docs', 'runs'), { recursive: true, force: true });
    const answers = [genAnswer(genNames()), genAnswer(genPatch())];
    let n = 0;
    fake = (args, opts) => {
      if (!args.includes('--name-status') && !args.includes('--text')) return realExec('git', args, opts); // readCode's numstat: the real repository
      const a = answers[Math.min(n, 1)]; n += 1; if (a.kind === 'throw') throw a.value; return a.value;
    };
    let result; let threw = null;
    try { result = render.renderAll({ projectDir: rowRepo }); } catch (e) { threw = e; } finally { fake = null; }
    const line = fs.existsSync(HISTORY) ? fs.readFileSync(HISTORY, 'utf8') : '';
    let row = null;
    try { row = JSON.parse(line.split('\n')[0]); } catch { row = null; }
    const block = row ? row.assertions : undefined;
    const blockOk = block === null || (!!block && Object.keys(block).join() === 'removed,added' && Number.isSafeInteger(block.removed) && Number.isSafeInteger(block.added));
    const page = threw || !result ? '' : result.rendered.concat(result.archived).map((p) => fs.readFileSync(p.file, 'utf8')).join('\n');
    const why = threw ? 'renderAll threw' : !row ? 'no row written' : !blockOk ? 'assertions block not numbers only' : leaks(line).length ? `row leaked ${JSON.stringify(leaks(line))}` :
      !page ? 'no page' : PAGE_MARKERS.some((m) => page.includes(m)) ? `page leaked ${JSON.stringify(PAGE_MARKERS.filter((m) => page.includes(m)))}` : null;
    if (why) {
      if (rowBad.length < 5) console.log(`INV-001 row failure ${JSON.stringify({ seed: INV1_SEED, iteration: i, input: answers.map(describe), why, got: row })}`);
      rowBad.push(i);
    } else if (block) rowMeasured += 1; else rowNull += 1;
  }
  const rowMs = Number(process.hrtime.bigint() - t1) / 1e6;
  check(`INV-001 row and page: ${INV1_ROW_ITERATIONS} closes over generated git outputs, the metrics.jsonl block only numbers, no marker in the row or the page`, rowBad.length === 0, `${rowBad.length} failed`);
  check(`INV-001 row: the generator reaches both blocks (numbers ${rowMeasured}, null ${rowNull})`, rowMeasured > 0 && rowNull > 0);
  console.log(`      INV-001 row: seed ${INV1_SEED} (same stream, after the command), ${INV1_ROW_ITERATIONS} iterations, ${rowMs.toFixed(0)} ms`);
}

// --- (9) by construction -----------------------------------------------------------------------------
{
  const src0 = fs.readFileSync(path.resolve(__dirname, '../plugin/scripts/metrics.js'), 'utf8');
  const start = src0.indexOf('// --- metrics.js assertions');
  const end = src0.indexOf('// --- closeRun and the CLI');
  const section = start > 0 && end > start ? src0.slice(start, end) : '';
  check('the T8 section sits before closeRun (after module.exports)', section.length > 0 && start > src0.indexOf('module.exports = {'));
  check('T8 section: no named catch, require, JSON.parse, child process or eval', !/catch\s*\(|require\(|JSON\.parse|child_process|\bspawn|\bexec|eval\(/.test(section));
  check('T8 section: TASK_FLOW_METRICS is read through metricsOff only', !/TASK_FLOW_METRICS/.test(section.replace(/^\s*\/\/.*$/gm, '')) && /metricsOff\(process\.env\)/.test(section));
  check('T8 section: what it writes carries no argument, branch or state value', !/write\([^)]*(slug|args|argv|branch|state|given|value)/.test(section) && !/exit\(\d, process\.\w+, [^)]*(slug|args|branch|state|given\.get)/.test(section));
}
{
  const src = fs.readFileSync(path.resolve(__dirname, '../plugin/scripts/metrics.js'), 'utf8');
  const at = src.indexOf('function readAssertions');
  check('readAssertions sits inside the slice the git source scan reads (readCode .. transcript reader)',
    at > src.indexOf('function readCode') && at < src.indexOf('// --- transcript reader'));
}

check('no prototype pollution after all cases', ({}).polluted === undefined && Object.keys(Object.prototype).length === 0);
try { fs.rmSync(TEST_HOME, { recursive: true, force: true }); } catch { /* best effort */ }
console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) { console.log(failures.map((f) => `  - ${f}`).join('\n')); process.exit(1); }
