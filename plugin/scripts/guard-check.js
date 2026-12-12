#!/usr/bin/env node
// The orchestrator's hard check after a security auditor's guard check (spec 261206 FR-009,
// FR-010; SKILL.md §4a):
//
//   node plugin/scripts/guard-check.js --since <sha> --branch <name> --prefix <path|.> --hooks <hex> [--project-dir <dir>]
//   node plugin/scripts/guard-check.js --fingerprint [--project-dir <dir>]
//
// Why it exists. The guard check removes a guard from the code on purpose - a planted bug -
// to see whether a test fails. If the auditor puts it back by hand, or forgets one, or
// commits it, the bug ships with a green suite. So before the orchestrator ticks the task or
// moves the buildCursor it asks two questions the auditor's own report cannot answer for
// it: (1) is any tracked file changed, in the tree or the index? (2) since the HEAD it wrote
// in the plan's _log.md before the auditor started - its one fixed `guard-check T<n>:` line,
// never the auditor's `HEAD after` (task #14) - did any commit touch anything but test
// files? And, when the answer is yes, which commits to revert.
//
// Why in code and not prose. "Is this a test file" already has one answer, metrics.js
// `isTestPath` (FR-016): an orchestrator reading `git diff --name-only` against patterns in
// its head would be a second, informal answer, exactly where the spec puts priority 1 (a
// planted bug never in a commit). Why not in metrics.js: that module is information that
// fails open and that TASK_FLOW_METRICS=off switches off; this one must fail CLOSED - any
// error is exit 1, because here "I don't know" has to mean "do not go on". It reads neither
// TASK_FLOW_METRICS nor TASK_FLOW_GATE: it is no measurement and no hook. It writes nothing
// in the repository and repairs nothing: putting the tree back and reverting is the
// orchestrator's (FR-010). The one file it writes is a scratch copy of the index in the OS
// temp folder, removed before it answers.
//
// What it asks git, all through metrics.js `runGit` (no shell; fsmonitor, external diff and
// pager off; every inherited GIT_* dropped; stderr ignored; timeout and maxBuffer):
//   1. `rev-parse --show-toplevel --show-prefix`: is this a work tree, is it the one git
//      discovers from the project folder (`ownWorkTree`), and is the project folder where it was
//      when the orchestrator recorded `--prefix` before the auditor (task #15: a .git moved up,
//      down or into the project, with a clean copy laid out there, is `not-a-repo`);
//   0. FIRST, before the configuration is even read: `fingerprint` (task #18) - git's configuration
//      as the user's git reads it, its hooks, attributes, grafts and replace refs, and the
//      untracked files - must be what `--fingerprint` printed before the auditor. A change, or not
//      being able to take it, is `hooks-changed` and the whole answer: it would run on the next
//      git command, and every other code is met in §4a with more git;
//   1b. `rev-parse HEAD --symbolic-full-name HEAD`, then `for-each-ref refs/heads/`: is HEAD
//      the run's branch, `refs/heads/<name>`, at the commit that branch is listed at (task #13)? A bug committed on the run's branch ships with its PR; an auditor that then
//      moves HEAD to a fresh branch at <since>, or detaches it, leaves a tree where every question
//      below answers clean, because `<since>..HEAD` no longer reaches that commit. The name comes
//      from the orchestrator's own context, as the SHA does - never from state.json, which agents
//      write - and is only compared with git's answer, never passed to git. Anything but that exact
//      answer is `wrong-branch`, before the tree is looked at: the tree that matters is the one on
//      the run's branch. Why the listing too (found by the security review of 2.5.1, reproduced):
//      on a case-insensitive file system a loose `refs/heads/Feat/run` at <since> is the file git
//      opens when it looks up a packed `refs/heads/feat/run` that holds the bug, so HEAD reads
//      <since> and the tree reads clean - while `git push`, which lists refs instead of looking
//      them up, ships the packed one. So the branch's one listed entry, by its exact name, must
//      point where HEAD resolves; the two views of the ref disagreeing is `wrong-branch` too;
//   2. `status --porcelain=v1 -z --untracked-files=no`, against a scratch copy of the index
//      that makes git compare every tracked file's content (`scratchStatus`), never trusting
//      the stat cache; then `ls-files -v` over the whole index for hidden entries: tracked
//      changes. Untracked files do not count (FR-009 says tracked). Changes below the docsDir
//      or the stateDir do not count either when they sit inside the project folder: the
//      orchestrator writes the recorded HEAD into the _log.md and the run's state.json
//      there, and putting those back would erase the very line the check is measured from.
//      Commits there still count;
//   3. `merge-base --is-ancestor <since> HEAD`: a rewritten history is `not-ancestor`;
//   4. `diff <since> HEAD`: every path, both sides of a rename, must pass isTestPath;
//   5. `log <since>..HEAD` without merges: the commits whose own change touches a non-test
//      path, newest first - the order the orchestrator reverts them in.
// Renames are off everywhere (`--no-renames`): a rename is its deleted old path plus its new
// one, so both sides are classified and the repository's diff.renames cannot hide one.
// Options the repository's config could flip are pinned on the command line
// (`--no-relative`, `--ignore-submodules=none`, `--no-show-signature`, `--no-color`, and the
// stat options `core.checkStat`, `core.trustctime`, `core.ignoreStat`).
//
// What it prints, on stdout, one line each: `guard-check: clean` (exit 0); `guard-check:
// dirty <n>` and/or `guard-check: non-test <sha> ...` (exit 1); or one closed code (exit 1):
// hooks-changed, bad-config, not-a-repo, wrong-branch, not-ancestor, timeout, too-large, git-failed,
// internal. `--fingerprint` prints `guard-check: hooks <hex>` (exit 0) or one of not-a-repo,
// too-large, timeout, git-failed, internal (exit 1). A wrong
// command line is the fixed usage text on stderr and exit 2. Never a path, never git's text:
// file names are chosen by whoever wrote the commits, and the output reaches the model. The
// only things that leave are counts and SHAs re-checked against the closed shape.

const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { loadConfig } = require('./config.js');
const { runGit, isTestPath, isSafeRef } = require('./metrics.js');

const USAGE = 'usage: guard-check.js --since <sha> --branch <name> --prefix <path|.> --hooks <hex> [--project-dir <dir>]\n       guard-check.js --fingerprint [--project-dir <dir>]\n';
/** A full object name, SHA-1 or SHA-256, lower case: the only shape --since takes, checked
 *  before any git runs, so `-x`, `HEAD~1` or a short name never reach git; and the only
 *  shape a SHA read back from git may have to be printed. */
const SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const FLAGS = new Set(['--since', '--branch', '--prefix', '--hooks', '--project-dir']);
/** --hooks: what `--fingerprint` printed before the auditor started, a SHA-256 in lower-case hex. */
const HOOKS = /^[0-9a-f]{64}$/;
/** The fingerprint's bounds: a hooks folder past this many entries, or a hook or attributes file
 *  past this size, is too-large - read whole, it could outrun every timeout, so the check fails closed. */
const MAX_HOOK_ENTRIES = 256;
const MAX_HOOK_BYTES = 1024 * 1024;
/** The most untracked, not-ignored files the fingerprint reads (a build that leaves more unignored
 *  output than this is too-large, closed). */
const MAX_UNTRACKED = 2000;
/** One folder name of --prefix: not empty, not `.` or `..`, no separator, drive colon, control,
 *  format (bidi) or line-separator character, and no quote, backtick or `$`. This cannot protect
 *  the shell that started the script - that shell has read the line before this runs - so §4a has
 *  the orchestrator refuse such a place before it builds the command; refusing it here too keeps
 *  the two rules one shape. The value is only ever compared with git's answer, never passed to
 *  git or printed; the shape keeps a malformed one from being a quiet mismatch. */
const PLACE_SEGMENT = /^(?!\.{1,2}$)[^/\\:'"`$\p{Cc}\p{Cf}\u2028\u2029]+$/u;
/** --prefix: `.` for the top of the work tree, else the folders from the top to the project,
 *  joined by `/`, as `git rev-parse --show-prefix` prints them without the final `/`. */
const isPlace = (p) => typeof p === 'string' && p.length <= 4096 && !p.startsWith('-')
  && (p === '.' || p.split('/').every((seg) => PLACE_SEGMENT.test(seg)));
/** The largest .git/index scratchStatus copies (see there). */
const MAX_INDEX_BYTES = 64 * 1024 * 1024;

const fold = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
/** A closed code for a failed git call; `no-git` and `bad-input` cannot be told apart from a
 *  git that failed as far as the orchestrator's next step goes. */
const gitCode = (reason) => (reason === 'timeout' || reason === 'too-large' ? reason : 'git-failed');

/** `--flag value` pairs, every flag known, at most once, with a string value; `--since` and
 *  `--branch` required and in shape (`--branch`: metrics.js isSafeRef, the shape the run's
 *  `branch` already has there). All or nothing: null. */
function parseArgs(argv) {
  const given = new Map();
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (!FLAGS.has(flag) || given.has(flag) || typeof value !== 'string') return null;
    given.set(flag, value);
  }
  return given.has('--since') && SHA.test(given.get('--since')) && isSafeRef(given.get('--branch')) && isPlace(given.get('--prefix'))
    && HOOKS.test(given.get('--hooks') || '') ? given : null;
}

/** As metrics.js's CLI: --project-dir, else CLAUDE_PROJECT_DIR, else the cwd; an explicit
 *  empty value is not the current folder (path.resolve('') would be), and it must be a folder. */
function projectDirOf(given) {
  try {
    const explicit = given.has('--project-dir') ? given.get('--project-dir') : null;
    if (explicit === '') return null;
    const candidate = path.resolve(explicit !== null ? explicit : (process.env.CLAUDE_PROJECT_DIR || process.cwd()));
    return fs.statSync(candidate).isDirectory() ? candidate : null;
  } catch {
    return null;
  }
}

/** The repo-relative prefixes ("<dir>/", folded on Windows) whose tracked changes do not make
 *  the tree dirty: the docsDir and the stateDir, only when strictly inside the project folder.
 *  The project folder itself or anything above it would excuse every change, so never. */
function excusedPrefixes(projectDir, prefix, dirs) {
  const excused = [];
  for (const dir of dirs) {
    if (typeof dir !== 'string') continue;
    const rel = path.relative(projectDir, dir);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    excused.push(fold(`${prefix}${rel.split(path.sep).join('/')}/`));
  }
  return excused;
}

/** Only the kinds of file the run itself writes under the docsDir and stateDir (pages, logs,
 *  state, questions, metrics) are excused there. The excuse list comes from the working tree's
 *  own .claude/task-flow.json - the tree being audited - and that file may be untracked, so an
 *  edit to it never shows as dirty: a config rewritten to `"docsDir": "plugin"` would otherwise
 *  excuse a planted edit to plugin/*.js. What a hostile configuration can still excuse: tracked
 *  .md/.json/.jsonl files below the folder it names (e.g. a plugin.json). A tracked
 *  .claude/task-flow.json is never excused, wherever the stateDir points. */
const RUN_FILE = /\.(md|json|jsonl)$/i;

/** Every git call of this check: replace refs (`git replace`) could make diff and log read
 *  another commit than the one HEAD names, so they are off; and the stat options the
 *  repository's config could loosen (`core.checkStat=minimal`, `core.trustctime=false`,
 *  `core.ignoreStat=true` make git trust size and mtime alone) are pinned to git's defaults.
 *  The pins alone are not enough - Git for Windows reads no change time, so a same-size edit
 *  with its mtime put back passes them (measured) - which is why `status` also compares
 *  content (`scratchStatus`). `indexFile`: see metrics.js runGit. */
const gitIn = (projectDir, args, indexFile, realConfig) => runGit(projectDir, ['--no-replace-objects', '-c', 'core.checkStat=default', '-c', 'core.trustctime=true', '-c', 'core.ignoreStat=false', ...args], indexFile, undefined, realConfig);

/** `status` against a scratch copy of the index whose mtime is 1 s after the epoch. Git calls
 *  an entry "racily clean" when its mtime is not older than the index file's, and then compares
 *  the file's content instead of trusting the stat cache (git's racy-git rule): with this copy
 *  every entry is racy, so a same-size edit with its mtime put back still reads as modified.
 *  The real index is never written (only read once, to copy it, and only from a plain file:
 *  a link to a FIFO or a device would hang a copy no git timeout bounds); the copy lives in a
 *  fresh folder of the OS temp folder and is removed before the answer. ponytail: this hashes
 *  every tracked file on each call, deliberately - a fail-closed check, run once per task; in
 *  a repository too big for runGit's timeout it answers `timeout` (exit 1), upgrade path: a
 *  per-call timeout in runGit. */
function scratchStatus(projectDir, args) {
  const where = gitIn(projectDir, ['rev-parse', '--git-path', 'index']);
  if (where.reason) return where;
  const index = path.resolve(projectDir, where.out.replace(/\n$/, ''));
  const stat = fs.lstatSync(index);
  if (!stat.isFile()) return { out: null, reason: 'git-failed' };
  // No timeout bounds the copy, and an agent can grow .git/index (sparse) to fill the temp folder.
  // An index this big lists far more than runGit's 1 MiB buffer holds for `ls-files`: too-large anyway.
  if (stat.size > MAX_INDEX_BYTES) return { out: null, reason: 'too-large' };
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'task-flow-guard-'));
  try {
    const copy = path.join(scratch, 'index');
    fs.copyFileSync(index, copy);
    fs.utimesSync(copy, 1, 1);
    return gitIn(projectDir, args, copy);
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

/** Is the work tree git answers about (`--show-toplevel`) the folder git discovers from the
 *  project folder by itself - the nearest one, the project folder included, that holds a `.git`?
 *  `core.worktree` in the repository's config (an agent can write it) would otherwise point git
 *  at another folder, and a clean copy there is what `status` would compare: measured `clean`
 *  with the planted edit in the project, both with the copy elsewhere and with it in the folder
 *  above. Submodules and linked worktrees keep a `.git` (a file) at their own root, so they pass.
 *  Compared by realpath, so case, 8.3 names and links on the way do not tell them apart. */
/** Whether any folder at or above the project holds a `.git`: without one there is no repository,
 *  so no hook or configuration of one can run. */
function hasGitAbove(projectDir) {
  for (let found = projectDir; ; found = path.dirname(found)) {
    if (fs.existsSync(path.join(found, '.git'))) return true;
    if (path.dirname(found) === found) return false;
  }
}

function ownWorkTree(projectDir, top) {
  let found = projectDir;
  while (!fs.existsSync(path.join(found, '.git'))) {
    if (path.dirname(found) === found) return false;
    found = path.dirname(found);
  }
  // Exact, never folded: realpath.native already gives each name as the disk has it. JavaScript's
  // toLowerCase makes KELVIN SIGN (U+212A) a `k` while NTFS keeps it a different name, so a folded
  // compare took a twin folder beside the project, holding a clean copy that core.worktree pointed
  // at, for the project itself (second security review of task #15, reproduced on Windows).
  return fs.realpathSync.native(top) === fs.realpathSync.native(found);
}

/** NUL-separated paths of `--name-only -z`, or null when a record is not one. */
function pathsOf(out) {
  const paths = out.split('\0');
  if (paths[paths.length - 1] === '') paths.pop();
  return paths.every((p) => p !== '') ? paths : null;
}

/** The SHAs, in log order, of the commits in `log --format=%x00%H --name-only -z` output that
 *  touch a non-test path; null when the output is not that shape. The format's leading NUL
 *  makes an empty token, which no path can be, so a commit boundary can never be mistaken for
 *  a file name (a file may well be named like a SHA); the first path after a header carries
 *  git's newline. */
function nonTestCommits(out) {
  const tokens = out.split('\0');
  const found = [];
  let sha = null;
  let first = false;
  for (let i = 0; i < tokens.length; i += 1) {
    if (tokens[i] === '') {
      if (i === tokens.length - 1) break;
      sha = tokens[i + 1];
      if (!SHA.test(sha)) return null;
      first = true;
      i += 1;
      continue;
    }
    if (sha === null || (first && !tokens[i].startsWith('\n'))) return null;
    const file = first ? tokens[i].slice(1) : tokens[i];
    first = false;
    if (file === '') return null;
    if (!isTestPath(file) && found[found.length - 1] !== sha) found.push(sha);
  }
  return found;
}

/** What runs, or changes what git does, on the git commands after the check (task #18), as one
 *  SHA-256: `{ hex }` or `{ code }`. The auditor can leave a hook (a `.git/hooks/pre-commit` that
 *  writes the guard out again and `git add`s it rode into the next builder's commit - measured: the
 *  check said clean), point `core.hooksPath` elsewhere, add an `include.path`, a filter driver, an
 *  alias or an fsmonitor command, edit the user's global or system config, or leave an UNTRACKED
 *  file a hook manager runs (husky's `.husky/_/pre-commit` runs `.husky/pre-commit` if it exists:
 *  measured clean too). So the fingerprint holds:
 *   - git's configuration as the user's own git commands read it: `config --list -z` with the
 *     system file and the GIT_CONFIG_* variables on (runGit's `realConfig`), and the global
 *     attributes file (`core.attributesFile`, else `~/.config/git/attributes`);
 *   - `info/attributes`, `info/grafts` and every `refs/replace/` ref, which git honours though
 *     runGit turns them off for itself;
 *   - every entry of the hooks folder git would use (`--git-path hooks`, which follows
 *     core.hooksPath): name, kind, link target, mode bits (a `chmod +x` wakes a hook without a byte
 *     changing) and a file's content;
 *   - every untracked, not-ignored file of the work tree, name and content - all but the stateDir
 *     and the run's own pages and logs (`.md`) below the docsDir, which the orchestrator writes in
 *     between -, the ignore rules that decide that list (info/exclude, the global excludes file,
 *     every .gitignore git itself ignores) and .claude/task-flow.json with the exclusions it yields.
 *  Bounded: past MAX_HOOK_ENTRIES hooks, MAX_UNTRACKED untracked files or MAX_HOOK_BYTES in one
 *  file, `too-large`. Only the hash leaves, never a path or a byte. Files ignored by git, or outside
 *  the repository and git's configuration (husky's ~/.config/husky/init.sh, a program on PATH) are
 *  not in it: limits HISTORY.md names. */
function fingerprint(projectDir) {
  // `info`, not `info/grafts`: git answers the latter with GIT_GRAFT_FILE, which runGit points at the null device
  // every call here reads git's configuration as the user's own git does (runGit's realConfig): a
  // listing that honoured another excludes file than the hashed configuration names would be blind to it
  const where = gitIn(projectDir, ['rev-parse', '--show-toplevel', '--show-prefix', '--git-path', 'hooks', '--git-path', 'info/attributes', '--git-path', 'info'], undefined, true);
  if (where.reason) return { code: where.reason === 'git-failed' ? 'not-a-repo' : gitCode(where.reason) };
  const [top, prefix, hooksRel, attributesRel, infoRel, end, ...more] = where.out.split('\n');
  if (end !== '' || more.length || !top || !hooksRel || !attributesRel || !infoRel) return { code: 'git-failed' };
  const config = gitIn(projectDir, ['config', '--list', '-z'], undefined, true);
  if (config.reason) return { code: gitCode(config.reason) };
  const globalAttributes = gitIn(projectDir, ['config', '--path', '--get', 'core.attributesFile'], undefined, true);
  if (globalAttributes.reason && globalAttributes.reason !== 'git-failed') return { code: gitCode(globalAttributes.reason) };
  const globalExcludes = gitIn(projectDir, ['config', '--path', '--get', 'core.excludesFile'], undefined, true);
  if (globalExcludes.reason && globalExcludes.reason !== 'git-failed') return { code: gitCode(globalExcludes.reason) };
  const replaced = gitIn(projectDir, ['for-each-ref', '--format=%(objectname) %(refname)', 'refs/replace/'], undefined, true);
  if (replaced.reason) return { code: gitCode(replaced.reason) };
  const untracked = gitIn(projectDir, ['ls-files', '--others', '--exclude-standard', '-z', '--full-name', '--', ':/'], undefined, true);
  if (untracked.reason) return { code: gitCode(untracked.reason) };
  const untrackedNames = pathsOf(untracked.out);
  if (!untrackedNames) return { code: 'git-failed' };
  // the ignored entries, a folder git ignores whole folded into one (`node_modules/`): only to find
  // the .gitignore files among them - a new .gitignore that ignores itself and the file it hides is
  // an ignore rule the auditor wrote (re-review of 2.5.6, measured clean). Their names alone are not
  // hashed: test runs make new ignored output all the time.
  const ignored = gitIn(projectDir, ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z', '--full-name', '--', ':/'], undefined, true);
  if (ignored.reason) return { code: gitCode(ignored.reason) };
  const ignoredNames = ignored.out === '' ? [] : pathsOf(ignored.out);
  if (!ignoredNames) return { code: 'git-failed' };
  if (untrackedNames.length > MAX_UNTRACKED) return { code: 'too-large' };

  const hash = crypto.createHash('sha256');
  const add = (...parts) => { for (const part of parts) { hash.update(String(part)); hash.update('\0'); } };
  let tooLarge = false; // set before the throw that ends the read, so no error object is ever looked at
  const contentOf = (file) => {
    if (fs.statSync(file).size > MAX_HOOK_BYTES) { tooLarge = true; throw new Error(); }
    return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  };
  const fileOrAbsent = (file) => (fs.existsSync(file) && fs.statSync(file).isFile() ? contentOf(file) : 'absent');
  try {
    add('config', config.out);
    // a configured file, else git's default under XDG_CONFIG_HOME or ~/.config
    const home = process.env.HOME || os.homedir();
    const globalFile = (answer, name) => (answer.reason === null
      ? answer.out.replace(/\n$/, '')
      : path.join(process.env.XDG_CONFIG_HOME || path.join(home, '.config'), 'git', name));
    const attributesFile = globalFile(globalAttributes, 'attributes');
    add('global-attributes', attributesFile === '' ? 'absent' : fileOrAbsent(path.resolve(projectDir, attributesFile)));
    add('attributes', fileOrAbsent(path.resolve(projectDir, attributesRel)));
    const info = path.resolve(projectDir, infoRel);
    add('grafts', fileOrAbsent(path.join(info, 'grafts')));
    // the ignore rules decide which untracked files are listed below: a new line in info/exclude or
    // in the global excludes file would hide a planted one (automated review of 2.5.6); a .gitignore
    // that ignores itself is hashed below, with the ignored entries
    add('exclude', fileOrAbsent(path.join(info, 'exclude')));
    const excludesFile = globalFile(globalExcludes, 'ignore');
    add('global-excludes', excludesFile === '' ? 'absent' : fileOrAbsent(path.resolve(projectDir, excludesFile)));
    add('replace', replaced.out);
    const hooks = path.resolve(projectDir, hooksRel);
    if (!fs.existsSync(hooks)) add('hooks', 'absent');
    else if (!fs.statSync(hooks).isDirectory()) add('hooks', 'not-a-folder');
    else {
      const names = fs.readdirSync(hooks).sort();
      if (names.length > MAX_HOOK_ENTRIES) return { code: 'too-large' };
      add('hooks', names.length);
      for (const name of names) {
        const entry = path.join(hooks, name);
        const link = fs.lstatSync(entry);
        const target = link.isSymbolicLink() ? fs.readlinkSync(entry) : '';
        let kind = 'other';
        let content = '';
        let followed = null;
        try { followed = fs.statSync(entry); } catch { kind = 'broken'; }
        if (followed && followed.isFile()) { kind = 'file'; content = contentOf(entry); } else if (followed && followed.isDirectory()) kind = 'folder';
        add(name, link.isSymbolicLink() ? `link:${target}` : 'entry', kind, (link.mode & 0o7777).toString(8), followed ? (followed.mode & 0o7777).toString(8) : '', content);
      }
    }
    // the untracked files, but not those the orchestrator itself writes between the record and
    // the check: anything below the stateDir, and the run's own pages and logs below the docsDir
    // ...which come from .claude/task-flow.json, a file the auditor can edit and the project may
    // ignore: the file itself and the exclusions it yields are in the hash, so moving the stateDir
    // over .husky/ to hide an untracked .husky/pre-commit changes it (automated review of 2.5.6)
    const loaded = loadConfig(projectDir);
    const own = loaded.ok ? excusedPrefixes(projectDir, prefix, [loaded.config.stateDir]) : [];
    const docs = loaded.ok ? excusedPrefixes(projectDir, prefix, [loaded.config.docsDir]) : [];
    add('task-flow-config', fileOrAbsent(path.join(projectDir, '.claude', 'task-flow.json')), loaded.ok, own.join('|'), docs.join('|'));
    // below the docsDir the run writes pages and logs only, `.md` (its .json and .jsonl live in the
    // stateDir): a `.json` there could be a tool's configuration (lint-staged's), so it counts
    const kept = untrackedNames.filter((name) => !own.some((x) => fold(name).startsWith(x))
      && !(/\.md$/i.test(name) && docs.some((x) => fold(name).startsWith(x)))).sort();
    // git lists a folder it folds and, below it, some of its files too: one name, once
    const gitignores = new Set();
    for (const name of ignoredNames) {
      if (name.endsWith('/')) { if (fs.existsSync(path.join(top, name, '.gitignore'))) gitignores.add(`${name}.gitignore`); } else if (path.posix.basename(name) === '.gitignore') gitignores.add(name);
    }
    if (gitignores.size > MAX_UNTRACKED) return { code: 'too-large' };
    add('ignored-gitignores', gitignores.size);
    for (const name of [...gitignores].sort()) add(name, fileOrAbsent(path.join(top, name)));
    add('untracked', kept.length);
    for (const name of kept) {
      const file = path.join(top, name);
      if (name.endsWith('/')) { add(name, 'folder'); continue; }
      // a link counts by its target text and, when that is a file, by the target's content (a link
      // retargeted at another script changes nothing else); a link git lists but nobody can read is
      // an error, closed
      const link = fs.lstatSync(file);
      const followed = link.isSymbolicLink() ? (() => { try { return fs.statSync(file); } catch { return null; } })() : link;
      add(name, link.isSymbolicLink() ? `link:${fs.readlinkSync(file)}` : 'entry',
        followed && followed.isFile() ? contentOf(file) : followed && followed.isDirectory() ? 'folder' : 'other');
    }
  } catch {
    return { code: tooLarge ? 'too-large' : 'internal' };
  }
  return { hex: hash.digest('hex') };
}

/** The answer's lines (without the `guard-check: ` prefix) for a checked since, branch and folder. */
function check(projectDir, since, branch, recordedPrefix, recordedHooks) {
  // Hooks and configuration first (task #18), before anything else runs or is trusted: a change
  // there is what would run on the next git command, so it is the whole answer - and so is not
  // being able to tell. Any code here used to be its own answer (bad-config, too-large,
  // not-a-repo, internal), which §4a meets with more git: a planted hook beside a broken
  // configuration, 257 hooks or a 1 MiB include read as one of those, and an fsmonitor command
  // hidden that way ran on the next `git status` (the security review, measured). Only a folder
  // with no .git at or above it, where no hook can exist, is `not-a-repo` here.
  const now = fingerprint(projectDir);
  if (now.code) return [hasGitAbove(projectDir) ? 'hooks-changed' : 'not-a-repo'];
  if (now.hex !== recordedHooks) return ['hooks-changed'];

  const loaded = loadConfig(projectDir);
  if (!loaded.ok) return ['bad-config'];

  const where = gitIn(projectDir, ['rev-parse', '--show-toplevel', '--show-prefix']);
  if (where.reason) return [where.reason === 'git-failed' ? 'not-a-repo' : gitCode(where.reason)];
  // "<top>\n<prefix>\n"; a top with a newline in it is not that shape
  const [top, prefix, end, ...more] = where.out.split('\n');
  if (end !== '' || more.length || !ownWorkTree(projectDir, top)) return ['not-a-repo'];
  // The project's place in the work tree must be the one the orchestrator recorded before the
  // auditor started (task #15). The project folder is fixed and ownWorkTree makes the top the
  // nearest folder with a .git at or above it, so the place pins the top: move .git up, down or
  // into the project, with a clean copy of the tracked files laid out there, and git and the walk
  // agree on the new folder - status compares the copy, the project's own files (the planted edit
  // among them) are untracked, and every other question reads clean (measured, all three). git's
  // answer changes with any such move. It is in the folder's case on disk, as the recorded one
  // was (measured on Windows), so the compare is exact: a case-only rename in between fails
  // closed, and no folding lets a look-alike name through (see ownWorkTree). Only compared, never
  // passed to git.
  if ((prefix === '' ? '.' : prefix.slice(0, -1)) !== recordedPrefix) return ['not-a-repo'];
  const excused = excusedPrefixes(projectDir, prefix, [loaded.config.docsDir, loaded.config.stateDir]);

  const ref = `refs/heads/${branch}`;
  const head = gitIn(projectDir, ['rev-parse', 'HEAD', '--symbolic-full-name', 'HEAD']);
  if (head.reason) return [gitCode(head.reason)];
  const [headSha, headRef, tail, ...extra] = head.out.split('\n');
  if (tail !== '' || extra.length || !SHA.test(headSha) || headRef !== ref) return ['wrong-branch'];
  const listed = gitIn(projectDir, ['for-each-ref', '--format=%(objectname) %(refname)', 'refs/heads/']);
  if (listed.reason) return [gitCode(listed.reason)];
  // a ref name holds no space or newline (git refuses them), so "<sha> <name>" lines split cleanly
  const tips = listed.out.split('\n').filter((line) => line.endsWith(` ${ref}`));
  if (tips.length !== 1 || tips[0] !== `${headSha} ${ref}`) return ['wrong-branch'];

  const status = scratchStatus(projectDir, ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '--untracked-files=no', '--no-renames', '--ignore-submodules=none']);
  if (status.reason) return [gitCode(status.reason)];
  const entries = pathsOf(status.out);
  // "XY <path>": two status letters and a space; anything else is not git's porcelain
  if (!entries || !entries.every((e) => e.length > 3 && e[2] === ' ')) return ['git-failed'];
  const configPath = fold(`${prefix}.claude/task-flow.json`);
  const isExcused = (file) => RUN_FILE.test(file) && fold(file) !== configPath && excused.some((x) => fold(file).startsWith(x));
  let dirty = entries.filter((e) => !isExcused(e.slice(3))).length;

  // An index entry marked assume-unchanged (lower-case tag) or skip-worktree (`S`) hides a
  // modified tracked file from status. Fail closed on any: a sparse checkout therefore always
  // fails this check. ponytail: clean/smudge filters (filter.<driver>.clean) can also make a
  // changed file read as unchanged, and are NOT neutralised - failing on any filter would fail
  // every git-lfs repository; upgrade path: compare blobs with --no-filters when that matters.
  // The whole index (`:/`, top-relative names), as status/diff/log see the whole repository: from
  // a project folder that is a subfolder, ls-files would list only that subtree, and a hidden
  // entry outside it would hide a planted edit there. Its paths are only counted, never
  // compared with the excused prefixes, so their form does not matter to that logic.
  const flags = gitIn(projectDir, ['ls-files', '-v', '-z', '--full-name', '--', ':/']);
  if (flags.reason) return [gitCode(flags.reason)];
  const tagged = pathsOf(flags.out);
  if (!tagged || !tagged.every((e) => e.length > 2 && e[1] === ' ')) return ['git-failed'];
  // The scratch copy cannot make every entry racy: git's rule needs a non-zero index time and
  // catches only entries not older than it, so an entry whose mtime, as git stores it (32-bit
  // seconds), is second 0 keeps its stat trusted - and on Windows git reads no ctime a write
  // changes. Only a file at second 0 can match such an entry, so a tracked file at second 0
  // counts (measured: an index refreshed at second 0 and a same-size edit put back there read
  // `clean`). A legitimate one is rare and fails closed, like the hidden entries.
  const atSecondZero = (name) => {
    try { return (Math.floor(fs.lstatSync(path.join(top, name)).mtimeMs / 1000) >>> 0) === 0; } catch { return false; }
  };
  dirty += tagged.filter((e) => /^[a-zS]$/.test(e[0]) || atSecondZero(e.slice(2))).length;

  const ancestor = gitIn(projectDir, ['merge-base', '--is-ancestor', since, 'HEAD']);
  if (ancestor.reason) return [ancestor.reason === 'git-failed' ? 'not-ancestor' : gitCode(ancestor.reason)];

  const diff = gitIn(projectDir, ['diff', '--no-renames', '--name-only', '-z', '--no-relative', '--ignore-submodules=none', since, 'HEAD', '--']);
  if (diff.reason) return [gitCode(diff.reason)];
  const changed = pathsOf(diff.out);
  if (!changed) return ['git-failed'];

  const log = gitIn(projectDir, ['log', '--root', '--no-merges', '--no-renames', '--name-only', '-z', '--no-relative', '--ignore-submodules=none',
    '--no-show-signature', '--no-color', '--format=%x00%H', `${since}..HEAD`, '--']);
  if (log.reason) return [gitCode(log.reason)];
  const commits = nonTestCommits(log.out);
  if (!commits) return ['git-failed'];

  const lines = [];
  if (dirty > 0) lines.push(`dirty ${dirty}`);
  // a non-test path in the net diff with no plain commit to blame (a merge brought it) still fails
  if (commits.length > 0 || !changed.every(isTestPath)) lines.push(['non-test', ...commits].join(' '));
  return lines.length ? lines : ['clean'];
}

/** `--fingerprint [--project-dir <dir>]`: the line `guard-check: hooks <hex>`, exit 0, for the
 *  orchestrator to record before it spawns an auditor; a closed code, exit 1; else the usage. */
function fingerprintCommand(rest) {
  const given = new Map();
  for (let i = 0; i < rest.length; i += 2) {
    if (rest[i] !== '--project-dir' || given.has(rest[i]) || typeof rest[i + 1] !== 'string') return { exit: 2, text: USAGE };
    given.set(rest[i], rest[i + 1]);
  }
  const projectDir = projectDirOf(given);
  if (projectDir === null) return { exit: 2, text: USAGE };
  const result = fingerprint(projectDir);
  return result.hex ? { exit: 0, text: `guard-check: hooks ${result.hex}\n` } : { exit: 1, text: `guard-check: ${result.code}\n` };
}

/** The whole command: `{ exit, text }`, exit 2 meaning `text` is the usage for stderr. Never
 *  throws; any failure is `internal` and exit 1. */
function guardCheck(argv) {
  try {
    const given = Array.isArray(argv) ? parseArgs(argv) : null;
    const projectDir = given ? projectDirOf(given) : null;
    if (Array.isArray(argv) && argv[0] === '--fingerprint') return fingerprintCommand(argv.slice(1));
    if (!given || projectDir === null) return { exit: 2, text: USAGE };
    const lines = check(projectDir, given.get('--since'), given.get('--branch'), given.get('--prefix'), given.get('--hooks'));
    return { exit: lines[0] === 'clean' ? 0 : 1, text: lines.map((l) => `guard-check: ${l}\n`).join('') };
  } catch {
    return { exit: 1, text: 'guard-check: internal\n' };
  }
}

module.exports = { guardCheck };

if (require.main === module) {
  const result = guardCheck(process.argv.slice(2));
  (result.exit === 2 ? process.stderr : process.stdout).write(result.text);
  process.exitCode = result.exit;
}
