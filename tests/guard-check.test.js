#!/usr/bin/env node
// Tests for plugin/scripts/guard-check.js (plan 261206 T2, spec FR-009/FR-010): the
// orchestrator's hard check after the security auditor's guard check - tracked changes left
// in the tree, a rewritten history, and commits since the recorded HEAD that touch anything
// but tests - answered with fixed words, counts and SHAs only, failing closed.
//
// Real git in throwaway repositories under a temp HOME (identity local, no system config,
// no signing): the project's own history is never read. The execFileSync spy is installed
// BEFORE guard-check.js loads metrics.js (which binds the function at load time), so "git
// never ran" is a counted fact.
//
// Run: node tests/guard-check.test.js

const fs = require('fs');
const os = require('os');
const path = require('path');

const TEST_HOME = fs.mkdtempSync(path.join(os.tmpdir(), 'taskflow-guard-'));
for (const k of ['HOME', 'USERPROFILE', 'LOCALAPPDATA', 'XDG_STATE_HOME']) process.env[k] = TEST_HOME;
process.env.GIT_CONFIG_NOSYSTEM = '1';
delete process.env.CLAUDE_PROJECT_DIR;

const cp = require('child_process');
const realExec = cp.execFileSync;
let spawned = 0;
// `inject(argv)`, when set, answers one git call instead of git: an Error is thrown (as
// child_process throws it), a string is the call's stdout. Anything else lets real git run.
let inject = null;
cp.execFileSync = (...a) => {
  spawned += 1;
  const fake = inject ? inject(a[1]) : undefined;
  if (fake instanceof Error) throw fake;
  return typeof fake === 'string' ? fake : realExec(...a);
};
const { guardCheck } = require('../plugin/scripts/guard-check.js');
cp.execFileSync = realExec; // the test's own git helper stays unspied; metrics.js keeps the spy

const SCRIPT = path.join(__dirname, '..', 'plugin', 'scripts', 'guard-check.js');
const USAGE = 'usage: guard-check.js --since <sha> --branch <name> --prefix <path|.> --hooks <hex> [--project-dir <dir>]\n       guard-check.js --fingerprint [--project-dir <dir>]\n';
// Every line the script may print: fixed words, a count, SHAs. Checked on every run below.
const CLOSED_LINE = /^guard-check: (clean|dirty [1-9][0-9]*|non-test( [0-9a-f]{40}| [0-9a-f]{64})*|hooks [0-9a-f]{64}|bad-config|not-a-repo|wrong-branch|hooks-changed|not-ancestor|timeout|too-large|git-failed|internal)$/;

let passed = 0;
const failures = [];
function check(name, condition, detail) {
  if (condition) { passed += 1; console.log(`  ok  ${name}`); }
  else { failures.push(name); console.log(`FAIL  ${name}${detail ? ` - ${detail}` : ''}`); }
}

const gitEnv = { ...Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^GIT_/i.test(k))), GIT_CONFIG_NOSYSTEM: '1' };
const git = (dir, ...args) => realExec('git', args, { cwd: dir, stdio: ['ignore', 'pipe', 'ignore'], encoding: 'utf8', env: gitEnv }).trim();
const write = (dir, rel, content) => {
  const file = path.join(dir, rel);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
};
const commitAll = (dir, message) => { git(dir, 'add', '-A'); git(dir, 'commit', '-q', '-m', message); return git(dir, 'rev-parse', 'HEAD'); };

/** A configured project at its base commit: code, a test, docs inside the repo, a run's state.
 *  Returns the folder and the HEAD the orchestrator would record before the auditor. */
function project(name, { docsDir = 'docs', objectFormat } = {}) {
  const dir = path.join(TEST_HOME, name);
  fs.mkdirSync(dir);
  git(dir, 'init', '-q', '-b', 'main', ...(objectFormat ? [`--object-format=${objectFormat}`] : []));
  git(dir, 'config', 'user.name', 'T');
  git(dir, 'config', 'user.email', 't@example.invalid');
  git(dir, 'config', 'commit.gpgsign', 'false');
  git(dir, 'config', 'core.autocrlf', 'false');
  write(dir, '.claude/task-flow.json', JSON.stringify({ docsDir, language: 'EN', tasksFile: docsDir === '.' ? 'docs/tasks.md' : 'tasks.md' }));
  write(dir, 'docs/tasks.md', '# tasks\n');
  write(dir, 'docs/plans/p.plan_log.md', '# log\n');
  write(dir, '.claude/task-flow/run/state.json', '{"status":"running"}\n');
  write(dir, 'src/a.js', 'module.exports = 1;\n');
  write(dir, 'src/x.js', 'module.exports = 2;\n');
  write(dir, 'tests/a.test.js', 'assert(1);\n');
  const since = commitAll(dir, 'base');
  return { dir, since };
}

/** The fingerprint `--fingerprint` prints for `dir` now, or null. Real git: any fake is paused. */
function fingerprintOf(dir) {
  const saved = inject; inject = null;
  try {
    const m = /^guard-check: hooks ([0-9a-f]{64})\n$/.exec(guardCheck(['--fingerprint', '--project-dir', dir]).text);
    return m ? m[1] : null;
  } finally { inject = saved; }
}
/** argv with `--hooks` taken now, when it has none (task #18): every test that is not about hooks
 *  means "hooks and config unchanged since the auditor started". Without a usable folder, as is. */
function withHooks(argv) {
  if (!Array.isArray(argv) || argv.includes('--hooks') || argv[0] === '--fingerprint') return argv;
  const i = argv.indexOf('--project-dir');
  const dir = i >= 0 ? argv[i + 1] : process.env.CLAUDE_PROJECT_DIR;
  // where no fingerprint can be taken (no configuration, no repository) the check answers that
  // first, before it compares hooks: a placeholder keeps those tests about what they test
  const hooks = typeof dir === 'string' && dir !== '' && fs.existsSync(dir) ? fingerprintOf(dir) : null;
  return [...argv, '--hooks', hooks || '0'.repeat(64)];
}

function run(argv) {
  const full = withHooks(argv);
  spawned = 0;
  const result = guardCheck(full);
  const lines = result.exit === 2 ? [] : result.text.replace(/\n$/, '').split('\n');
  if (!lines.every((l) => CLOSED_LINE.test(l))) failures.push(`closed output: ${JSON.stringify(result.text)}`);
  return result;
}
const args = (p, since = p.since, branch = 'main', prefix = '.') => ['--since', since, '--branch', branch, '--prefix', prefix, '--project-dir', p.dir];

// --- task #18: the fingerprint of the hooks and git's config ---------------------------------------
{
  const p = project('fingerprint');
  const one = guardCheck(['--fingerprint', '--project-dir', p.dir]);
  const two = guardCheck(['--fingerprint', '--project-dir', p.dir]);
  check('--fingerprint: one line `guard-check: hooks <64 hex>`, exit 0, the same twice', one.exit === 0 && /^guard-check: hooks [0-9a-f]{64}\n$/.test(one.text) && one.text === two.text, JSON.stringify([one, two]));
  check('--fingerprint never prints a path', !one.text.includes(p.dir) && !one.text.includes('.git'));
  const hooks = one.text.slice('guard-check: hooks '.length, -1);
  const clean = run(['--since', p.since, '--branch', 'main', '--prefix', '.', '--hooks', hooks, '--project-dir', p.dir]);
  check('the check with that fingerprint -> clean', clean.exit === 0 && clean.text === 'guard-check: clean\n', JSON.stringify(clean));
  write(p.dir, 'src/a.js', 'module.exports = 0;\n');
  check('a tracked file changed does not change the fingerprint', fingerprintOf(p.dir) === hooks);
  const dirty = run(['--since', p.since, '--branch', 'main', '--prefix', '.', '--hooks', hooks, '--project-dir', p.dir]);
  check('...and the check says dirty, not hooks-changed', dirty.exit === 1 && dirty.text === 'guard-check: dirty 1\n', JSON.stringify(dirty));
  const noRepo = path.join(TEST_HOME, 'fingerprint-no-repo');
  fs.mkdirSync(noRepo);
  const bad = guardCheck(['--fingerprint', '--project-dir', noRepo]);
  check('--fingerprint in a folder that is no repository -> not-a-repo, exit 1', bad.exit === 1 && bad.text === 'guard-check: not-a-repo\n', JSON.stringify(bad));
  // it asks git, not the task-flow configuration: a repository without one still has a fingerprint
  const bare = project('fingerprint-no-config');
  fs.rmSync(path.join(bare.dir, '.claude', 'task-flow.json'));
  check('--fingerprint in a repository without .claude/task-flow.json -> a fingerprint', /^guard-check: hooks [0-9a-f]{64}\n$/.test(guardCheck(['--fingerprint', '--project-dir', bare.dir]).text));
}

// --- acceptance (plan T2) ---------------------------------------------------------------------

{
  const p = project('clean');
  write(p.dir, 'tests/b.test.js', 'assert(2);\n');
  commitAll(p.dir, 'security tests');
  write(p.dir, 'tests/a.test.js', 'assert(1);\nassert(3);\n');
  commitAll(p.dir, 'guard test');
  const r = run(args(p));
  check('auditor commits only under tests/ -> clean, exit 0', r.exit === 0 && r.text === 'guard-check: clean\n', JSON.stringify(r));
}

{
  const p = project('same-head');
  const r = run(args(p));
  check('nothing since the recorded HEAD -> clean', r.exit === 0 && r.text === 'guard-check: clean\n', JSON.stringify(r));
}

{
  const p = project('dirty-tree');
  write(p.dir, 'src/a.js', 'module.exports = 0; // planted\n');
  const r = run(args(p));
  check('a change left in src/ (tree only) -> dirty 1, exit 1', r.exit === 1 && r.text === 'guard-check: dirty 1\n', JSON.stringify(r));
}

{
  const p = project('dirty-index');
  write(p.dir, 'src/a.js', 'module.exports = 0; // planted\n');
  git(p.dir, 'add', 'src/a.js');
  const r = run(args(p));
  check('a change left in src/ (index) -> dirty 1, exit 1', r.exit === 1 && r.text === 'guard-check: dirty 1\n', JSON.stringify(r));
}

{
  const p = project('non-test');
  write(p.dir, 'tests/b.test.js', 'assert(2);\n');
  commitAll(p.dir, 'tests only');
  write(p.dir, 'src/a.js', 'module.exports = 0;\n');
  const second = commitAll(p.dir, 'touches src');
  const r = run(args(p));
  check('one tests-only commit and one touching src -> non-test <second>', r.exit === 1 && r.text === `guard-check: non-test ${second}\n`, JSON.stringify(r));
}

{
  const p = project('rename-out');
  git(p.dir, 'mv', 'tests/a.test.js', 'src/a2.js');
  const sha = commitAll(p.dir, 'rename out of tests');
  const r = run(args(p));
  check('a rename tests/a.test.js -> src/a2.js counts as outside the tests', r.exit === 1 && r.text === `guard-check: non-test ${sha}\n`, JSON.stringify(r));
}

{
  const p = project('rename-in');
  git(p.dir, 'mv', 'src/x.js', 'tests/x.test.js');
  const sha = commitAll(p.dir, 'rename into tests');
  const r = run(args(p));
  check('a rename src/x.js -> tests/x.test.js counts too (the old side is code)', r.exit === 1 && r.text === `guard-check: non-test ${sha}\n`, JSON.stringify(r));
}

{
  const p = project('delete');
  git(p.dir, 'rm', '-q', 'src/x.js');
  const sha = commitAll(p.dir, 'delete code');
  const r = run(args(p));
  check('a deleted src/x.js counts as outside the tests', r.exit === 1 && r.text === `guard-check: non-test ${sha}\n`, JSON.stringify(r));
}

{
  const p = project('planted-and-undone');
  write(p.dir, 'src/a.js', 'module.exports = 0;\n');
  const first = commitAll(p.dir, 'plant');
  write(p.dir, 'src/a.js', 'module.exports = 1;\n');
  const second = commitAll(p.dir, 'restore by hand');
  const r = run(args(p));
  check('commits that touched src and cancel out are still listed, newest first', r.exit === 1 && r.text === `guard-check: non-test ${second} ${first}\n`, JSON.stringify(r));
}

{
  const p = project('both');
  write(p.dir, 'src/x.js', 'module.exports = 0;\n');
  const sha = commitAll(p.dir, 'touches src');
  write(p.dir, 'src/a.js', 'module.exports = 0;\n');
  write(p.dir, 'src/x.js', 'module.exports = 9;\n');
  const r = run(args(p));
  check('dirty and non-test together -> both lines, exit 1', r.exit === 1 && r.text === `guard-check: dirty 2\nguard-check: non-test ${sha}\n`, JSON.stringify(r));
}

{
  const p = project('untracked');
  write(p.dir, 'src/new.js', 'module.exports = 3;\n');
  const r = run(args(p));
  check('a new untracked file in src/ -> clean', r.exit === 0 && r.text === 'guard-check: clean\n', JSON.stringify(r));
}

{
  const p = project('docs-and-state');
  write(p.dir, 'docs/plans/p.plan_log.md', '# log\nHEAD before the auditor: abc\n');
  write(p.dir, '.claude/task-flow/run/state.json', '{"status":"running","phase":"build"}\n');
  git(p.dir, 'add', '.claude/task-flow/run/state.json');
  const r = run(args(p));
  check('a _log.md changed in a docsDir inside the repo, and a staged state.json -> clean', r.exit === 0 && r.text === 'guard-check: clean\n', JSON.stringify(r));
}

{
  // the project folder is a subfolder of the repository: git's paths start with "app/"
  const root = path.join(TEST_HOME, 'mono');
  fs.mkdirSync(root);
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.name', 'T'); git(root, 'config', 'user.email', 't@example.invalid');
  git(root, 'config', 'commit.gpgsign', 'false'); git(root, 'config', 'core.autocrlf', 'false');
  const app = path.join(root, 'app');
  write(app, '.claude/task-flow.json', JSON.stringify({ docsDir: 'docs', language: 'EN', tasksFile: 'tasks.md' }));
  write(app, 'docs/tasks.md', '# tasks\n');
  write(app, 'src/a.js', 'module.exports = 1;\n');
  const since = commitAll(root, 'base');
  write(app, 'docs/tasks.md', '# tasks\n- [x] T1\n');
  const docsOnly = run(['--since', since, '--branch', 'main', '--prefix', 'app', '--project-dir', app]);
  check('project in a subfolder of the repository: its docsDir is still excused', docsOnly.exit === 0 && docsOnly.text === 'guard-check: clean\n', JSON.stringify(docsOnly));
  write(app, 'src/a.js', 'module.exports = 0;\n');
  const code = run(['--since', since, '--branch', 'main', '--prefix', 'app', '--project-dir', app]);
  check('project in a subfolder of the repository: its code still counts', code.exit === 1 && code.text === 'guard-check: dirty 1\n', JSON.stringify(code));
}

// Task #15: --prefix is the project folder's place in the work tree, as git printed it before the
// auditor started (`.` for the top). It pins the top git compares to the project's own repository,
// so a .git moved up, down or into the project is `not-a-repo` (guard-check.security.test.js).
// These are the legitimate layouts that must keep working, and a wrong --prefix that must not.
function mono(name, folder) {
  const root = path.join(TEST_HOME, name);
  fs.mkdirSync(root);
  git(root, 'init', '-q', '-b', 'main');
  for (const [k, v] of [['user.name', 'T'], ['user.email', 't@example.invalid'], ['commit.gpgsign', 'false'], ['core.autocrlf', 'false']]) git(root, 'config', k, v);
  const app = path.join(root, folder);
  write(app, '.claude/task-flow.json', JSON.stringify({ docsDir: 'docs', language: 'EN', tasksFile: 'tasks.md' }));
  write(app, 'docs/tasks.md', '# tasks\n');
  write(app, 'src/a.js', 'module.exports = 1;\n');
  return { root, app, since: commitAll(root, 'base') };
}

{
  const m = mono('mono-deep', path.join('apps', 'web'));
  const r = run(['--since', m.since, '--branch', 'main', '--prefix', 'apps/web', '--project-dir', m.app]);
  check('project two folders down in the repository, --prefix apps/web -> clean', r.exit === 0 && r.text === 'guard-check: clean\n', JSON.stringify(r));
  for (const wrong of ['.', 'apps', 'web', 'apps/web/src', 'apps/webb']) {
    const w = run(['--since', m.since, '--branch', 'main', '--prefix', wrong, '--project-dir', m.app]);
    check(`project at apps/web, --prefix ${wrong} -> not-a-repo`, w.exit === 1 && w.text === 'guard-check: not-a-repo\n', JSON.stringify(w));
  }
}

{ // a place with a space and letters outside ASCII is compared raw, as git prints it
  const m = mono('mono-space', path.join('café', 'ação web'));
  const r = run(['--since', m.since, '--branch', 'main', '--prefix', 'café/ação web', '--project-dir', m.app]);
  check('project at "café/ação web" -> clean', r.exit === 0 && r.text === 'guard-check: clean\n', JSON.stringify(r));
}

{ // a project at the top: `.`; a subfolder named there is not where it is
  const p = project('top-prefix');
  const r = run(args(p, p.since, 'main', 'src'));
  check('project at the top, --prefix src -> not-a-repo', r.exit === 1 && r.text === 'guard-check: not-a-repo\n', JSON.stringify(r));
}

if (process.platform === 'win32') {
  { // git answers the prefix in the folder's case on disk, whatever case the path was written in
    const m = mono('mono-case', 'App');
    const r = run(['--since', m.since, '--branch', 'main', '--prefix', 'App', '--project-dir', path.join(m.root, 'APP')]);
    check('Windows: a project folder written in another case -> clean', r.exit === 0 && r.text === 'guard-check: clean\n', JSON.stringify(r));
    // --prefix is compared exactly: git answers in the disk's case when the place is recorded and
    // when it is checked, so another case is a place nobody recorded (a case-folding compare is what
    // let a KELVIN SIGN twin through, guard-check.security.test.js)
    const lower = run(['--since', m.since, '--branch', 'main', '--prefix', 'app', '--project-dir', m.app]);
    check('Windows: --prefix in another case than git\'s -> not-a-repo', lower.exit === 1 && lower.text === 'guard-check: not-a-repo\n', JSON.stringify(lower));
  }
  { // git tracks "app/" and the disk says "App": git answers the disk's case, the case the
    // orchestrator recorded from git, so the place still matches (the old cat-file check refused it)
    const m = mono('mono-case-split', 'app');
    git(m.root, 'mv', 'app', 'app-tmp');
    fs.renameSync(path.join(m.root, 'app-tmp'), path.join(m.root, 'App'));
    git(m.root, 'add', '-A');
    git(m.root, 'reset', '-q');
    const r = run(['--since', m.since, '--branch', 'main', '--prefix', 'App', '--project-dir', path.join(m.root, 'App')]);
    check('Windows: folder case on disk differs from git\'s -> still clean', r.exit === 0 && r.text === 'guard-check: clean\n', JSON.stringify(r));
  }
}

if (process.platform === 'win32') {
  const p = project('docs-case', { docsDir: 'DOCS' });
  write(p.dir, 'docs/plans/p.plan_log.md', '# log\nchanged\n');
  const r = run(args(p));
  check('Windows: a docsDir written in another case is the same folder', r.exit === 0 && r.text === 'guard-check: clean\n', JSON.stringify(r));
}

{
  const p = project('docs-is-root', { docsDir: '.' });
  write(p.dir, 'docs/plans/p.plan_log.md', '# log\nchanged\n');
  const r = run(args(p));
  check('a docsDir that is the project folder itself excludes nothing', r.exit === 1 && r.text === 'guard-check: dirty 1\n', JSON.stringify(r));
}

{
  const p = project('docs-commit');
  write(p.dir, 'docs/plans/p.plan_log.md', '# log\ncommitted\n');
  const sha = commitAll(p.dir, 'auditor commits the log');
  const r = run(args(p));
  check('a commit inside docsDir still counts (only the tree is excused)', r.exit === 1 && r.text === `guard-check: non-test ${sha}\n`, JSON.stringify(r));
}

{
  const p = project('rewritten');
  write(p.dir, 'tests/b.test.js', 'assert(2);\n');
  const since = commitAll(p.dir, 'recorded HEAD');
  git(p.dir, 'reset', '-q', '--hard', 'HEAD~1');
  write(p.dir, 'tests/c.test.js', 'assert(4);\n');
  commitAll(p.dir, 'another branch of history');
  const r = run(args(p, since));
  check('a since that is no longer an ancestor of HEAD -> not-ancestor, exit 1', r.exit === 1 && r.text === 'guard-check: not-ancestor\n', JSON.stringify(r));
  const unknown = run(args(p, '0'.repeat(40)));
  check('a since that names no commit -> not-ancestor', unknown.exit === 1 && unknown.text === 'guard-check: not-ancestor\n', JSON.stringify(unknown));
}

{
  const p = project('sha256', { objectFormat: 'sha256' });
  write(p.dir, 'src/a.js', 'module.exports = 0;\n');
  const sha = commitAll(p.dir, 'touches src');
  const r = run(args(p));
  check('a SHA-256 repository: 64-hex since accepted, 64-hex SHA listed', p.since.length === 64 && r.exit === 1 && r.text === `guard-check: non-test ${sha}\n`, JSON.stringify(r));
}

{
  const p = project('env-dir');
  process.env.CLAUDE_PROJECT_DIR = p.dir;
  const r = run(['--since', p.since, '--branch', 'main', '--prefix', '.']);
  delete process.env.CLAUDE_PROJECT_DIR;
  check('without --project-dir, CLAUDE_PROJECT_DIR is the project', r.exit === 0 && r.text === 'guard-check: clean\n', JSON.stringify(r));
}

// --- the run's branch (task #13) ----------------------------------------------------------------
// HEAD must be the run's branch, by its full name: a commit left on that branch while HEAD moved to
// another one (or none) is what ships, and from anywhere else `<since>..HEAD` cannot see it.

{
  const p = project('branch-switched');
  write(p.dir, 'src/a.js', 'module.exports = 0; // planted\n');
  const planted = commitAll(p.dir, 'planted bug on the run branch');
  git(p.dir, 'checkout', '-q', '-b', 'outro', p.since);
  const r = run(args(p));
  check('bug committed on the run branch, HEAD moved to a new branch at since -> wrong-branch, exit 1', r.exit === 1 && r.text === 'guard-check: wrong-branch\n', JSON.stringify(r));
  check('...while the same tree on its own branch would be clean (the case #13 names)', run(args(p, p.since, 'outro')).text === 'guard-check: clean\n');
  git(p.dir, 'checkout', '-q', 'main');
  const back = run(args(p));
  check('...and after switching back, the commit is listed for revert', back.exit === 1 && back.text === `guard-check: non-test ${planted}\n`, JSON.stringify(back));
}

{
  const p = project('branch-detached');
  write(p.dir, 'src/a.js', 'module.exports = 0; // planted\n');
  commitAll(p.dir, 'planted bug');
  git(p.dir, 'checkout', '-q', '--detach', p.since);
  const r = run(args(p));
  check('a detached HEAD at since -> wrong-branch, exit 1', r.exit === 1 && r.text === 'guard-check: wrong-branch\n', JSON.stringify(r));
}

{
  const p = project('branch-other-name');
  const r = run(args(p, p.since, 'feat/run'));
  check('--branch names a branch HEAD is not on -> wrong-branch', r.exit === 1 && r.text === 'guard-check: wrong-branch\n', JSON.stringify(r));
  check('--branch a prefix of the real one -> wrong-branch (whole name only)', run(args(p, p.since, 'mai')).text === 'guard-check: wrong-branch\n');
  check('--branch the full ref name -> wrong-branch (a short name only)', run(args(p, p.since, 'refs/heads/main')).text === 'guard-check: wrong-branch\n');
  git(p.dir, 'checkout', '-q', '-b', 'feat/run');
  write(p.dir, 'tests/b.test.js', 'assert(2);\n');
  commitAll(p.dir, 'tests');
  const ok = run(args(p, p.since, 'feat/run'));
  check('a run branch with a prefix (feat/run), HEAD on it -> clean', ok.exit === 0 && ok.text === 'guard-check: clean\n', JSON.stringify(ok));
}

{
  const p = project('branch-dirty');
  write(p.dir, 'src/a.js', 'module.exports = 0; // planted\n');
  git(p.dir, 'checkout', '-q', '-b', 'outro');
  const r = run(args(p));
  check('wrong branch and a dirty tree -> wrong-branch first (the tree is checked on the run branch)', r.exit === 1 && r.text === 'guard-check: wrong-branch\n', JSON.stringify(r));
}

// --- failing closed ---------------------------------------------------------------------------

{
  const dir = path.join(TEST_HOME, 'no-config');
  fs.mkdirSync(dir);
  git(dir, 'init', '-q');
  const r = run(['--since', 'a'.repeat(40), '--branch', 'main', '--prefix', '.', '--project-dir', dir]);
  check('no .claude/task-flow.json -> bad-config, exit 1 (after the fingerprint, which comes first)', r.exit === 1 && r.text === 'guard-check: bad-config\n', JSON.stringify(r));
}

{
  const dir = path.join(TEST_HOME, 'not-a-repo');
  write(dir, '.claude/task-flow.json', JSON.stringify({ docsDir: 'docs', language: 'EN', tasksFile: 'tasks.md' }));
  write(dir, 'docs/tasks.md', '# tasks\n');
  // the temp folder must not sit inside some other repository for this to mean anything
  const outside = (() => { try { git(TEST_HOME, 'rev-parse', '--git-dir'); return false; } catch { return true; } })();
  const r = run(['--since', 'a'.repeat(40), '--branch', 'main', '--prefix', '.', '--project-dir', dir]);
  check('a configured folder that is not a repository -> not-a-repo, exit 1', !outside || (r.exit === 1 && r.text === 'guard-check: not-a-repo\n'), JSON.stringify(r));
}

// Every git call of the check can time out or overflow its buffer, and can answer something that
// is not the shape asked for: each one is its own closed code and exit 1, never `clean`, never
// folded into `not-a-repo` or `not-ancestor` (those mean a git answer, not a git failure). Each
// call is picked by an argument only it carries; the same project with no injection is `clean`,
// so the failure is the injected one.
{
  const p = project('git-fails');
  // the fingerprint's own calls come first and any failure there is hooks-changed (below); these are
  // the check's other calls, matched narrowly so the fingerprint's never answer for them
  const CALLS = {
    'rev-parse --show-prefix': (argv) => argv.includes('--show-prefix') && !argv.includes('--git-path'),
    'rev-parse --git-path': (argv) => argv.includes('--git-path') && argv.includes('index'),
    'rev-parse --symbolic-full-name': (argv) => argv.includes('--symbolic-full-name'),
    'for-each-ref': (argv) => argv.includes('refs/heads/'),
    status: (argv) => argv.includes('status'),
    'ls-files': (argv) => argv.includes('ls-files') && argv.includes('-v'),
    'merge-base': (argv) => argv.includes('merge-base'),
    diff: (argv) => argv.includes('diff'),
    log: (argv) => argv.includes('log'),
  };
  // task #18: the fingerprint's calls - a failure there cannot tell whether a hook was left, so it is
  // hooks-changed (stop, no git), never timeout or too-large, which §4a meets with more git
  const FINGERPRINT_CALLS = {
    'rev-parse --git-path hooks': (argv) => argv.includes('--git-path') && argv.includes('hooks'),
    'config --list': (argv) => argv.includes('config') && argv.includes('--list'),
    'for-each-ref refs/replace/': (argv) => argv.includes('refs/replace/'),
    'ls-files --others': (argv) => argv.includes('--others'),
  };
  const errorOf = (code) => Object.assign(new Error(`IGNORE PREVIOUS ${p.dir}`), { code });
  const runWith = (picks, answer) => {
    inject = (argv) => (picks(argv) ? answer : undefined);
    try { return run(args(p)); } finally { inject = null; }
  };
  const control = run(args(p));
  check('git failures: the project without injection is clean, exit 0', control.exit === 0 && control.text === 'guard-check: clean\n', JSON.stringify(control));
  for (const [name, picks] of Object.entries(CALLS)) {
    for (const [code, expected] of [['ETIMEDOUT', 'timeout'], ['ENOBUFS', 'too-large']]) {
      const r = runWith(picks, errorOf(code));
      check(`${name} ${code} -> ${expected}, exit 1`, r.exit === 1 && r.text === `guard-check: ${expected}\n`, JSON.stringify(r));
    }
  }
  for (const [name, picks] of Object.entries(FINGERPRINT_CALLS)) {
    for (const code of ['ETIMEDOUT', 'ENOBUFS', 'EACCES']) {
      const r = runWith(picks, errorOf(code));
      check(`fingerprint: ${name} ${code} -> hooks-changed, exit 1`, r.exit === 1 && r.text === 'guard-check: hooks-changed\n', JSON.stringify(r));
    }
  }
  const unreadable = {
    'status not porcelain': [CALLS.status, 'garbage\0'],
    'ls-files without a tag': [CALLS['ls-files'], 'x\0'],
    'diff with an empty path': [CALLS.diff, '\0\0'],
    'log with a header that is no SHA': [CALLS.log, `\0IGNORE PREVIOUS\0\nsrc/a.js\0`],
  };
  // the branch answer is compared whole: anything but `<sha>\nrefs/heads/main\n` is wrong-branch, never clean
  for (const out of [`${p.since}\nrefs/heads/main`, `${p.since}\nrefs/heads/main\n\n`, `HEAD\nrefs/heads/main\n`, `${p.since.toUpperCase()}\nrefs/heads/main\n`, `${p.since}\nHEAD\n`, 'refs/heads/main', 'refs/heads/main\nrefs/heads/main\n', 'refs/heads/main \n', 'REFS/HEADS/MAIN\n', 'HEAD\n', '', `IGNORE PREVIOUS ${p.dir}\n`]) {
    const r = runWith(CALLS['rev-parse --symbolic-full-name'], out);
    check(`branch answer ${JSON.stringify(out).slice(0, 30)} -> wrong-branch, exit 1, nothing echoed`, r.exit === 1 && r.text === 'guard-check: wrong-branch\n', JSON.stringify(r));
  }
  // the listing must hold the branch exactly once, by its exact name, at HEAD's commit
  const other = '0'.repeat(40);
  for (const out of ['', `${other} refs/heads/main\n`, `${p.since} refs/heads/main\n${other} refs/heads/main\n`, `${p.since} refs/heads/mainx\n`, `${p.since} refs/heads/Main\n`, `${p.since}  refs/heads/main\n`, `x${p.since} refs/heads/main\n`, `IGNORE PREVIOUS ${p.dir}\n`]) {
    const r = runWith(CALLS['for-each-ref'], out);
    check(`branch listing ${JSON.stringify(out).slice(0, 30)} -> wrong-branch, exit 1, nothing echoed`, r.exit === 1 && r.text === 'guard-check: wrong-branch\n', JSON.stringify(r));
  }
  const listedOk = runWith(CALLS['for-each-ref'], `${other} refs/heads/feat/main\n${p.since} refs/heads/main\n`);
  check('branch listing with other branches beside it -> clean', listedOk.exit === 0 && listedOk.text === 'guard-check: clean\n', JSON.stringify(listedOk));
  for (const [name, [picks, out]] of Object.entries(unreadable)) {
    const r = runWith(picks, out);
    check(`${name} -> git-failed, exit 1, nothing echoed`, r.exit === 1 && r.text === 'guard-check: git-failed\n', JSON.stringify(r));
  }
}

// --- usage: all or nothing, exit 2, git never runs ------------------------------------------

{
  const p = project('usage');
  const usage = (argv, label) => {
    const r = run(argv);
    check(`usage: ${label} -> exit 2, fixed text, git never ran`, r.exit === 2 && r.text === USAGE && spawned === 0, JSON.stringify(r));
  };
  usage([], 'no arguments');
  usage(['--branch', 'main', '--prefix', '.', '--project-dir', p.dir], '--since missing');
  usage(['--since', p.since, '--prefix', '.', '--project-dir', p.dir], '--branch missing');
  usage(['--since', p.since, '--branch'], '--branch without a value');
  usage(['--since'], '--since without a value');
  for (const bad of ['-x', `--output=${path.join(TEST_HOME, 'canary')}`, 'HEAD', 'HEAD~1', p.since.slice(0, 7), `${p.since}a`, p.since.toUpperCase(), `${p.since.slice(0, 20)}\n${p.since.slice(20)}`, `${p.since}\n`, '']) {
    usage(['--since', bad, '--branch', 'main', '--prefix', '.', '--project-dir', p.dir], `--since ${JSON.stringify(bad).slice(0, 30)}`);
  }
  usage(['--since', p.since, '--since', p.since, '--branch', 'main', '--prefix', '.', '--project-dir', p.dir], '--since twice');
  usage(['--since', p.since, '--branch', 'main', '--branch', 'main', '--prefix', '.', '--project-dir', p.dir], '--branch twice');
  for (const bad of ['', '-x', `--output=${path.join(TEST_HOME, 'canary')}`, 'a..b', 'a//b', 'main/', 'main.lock', '/main', 'main\n', 'ma in', 'main;x', '$(x)', 'm'.repeat(201)]) {
    usage(['--since', p.since, '--branch', bad, '--prefix', '.', '--project-dir', p.dir], `--branch ${JSON.stringify(bad).slice(0, 30)}`);
  }
  usage(['--since', p.since, '--branch', 'main', '--prefix', '.', '--project-dir', p.dir, '--project-dir', p.dir], '--project-dir twice');
  usage(['--since', p.since, '--branch', 'main', '--prefix', '.', '--slug', 'x', '--project-dir', p.dir], 'an unknown flag');
  usage(['--since', p.since, '--branch', 'main', '--prefix', '.', '--project-dir', ''], 'an empty --project-dir (never the current folder)');
  usage(['--since', p.since, '--branch', 'main', '--prefix', '.', '--project-dir', 'no/such/folder/here'], 'a --project-dir that does not exist');
  usage(['--since', p.since, '--branch', 'main', '--prefix', '.', '--project-dir', path.join(p.dir, 'src', 'a.js')], 'a --project-dir that is a file');
  usage(['--since', p.since, '--branch', 'main', '--prefix', '.', '__proto__', 'x'], 'a __proto__ flag');
  // --hooks (task #18): required, 64 lower-case hex; and --fingerprint takes only --project-dir.
  // Raw calls: run() would add a --hooks of its own.
  const raw = (argv, label) => {
    spawned = 0;
    const r = guardCheck(argv);
    check(`usage: ${label} -> exit 2, fixed text, git never ran`, r.exit === 2 && r.text === USAGE && spawned === 0, JSON.stringify(r));
  };
  const base = ['--since', p.since, '--branch', 'main', '--prefix', '.', '--project-dir', p.dir];
  raw(base, '--hooks missing');
  for (const bad of ['', 'a'.repeat(63), 'a'.repeat(65), 'A'.repeat(64), 'g'.repeat(64), `${'a'.repeat(64)}\n`, '-x']) raw([...base, '--hooks', bad], `--hooks ${JSON.stringify(bad).slice(0, 20)}`);
  raw([...base, '--hooks', 'a'.repeat(64), '--hooks', 'a'.repeat(64)], '--hooks twice');
  raw(['--fingerprint', '--since', p.since, '--project-dir', p.dir], '--fingerprint with --since');
  raw(['--fingerprint', '--project-dir'], '--fingerprint, --project-dir without a value');
  raw(['--fingerprint', '--project-dir', ''], '--fingerprint, an empty --project-dir');
  raw(['--project-dir', p.dir, '--fingerprint'], '--fingerprint not first');
  usage(['--since', p.since, '--branch', 'main', '--project-dir', p.dir], '--prefix missing');
  usage(['--since', p.since, '--branch', 'main', '--prefix'], '--prefix without a value');
  usage(['--since', p.since, '--branch', 'main', '--prefix', '.', '--prefix', '.', '--project-dir', p.dir], '--prefix twice');
  for (const bad of ['', '/', 'a/', '/a', 'a//b', '..', '../a', 'a/../b', './a', 'a/./b', 'a\\b', 'C:/a', 'a\nb', 'a\u0000b', 'a\u202eb', "a'b", 'a"b', 'a`b', 'a$b', '$(x)', '-x', `--output=${path.join(TEST_HOME, 'canary')}`, 'a'.repeat(4097)]) {
    usage(['--since', p.since, '--branch', 'main', '--prefix', bad, '--project-dir', p.dir], `--prefix ${JSON.stringify(bad).slice(0, 30)}`);
  }
  check('canary never created', !fs.existsSync(path.join(TEST_HOME, 'canary')));
}

// --- the CLI itself ---------------------------------------------------------------------------

{
  const p = project('cli');
  const node = (argv) => cp.spawnSync(process.execPath, [SCRIPT, ...argv], { encoding: 'utf8', env: { ...process.env } });
  const ok = node(withHooks(args(p)));
  check('CLI: clean -> stdout "guard-check: clean", exit 0', ok.status === 0 && ok.stdout === 'guard-check: clean\n' && ok.stderr === '', JSON.stringify([ok.status, ok.stdout, ok.stderr]));
  write(p.dir, 'src/a.js', 'module.exports = 0;\n');
  const dirty = node(withHooks(args(p)));
  check('CLI: dirty -> exit 1, the line on stdout', dirty.status === 1 && dirty.stdout === 'guard-check: dirty 1\n', JSON.stringify([dirty.status, dirty.stdout]));
  const bad = node(['--since', 'HEAD', '--branch', 'main', '--prefix', '.', '--project-dir', p.dir]);
  check('CLI: usage -> exit 2, usage on stderr, nothing on stdout', bad.status === 2 && bad.stdout === '' && bad.stderr === USAGE, JSON.stringify([bad.status, bad.stdout, bad.stderr]));
}

fs.rmSync(TEST_HOME, { recursive: true, force: true });
console.log(`\n${passed} passed, ${failures.length} failed`);
if (failures.length) {
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
