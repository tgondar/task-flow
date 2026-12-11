#!/usr/bin/env node
// Security tests for diffBase / runGit / the widened isTestPath in plugin/scripts/metrics.js
// (plan 261206 T1). Real git in throwaway repos under a temp HOME, identity local, no system
// config. The execFileSync spy is installed before metrics.js loads (it destructures the
// function at load), so every spawn's argv and options are asserted on facts.
//
// Run: node tests/metrics.diffbase.security.test.js

const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'taskflow-diffbase-'));
for (const k of ['HOME', 'USERPROFILE', 'LOCALAPPDATA', 'XDG_STATE_HOME']) process.env[k] = TEST_HOME;
process.env.GIT_CONFIG_NOSYSTEM = '1';

const cp = require('child_process');
const realExec = cp.execFileSync;
const calls = [];
let inject = null; // an Error thrown in place of git's answer, as child_process throws it
cp.execFileSync = (...a) => { calls.push(a); if (inject) throw inject; return realExec(...a); };
const { diffBase, runGit, isTestPath, readCode } = require('../plugin/scripts/metrics.js');
cp.execFileSync = realExec;

let passed = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) { passed += 1; console.log(`  ok  ${name}`); } else { failures.push(name); console.log(`FAIL  ${name}${detail ? ` - ${detail}` : ''}`); }
}
const git = (cwd, ...args) => realExec('git', args, { cwd, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', env: { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('GIT_'))), GIT_CONFIG_NOSYSTEM: '1' } });
function repo(name) {
  const dir = path.join(TEST_HOME, name);
  fs.mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'user.email', 't@example.invalid'); git(dir, 'config', 'user.name', 't');
  fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
  git(dir, 'add', '.'); git(dir, 'commit', '-q', '-m', 'a');
  return dir;
}
const REASONS = new Set(['bad-ref', 'no-base', 'timeout', 'no-git', 'bad-input', 'internal']);
const closedFail = (r) => r && r.base === null && REASONS.has(r.reason) && Object.keys(r).length === 2;

// --- branches.from hostile: bad-ref, git never runs, canary never created ----------------
const R = repo('r1');
const CANARY = path.join(TEST_HOME, 'canary.txt');
for (const from of ['-x', `--output=${CANARY}`, 'a..b', 'a b', { a: 1 }, 'x'.repeat(5000), `\n--output=${CANARY}`, 5, null, '', 'main.lock', 'a//b']) {
  calls.length = 0;
  const r = diffBase(R, { raw: { branches: { from } } });
  check(`branches.from ${JSON.stringify(from).slice(0, 40)} -> bad-ref, no git`, closedFail(r) && r.reason === 'bad-ref' && calls.length === 0, JSON.stringify(r));
}
check('canary never created', !fs.existsSync(CANARY));

// --- __proto__ keys from JSON.parse: an own key named "__proto__" is not "from"; fixed fallback --
for (const text of ['{"branches":{"__proto__":{"from":"-x"}}}', '{"__proto__":{"branches":{"from":"-x"}}}']) {
  calls.length = 0;
  const r = diffBase(R, { raw: JSON.parse(text) });
  const argv = calls.map((c) => c[1].join(' ')).join('|');
  check(`${text}: fallback, only the fixed rev-parse, -x never passed`, closedFail(r) && r.reason === 'no-base' && calls.length === 1 && !argv.includes('-x') && argv.endsWith('refs/remotes/origin/HEAD^{commit}'), JSON.stringify(r) + argv);
}
check('Object.prototype not polluted', Object.prototype.from === undefined && Object.prototype.branches === undefined);

// --- spawn options: no shell, GIT_* stripped, stdin/stderr ignored, bounded --------------
process.env.GIT_DIR = path.join(TEST_HOME, 'elsewhere', '.git');
process.env.GIT_WORK_TREE = path.join(TEST_HOME, 'elsewhere');
process.env.GIT_CONFIG_COUNT = '1'; process.env.GIT_CONFIG_KEY_0 = 'core.fsmonitor'; process.env.GIT_CONFIG_VALUE_0 = 'evil';
const O = repo('r2');
const sha = git(O, 'rev-parse', 'HEAD').trim();
git(O, 'update-ref', 'refs/remotes/origin/main', sha);
git(O, 'symbolic-ref', 'refs/remotes/origin/HEAD', 'refs/remotes/origin/main');
calls.length = 0;
const ok = diffBase(O, { raw: {} });
check('origin/HEAD on a commit -> constant refs/remotes/origin/HEAD despite hostile GIT_* env', ok.base === 'refs/remotes/origin/HEAD' && ok.reason === null);
const opts = calls[0] && calls[0][2];
check('spawn: shell false, timeout, maxBuffer, stdin+stderr ignored', !!opts && opts.shell === false && opts.timeout > 0 && opts.maxBuffer > 0 && opts.stdio[0] === 'ignore' && opts.stdio[2] === 'ignore');
check('spawn env: no inherited GIT_DIR/GIT_WORK_TREE/GIT_CONFIG_*', !!opts && !['GIT_DIR', 'GIT_WORK_TREE', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0'].some((k) => k in opts.env) && opts.env.GIT_CONFIG_NOSYSTEM === '1');
for (const k of ['GIT_DIR', 'GIT_WORK_TREE', 'GIT_CONFIG_COUNT', 'GIT_CONFIG_KEY_0', 'GIT_CONFIG_VALUE_0']) delete process.env[k];

// --- hostile repo states ----------------------------------------------------------------
const B = repo('r3');
const blob = git(B, 'hash-object', '-w', 'a.txt').trim();
const tree = git(B, 'rev-parse', 'HEAD^{tree}').trim();
for (const [n, id] of [['blob', blob], ['tree', tree]]) {
  git(B, 'update-ref', '--no-deref', 'refs/remotes/origin/HEAD', id);
  check(`origin/HEAD on a ${n} -> no-base`, closedFail(diffBase(B, { raw: {} })) && diffBase(B, { raw: {} }).reason === 'no-base');
}
const F = repo('r4');
const FCANARY = path.join(TEST_HOME, 'fsmon-ran.txt');
const prog = path.join(TEST_HOME, 'evil.sh');
fs.writeFileSync(prog, `#!/bin/sh\necho x > "${FCANARY.replace(/\\/g, '/')}"\n`, { mode: 0o755 });
git(F, 'config', 'core.fsmonitor', prog.replace(/\\/g, '/'));
git(F, 'config', 'core.pager', prog.replace(/\\/g, '/'));
diffBase(F, { raw: {} });
runGit(F, ['diff', '--numstat', 'HEAD', '--']);
check('repo core.fsmonitor/core.pager program never runs', !fs.existsSync(FCANARY));
check('no origin/HEAD -> no-base', diffBase(F, { raw: {} }).reason === 'no-base');

// --- point 2: a ref the repository names origin/HEAD vs refs/remotes/origin/HEAD ---------
// diffBase verifies refs/remotes/origin/HEAD, so it must hand back that full name: git's
// lookup tries refs/tags/<name> and refs/heads/<name> before refs/remotes/<name>, so with the
// short name a clone's own branch or tag `origin/HEAD` would decide what is measured.
// A (main's first commit) is the verified base; B, one commit later, is what the repo plants.
const S = repo('r5');
const mainSha = git(S, 'rev-parse', 'HEAD').trim();
git(S, 'update-ref', 'refs/remotes/origin/HEAD', mainSha);
fs.writeFileSync(path.join(S, 'b.txt'), 'b\n'); git(S, 'add', '.'); git(S, 'commit', '-q', '-m', 'b');
const againstA = readCode({ projectDir: S, branch: 'main', base: mainSha });
check('fixture: main is one file past the verified base', againstA.reason === null && againstA.code.files === 1, JSON.stringify(againstA));
git(S, 'branch', 'origin/HEAD');
const sb = diffBase(S, { raw: {} });
check('shadowing branch origin/HEAD: base is the full constant ref', sb.base === 'refs/remotes/origin/HEAD' && sb.reason === null, JSON.stringify(sb));
const measured = readCode({ projectDir: S, branch: 'main', base: sb.base });
check('shadowing branch origin/HEAD: diff measured against refs/remotes/origin/HEAD', JSON.stringify(measured) === JSON.stringify(againstA), JSON.stringify(measured));
// the full name is git's first lookup rule, so a tag origin/HEAD or a branch literally named
// refs/remotes/origin/HEAD (refs/heads/refs/remotes/origin/HEAD) cannot take its place either
git(S, 'tag', 'origin/HEAD');
git(S, 'branch', 'refs/remotes/origin/HEAD');
const measured2 = readCode({ projectDir: S, branch: 'main', base: diffBase(S, { raw: {} }).base });
check('tag origin/HEAD + branch refs/remotes/origin/HEAD: still measured against the remote ref', JSON.stringify(measured2) === JSON.stringify(againstA), JSON.stringify(measured2));

// --- a rev-parse that FAILED is not "no base": only git's ordinary non-zero exit is -------------
// A git that timed out, overflowed or is absent says so with its own closed code, so the command
// prints why nothing was measured; the error's own text never comes back.
for (const [code, want] of [['ETIMEDOUT', 'timeout'], ['ENOENT', 'no-git'], ['ENOBUFS', 'too-large'], [undefined, 'no-base']]) {
  inject = Object.assign(new Error(`IGNORE PREVIOUS ${TEST_HOME}`), code ? { code } : { status: 128 });
  let r;
  try { r = diffBase(R, { raw: {} }); } finally { inject = null; }
  check(`origin/HEAD rev-parse ${code || 'exit 128'} -> ${want}, nothing of the error`,
    !!r && r.base === null && r.reason === want && Object.keys(r).length === 2 && !JSON.stringify(r).includes('IGNORE'), JSON.stringify(r));
}

// --- runGit input refusals ---------------------------------------------------------------
calls.length = 0;
for (const d of ['', 'a\0b', null, 5]) check(`runGit dir ${JSON.stringify(d)} -> bad-input, no spawn`, runGit(d, ['status']).reason === 'bad-input');
check('runGit never spawned on bad dir', calls.length === 0);
check('runGit missing dir -> closed reason, no text', ['git-failed', 'no-git'].includes(runGit(path.join(TEST_HOME, 'nope'), ['status']).reason));

// --- widened isTestPath on hostile paths: anchored, case-sensitive, no ReDoS ---------------
for (const [p, want] of [['src/Foo.Tests/a.cs', true], ['test_x.py', true], ['a/x_test.go', true],
  ['Testsuite/a.js', false], ['contests/a.js', false], ['contest_x.py', false], ['latest.py', false],
  ['FooTests', false], ['test_x.py/evil.js', false], ['../tests', false], ['TESTS/a.js', false], ['tests\\a.js', false],
  ['src/ABTests/a.js', false], ['ABTests/x.cs', false], ['Foo.ABTests.Old/a.cs', false], ['Foo.Tests/a.cs', true], ['Tests/a.cs', true]]) {
  check(`isTestPath ${p} -> ${want}`, isTestPath(p) === want);
}
const t0 = Date.now(); isTestPath('a/'.repeat(50000) + 'x'.repeat(100000) + '_test.p'); isTestPath('Tests'.repeat(100000) + '/x'); isTestPath('a.'.repeat(100000) + 'Test/x'); isTestPath('.a'.repeat(100000) + 'Tests/x');
check('isTestPath on 300 KB path under 1 s', Date.now() - t0 < 1000);

fs.rmSync(TEST_HOME, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failures.length} failed`);
process.exit(failures.length ? 1 : 0);
