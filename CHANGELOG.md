# Changelog

Every change to `plugin/` raises the `version` in
`plugin/.claude-plugin/plugin.json` and adds an entry here, newest first
(`scripts/check-version.js` checks both in CI). Compare the version `/plugin`
shows with the top entry to know whether your install is current.

## 2.5.6 — 2026-12-12

- **`guard-check.js` compares git's hooks and configuration before and after the
  auditor** (§4a, task #18). `guard-check.js --fingerprint` prints a hash of git's
  effective configuration, `info/attributes` and the hooks folder git would use;
  the orchestrator writes it on the `guard-check` line (`… hooks <hex>`) right
  before each auditor and passes it as the new required `--hooks <hex>`. Any change
  is the new closed code `hooks-changed`, exit 1. Before, a `pre-commit` hook the
  auditor left passed the check as `clean` and wrote the guard out again into the
  next build's commit. On `hooks-changed` the run stops in both modes, with no
  further git command and no draft PR — auto's third stop (§0b).
- **What the fingerprint holds, after its security review.** Git's configuration
  as the user's git reads it (the system file and `GIT_CONFIG_*` too), the global
  attributes file, `info/attributes`, `info/grafts`, replace refs, the hooks folder
  with mode bits (a `chmod +x` wakes a hook), and every untracked, not-ignored file
  but the run's own (husky's dispatcher runs an untracked `.husky/pre-commit`). It
  is the check's first question, and not being able to take it is `hooks-changed`
  too: a planted hook used to hide behind `bad-config`, `too-large` or
  `not-a-repo`, which §4a meets with more git. `--fingerprint` no longer needs the
  task-flow configuration. Test runs must leave nothing untracked and unignored.
  The ignore rules that decide which untracked files are listed (`info/exclude`,
  the global excludes file, every `.gitignore` git ignores — a new one that ignores
  itself hid a planted file) and `.claude/task-flow.json` with the exclusions it
  yields are in the fingerprint too.

## 2.5.5 — 2026-12-12

- **The PR's assertion count takes its range from the orchestrator** (§2, §6,
  §8b, task #17). `metrics.js assertions --branch <name> --base <sha>` replaces
  `--slug <run>`. At a new run's start, before any subagent, the orchestrator
  resolves `branches.from` by its full ref name, creates the run's branch from that
  SHA and writes it as `assertions base <sha>` into the run's first `_log.md`; it
  passes that SHA and the run's branch from its own context. The command
  reads the branch as `refs/heads/<name>`, needs the base to be its ancestor (else
  `metrics: not-ancestor assertions`), and no longer reads `state.json` or
  `branches.from`. Before, an agent writing `"branch": "main"` into `state.json`,
  moving the local base ref to the branch's tip, or adding a tag named like the
  branch at the base got `removed 0` over a branch that took assertions out. The
  close's own row on the run's page is unchanged.
- **Four more ways to `removed 0`, closed** (the security review of the change).
  `runGit` turns replace refs off for every reader (`git replace` of the
  weakened blob, or of the tip, read 0 while the push carried the weakening), and
  grafts and the commit-graph too (a graft dropping a merge's second parent hid
  it from the `merged` check).
  The tip is the branch's one listed entry, which its name must resolve to, else
  `wrong-branch` (a packed/loose case twin, or a tag `refs/tags/refs/heads/<name>`
  when the branch is gone). A merge between the base and the tip is `merged`. A
  run started before 2.5.5 has no `assertions base` line and is not measured.

## 2.5.4 — 2026-12-11

- **`isTestPath`: a folder ending in `Tests` counts only with a dot before its
  word** (task #16). A test folder is `test`, `tests`, `Tests`, `__tests__` or a
  .NET test project's `<name>.<Word>Tests` (`Foo.Tests`, `Foo.UnitTests`).
  Before, any folder ending in `Tests` counted, so production code in a folder
  like `ABTests/` read as tests: a commit there passed `guard-check.js`, and its
  assertion lines were counted. All 18 such folders in the configured projects
  still match. A bare `UnitTests/` or `IntegrationTests/` is code now, which the
  guard check refuses — the safe side.

## 2.5.3 — 2026-12-11

- **`guard-check.js` pins the project's place in the work tree** (§4a, task #15).
  A required `--prefix <p>`: `<p>` is what `git rev-parse --show-prefix` printed
  in the project folder without its final `/`, or `.` at the top, recorded on the
  `guard-check` line (`… prefix <p>`) before any auditor ran and copied to every
  later line. git's answer must match it, else `not-a-repo`, exit 1. Before, an
  auditor could move the repository's `.git` up, down or into the project and lay
  a clean copy of the tracked files out there: git compared the copy, the
  project's own files, the planted edit among them, were untracked, and the check
  read `clean`. The place is only compared, never passed to git; a missing or
  malformed one is the usage text, exit 2, and so is one holding a quote, a
  backtick or `$` (§4a passes it in single quotes). It is asked of git once, when
  the build starts, and written into the plan's `_log.md` as
  `guard-check prefix <p>`. A place holding a quote, a backtick, `$`, `\` or a
  control character is refused by the orchestrator before it builds any command
  (the script's own refusal comes after the shell has read the line): the guard
  check cannot run and the task is not ticked.
- **The work-tree check compares real paths exactly.** It used to fold case with
  `toLowerCase`, which turns KELVIN SIGN (U+212A) into `k` while NTFS keeps the
  two names apart: a twin of the project folder with a clean copy, pointed at by
  `core.worktree`, read `clean`. The place is compared exactly too.

## 2.5.2 — 2026-12-10

- **The `HEAD` from before the auditor is one fixed line** (§4a, task #14). The
  orchestrator writes `guard-check T<n>: since <sha> branch <name>` into the plan's
  `_log.md` before it spawns the auditor, and only it writes that line; the
  auditor logs the `HEAD` it ended at as `HEAD after` and never writes a
  `guard-check` line. After a compaction only the task's last such line counts.
  Before, the log held both `HEAD`s under free-form labels, and a compacted
  orchestrator could take the auditor's as `--since`: a bug the auditor committed
  by mistake then fell before the range and the check read `clean`. An auditor
  that deliberately rewrites the line is still not caught after a compaction —
  any record on disk can be rewritten by its Bash (HISTORY.md).
- **The line moves only after a `clean` answer or your own reverts** (§4a, the
  security review of this change). The exit-1 recovery used to write a new line
  after any exit 1: an auditor's `commit --amend` with a guard still out gave
  `not-ancestor`, nothing to revert, a new line at the amended commit and
  `clean`. Now a closed code or a `dirty` alone is checked again against the same
  line, and `not-ancestor` never moves it. The script runs whenever an auditor
  with a line returns, a build it sent back or a failed loop included, so a
  re-spawned auditor no longer starts past a range nobody read; §1b's
  non-planting auditor in parallel gets neither a line nor a check.

## 2.5.1 — 2026-12-10

- **`guard-check.js` now confirms `HEAD` is on the run's branch** (§4a, task
  #13). A required `--branch <name>`: the orchestrator passes the run's branch
  from its own context, and anything but `HEAD` on `refs/heads/<name>` — another
  branch, or a detached `HEAD` — is the new closed code `wrong-branch`, exit 1.
  Before, a planted bug committed on the run's branch followed by
  `git checkout -b other <sha>` read `clean`, while the commit stayed on the branch
  the PR ships. The name is only compared, never passed to git; a missing or
  malformed one is the usage text, exit 2. §4a gains the recovery: switch back,
  check again, and the commit comes back as `non-test` for the existing revert.
  The branch's listed tip (`for-each-ref`) must also be the commit `HEAD` resolves
  to: on a case-insensitive file system a loose ref in another case could make
  `HEAD` read clean while `git push` shipped the packed branch with the bug. §4a
  writes the branch into the log beside the `HEAD`, and never takes it from git's
  current branch or `state.json`.

## 2.5.0 — 2026-12-06

- **The guard check: a planted bug proves the green** (§4a). On every build task
  with code, the security auditor, once its security tests are committed,
  removes up to 5 of the task's guards (security surface first, then
  validation, limit, the rest), one at a time, runs the affected tests and puts
  each guard back with git. A guard no existing test caught gets the missing
  test, proved red without the guard and green with it. `checked` and `caught`
  (caught at the first planting) go into the plan's `_log.md` and
  `health.guards`; a guard no test can reach is named under `## Found`. The
  auditor never commits a file outside the tests, and an auditor running next
  to a build does not plant: that task gets a guard check of its own once both
  are committed.
- **`guard-check.js --since <sha>`, the orchestrator's hard check, fails
  closed**: before a task is ticked it asks git whether any tracked file is
  changed (by content, not the stat cache, hidden index entries and files
  whose mtime git stores as second 0 included; untracked files and the run's
  own files below `docsDir`/`stateDir` do not count; a work tree other than the
  one git discovers from the project folder, as a `core.worktree` pointing
  elsewhere makes it, is `not-a-repo`) and whether a commit since the `HEAD`
  recorded before the auditor touched a path that is not a test file. It
  prints `guard-check: clean` (exit 0), or `guard-check: dirty <n>`,
  `guard-check: non-test <sha> …` or one closed code (exit 1, any git or
  internal error included); a wrong command line is the usage text on stderr
  and exit 2, which is not `clean` either: the task does not go on until the
  tree is put back with git and the listed commits are reverted with new
  commits, newest first, and a new auditor has checked the guards again. It
  prints only fixed words, counts and SHAs, writes nothing in the repository,
  and neither `TASK_FLOW_METRICS` nor `TASK_FLOW_GATE` turns it off. Tasks a run
  ticked before 2.5.0 are not checked and do not count.
- **Shrinking tests are counted by code** (§8b): `metrics.js assertions --slug
  <run>`, run right before the PR, prints `assertions: removed <n>, added <n>,
  files <n>` — the assertion lines the branch took out of, and put into, test
  files that already existed on its base (modified, renamed or deleted; a test
  file the branch added never counts) — or one `metrics: <code> assertions`
  line. The numbers go under `## Found`, never a line of the diff. A line is an
  assertion by fixed patterns (`assert`, `Assert`, `expect`, `Expect`,
  `Should`, `Verify(`, `check(` at the start of a word); a commented-out line
  is not one and whitespace changes do not count. The patch is read with
  `--text`, so a `-diff` or `binary` attribute cannot hide removed lines; a
  file whose patch holds a NUL byte is binary and counts 0. It writes nothing,
  and a `branch` in `state.json` that is not a plain ref is `bad-ref` before git
  runs. The closing row's `assertions` block is the same count (removed and
  added); a `health.assertions` is ignored.
- **Invariants in the spec, generated-input tests in the tests phase** (§6,
  §4b): every spec has an `### Invariants` section (or "No invariants."), each
  line naming its origin — the user's (the idea, a standing answer `R<n>` or an
  answered question `Q<n>`) or proposed by the spec agent, only where the spec
  has a calculation rule, a parser or validator, an encoding or a limit. A
  proposed invariant is a decision that goes through the question loop into
  `questions.json`, never the user's rule. The test-engineer writes one test per
  invariant: every input of a small domain, or a bounded number of iterations
  from a seed fixed in the test that prints the seed and the failing input.
  Standard library by default; a property-testing package is the
  orchestrator's decision. `health.invariants` records `yours`, `proposed` and
  `tested`.
- **Run health v2**: the closing row in `metrics.jsonl` is `v: 2`, with
  `guards`, `assertions` and `invariants` blocks (each `null` when not
  measured). `v: 1` rows stay valid and in the baseline; a 2.4.x install
  ignores `v: 2` rows instead of counting them as malformed. The "Run health"
  section judges three new metrics against the project's recent runs — guards
  caught by existing tests (rate), assertion lines removed per task, invariants
  tested (rate) — with initial, unmeasured margins, and lists the raw counts
  (en and pt-PT).
- **One diff base for every measurement**: `branches.from` when the
  configuration has it (a value that is not a plain ref is `bad-ref`, with no
  fallback), else the clone's local `refs/remotes/origin/HEAD`, read by its
  full name and without the network, so a branch or tag of the repository's
  own called `origin/HEAD` cannot choose it. The close's `code` block now gets
  numbers without `branches.from`.
- **Wider test-file classification**, one for the `code` block, the assertion
  count and the guard check: folders whose name ends in `Tests` (.NET
  `Foo.Tests`, `Foo.UnitTests`) and the Python and Go names `test_*.py`,
  `*_test.py`, `*_test.go` now count as tests, next to `test`/`tests`/
  `__tests__` folders and `*.test.*`/`*.spec.*` files. Case-sensitive:
  `contests/` and `latest.py` stay code.

## 2.4.5 — 2026-12-05

- **Standing answers keep the user's «, » and ·**: `promote` writes them escaped
  (`\«`, `\»`, `\·`) and the reader gives back the exact words. Before, an answer
  that quoted with «» was refused and never became a standing answer. An escape
  never adds or moves a field, and a page written by 2.4.4 reads as before (a
  backslash right before the closing » is itself).
- **A word mixing alphabets makes an entry suspicious**: Latin letters with
  Cyrillic, Greek or Armenian ones in one word (`ԝԝԝ.evil.com`, `mаilto:`, also
  with math-alphabet or fullwidth Latin) no longer slip past the address checks, and a backslash inside `https:\//`,
  `www\.` or `standing\-answers` no longer splits a pattern.
- **`metrics.js paperclip` sends nothing once its deadline has passed**: before,
  a 0 ms timer raced the request, so a fast server could still get the token and
  answer.
- **§3: an earlier run's artifact closes a question only if this run left it
  alone** (no change on the branch or in the working tree), so a run cannot write
  its answer into an older file and quote it.

## 2.4.4 — 2026-11-29

- **A real run folder named like `*.jsonl` is listed as broken, not hidden**:
  the renderer's name exception for the `stateDir`'s own files
  (`metrics.jsonl`, `loops.jsonl` and their `.lock`/`.stale`) now holds only
  when the entry itself is a link (one lstat, an lstat error counting as not a
  link), in both the pages and the viewer feed. Before, a real folder called
  `x.jsonl` whose `state.json` was refused vanished from the skipped list and
  the feed.

## 2.4.3 — 2026-11-29

- **One capped `state.json` reader, `config.js` `readRunState`**, used by both
  hooks and the renderer: no link between `stateDir` and the file, a plain file
  by lstat, at most 1 MiB checked before reading, a plain JSON object. A refused
  or unreadable run is skipped with a closed code (never the file's text or an
  error message) and listed as unreadable in the viewer feed; the runs next to
  it are read as before. The renderer no longer checks for a run's `state.json`
  with a call that follows links first, so a run folder linked to a network share
  is refused without being touched; a link named like `*.jsonl` is not a run.
- **The Stop hook refuses a guards folder that is a link**:
  `~/.claude/task-flow-guards` is lstat-ed before and after it is made, and
  anything but a plain folder is refused with a fixed text. The task-list
  check's error, the unusable-configuration message and the failed-render
  message also print fixed text, so no fs error quoting the home path and no
  text of the repository's configuration reaches the stderr the model reads.
- **The Stop hook's `loop-result` ask carries `--project-dir`** (the folder the
  hook chose, left out when the path is not absolute or holds a control, format,
  quote, backtick or dollar character), so a worktree session records results in
  the right project. It names only this session's subagents: an id counts only
  when `agent-<id>.jsonl` is a plain file in the session's `subagents` folder,
  at most 200 ids checked per turn.
- **Capped line files take a lock and count the write against the cap**:
  `appendLine` refuses (`full`) when size plus the new line would pass the cap,
  and runs under `<file>.lock` (O_EXCL, random token, `busy` after 250 ms, a lock
  untouched for 10 s taken away, a linked lock never followed). `loops.jsonl` is
  now capped at 4 MiB.
- **A loop cut by the close deadline is measured later**: it gets no `timeout`
  row, and `metrics.js close --slug <run>` measures the loops left, also on an
  already-closed run. A finished run's page says how many loops are still to be
  measured and prints that command (en and pt-PT, no plugin path).
- **`metrics.js time` prints `read-failed` instead of partial hours** when the
  transcript listing fails half-way; the summary's orchestrator line shows a
  dash.
- **One run window for loop rows** (`runWindowOf`/`inRunWindow`: `startedAt` to
  `phaseChangedAt` once done, else to now), used by the summary, the
  unmeasured-loops count and the page, so a planted row outside the run never
  counts.
- **`writeAtomic` keeps the old file's mode on POSIX**: a trust list tightened
  to 0600 stays 0600 after the next write (copied from a plain file only; not
  on Windows).
- **SKILL.md §4c: every Low the security-harden step leaves unfixed becomes one
  `tasksFile` entry** at phase close, linking the plan's `_log.md`. HISTORY.md
  records the accepted limits A10-A12 and the reason for each change.

## 2.4.2 — 2026-11-28

- **The Stop hook waits in silence while a background task is running**: when
  the Stop payload's `background_tasks` lists a task with status `running`, the
  turn ends with no push (no hook block, no status line) and no count towards
  giving up — the task's end wakes the session. The loop-result ask also leaves
  out any loop still running in the background.
- **The Stop hook's final push no longer names the removed approval gate**: the
  only stops it names are a red test run, a genuine block and pending decisions.
- **New e2e probe `tests/subagent-stop.e2e.sh`**: by default it measures what
  Claude Code tells hooks about a background subagent; `--product` measures the
  real Stop hook. Measured on Claude Code 2.1.332: `SubagentStop` fires only when
  a subagent ends well (not on an error, a `TaskStop` or a killed session), so it
  is not used.

## 2.4.1 — 2026-11-28

- **`standing-answers.js promote` no longer writes the same entry twice**: every
  try, the first included, re-reads the item and stops when it is already
  promoted, and a page that already holds a line the reader takes as an entry
  (accepted, replaced, past the limit, suspicious or a repeated id) with the
  same run, rule and words is refused before anything is written, naming ids
  only, never the rule or the words. Still open, and named in the code: a write
  between the re-read and the rename can be lost, and two parallel calls for one
  item with different `--rule` texts both pass the guard.
- **`config.js` writes its JSON files atomically** (`.claude/task-flow.json`
  from `init`, `github-project` and `bump-policy`, and both trust lists,
  `~/.claude/task-flow-trusted.json` and
  `~/.claude/task-flow-trusted-paperclip.json`): a temp file next to the target
  with a random name, created with `wx` so a file or link already at that name
  is never followed, then a rename. A full disk or a failed rename leaves the old
  file byte for byte and removes the temp file; `EPERM`/`EBUSY` is not retried.
- **`## Needs you` takes a promoted entry's rule from what the run passed to
  `promote --rule`**, which the promotion's `_log.md` entry now carries (§7),
  never read back from `standing-answers.md`; of an entry it replaced, only the
  id (§8b).

## 2.4.0 — 2026-11-27

- **Each loop is measured** (one execution of one agent): the SubagentStart hook
  writes a start event per subagent of a live run to
  `<stateDir>/<run>/loop-events.jsonl`, and the close joins it with the loop's
  transcript (`agent-<id>.jsonl`: tokens, duration, effort) into one closed-shape
  row in `<stateDir>/loops.jsonl`, the same shape for task-flow and paperclip.
- **`metrics.js loop-result`**: the orchestrator records each loop's result in
  closed values after every subagent (§1b); the phase and task of the result win
  over the start's. The **Stop hook asks** for the result of loops the run has
  moved past, at most twice per set of ids, then gives up — information, not a
  gate.
- **"Loops" section** on the run page: one line per loop, and tokens and
  durations per phase.
- **`metrics.js time`** computes the run's time row from the orchestrator's own
  transcripts (one row for the run window), and **`metrics.js summary`** prints
  the cost block for the PR body, written when the PR opens. Tokens only on the
  task-flow side; no price table.
- **Paperclip**: `send-to-paperclip.js` keeps the hand-off issue's id as
  `paperclipIssueId` in `state.json`. `metrics.js paperclip --issue N`, run by
  hand, reads the paperclip API through a bounded, read-only request and records
  its runs as loop rows (cost kept as US dollar cents, as the API reports it; no
  model, since the API reports none). The API's shape was measured on
  2026-11-27.
- **`metrics.js backfill`**, run by hand only, turns earlier subagent transcripts
  into loop rows (`backfill: true`, `unknown` where time alone cannot tell).
- Every new file and response is untrusted input: closed shapes, nothing echoed,
  every failure fails open. `TASK_FLOW_METRICS=off` switches all of it off. The
  `.gitignore` note (§8b) now also covers `loops.jsonl` and
  `*/loop-events.jsonl`; the script never edits a `.gitignore`.
- Both hooks now skip a run's `state.json` that is not a plain file of at most
  1 MiB when looking for a live run, so a repository cannot hold a hook until its
  timeout with a huge file or a FIFO. The paperclip lookup and the backfill skip
  folder names that are not run names before their 200-run cap.

## 2.3.0 — 2026-11-27

- **Security-harden and review always run** before the PR, unasked, in both
  modes (§4c). The performance pass is no longer asked either: it runs only
  when the spec or plan names a performance requirement, otherwise it is a fact
  under `## Found`. `/task-flow review <PR>` and paperclip mode are unchanged.
- Three warnings are **facts, not decisions** (§6): performance not run, a plan
  estimate above the pre-estimate, and task-split granularity go under
  `## Found`, never into `questions.json` or `## Needs you`. Each decision to
  review is listed in one place, `questions.json`; the `_log.md` cites `Q<n>`.
  Only a passage from a source this run did not write closes a question "by
  document".
- **Standing answers per project**: `<docsDir>/standing-answers.md`, one rule
  per line with the user's words, origin run and date.
  `scripts/standing-answers.js read` is its single reader (closed line shape,
  path containment, size and entry limits, control/invisible/bidi characters
  refused, URLs and delimiter imitations flagged, replaced entries dropped);
  `promote` is its single writer, only from an answered `questions.json` item
  (`promotedAs` records it). The §3 question loop reads the page first; new
  entries are listed under `## Needs you` with how to undo.
- New **SubagentStart hook** (`hooks/subagent-start.js`): while a run is
  `running`, every subagent starts with the page's valid entries as a delimited
  data block. Fails open, inert without the opt-in, off with
  `TASK_FLOW_GATE=off`.
- **`bumpPolicy`** (optional) in `.claude/task-flow.json`: a level per change
  class (`feature`, `fix` required; `breaking`, `restructure` optional). The
  run's bump is the highest level among the classes present; an uncovered class
  stops once and the user's answer is written with `config.js bump-policy`.
  Validated only by `check`; refused next to `defaultBump: "calendar"`.

## 2.2.0 — 2026-11-03

- Review (§4d): a finding on code the branch neither touches nor makes
  reachable is marked **Pre-existing**. It never blocks and is not fixed in the
  branch; it goes to the PR body and the `backlogFile`, and a pre-existing
  Critical is listed under `## Needs you`. The orchestrator checks the mark
  against the branch diff before accepting it.
- Review (§4d): when the target repository has a `REVIEW.md` at its root, every
  reviewer is told to read it first (what failure looks like there, paths to
  skip, what not to raise). It never lowers the evidence rule.
- PR body and closing summary (§8b): a fourth heading, `## How to revert`
  (`## Como reverter` in pt-PT) — by default "revert the merge commit", plus
  everything a revert does not undo (applied migrations, converted data,
  environment values, external state such as issues or Project statuses).

## 2.1.0 — 2026-10-30

- `paperclip.projectId` (optional) in `.claude/task-flow.json`: the paperclip
  project the hand-off issue is filed under. Its workspace is what tells
  paperclip's agents which repository to clone; without it the issue arrived
  with no repository. `send-to-paperclip.js` refuses a value that is not a UUID,
  before any request, without echoing it.

## 2.0.0 — 2026-10-28

**Breaking:** `config.js check` now also requires `githubProject` in
`.claude/task-flow.json`. Every configured repository is asked once, at its next
`/task-flow`, which GitHub Project board its tasks live on — or none, in which case
`/task-flow paperclip` is unavailable there. An `auto` run in a repository that has
not answered stops at §0 until it does.

- `config.js github-projects` lists the boards linked to the repository's
  `origin` (with their Status options); `config.js github-project <number>|none
  [--ready-option <name>]` writes the answer, reading every id from GitHub.
- The hooks and the renderer do not require it: run pages and the Stop hook keep
  working in a repository that has not answered yet.
- `send-to-paperclip.js` now shares config.js's validation and text cleaning, and
  stops with the fix when the repository answered "no board".
- Security: on Windows, `git`/`gh` are never looked up in the repository folder
  (a committed `git.exe` cannot run instead of the real one), and `init`/
  `github-project` refuse to write through a linked `.claude` folder or file.

## 1.1.0 — 2026-10-28

- `/task-flow paperclip <issue> [description]`: the text after the issue number
  is the description; with none, the slug comes from the issue's title
  (`send-to-paperclip.js --issue-title`, one cleaned line, read as data).
- The idea file that names `#<issue>` is preferred as the run's input.
- A paperclip run records `paperclipIssue` in `state.json`: it is found again by
  issue number, stays a paperclip run on any resume (never builds here), and
  `send-to-paperclip.js` refuses a different `--github-issue` than the recorded one.

## 1.0.1 — 2026-10-28

- The `/task-flow` description and argument hint now mention
  `paperclip <GitHub issue number>` (it was missing from both the skill and the
  `~/.claude/commands/task-flow.md` forwarder).

## 1.0.0 — 2026-10-28

First versioned release. Until now the commit SHA was the version; the last
unversioned commit was `217b70d`. Includes everything up to it, notably:

- `/task-flow paperclip <issue>`: spec and plan here, then hand the combined
  documents to a paperclip agent org and flip the GitHub Project item to Ready
  (`scripts/send-to-paperclip.js`, `config.js trust-paperclip`).
- The plan-approval gate (`gate.js`) removed; the pipeline's one planned stop is
  before security-harden and review.
- The local viewer (`plugin/viewer/`), decoupled from FluidPlan.
