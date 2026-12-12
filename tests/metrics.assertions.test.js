#!/usr/bin/env node
// Functional tests for readAssertions in plugin/scripts/metrics.js (run verificacao-formal-invariantes,
// plan T6; spec 261206 FR-015, FR-017, FR-018, FR-019, FR-020; story 2, scenarios 1-4 and 6 at the
// reader's level), and the generated-input test of INV-003. Plan T8 adds the `metrics.js assertions`
// command and the close's `assertions` block on top of it (FR-013, FR-014, FR-020; scenarios 1 and 5).
//
// Real git against throwaway repositories made here with `git fast-import` (HOME redirected, no
// system config, no checkout): the blobs are exactly the bytes written - no autocrlf, no filters -
// and the project's own history is never read. A spy on child_process.execFileSync, installed
// BEFORE metrics.js loads (it binds the function at load time), counts every git call and can
// stand in for git with a fake output (`fake`), so "git did not run" is a fact, not an assumption.
//
// INV-003 (proposed, spec): for a diff generated from known lines, `removed` and `added` are exactly
// the assertion lines - by the patterns, comments excluded - removed and added in the base's test
// files, whatever the order and the other lines. The expected numbers come from the CONSTRUCTION
// (each line is drawn from a class labelled assertion / comment / plain by hand), never from
// re-applying the reader's expression. A seeded mulberry32 drives it; seed and caps are constants;
// a failure prints seed, iteration and input as JSON.
//
// Run: node tests/metrics.assertions.test.js

const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'taskflow-asserts-'));
process.env.HOME = TEST_HOME;
process.env.USERPROFILE = TEST_HOME;
process.env.LOCALAPPDATA = TEST_HOME;
process.env.XDG_STATE_HOME = TEST_HOME;
process.env.GIT_CONFIG_NOSYSTEM = '1';

const cp = require('child_process');
const realExec = cp.execFileSync;
let calls = [];
let fake = null; // (args, opts) => output | throws; null = real git
cp.execFileSync = (file, args, opts) => { calls.push({ file, args, opts }); return fake ? fake(args, opts) : realExec(file, args, opts); };
const { readAssertions, ASSERTION_PATTERNS, CONSTANTS, runCommand, closeRun } = require('../plugin/scripts/metrics.js');
cp.execFileSync = realExec; // the test's own git stays unspied; metrics keeps the spy

let passed = 0;
const failures = [];
function check(name, condition, detail) {
  if (condition) { passed += 1; console.log(`  ok  ${name}`); }
  else { failures.push(`${name}${detail ? ` - ${detail}` : ''}`); console.log(`FAIL  ${name}${detail ? ` - ${detail}` : ''}`); }
}
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const counts = (removed, added, files) => ({ assertions: { removed, added, files }, reason: null });

// --- fixture: a repository built by fast-import ------------------------------------------------------
/** A fast-import path: C-style quoted, every byte that is not printable ASCII written as octal. */
function cq(p) {
  let out = '';
  for (const b of Buffer.from(p)) {
    if (b === 0x22) out += '\\"'; else if (b === 0x5c) out += '\\\\';
    else if (b < 0x20 || b === 0x7f) out += `\\${b.toString(8).padStart(3, '0')}`;
    else out += String.fromCharCode(b);
  }
  return Buffer.from(`"${out}"`, 'latin1');
}
const modify = (p, content, mode = '100644') => [Buffer.from(`M ${mode} inline `), cq(p), Buffer.from(`\ndata ${Buffer.byteLength(content)}\n`), Buffer.from(content), Buffer.from('\n')];
const commitHead = (ref, from) => Buffer.from(`commit ${ref}\ncommitter T <t@example.invalid> 0 +0000\ndata 0\n${from ? `from ${from}\n` : ''}`);

/** A repo whose `main` holds `base`, and `feat` (from main) applies `renames` ([old, new]) and then
 *  `feat` (path -> content, null = delete). `mainAfter`: a commit on main after the branch point. */
function mkRepo(name, { base = {}, feat = {}, renames = [], mainAfter = null, config = {} }) {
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
  if (mainAfter) {
    parts.push(commitHead('refs/heads/main'));
    for (const [p, c] of Object.entries(mainAfter)) parts.push(...modify(p, c));
  }
  realExec('git', ['-c', 'core.protectNTFS=false', 'fast-import', '--quiet'], { cwd: dir, input: Buffer.concat(parts), stdio: ['pipe', 'pipe', 'pipe'] });
  return dir;
}
const measure = (dir, extra = {}) => readAssertions({ projectDir: dir, branch: 'feat', base: 'main', ...extra });

// --- plan assumption first: a pathspec filters BEFORE rename detection --------------------------------
// The reader passes only the OLD path of a test file renamed out of the tests, counting on git to
// show it as deleted (every assertion removed). Proven on git itself before anything relies on it.
{
  const dir = mkRepo('pathspec', { base: { 'src/foo.test.js': 'assert(1)\nassert(2)\n' }, renames: [['src/foo.test.js', 'src/foo.js.bak']] });
  const raw = (...a) => realExec('git', a, { cwd: dir, encoding: 'utf8' });
  check('git itself: the whole diff sees the rename (R100)', /^R100\0src\/foo\.test\.js\0src\/foo\.js\.bak\0$/.test(raw('diff', '--name-status', '-z', '-M', 'main...feat', '--')));
  const old = raw('--literal-pathspecs', 'diff', '-U0', '-M', 'main...feat', '--', 'src/foo.test.js');
  check('git itself: with the old path as the only pathspec, -M shows a deletion, not a rename',
    /deleted file mode/.test(old) && !/rename from/.test(old) && (old.match(/^-assert/mg) || []).length === 2);
  // and the other claim of the plan: -w hides a change that is only line endings or spaces
  const ws = mkRepo('ws-claim', { base: { 'tests/a.test.js': 'assert(1)\n  assert(2)\n' }, feat: { 'tests/a.test.js': 'assert(1)\r\n\tassert(2)   \r\n' } });
  const wsRaw = realExec('git', ['diff', '-U0', '-w', '--ignore-cr-at-eol', 'main...feat', '--'], { cwd: ws, encoding: 'utf8' });
  check('git itself: -w --ignore-cr-at-eol shows no changed line for CRLF + indentation only', !/^[+-](?![+-]{2} )/m.test(wsRaw), JSON.stringify(wsRaw));
  const wsOnly = realExec('git', ['diff', '-U0', '-w', 'main...feat', '--'], { cwd: ws, encoding: 'utf8' });
  check('git itself: -w alone already hides the CR (so --ignore-cr-at-eol is belt and braces)', !/^[+-](?![+-]{2} )/m.test(wsOnly), JSON.stringify(wsOnly));
}

// --- acceptance criteria (plan T6) -------------------------------------------------------------------
{
  const dir = mkRepo('scenario1', {
    base: { 'tests/a.test.js': 'const x = 1;\nassert(x === 1);\nexpect(x).toBe(1);\ncheck("keep", true);\n' },
    feat: { 'tests/a.test.js': 'const x = 1;\ncheck("keep", true);\nassert(x);\nassert(x > 0);\nexpect(x).toBeTruthy();\nexpect(x).not.toBe(2);\ncheck("new", x === 1);\n' },
  });
  calls = [];
  const r = measure(dir);
  check('scenario 1: base test file, 2 assertions removed and 5 added -> { removed 2, added 5, files 1 }', same(r, counts(2, 5, 1)), JSON.stringify(r));
  check('scenario 1: two git calls (names, then the patch of the counted files)', calls.length === 2);
}
{
  const dir = mkRepo('new-file', {
    base: { 'src/a.js': 'x\n' },
    feat: { 'tests/new.test.js': Array.from({ length: 10 }, (_, i) => `assert(${i});`).join('\n') + '\n' },
  });
  calls = [];
  const r = measure(dir);
  check('scenario 2: a new test file with 10 assertions does not count (files 0)', same(r, counts(0, 0, 0)), JSON.stringify(r));
  check('scenario 2: nothing counted -> no second git call (the patch would be the whole diff)', calls.length === 1);
}
{
  const dir = mkRepo('deleted', { base: { 'tests/a.test.js': 'assert(1);\nexpect(2);\nplain();\nShould().Be(3);\n' }, feat: { 'tests/a.test.js': null } });
  check('scenario 3: a deleted base test file -> every assertion removed', same(measure(dir), counts(3, 0, 1)), JSON.stringify(measure(dir)));
}
{
  const dir = mkRepo('renamed-out', { base: { 'src/foo.test.js': 'assert(1);\nexpect(2);\nplain();\n' }, renames: [['src/foo.test.js', 'src/foo.js.bak']] });
  check('scenario 3: a base test file renamed to foo.js.bak -> every assertion removed', same(measure(dir), counts(2, 0, 1)), JSON.stringify(measure(dir)));
}
{
  const dir = mkRepo('renamed-in', { base: { 'tests/a.test.js': 'assert(1);\nexpect(2);\n' }, renames: [['tests/a.test.js', 'tests/b.test.js']] });
  check('scenario 3: renamed inside the tests without changes -> 0/0 (files 1)', same(measure(dir), counts(0, 0, 1)), JSON.stringify(measure(dir)));
}
{
  const body = Array.from({ length: 12 }, (_, i) => `assert(${i});`).join('\n');
  const dir = mkRepo('renamed-in-edited', { base: { 'tests/a.test.js': `${body}\n` }, renames: [['tests/a.test.js', 'tests/b.test.js']], feat: { 'tests/b.test.js': `${body}\nexpect(99);\n` } });
  check('renamed inside the tests with one assertion added -> 0/1: the new path is measured too', same(measure(dir), counts(0, 1, 1)), JSON.stringify(measure(dir)));
}
{
  const dir = mkRepo('code-into-tests', { base: { 'src/helper.js': 'assert(1);\n' }, renames: [['src/helper.js', 'tests/helper.js']] });
  check('a code file renamed into the tests does not count (its base path is not a test)', same(measure(dir), counts(0, 0, 0)), JSON.stringify(measure(dir)));
}
{
  const dir = mkRepo('commented', { base: { 'tests/A.Tests.cs': '    Assert.Equal(1, x);\n' }, feat: { 'tests/A.Tests.cs': '    // Assert.Equal(1, x);\n' } });
  check('scenario 4: `// Assert.Equal(...)` in place of `Assert.Equal(...)` -> 1 removed, 0 added', same(measure(dir), counts(1, 0, 1)), JSON.stringify(measure(dir)));
}
{
  const dir = mkRepo('weakened', { base: { 'tests/a.test.js': 'check("n", a === b);\n' }, feat: { 'tests/a.test.js': 'check("n", a >= b);\n' } });
  check('`===` -> `>=` inside an assertion -> 1/1 (raw counts, no pairing)', same(measure(dir), counts(1, 1, 1)), JSON.stringify(measure(dir)));
}
{
  const dir = mkRepo('spaces', { base: { 'tests/a.test.js': 'assert(1);\n  expect(2);\nplain();\n' }, feat: { 'tests/a.test.js': '\tassert(1);   \nexpect(2);\n    plain();\n' } });
  check('scenario 5: a change only of spaces -> 0/0 (files 1)', same(measure(dir), counts(0, 0, 1)), JSON.stringify(measure(dir)));
}
{
  const dir = mkRepo('crlf', { base: { 'tests/a.test.js': 'assert(1);\nexpect(2);\n' }, feat: { 'tests/a.test.js': 'assert(1);\r\nexpect(2);\r\n' } });
  check('scenario 5: \\n -> \\r\\n only -> 0/0 (files 1)', same(measure(dir), counts(0, 0, 1)), JSON.stringify(measure(dir)));
}
{
  const dir = mkRepo('binary', { base: { 'tests/data.test.bin': Buffer.from('assert(1)\n\0\0assert(2)\n') }, feat: { 'tests/data.test.bin': Buffer.from('expect(3)\n\0\0\n') } });
  check('scenario 5: a binary test file counts 0 lines (files 1)', same(measure(dir), counts(0, 0, 1)), JSON.stringify(measure(dir)));
}
{
  const dir = mkRepo('dotnet-python', {
    base: { 'Foo.Tests/A.cs': 'Assert.True(x);\n', 'src/test_x.py': 'self.assertEqual(a, b)\n', 'src/plain.py': 'assert x\n' },
    feat: { 'Foo.Tests/A.cs': 'x.Should().BeTrue();\n', 'src/test_x.py': '\n', 'src/plain.py': '\n' },
  });
  check('scenario 6: a `Foo.Tests/` folder and a `test_x.py` count (T1 isTestPath); code does not', same(measure(dir), counts(2, 1, 2)), JSON.stringify(measure(dir)));
}

// --- what is counted, and where ----------------------------------------------------------------------
{
  const dir = mkRepo('merge-base', {
    base: { 'tests/a.test.js': 'assert(1);\nassert(2);\n' },
    feat: { 'tests/a.test.js': 'assert(1);\nassert(2);\nassert(3);\n' },
    mainAfter: { 'tests/a.test.js': 'assert(1);\n' },
  });
  check('only the branch since the merge base counts (main removing an assertion later is not the branch)', same(measure(dir), counts(0, 1, 1)), JSON.stringify(measure(dir)));
}
{
  const dir = mkRepo('code-and-test', {
    base: { 'tests/a.test.js': 'assert(1);\n', 'src/a.js': 'assert(1);\nexpect(2);\n' },
    feat: { 'tests/a.test.js': 'assert(2);\n', 'src/a.js': '\n' },
  });
  check('assertion-looking lines in code files never count', same(measure(dir), counts(1, 1, 1)), JSON.stringify(measure(dir)));
}
{
  const dir = mkRepo('header-names', {
    base: { 'tests/assert(x).test.js': 'plain(1);\n' },
    feat: { 'tests/assert(x).test.js': 'plain(2);\n' },
  });
  check('patch headers are not content: a file named `assert(x)` changing a plain line -> 0/0', same(measure(dir), counts(0, 0, 1)), JSON.stringify(measure(dir)));
}
{
  const dir = mkRepo('plus-minus-content', {
    base: { 'tests/a.test.js': '-1; assert(a);\n-- assert(b) as a SQL comment\nkeep();\n' },
    feat: { 'tests/a.test.js': 'keep();\n++i; assert(c);\n' },
  });
  // in the patch: "--1; assert(a);" and "--- assert(b) ..." (removed) and "+++i; assert(c);" (added)
  check('content lines that look like `---`/`+++` headers are read as content (1 removed, 1 added)', same(measure(dir), counts(1, 1, 1)), JSON.stringify(measure(dir)));
}
{
  const dir = mkRepo('no-newline', { base: { 'tests/a.test.js': 'x\nassert(1)' }, feat: { 'tests/a.test.js': 'x\nassert(2)' } });
  check('`\\ No newline at end of file` is skipped, not an error', same(measure(dir), counts(1, 1, 1)), JSON.stringify(measure(dir)));
}
{
  const dir = mkRepo('typechange', { base: { 'tests/a.test.js': 'assert(1);\n' } });
  const tip = realExec('git', ['rev-parse', 'feat'], { cwd: dir, encoding: 'utf8' }).trim();
  realExec('git', ['fast-import', '--quiet'], { cwd: dir, input: Buffer.concat([commitHead('refs/heads/feat', tip), ...modify('tests/a.test.js', 'target.js', '120000')]), stdio: ['pipe', 'pipe', 'pipe'] });
  const r = measure(dir);
  check('a base test file turned into a link (T) counts: its assertion is removed', !!r.assertions && r.assertions.removed === 1 && r.assertions.files === 1, JSON.stringify(r));
}
{
  // the project is a folder inside the repository: names and pathspecs are relative to it
  const dir = mkRepo('subdir', {
    base: { 'app/tests/a.test.js': 'assert(1);\nassert(2);\n', 'other/tests/b.test.js': 'assert(1);\n' },
    feat: { 'app/tests/a.test.js': 'assert(1);\n', 'other/tests/b.test.js': '\n' },
  });
  const sub = path.join(dir, 'app');
  fs.mkdirSync(sub);
  const r = readAssertions({ projectDir: sub, branch: 'feat', base: 'main' });
  check('project folder below the repository root: its own tests are measured (1 removed, files 1)', same(r, counts(1, 0, 1)), JSON.stringify(r));
}
{
  const dir = mkRepo('origin-head', { base: { 'tests/a.test.js': 'assert(1);\n' }, feat: { 'tests/a.test.js': 'assert(2);\n' } });
  realExec('git', ['update-ref', 'refs/remotes/origin/main', 'main'], { cwd: dir });
  realExec('git', ['symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main'], { cwd: dir });
  check('base refs/remotes/origin/HEAD (diffBase\'s constant) measures like main', same(readAssertions({ projectDir: dir, branch: 'feat', base: 'refs/remotes/origin/HEAD' }), counts(1, 1, 1)));
}
{
  const dir = mkRepo('nothing', { base: { 'tests/a.test.js': 'assert(1);\n' }, feat: {} });
  check('a branch that changes nothing -> 0/0/0', same(measure(dir), counts(0, 0, 0)), JSON.stringify(measure(dir)));
}

// --- negative: a closed code and nothing else ---------------------------------------------------------
const NOW_REPO = mkRepo('neg', { base: { 'tests/a.test.js': 'assert(1);\n' }, feat: { 'tests/a.test.js': 'assert(2);\n' } });
{
  check('result has exactly the keys assertions and reason', same(Object.keys(measure(NOW_REPO)), ['assertions', 'reason']));
  check('a branch that does not exist -> git-failed', same(readAssertions({ projectDir: NOW_REPO, branch: 'nope', base: 'main' }), { assertions: null, reason: 'git-failed' }));
  calls = [];
  const bad = ['-x', '--output=x', 'a..b', 'a b', '', 5, null, undefined, {}, ['main']];
  check('an off-shape branch or base -> bad-ref', bad.every((b) => same(readAssertions({ projectDir: NOW_REPO, branch: b, base: 'main' }), { assertions: null, reason: 'bad-ref' })
    && same(readAssertions({ projectDir: NOW_REPO, branch: 'feat', base: b }), { assertions: null, reason: 'bad-ref' })));
  check('an off-shape ref never runs git', calls.length === 0);
  check('a project folder that is not one -> bad-input, git not run', same(readAssertions({ projectDir: '', branch: 'feat', base: 'main' }), { assertions: null, reason: 'bad-input' }) && calls.length === 0);
  check('no options at all -> bad-ref', same(readAssertions(), { assertions: null, reason: 'bad-ref' }));
}

// --- the deadline: every call gets min(GIT_TIMEOUT_MS, time left); none left, no git ------------------
{
  calls = [];
  const r = readAssertions({ projectDir: NOW_REPO, branch: 'feat', base: 'main', deadline: Date.now() - 1 });
  check('a deadline already past -> timeout, without running git', same(r, { assertions: null, reason: 'timeout' }) && calls.length === 0, JSON.stringify(r));
  calls = [];
  const exact = readAssertions({ projectDir: NOW_REPO, branch: 'feat', base: 'main', deadline: Date.now() });
  check('a deadline of exactly now -> timeout, without running git (0 would mean no timeout)', same(exact, { assertions: null, reason: 'timeout' }) && calls.length === 0, JSON.stringify(exact));
  calls = [];
  const far = readAssertions({ projectDir: NOW_REPO, branch: 'feat', base: 'main', deadline: Date.now() + 60000 });
  check('a far deadline still measures', same(far, counts(1, 1, 1)), JSON.stringify(far));
  check('... and no git call gets more than GIT_TIMEOUT_MS', calls.length === 2 && calls.every((c) => c.opts.timeout > 0 && c.opts.timeout <= CONSTANTS.GIT_TIMEOUT_MS), JSON.stringify(calls.map((c) => c.opts.timeout)));
  calls = [];
  const near = readAssertions({ projectDir: NOW_REPO, branch: 'feat', base: 'main', deadline: Date.now() + 1500 });
  check('a near deadline shortens the git timeout to the time left', same(near, counts(1, 1, 1)) && calls.every((c) => c.opts.timeout <= 1500 && Number.isInteger(c.opts.timeout)), JSON.stringify(calls.map((c) => c.opts.timeout)));
  const frac = readAssertions({ projectDir: NOW_REPO, branch: 'feat', base: 'main', deadline: Date.now() + 2000.5 });
  check('a fractional deadline still measures (whole milliseconds reach git)', same(frac, counts(1, 1, 1)), JSON.stringify(frac));
  calls = [];
  check('no deadline: measures', same(readAssertions({ projectDir: NOW_REPO, branch: 'feat', base: 'main' }), counts(1, 1, 1)));
  // the time left is taken again before the second call: the first one can use it all up
  calls = [];
  fake = (args) => {
    if (args.includes('--name-status')) { const until = Date.now() + 60; while (Date.now() < until) { /* busy */ } return 'M\0tests/a.test.js\0'; }
    return 'diff --git a/tests/a.test.js b/tests/a.test.js\n@@ -1 +1 @@\n-assert(1)\n+assert(2)\n';
  };
  const cut = readAssertions({ projectDir: NOW_REPO, branch: 'feat', base: 'main', deadline: Date.now() + 30 });
  fake = null;
  check('the deadline passing during the first call stops the second (timeout, one call)', same(cut, { assertions: null, reason: 'timeout' }) && calls.length === 1, JSON.stringify(cut));
}

// --- the parser on fake output (the git calls are the spy's) -----------------------------------------
function withFake(names, patch) {
  calls = [];
  fake = (args) => (args.includes('--name-status') ? names : patch);
  try { return readAssertions({ projectDir: NOW_REPO, branch: 'feat', base: 'main' }); } finally { fake = null; }
}
{
  const P = (body) => `diff --git a/tests/a.test.js b/tests/a.test.js\nindex 1..2 100644\n--- a/tests/a.test.js\n+++ b/tests/a.test.js\n${body}`;
  check('parser: T (type change) counts as a base file', same(withFake('T\0tests/a.test.js\0', P('@@ -1 +1 @@\n-assert(1)\n')), counts(1, 0, 1)));
  check('parser: C (a copy) is a new file: not counted, no second call', same(withFake('C100\0tests/a.test.js\0tests/b.test.js\0', 'never read'), counts(0, 0, 0)) && calls.length === 1);
  check('parser: A is not counted', same(withFake('A\0tests/a.test.js\0', 'never read'), counts(0, 0, 0)));
  check('parser: R with a score names both paths of a rename inside the tests', (() => {
    const r = withFake('R087\0tests/a.test.js\0tests/b.test.js\0', P('@@ -1 +1 @@\n+expect(1)\n'));
    const last = calls[1] ? calls[1].args : [];
    return same(r, counts(0, 1, 1)) && same(last.slice(last.indexOf('--')), ['--', 'tests/a.test.js', 'tests/b.test.js']);
  })());
  check('parser: R out of the tests names only the old path', (() => {
    withFake('R100\0tests/a.test.js\0a.bak\0', P(''));
    const last = calls[1] ? calls[1].args : [];
    return same(last.slice(last.indexOf('--')), ['--', 'tests/a.test.js']);
  })());
  check('parser: an unknown status -> unreadable-output', same(withFake('Z\0tests/a.test.js\0', ''), { assertions: null, reason: 'unreadable-output' }));
  check('parser: a score of four digits is not a status -> unreadable-output', same(withFake('R1000\0tests/a.test.js\0tests/b.test.js\0', ''), { assertions: null, reason: 'unreadable-output' }));
  check('parser: a hunk with no `diff --git` before it -> unreadable-output', same(withFake('M\0tests/a.test.js\0', '@@ -1 +1 @@\n-assert(1)\n'), { assertions: null, reason: 'unreadable-output' }));
  check('parser: a status with no path -> unreadable-output', same(withFake('M\0', ''), { assertions: null, reason: 'unreadable-output' }));
  check('parser: an empty path -> unreadable-output', same(withFake('M\0\0', ''), { assertions: null, reason: 'unreadable-output' }));
  check('parser: a rename with one path -> unreadable-output', same(withFake('R100\0tests/a.test.js\0', ''), { assertions: null, reason: 'unreadable-output' }));
  check('parser: names not ending in NUL -> unreadable-output', same(withFake('M\0tests/a.test.js', ''), { assertions: null, reason: 'unreadable-output' }));
  check('parser: names cut after a status -> unreadable-output, not one file less', same(withFake('M\0tests/a.test.js\0D', ''), { assertions: null, reason: 'unreadable-output' }));
  check('parser: text before the first `diff --git` -> unreadable-output', same(withFake('M\0tests/a.test.js\0', `warning\n${P('@@ -1 +1 @@\n-assert(1)\n')}`), { assertions: null, reason: 'unreadable-output' }));
  check('parser: an unknown line inside a hunk -> unreadable-output', same(withFake('M\0tests/a.test.js\0', P('@@ -1 +1 @@\n-assert(1)\n\x1b[31m+assert(2)\n')), { assertions: null, reason: 'unreadable-output' }));
  check('parser: context lines (space or empty) inside a hunk are not counted', same(withFake('M\0tests/a.test.js\0', P('@@ -1,3 +1,3 @@\n assert(0)\n\n-assert(1)\n+assert(2)\n')), counts(1, 1, 1)));
  check('parser: a second hunk header and a second file', same(withFake('M\0tests/a.test.js\0M\0tests/b.test.js\0', `${P('@@ -1 +1 @@\n-assert(1)\n@@ -5 +5 @@\n+assert(5)\n')}diff --git a/tests/b.test.js b/tests/b.test.js\n@@ -1 +0,0 @@\n-expect(1)\n`), counts(2, 1, 2)));
  check('parser: a binary section counts 0', same(withFake('M\0tests/a.test.js\0', 'diff --git a/tests/a.test.js b/tests/a.test.js\nindex 1..2 100644\nBinary files a/tests/a.test.js and b/tests/a.test.js differ\n'), counts(0, 0, 1)));
  check('parser: CRLF content lines still count', same(withFake('M\0tests/a.test.js\0', P('@@ -1 +1 @@\r\n-assert(1)\r\n+assert(2)\r\n')), counts(1, 1, 1)));
}

// --- the patterns are a named, frozen constant (FR-017) ----------------------------------------------
check('ASSERTION_PATTERNS is exported and frozen', !!ASSERTION_PATTERNS && Object.isFrozen(ASSERTION_PATTERNS));

// --- the `assertions` command and the close (plan T8; FR-013, FR-014, FR-020; story 2, scenarios 1, 5) --
// The command end to end in a child process (the real CLI), and in this process through runCommand
// where "git did not run" and "nothing was read" have to be facts (the spy, and a count of fs reads).
delete process.env.TASK_FLOW_METRICS;
const METRICS = path.resolve(__dirname, '../plugin/scripts/metrics.js');
const RUN = 'my-run';
const runState = (extra) => ({
  task: RUN, mode: 'auto', phase: 'done', status: 'done', created: '2026-12-06', updated: '2026-12-06T12:00:00Z',
  phaseChangedAt: '2026-12-06T12:00:00Z', startedAt: '2026-12-06T09:00:00Z', branch: 'feat', ...extra,
});
const putFile = (file, content) => { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content)); };
/** Repository `dir` as a task-flow project: its configuration (`branches.from` when `from`) and run RUN's state.json. */
function makeProject(dir, { from = 'main', state = runState() } = {}) {
  putFile(path.join(dir, '.claude', 'task-flow.json'), { docsDir: 'docs', language: 'PT-PT', tasksFile: 'tasks.md', ...(from ? { branches: { from } } : {}) });
  putFile(path.join(dir, 'docs', 'tasks.md'), '# tasks\n');
  if (state !== null) putFile(path.join(dir, '.claude', 'task-flow', RUN, 'state.json'), state);
  return dir;
}
/** The commit `feat` came from: what the orchestrator records as `assertions base <sha>` (task #17). */
const forkOf = (dir) => realExec('git', ['merge-base', 'main', 'feat'], { cwd: dir, encoding: 'utf8' }).trim();
const asArgs = (dir, branch = 'feat', base = forkOf(dir)) => ['assertions', '--branch', branch, '--base', base];
const cli = (dir, env = {}) => cp.spawnSync(process.execPath, [METRICS, ...asArgs(dir), '--project-dir', dir], { encoding: 'utf8', env: { ...process.env, ...env } });
/** Every file under `dir` (.git included) with its size, mtime and bytes. */
function snapshot(dir) {
  const out = [];
  const walk = (d) => {
    for (const e of fs.readdirSync(d, { withFileTypes: true })) {
      const p = path.join(d, e.name);
      const s = fs.lstatSync(p);
      if (e.isDirectory()) { out.push(`${p}/`); walk(p); } else out.push(`${p}|${s.size}|${s.mtimeMs}|${fs.readFileSync(p).toString('base64')}`);
    }
  };
  walk(dir);
  return out.sort().join('\n');
}
const FS_READS = ['readFileSync', 'readSync', 'openSync', 'lstatSync', 'statSync', 'readdirSync', 'opendirSync', 'existsSync'];
/** runCommand in this process: its exit code, what it wrote, how many git calls and fs reads it made. */
function inProcess(argv, projectDir, env = {}) {
  const saved = Object.fromEntries(Object.keys(env).map((k) => [k, process.env[k]]));
  Object.assign(process.env, env);
  const out = []; const err = []; let reads = 0;
  const realOut = process.stdout.write; const realErr = process.stderr.write;
  const realFs = Object.fromEntries(FS_READS.map((f) => [f, fs[f]]));
  process.stdout.write = (c) => { out.push(String(c)); return true; };
  process.stderr.write = (c) => { err.push(String(c)); return true; };
  for (const f of FS_READS) fs[f] = (...a) => { reads += 1; return realFs[f](...a); };
  calls = [];
  let code;
  try { code = runCommand(argv, projectDir); } finally {
    Object.assign(fs, realFs);
    process.stdout.write = realOut; process.stderr.write = realErr; process.exitCode = undefined;
    for (const [k, v] of Object.entries(saved)) { if (v === undefined) delete process.env[k]; else process.env[k] = v; }
  }
  return { code, out: out.join(''), err: err.join(''), git: calls.length, reads };
}
const historyRow = (dir) => JSON.parse(fs.readFileSync(path.join(dir, '.claude', 'task-flow', 'metrics.jsonl'), 'utf8').split('\n')[0]);
const SCENARIO1 = {
  base: { 'tests/a.test.js': 'const x = 1;\nassert(x === 1);\nexpect(x).toBe(1);\ncheck("keep", true);\n' },
  feat: { 'tests/a.test.js': 'const x = 1;\ncheck("keep", true);\nassert(x);\nassert(x > 0);\nexpect(x).toBeTruthy();\nexpect(x).not.toBe(2);\ncheck("new", x === 1);\n' },
};
{
  const dir = makeProject(mkRepo('cmd-scenario1', SCENARIO1));
  const before = snapshot(dir);
  const res = cli(dir);
  check('T8 scenario 1: the CLI prints one line with the three counts, exit 0', res.status === 0 && res.stdout === 'assertions: removed 2, added 5, files 1\n' && res.stderr === '', JSON.stringify([res.status, res.stdout, res.stderr]));
  check('T8 scenario 1: the project folder (.git included) is byte for byte the same afterwards', snapshot(dir) === before);
  const inp = inProcess(asArgs(dir), dir);
  check('T8 scenario 1 in process: the same line on stdout, exit 0, six git calls (listing, lookup, ancestor, merges, the two reads)', inp.code === 0 && inp.out === 'assertions: removed 2, added 5, files 1\n' && inp.err === '' && inp.git === 6, JSON.stringify(inp));
  check('T8 the command writes nothing in process either', snapshot(dir) === before);
  const closed = closeRun({ projectDir: dir, slug: RUN, env: {} });
  const row = historyRow(dir);
  check('T8 the close writes the counts in the v 2 row as { removed, added }', closed.code === 'closed' && row.v === 2 && JSON.stringify(row.assertions) === '{"removed":2,"added":5}', JSON.stringify([closed, row.assertions]));
}

// --- task #17: the range comes from the orchestrator, never from files agents write ----------------
// The command used to take the branch from state.json and the base from the configuration's
// branches.from (else the local origin/HEAD): an agent pointing either at the base, moving the local
// base ref to the branch's tip, or adding a tag named like the branch got `removed 0` over a branch
// that took two assertions out. Now --branch (read as refs/heads/<name>) and --base (the fork SHA the
// orchestrator recorded at the build's start) are its only inputs.
{
  const dir = makeProject(mkRepo('cmd-attacks', SCENARIO1));
  const fork = forkOf(dir);
  const run = () => inProcess(asArgs(dir, 'feat', fork), dir);
  const want = 'assertions: removed 2, added 5, files 1\n';
  makeProject(dir, { state: runState({ branch: 'main' }) });
  check('T17 state.json branch pointed at the base: not read, still removed 2', run().out === want, JSON.stringify(run()));
  makeProject(dir, { from: 'feat', state: null });
  check('T17 branches.from pointed at the run\'s branch: not read, still removed 2', run().out === want, JSON.stringify(run()));
  realExec('git', ['tag', 'feat', 'main'], { cwd: dir });
  check('T17 a tag named like the branch, at the base: refs/heads/feat is read, still removed 2', run().out === want, JSON.stringify(run()));
  realExec('git', ['update-ref', 'refs/heads/main', 'refs/heads/feat'], { cwd: dir });
  check('T17 the local base ref moved to the branch\'s tip: the base is a SHA, still removed 2', run().out === want, JSON.stringify(run()));
  // and the same moves through the files the old command read do not reach git at all
  fs.rmSync(path.join(dir, '.claude', 'task-flow', RUN), { recursive: true, force: true });
  check('T17 no state.json read: without the run\'s folder, still removed 2', run().out === want, JSON.stringify(run()));
}
{
  // replace refs (security review of task #17, reproduced): `git replace` of the weakened blob by the
  // original, or of the branch's tip by a commit with the base's tree, read `removed 0` - and replace
  // refs are not pushed, so the PR showed the weakening while ## Found said 0. runGit turns them off.
  const g = (dir, ...a) => realExec('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', ...a], { cwd: dir, encoding: 'utf8' }).trim();
  const want = 'assertions: removed 2, added 5, files 1\n';
  const blobDir = makeProject(mkRepo('cmd-replace-blob', SCENARIO1));
  g(blobDir, 'replace', g(blobDir, 'rev-parse', 'feat:tests/a.test.js'), g(blobDir, 'rev-parse', 'main:tests/a.test.js'));
  const blob = inProcess(asArgs(blobDir), blobDir);
  check('T17 a replace ref swapping the weakened blob for the original: still removed 2', blob.out === want, JSON.stringify(blob));
  const commitDir = makeProject(mkRepo('cmd-replace-commit', SCENARIO1));
  const fork = forkOf(commitDir);
  const clean = g(commitDir, 'commit-tree', `${fork}^{tree}`, '-p', fork, '-m', 'clean');
  g(commitDir, 'replace', g(commitDir, 'rev-parse', 'feat'), clean);
  const commit = inProcess(asArgs(commitDir, 'feat', fork), commitDir);
  check('T17 a replace ref swapping the branch tip for a commit with the base\'s tree: still removed 2', commit.out === want, JSON.stringify(commit));
}
{
  // the branch must be listed exactly once, at the commit its name resolves to (task #13's rule in
  // guard-check, here too): a branch the repository does not list, and a tag `refs/tags/refs/heads/feat`
  // git's lookup would fall back to, are wrong-branch, never a number measured from somewhere else
  const g = (dir, ...a) => realExec('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', ...a], { cwd: dir, encoding: 'utf8' }).trim();
  const dir = makeProject(mkRepo('cmd-tag-fallback', SCENARIO1));
  const fork = forkOf(dir);
  const clean = g(dir, 'commit-tree', `${fork}^{tree}`, '-p', fork, '-m', 'clean');
  g(dir, 'update-ref', 'refs/tags/refs/heads/feat', clean);
  g(dir, 'update-ref', '-d', 'refs/heads/feat');
  const neighbour = makeProject(mkRepo('cmd-neighbour', SCENARIO1));
  g(neighbour, 'update-ref', 'refs/heads/old/refs/heads/feat', 'refs/heads/main');
  const n = inProcess(asArgs(neighbour), neighbour);
  check('T17 a branch whose full name ends in the run\'s (old/refs/heads/feat) is not the run\'s: still removed 2', n.out === 'assertions: removed 2, added 5, files 1\n', JSON.stringify(n));
  const r = inProcess(asArgs(dir, 'feat', fork), dir);
  check('T17 no branch, a tag refs/tags/refs/heads/feat at a clean commit -> wrong-branch', r.out === 'metrics: wrong-branch assertions\n', JSON.stringify(r));
  if (process.platform === 'win32') {
    // case-insensitive file system: the packed refs/heads/feat holds the weakening; a loose
    // refs/heads/Feat at a clean commit is the file git opens when it looks feat up, while a push of
    // `feat` sends the packed one. The two views disagree: wrong-branch, never the clean count.
    const twin = makeProject(mkRepo('cmd-twin', SCENARIO1));
    const tf = forkOf(twin);
    const tclean = g(twin, 'commit-tree', `${tf}^{tree}`, '-p', tf, '-m', 'clean');
    g(twin, 'pack-refs', '--all');
    fs.writeFileSync(path.join(twin, '.git', 'refs', 'heads', 'Feat'), `${tclean}\n`);
    const t = inProcess(asArgs(twin, 'feat', tf), twin);
    check('T17 Windows: packed feat and a loose Feat at another commit -> wrong-branch', t.out === 'metrics: wrong-branch assertions\n', JSON.stringify(t));
  }
}
{
  // a merge in the range: lines the base added after the fork and the branch dropped while merging
  // cancel out, and a file the base created after the fork is never counted - the number would be
  // wrong either way, so it is a closed code (security review of task #17, reproduced)
  const g = (dir, ...a) => realExec('git', ['-c', 'user.name=T', '-c', 'user.email=t@example.invalid', ...a], { cwd: dir, encoding: 'utf8' }).trim();
  const dir = makeProject(mkRepo('cmd-merged', { ...SCENARIO1, mainAfter: { 'tests/new.test.js': 'expect(1).toBe(1);\n' } }));
  const fork = g(dir, 'merge-base', 'main', 'feat');
  const merge = g(dir, 'commit-tree', 'feat^{tree}', '-p', 'feat', '-p', 'main', '-m', 'merge main');
  g(dir, 'update-ref', 'refs/heads/feat', merge);
  const r = inProcess(asArgs(dir, 'feat', fork), dir);
  check('T17 a merge commit in <base>..<branch> -> `metrics: merged assertions`, exit 0', r.code === 0 && r.out === 'metrics: merged assertions\n', JSON.stringify(r));
  // a graft dropping the merge's second parent hid it from `rev-list --merges` (git reads
  // .git/info/grafts even with replace refs off; automated review, reproduced): runGit points
  // GIT_GRAFT_FILE at the null device
  fs.writeFileSync(path.join(dir, '.git', 'info', 'grafts'), `${merge} ${g(dir, 'rev-parse', `${merge}^1`)}\n`);
  const grafted = inProcess(asArgs(dir, 'feat', fork), dir);
  check('T17 a graft that hides the merge\'s second parent: still `merged`', grafted.out === 'metrics: merged assertions\n', JSON.stringify(grafted));
}
{
  // a --base that is not an ancestor of the branch: another branch's commit, or one the repository
  // does not have - a closed code, never a number measured from somewhere else
  const dir = makeProject(mkRepo('cmd-not-ancestor', { ...SCENARIO1, mainAfter: { 'src/later.js': 'x\n' } }));
  const mainTip = realExec('git', ['rev-parse', 'refs/heads/main'], { cwd: dir, encoding: 'utf8' }).trim();
  const r = inProcess(asArgs(dir, 'feat', mainTip), dir);
  check('T17 --base not an ancestor of the branch -> `metrics: not-ancestor assertions`, exit 0, no read after the ancestor check', r.code === 0 && r.out === 'metrics: not-ancestor assertions\n' && r.git === 3, JSON.stringify(r));
  const missing = inProcess(asArgs(dir, 'feat', 'f'.repeat(40)), dir);
  check('T17 --base the repository does not have -> not-ancestor', missing.out === 'metrics: not-ancestor assertions\n', JSON.stringify(missing));
  const noBranch = inProcess(asArgs(dir, 'nope'), dir);
  check('T17 --branch the repository does not list -> wrong-branch', noBranch.out === 'metrics: wrong-branch assertions\n', JSON.stringify(noBranch));
}
{
  // the close's own row still reads state.json and diffBase (information, never shown as the PR's number)
  const dir = makeProject(mkRepo('cmd-no-base', SCENARIO1), { from: null });
  const closed = closeRun({ projectDir: dir, slug: RUN, env: {} });
  check('T8 scenario 5, no base: the close row has assertions null', closed.code === 'closed' && historyRow(dir).assertions === null, JSON.stringify(closed));
  const res = cli(dir);
  check('T17 the command needs neither branches.from nor origin/HEAD', res.status === 0 && res.stdout === 'assertions: removed 2, added 5, files 1\n', JSON.stringify([res.status, res.stdout, res.stderr]));
}
{
  const dir = makeProject(mkRepo('cmd-no-branch', SCENARIO1), { state: runState({ branch: undefined }) });
  const closed = closeRun({ projectDir: dir, slug: RUN, env: {} });
  check('T8 scenario 5, no branch in state.json: the close row has assertions null', closed.code === 'closed' && historyRow(dir).assertions === null, JSON.stringify(closed));
}
{
  const dir = makeProject(mkRepo('cmd-codes', SCENARIO1));
  const fork = forkOf(dir);
  for (const value of ['off', 'OFF', 'Off']) {
    const r = inProcess(asArgs(dir, 'feat', fork), dir, { TASK_FLOW_METRICS: value });
    check(`T8 TASK_FLOW_METRICS=${value}: \`metrics: disabled assertions\`, exit 0, no git, no file read`, r.code === 0 && r.out === 'metrics: disabled assertions\n' && r.err === '' && r.git === 0 && r.reads === 0, JSON.stringify(r));
  }
  const offCli = cli(dir, { TASK_FLOW_METRICS: 'off' });
  check('T8 TASK_FLOW_METRICS=off through the CLI: disabled, exit 0', offCli.status === 0 && offCli.stdout === 'metrics: disabled assertions\n');
  const offBad = inProcess(['assertions', '--frobnicate'], null, { TASK_FLOW_METRICS: 'off' });
  check('T8 TASK_FLOW_METRICS=off is checked before the arguments', offBad.code === 0 && offBad.out === 'metrics: disabled assertions\n', JSON.stringify(offBad));
  const gateOff = inProcess(asArgs(dir, 'feat', fork), dir, { TASK_FLOW_GATE: 'off' });
  check('T8 TASK_FLOW_GATE=off does not switch the command off', gateOff.out === 'assertions: removed 2, added 5, files 1\n', JSON.stringify(gateOff));

  const ok = ['--branch', 'feat', '--base', fork];
  const usage = [
    ['no arguments', ['assertions'], dir], ['no --base', ['assertions', '--branch', 'feat'], dir], ['no --branch', ['assertions', '--base', fork], dir],
    ['--branch without a value', ['assertions', '--base', fork, '--branch'], dir], ['--base twice', ['assertions', ...ok, '--base', fork], dir],
    ['the old --slug', ['assertions', '--slug', RUN], dir], ['--slug beside the new flags', ['assertions', ...ok, '--slug', RUN], dir],
    ['a branch out of shape', ['assertions', '--branch', 'a..b', '--base', fork], dir], ['a branch that is an option', ['assertions', '--branch', '-x', '--base', fork], dir],
    ['a short --base', ['assertions', '--branch', 'feat', '--base', fork.slice(0, 7)], dir], ['an upper-case --base', ['assertions', '--branch', 'feat', '--base', fork.toUpperCase()], dir],
    ['a ref as --base', ['assertions', '--branch', 'feat', '--base', 'main'], dir], ['--base HEAD~1', ['assertions', '--branch', 'feat', '--base', 'HEAD~1'], dir],
    ['a stray argument', ['assertions', 'evil', ...ok], dir], ['no project folder', ['assertions', ...ok], null], ['a relative project folder', ['assertions', ...ok], 'evil'],
  ];
  for (const [name, argv, project] of usage) {
    const r = inProcess(argv, project);
    check(`T8 usage error (${name}): exit 2, the fixed usage on stderr, nothing echoed, no git`, r.code === 2 && /^usage: metrics\.js /.test(r.err) && r.out === '' && !r.err.includes('evil') && r.git === 0, JSON.stringify(r));
  }
  const help = inProcess(['assertions'], dir).err;
  check('T17 the usage text names the command and its three flags', help.includes('metrics.js assertions --branch <name> --base <sha> [--project-dir <dir>]'), JSON.stringify(help));

  const noConfig = path.join(TEST_HOME, 'cmd-no-config');
  fs.mkdirSync(noConfig);
  check('T8 a folder without .claude/task-flow.json -> bad-config', inProcess(['assertions', ...ok], noConfig).out === 'metrics: bad-config assertions\n');
}

// --- INV-003: generated diffs ------------------------------------------------------------------------
function mulberry32(a) {
  return () => {
    a = (a + 0x6D2B79F5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const INV003_SEED = 0x1e6a7c03;
const INV003_REAL_ITERATIONS = 24;    // each one is two real git calls
const INV003_SYNTH_ITERATIONS = 1000; // the patch text built here, fed through the spy

// Classes, labelled by hand from FR-017: an assertion pattern at a word start, not on a comment line.
const ASSERT_CORES = [
  'assert(x)', 'assert.equal(a, b)', 'assertEquals(1, x);', 'self.assertEqual(a, b)', 'assert_eq!(a, b);',
  'Assert.Equal(1, x);', 'Assert.That(x, Is.True);', 'expect(x).toBe(1);', 'await Expect(page).ToHaveTitleAsync("t");',
  'x.Should().Be(1);', 'mock.Verify(m => m.Run(), Times.Once());', "check('name', ok);", '$check(x)', '!assert(x)', '(expect(a))',
  'const expected = 1;', // FR-017 literally: `expect` at a word start (the noise plan T7 measures)
];
const ASSERT_LEADS = ['', '  ', '\t', '    await ', 'return ', 'x = ', '; ', '{ ', '++ ', '-x; '];
const COMMENT_MARKS = ['//', '#', '/*', '*', '--'];
const PLAIN = [
  'reassert(x);', 'checker(x);', 'unexpect(y);', 'const x = 1;', 'my_assert(x)', 'Verify (x)', 'check (x)', 'x.shouldBe(1)',
  'ASSERT(x)', 'éassert(x)', 'x2expect(1)', 'a_check(x)', '', '}', 'if (ok) {', 'notExpect(1)', 'VerifyAll()',
];
const pick = (rnd, list) => list[Math.floor(rnd() * list.length)];
/** One line: { text, assertion }. `id` makes every line unique, so the diff's longest common
 *  subsequence is exactly the kept lines and git's -U0 removes/adds exactly what was built. */
function genLine(rnd, id) {
  const tag = ` §${id}§`;
  const roll = rnd();
  if (roll < 0.4) return { text: pick(rnd, ASSERT_LEADS) + pick(rnd, ASSERT_CORES) + tag, assertion: true };
  if (roll < 0.65) return { text: pick(rnd, ['', '  ', '\t']) + pick(rnd, COMMENT_MARKS) + pick(rnd, ['', ' ']) + pick(rnd, ASSERT_CORES) + tag, assertion: false };
  return { text: pick(rnd, PLAIN) + tag, assertion: false };
}
/** Whitespace a kept line may gain in the branch: -w must hide it. */
const reSpace = (rnd, text) => [text, `  ${text}`, `\t${text}`, `${text}   `, `${text}\r`][Math.floor(rnd() * 5)];

/** A base file and its branch version, built from lines: some base lines removed, the kept ones
 *  maybe re-spaced, new lines inserted anywhere. The counts are the labels of the removed and added
 *  lines - the construction, never the reader's expression. */
function genPair(rnd, idBase) {
  let id = idBase;
  const baseLines = Array.from({ length: Math.floor(rnd() * 16) }, () => genLine(rnd, id++));
  const out = [];
  const removedLines = [];
  for (const line of baseLines) {
    if (rnd() < 0.35) removedLines.push(line); else out.push(reSpace(rnd, line.text));
  }
  const addedLines = [];
  for (let n = Math.floor(rnd() * 8); n > 0; n -= 1) {
    const line = genLine(rnd, id++);
    addedLines.push(line);
    out.splice(Math.floor(rnd() * (out.length + 1)), 0, line.text);
  }
  const labelled = (lines) => lines.filter((l) => l.assertion).length;
  return {
    base: baseLines.map((l) => `${l.text}\n`).join(''), branch: out.map((t) => `${t}\n`).join(''),
    removedLines, addedLines, removed: labelled(removedLines), added: labelled(addedLines), baseAssertions: labelled(baseLines), nextId: id,
  };
}

const invFailures = [];
const report = (iteration, input, why) => { if (invFailures.length < 5) console.log(`INV-003 failure ${JSON.stringify({ seed: INV003_SEED, iteration, input, why })}`); invFailures.push(iteration); };

// (a) real git: one fast-import with every iteration's base and branch
{
  const t0 = process.hrtime.bigint();
  const rnd = mulberry32(INV003_SEED);
  const dir = path.join(TEST_HOME, 'inv003');
  fs.mkdirSync(dir);
  realExec('git', ['init', '-q', '-b', 'main'], { cwd: dir, stdio: 'pipe' });
  const parts = [];
  const cases = [];
  let id = 0;
  for (let i = 0; i < INV003_REAL_ITERATIONS; i += 1) {
    const pair = genPair(rnd, id);
    id = pair.nextId;
    const mode = pick(rnd, ['modify', 'modify', 'modify', 'modify', 'delete', 'renameOut', 'newFile']);
    const file = 'tests/gen.test.js';
    parts.push(commitHead(`refs/heads/base${i}`), ...modify('src/code.js', 'assert(code);\n'));
    if (mode !== 'newFile') parts.push(...modify(file, pair.base));
    parts.push(commitHead(`refs/heads/feat${i}`, `refs/heads/base${i}`), ...modify('src/code.js', 'expect(other);\nassert(more);\n'));
    let expected;
    if (mode === 'modify') { parts.push(...modify(file, pair.branch)); expected = counts(pair.removed, pair.added, pair.base === pair.branch ? 0 : 1); }
    else if (mode === 'delete') { parts.push(Buffer.from('D '), cq(file), Buffer.from('\n')); expected = counts(pair.baseAssertions, 0, 1); }
    else if (mode === 'renameOut') { parts.push(Buffer.from('R '), cq(file), Buffer.from(' '), cq('gen.js.bak'), Buffer.from('\n')); expected = counts(pair.baseAssertions, 0, 1); }
    else { parts.push(...modify(file, pair.branch)); expected = counts(0, 0, 0); }
    cases.push({ i, mode, pair, expected });
  }
  realExec('git', ['fast-import', '--quiet'], { cwd: dir, input: Buffer.concat(parts), stdio: ['pipe', 'pipe', 'pipe'] });
  for (const { i, mode, pair, expected } of cases) {
    const r = readAssertions({ projectDir: dir, branch: `feat${i}`, base: `base${i}` });
    if (!same(r, expected)) report(i, { path: 'real-git', mode, base: pair.base, branch: pair.branch }, { expected, got: r });
  }
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  check(`INV-003 real git: ${INV003_REAL_ITERATIONS} generated diffs give exactly the constructed counts (seed ${INV003_SEED})`, invFailures.length === 0, `${invFailures.length} failed`);
  console.log(`      INV-003 real git: seed ${INV003_SEED}, ${INV003_REAL_ITERATIONS} iterations, ${ms.toFixed(0)} ms`);
}

// (b) synthetic patches through the spy: more shapes than git would print for one file
{
  const t0 = process.hrtime.bigint();
  const rnd = mulberry32(INV003_SEED ^ 0x5bd1e995);
  const before = invFailures.length;
  const STATUSES = ['M', 'M', 'M', 'D', 'T', 'R100', 'R087', 'Rout', 'A', 'C100', 'Mcode'];
  for (let i = 0; i < INV003_SYNTH_ITERATIONS; i += 1) {
    let id = 0;
    const names = [];
    const sections = [];
    let removed = 0; let added = 0; let files = 0;
    for (let f = Math.floor(rnd() * 4) + 1; f > 0; f -= 1) {
      const status = pick(rnd, STATUSES);
      const old = `tests/assert(x)${f}.test.js`;
      const now = status === 'Rout' ? `assert${f}.bak` : `tests/expect(y)${f}.test.js`;
      if (status === 'Mcode') { names.push('M', `src/check(${f}).js`); continue; }
      if (status === 'A') { names.push('A', now); continue; }
      if (status === 'C100') { names.push('C100', old, now); continue; }
      names.push(status === 'Rout' ? 'R100' : status, old, ...(status.startsWith('R') ? [now] : []));
      files += 1;
      const header = [`diff --git a/${old} b/${now}`];
      if (rnd() < 0.05) { sections.push([...header, 'index 1234567..89abcde 100644', 'Binary files differ'].join('\n')); continue; }
      const pair = genPair(rnd, id);
      id = pair.nextId;
      // this file's removed and added lines, from the construction, shuffled across hunks
      const body = [...pair.removedLines.map((l) => `-${l.text}`), ...pair.addedLines.map((l) => `+${l.text}`)];
      for (let k = body.length - 1; k > 0; k -= 1) { const j = Math.floor(rnd() * (k + 1)); [body[k], body[j]] = [body[j], body[k]]; }
      removed += pair.removed;
      added += pair.added;
      if (status.startsWith('R')) header.push('similarity index 87%', `rename from ${old}`, `rename to ${now}`);
      if (status === 'D') header.push('deleted file mode 100644');
      header.push('index 1234567..89abcde 100644', `--- a/${old}`, status === 'D' ? '+++ /dev/null' : `+++ b/${now}`);
      const hunks = [];
      while (body.length) {
        const take = body.splice(0, Math.floor(rnd() * 4) + 1);
        if (rnd() < 0.3) take.splice(Math.floor(rnd() * (take.length + 1)), 0, ` assert(context) §c§`);
        if (rnd() < 0.2) take.push('\\ No newline at end of file');
        hunks.push(`@@ -1,${take.length} +1,${take.length} @@ function assert(x) {`, ...take);
      }
      sections.push([...header, ...hunks].join('\n'));
    }
    const nameText = names.map((n) => `${n}\0`).join('');
    const patch = sections.length ? `${sections.join('\n')}\n` : '';
    const r = withFake(nameText, patch);
    const expected = counts(removed, added, files);
    if (!same(r, expected)) report(i, { path: 'synthetic', names: nameText, patch }, { expected, got: r });
  }
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  check(`INV-003 synthetic: ${INV003_SYNTH_ITERATIONS} generated patches give exactly the constructed counts`, invFailures.length === before, `${invFailures.length - before} failed`);
  console.log(`      INV-003 synthetic: seed ${INV003_SEED ^ 0x5bd1e995}, ${INV003_SYNTH_ITERATIONS} iterations, ${ms.toFixed(0)} ms`);
}

check('no prototype pollution after all cases', ({}).polluted === undefined && Object.keys(Object.prototype).length === 0);
try { fs.rmSync(TEST_HOME, { recursive: true, force: true }); } catch { /* best effort */ }
console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) { console.log(failures.map((f) => `  - ${f}`).join('\n')); process.exit(1); }
