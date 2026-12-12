# task-flow — why the rules are the way they are

`SKILL.md` holds the rules. This file holds the reasons. Nothing here is an
instruction — if a line below seems to contradict `SKILL.md`, `SKILL.md` wins and
this file is out of date.

## Where it came from

task-flow started from a set of needs that kept coming back when running long,
multi-phase coding tasks with an agent: take a refined idea to a pull request in one
go; stop only where a person genuinely has to decide; keep a record of every
decision taken without asking; never let unapproved code be written; keep security
tests and positive/negative tests on every change; and be able to see, at a glance,
where each run is when several are in flight.

Before this skill existed, those needs had already been tried out in practice, in
earlier experiments on real projects. Those tests are what showed which rules held
and which ones drifted, and they are why the skill was written now, as one package.
Every rule below comes from something that went wrong, or nearly did, in them.

## Entering and leaving a run

- **One invocation per task.** Handing the turn back so the user has to re-type
  the command is the failure the whole pipeline exists to remove. A prose rule
  against it drifted, so the Stop hook (`stop.js`) became the anchor outside the
  prose — failing open, and giving up after three pushes that change nothing, so it
  can never trap a session.
- **The idea is an input, not a phase.** Shaping what to build is the user's
  (with idea-refine or interview-me); the command starts at the spec. A run with no
  idea artifact does not start.
- **Three required settings, checked by code.** The docs folder, the language and
  the task list differ from project to project and from person to person, and a
  pipeline that guessed them wrote to the wrong place. A rule in prose can be
  talked past; `config.js check` exits 1 and the skill stops on it.
- **Never isolate a run into its own `EnterWorktree` checkout.** A run spent a whole
  session stuck, convinced the gate had a nested-worktree bug, when the real cause
  was that the orchestrator had moved the build phase into a fresh `EnterWorktree`
  worktree (default `baseRef: "fresh"` branches from `origin/<default-branch>`)
  after the spec/plan/approval had already written `state.json` in the original
  checkout. The worktree's own `.claude/task-flow.json` config is tracked in git
  and came along; the run's `state.json` under `stateDir` did not, because it was
  never committed and pushed. `gate.js`'s project-root resolution correctly picked
  the worktree as its own project (it has a config of its own) and correctly found
  no run there — it was never a hook bug, the run state and the gate's project root
  had just been split across two checkouts. No code anchor for this one: the fix is
  not building the run from two checkouts in the first place.

## The gate and the stops

- **No source code while a run is unapproved** (`gate.js`). It is a guardrail
  against the careless `Write`, not a security boundary — an agent with Bash can
  always get around it. The real guarantee is that an `AskUserQuestion` answer
  cannot be fabricated.
- **The hooks are opt-in per repository.** A plugin enabled for the user runs its
  hooks in every project, and the gate fails closed; without the opt-in it would
  block code edits everywhere.
- **Auto mode.** For long runs the user starts and walks away from: everything is
  validated in the PR left open. Nothing else stops it; red tests become a draft PR,
  the shape of an exception, never a target.
- **The ceiling is three.** Three decisions waiting is when an attended run stops
  to ask — not five, and not rounded up because the run is going well.
- **Security-harden and review are asked, not automatic (§4c step 2)** — reversed
  on 2026-11-27, see "Security-harden and review always run; performance is not
  asked" below. They used
  to always run before the PR. The user wanted to deploy faster and check later,
  so now there is a question — run them now, or skip to the PR and run
  `/task-flow review <PR number>` (§0c) afterward. This question is the one
  deliberate exception to "no `AskUserQuestion` in an auto run": the user chose,
  up front, to trade unattended speed for a say on this specific point, so the run
  still waits for the answer even in auto mode. Simplify (step 1) kept running
  unconditionally — it changes no behaviour, so there was never a decision to ask
  about.
- **`/task-flow review <PR number>` is the "check later" half of that trade
  (§0c), implemented.** It points at a PR that already exists — develop→UAT,
  UAT→prod, or a plain PR into develop — instead of an idea, and runs only
  security-harden and review against it, pushing fixes onto the PR's own branch.
  It reuses the existing `tests`→`harden` phase machinery (preset `approvedBy`,
  same as auto) rather than inventing a new state shape, because a run with no
  plan still needs the gate's "approved" guarantee to hold, and a second meaning
  for "approved" was more to maintain than reusing the one auto already has.
  Measured, not assumed, before writing §0c as implemented: `gate.js` only reads
  `approvedBy`/`phase`/`status`, never `artifacts`, so it accepts this preset
  without a plan the same way it accepts auto's; `render-run.js` and `metrics.js`
  both already tolerate a run with no `artifacts.idea`/`spec`/`plan` starting at
  `phase: "tests"`. No change was needed in any of the three files.

## A semver `version` in `plugin.json`, enforced by CI (2026-10-28)

- **Why.** Until now `plugin.json` had no `version`, so Claude Code used the
  commit SHA: every commit on `main` was an update, and no bump could be
  forgotten. The cost was legibility — `/plugin` showed `0a878cb66827`, and
  telling whether an install was current, or what had changed since, meant
  comparing SHAs against `git log`. The maintainer asked for real versions.
- **What it costs, and the anchor for it.** With a `version`, Claude Code keys its
  plugin cache on that number: a commit that changes `plugin/` without raising it
  does not reach installed users. That is exactly the kind of rule that drifts as
  prose, so it got an anchor in code: `scripts/check-version.js`, run by
  `.github/workflows/version.yml` on every pull request and push to `main`. It
  fails when `plugin/` changed and the version did not go up, or when
  `CHANGELOG.md` has no `## X.Y.Z` heading for it. Only `plugin/` counts — the
  marketplace ships `./plugin` and nothing else.
- **The version lives in `plugin.json` only**, not also in `marketplace.json`:
  one place cannot disagree with itself.

## The GitHub Project is answered at configuration, "none" included (2026-10-28)

- **Why.** `githubProject` used to be an optional object only `/task-flow
  paperclip` needed. A repository found out it was missing at its first hand-off,
  after the spec and the plan were already written. The maintainer asked for the
  board to be chosen when the repository is configured, with "none" a valid
  answer that simply leaves paperclip unavailable.
- **An answer, not a default.** `null` is "no board"; a missing key is "never
  asked", and `check` fails on it the same way it fails on a missing `docsDir`. So
  every existing configuration is asked once, at its next run - which is why the
  plugin went to 2.0.0.
- **The gate only.** The requirement lives in `check` (`requireGithubProject`),
  not in the `loadConfig` the hooks and renderer share: an unanswered question is
  no reason for run pages to stop rendering.
- **Ids from GitHub, not typed.** `github-projects` lists the boards linked to
  `origin` and `github-project <number>` reads the project, Status field and option
  ids itself, validated against the same closed patterns `send-to-paperclip.js`
  re-checks before each `gh` call - now shared from `config.js`, together with the
  one-visible-line text cleaner, instead of kept in two copies.

## The hand-off names the paperclip project (2026-10-30)

- **The gap.** `send-to-paperclip.js` created the issue with a title, a
  description and an assignee, and nothing else. In paperclip it is the project
  that carries the repository (its workspace), so the issue reached the agent
  with no repository to work in. It only came to light when a second repository
  (motivo360) was configured next to the first one.
- **Optional, not required.** `paperclip.projectId` goes into the issue only when
  set, so an existing configuration keeps working unchanged - hence a minor
  version, not a major one. Making it required would have been a second
  `githubProject`-style breaking change for a value paperclip itself treats as
  optional.
- **A closed shape, never echoed.** It is committed config that ends up in a
  request carrying the board token, so it is checked as a UUID (paperclip's own
  id shape) before anything is sent, and the error names the field, not the
  value.

## `paperclip <issue> [description]`, and a paperclip run stays one (2026-10-28)

- **The gap.** The first version of §0d took `paperclip <n>` and said nothing
  about the description: §2 derives a run's slug from a description and §2a
  finds the idea by that slug, so with only a number the run had no way to find
  its own input. Caught by reading the flow end to end before its first real use.
- **Description optional, the issue title as fallback.** The maintainer's flow is
  PO creates the board item, the idea is refined from it and names `#<n>`, then
  `/task-flow paperclip <n>`. So the text after the number is the description,
  the issue's title stands in when there is none, and an idea file naming `#<n>`
  beats a fuzzy slug match. The title is fetched by the script, not by prose
  calling `gh`, so the same validation of the committed owner/repo applies, and
  it comes back as one line with control and bidi characters removed: it is text
  a third party typed, and the orchestrator reads it.
- **`paperclipIssue` in `state.json`.** A run's mode lived only in what the user
  typed. A paperclip run that stopped for a question in its spec and was resumed
  with a bare `/task-flow` would have carried on into `build` here — the exact
  duplication §0d exists to prevent. Recording the issue on the run makes the
  mode survive any resume, makes the issue number (not a re-derived slug) the
  key that finds the run again, and lets the script refuse a typo'd issue.

## `/task-flow paperclip <issue>`, handing build onward to a separate agent org (2026-10-25)

- **Why it exists.** The maintainer wanted to keep writing specs and plans with
  this session's own methodology and question loop, but have the actual build,
  tests, hardening and review run through paperclip (a separate multi-agent org
  product), wired to a GitHub Project board for visibility across the whole
  flow. Rather than reimplement task-flow's phase machinery inside paperclip, or
  paperclip's org-chart/review-policy machinery inside task-flow, the two run
  side by side on the same task: this session does `idea → spec → plan`,
  paperclip does `build → tests → harden → review` on its own infrastructure.
- **Stops before `build`, on purpose — the one rule change this mode makes.**
  Every other mode (`auto`, attended, `review <PR>`) goes from `plan` straight
  into `build` with no stop there (see "The approval gate, removed" below: that
  stop was deliberately removed for the normal pipeline). This mode needs the
  stop back, but only for itself, and only because there is somewhere else for
  the work to go — it is not a reversal of that earlier decision.
- **`blocked` was reused rather than inventing a new status.** The natural label
  for "this run is not running, and is not done, it is waiting on something
  outside this session" is already what `blocked` means on the run page
  ("stopped - waiting for an answer"), and `render-run.js`, the viewer's feed
  (`feed-logic.js`'s `STATUSES` list) and the Stop hook already handle it
  correctly with no code change. A new status (e.g. `handed-off`) was
  considered and rejected: `STATUSES` in `feed-logic.js` is kept in lockstep by
  hand with the renderer specifically because splitting one concept across
  files drifts (see "Questions as data, and the viewer" below) — adding a
  fourth place that needed updating for a label that was already true would
  have repeated exactly the mistake that section's architecture exists to
  avoid.
- **Verified before choosing to reuse `blocked`, not assumed:** read
  `render-run.js`'s `buildDocument` — its own `isDone` is `state.phase ===
  'done'` alone (not `status`), so a run left at `phase: "plan"` never gets its
  `build`/`tests`/`harden`/`review` phases wrongly ticked off, whatever
  `status` says. The outer `renderAll`'s `isDone` (which *does* OR in `status
  === 'done'`, to decide whether to archive the page) was checked too, which is
  exactly why `status` was set to `blocked` and not `done` — a `done` status
  here would have archived a run that is still, genuinely, in flight elsewhere.
- **The real secret — a paperclip board/agent API token — lives only in the
  fixed `PAPERCLIP_TOKEN` environment variable, never written into
  `.claude/task-flow.json` itself, and config has no say over which variable
  name is read.** An earlier draft let `.claude/task-flow.json` name the
  environment variable (`paperclip.tokenEnv`), reasoning that only the name
  was committed, never the value. A security review caught what that still
  allowed: because the same committed file also names `paperclip.url`, a
  malicious PR could change `tokenEnv` to point at an unrelated, more
  valuable secret already in the environment (not just the paperclip token)
  and `url` to an attacker's host, and the next `/task-flow paperclip` run
  would send that secret there without anyone having approved either change.
  Fixing the variable name removes the "which secret" half of that; the "where
  does it go" half still needed its own fix (next point).
- **`paperclip.url` must be confirmed on this machine before it is ever sent
  a request** (`config.js trustPaperclipUrl`/`isPaperclipUrlTrusted`, a second
  trust file alongside the one `docsDir` already uses, not a shared one — a
  URL and a filesystem path are trusted for different reasons, and growing one
  list from trusting the other would trust more than the person actually
  confirmed). This is the other half of the same finding: even with the token
  variable fixed, a committed `paperclip.url` pointing at an attacker's host
  would still send that one fixed token there on every run until a person
  looks at it — which is exactly the failure mode `docsDir`'s own trust file
  exists to prevent for a filesystem path, so the same mechanism was reused
  for a URL rather than inventing a different one (e.g. a blanket
  "https unless loopback" rule, which would have also broken a real, working
  LAN deployment — see "Operational notes" in the integration's memory file —
  for a different threat model than the one actually found).
- **A second security review, on that same commit, found the trust mechanism
  above still had two holes, both fixed in one pass:** the "not trusted"
  message built a ready-to-run `trust-paperclip` command by interpolating
  `paperclip.url` straight into a double-quoted shell argument — a committed
  config value shaped like `http://host\`$(evil)\`"@x/` would survive that
  quoting if whoever read the message (a person, or an agent that routinely
  pastes a suggested fix-it command into a shell, which describes this
  plugin's own orchestrator) ran it as shown. And the trust comparison itself
  was a raw string equality on the URL, which is its own hole independent of
  the first: `http://192.168.20.5:3100@evil.com/` reads, to someone skimming
  it, as if it starts with a trusted LAN address, but `new URL()` resolves
  the real host to `evil.com` — a person could confirm what they read as the
  LAN address while actually trusting an attacker's host. Fixed by adding one
  function, `config.js parsePaperclipOrigin`, that every one of these call
  sites now goes through: `new URL()` (never a regex, never a raw compare),
  `http:`/`https:` only, no username or password component allowed at all,
  and only the resulting `origin` (scheme+host+port, nothing a path or query
  could hide a difference in) is ever stored, compared, shown to the person,
  or used to build a message — the raw value never reaches a message this
  process prints, closing both holes with the same fix rather than patching
  the quoting and the comparison separately.
- **Does not close the loop back from paperclip.** Pulling paperclip's decision
  history into this run's own log when its PR merges, and resuming anything in
  this session, is explicitly out of scope for the first version — paperclip's
  own "Decisions"/`ask_user_questions` interaction mechanism was verified, in a
  real test run, to pause correctly on a genuinely ambiguous requirement and to
  auto-wake the build agent once a human answered through its normal chat, with
  no extra paperclip-side engineering needed; task-flow does not yet read any
  of that back.

## The approval gate, removed (2026-10-15)

- **The maintainer asked to stop being stopped.** The gate's "no run in
  progress" refusal kept surfacing on ordinary, outside-the-pipeline edits
  (markdown through an `EnterWorktree` path, for one), and the `plan → build`
  pause itself was friction he no longer wanted on every run — he wanted
  `/task-flow` to run its phases straight through, with the run pages and
  `metrics.jsonl` still updating as before. Explicitly scoped before the
  change: keep the harden/review ask (§4c step 2) as the one remaining planned
  stop; accept losing the gate's anti-self-approval guard, since there is
  nothing left to self-approve once nothing blocks on `approvedBy`.
- **`gate.js` and its `PreToolUse` registration are gone**, not merely
  disabled — `hooks.json` now ships only the `Stop` hook. `TASK_FLOW_GATE=off`
  stays as `stop.js`'s own escape hatch (it already shared the name before
  this change).
- **`approvedBy`/`approvedAt` stay in `state.json`**, written automatically at
  `plan → build` (§5) with no question asked, in every run, attended or auto —
  the transition now behaves the way auto always behaved at this step. The
  fields are a record of which mode a run was in (for the run page's "approved
  by" line), never permission: nothing reads them to decide whether to
  continue.
- **Performance moved into the harden/review ask (§4c step 2)** rather than
  disappearing or becoming its own new stop. It used to be asked at the gate,
  bundled with approval, specifically so there was "no planned stop between
  approval and PR"; with the gate gone, bundling it where the one remaining
  stop already is keeps that same property — still exactly one pause in the
  whole pipeline — instead of quietly dropping the feature or adding a second
  pause right after planning.
- **What this gives up.** The gate was a guardrail against a careless `Write`
  starting code before a human looked at the plan, not a security boundary
  (Bash always bypassed it). Removing it means that guardrail no longer
  exists, by the maintainer's own choice — it does not mean a determined agent
  could not already get around it.

## `ponytail` and `caveman`, assumed installed (2026-10-15)

- **Loaded at the start of the run, and in every subagent's brief**, not left
  to whatever the invoking session happens to have configured. Before this,
  the maintainer's own build/harden output stayed lean only because his
  account has a `ponytail` `SessionStart` hook running everywhere — that is
  per-account, not a property of task-flow, so a run on a different machine
  got none of it. Making both an explicit, assumed dependency means every
  installation behaves the same way, not just this one.
- **No silent fallback.** A run that cannot load either plugin says so in one
  line and stops, the same posture as a missing `agent-skills` install —
  task-flow does not quietly degrade to a different behaviour when a plugin
  it depends on is absent.
- **Ponytail governs the diff, caveman governs the prose, and neither crosses
  into the other's territory.** The artifacts' own required shape (specs,
  plans, the PR body, the language table's labels) stays exactly as §6/§8/§0
  already specify — caveman compresses the orchestrator's and subagents'
  status lines and reports, not the documents written to the docs folder.
  Ponytail's own "when not to be lazy" list (input validation, error
  handling, security) already excludes exactly what §4a and §4b require, so
  the two were never in tension.

## Deciding alone, and saying so

- **Every open question goes through a loop first.** Code questions are decided by
  the run on fixed criteria — protect the application, performance, best practices,
  clean code, KISS, DRY, YAGNI, no premature optimisation. Business questions are
  checked against the documents, task list first, with a second opinion from another
  agent; only what survives goes to the user.
- **Five rounds, rising effort, same model.** A subagent's effort comes only from its
  agent file, so there are five agent files, `second-opinion-low` to `-max`,
  identical but for `effort`.
- **Code decisions are logged ⚠️, not 🔹.** They do not count toward the three, but
  the user audits every one of them.
- **Only questions the loop could not settle count toward the three**, and in an
  auto run such a question parks its task instead of stopping the run — until
  nothing but pending tasks is left, because a PR without them would drop approved
  scope.
- **One questions file per run**, moved to `resolved/` once every item is answered.
  What sits directly under `questions/` is, by construction, only what still waits
  on the user. The move never overwrites another file of the same name, and never
  happens while the run is still building.

## Keeping the work small and visible

- **A fresh subagent per phase**, because a `/clear` between phases is what was
  wanted and an agent cannot clear itself mid-run.
- **The review is the `code-reviewer` persona**, split by area and run in parallel,
  with every blocking finding required to carry a concrete failure scenario that is
  checked before it is accepted.
- **Positive and negative tests on everything**; corner cases are added by the
  user as they show up in real use, not invented.
- **No task above 8 planning-poker points**, measured in joint time — the user's and
  the agent's together, never either alone. Long auto runs with very large tasks were
  hard to understand afterwards; smaller tasks are the ones both sides understand the
  same way. A task above 8 is split before the spec; splitting sizes the work, it
  does not cut it.
- **The security auditor and the reviewer run at low effort.** A published guide on
  getting the most out of recent Claude models relayed one tester's report that the
  lowest effort caught more bugs with fewer false alarms. That is a report, not a
  benchmark, and extending it to the security auditor is this pipeline's own bet —
  to be kept or reverted by what the first runs measure.
- **A message mid-run is folded in, not a restart**; the plan carries its own
  checklist and a discovered-tasks section; every brief says answered decisions are
  settled; every subagent reports what it could not confirm.
- **The spec body follows GitHub spec-kit's template, not
  `agent-skills:spec-driven-development`'s own.** The skill's default template
  (objective/tech stack/commands/project structure/code style/testing
  strategy/boundaries) answers questions this repository already answers once in
  `CLAUDE.md` and `.claude/task-flow.json` — repeating them per spec was waste.
  spec-kit's shape (prioritized, independently-testable user stories with
  Given/When/Then acceptance scenarios, numbered functional requirements with
  `[NEEDS CLARIFICATION: …]` markers, edge cases, measurable success criteria)
  is aimed at the part that actually varies per task. The skill's own "External
  spec tools" clause exists precisely so a project can swap in a format like this
  without forking the skill — so the template moved into the spec brief (§6), not
  into a vendored copy of the skill, keeping §1's "never a copy of the same skill
  that happens to sit in a repository" rule intact. `NEEDS CLARIFICATION` markers
  feed this command's own question loop (§3); spec-kit's separate `/clarify` step
  was deliberately not adopted, to avoid a second, competing clarification
  mechanism.

## The run page

- **Generated, never written.** A dashboard the agent updates by hand drifts the
  same way prose rules do, and a stale dashboard is worse than none because it is
  believed.
- **Rendered on every write to `state.json`**, with the Stop hook as a backstop for
  every run — including blocked and finished ones. A backstop that only rendered
  running runs left exactly the page people open, the one parked on a question,
  stale.
- **Ticks come from the plan's own state lines**, not from the cursor alone: a
  cursor parked on a discovered task (a list item, not a heading) once made a page
  show every task unticked while the plan held them all ticked.
- **Skipped and pending tasks are counted out.** Without `skippedTasks`, cancelled
  tasks read as done the moment a run closed.
- **Everything taken from `state.json` is text, not markup.** It is written by agents
  and edited by hand, and the page is read as generated truth, so no value from it
  may forge a heading, a link or a status line.
- **The task list follows every phase change, and the Stop hook checks it** — only
  the file's modification time, never its content — because whoever owns the task
  list reads it, not the PR, and the prose rule to update it was the one that got
  forgotten.

## A repository is untrusted input

A security review before the first public release looked at the plugin the way
an attacker would: someone who can commit to a repository the user later clones and
opens. The hooks run on every turn of every conversation there, so anything they
read from the repository is an input, never a fact.

- **A `docsDir` outside the repository needs the person's trust, per machine.** The
  Stop hook writes and deletes run pages under it on every turn; a committed
  configuration could otherwise point that at any folder, or at a network share that
  Windows would contact with the user's credentials. The trust is a project/folder
  pair kept in the home folder, so repointing `docsDir` needs trusting again, and
  network paths are refused outright.
- **Only folder variables expand.** The expansion is printed in messages the model
  reads, so an arbitrary variable was a way to show it a secret.
- **The renderer only deletes pages it generated**, and matches its own page names
  exactly: a suffix match let one run's name swallow another's.
- **The gate judges an edit by its result.** Checking the new text alone missed a
  key split across the old and new text, an escaped key, a renamed key and a
  non-string value; replaying the edit and parsing the file catches them all at
  once. Only an unfinished run's approval counts, because `state.json` stays in the
  repository and an old approval would otherwise keep the gate open for good.
- **Markdown that is instructions is not documentation.** Commands, agents and
  skills under a `.claude` folder, and a `CLAUDE.md` outside the project, need
  approval like code; the harness's own memory and plan folders do not.
- **A link is never "inside".** Containment was checked on the text of a path, and a
  committed link (a junction on Windows) makes an inside-looking path land anywhere.
  Links are detected without following them, so their target is never touched.
- **The hooks never echo `state.json`.** What a hook prints with exit 2 is read by
  the model as something to act on; a run is named by its folder, and phases and
  cursors only when they have the expected shape.
- **The gate fails closed on its own bugs too.** Exit 1 is a non-blocking hook error,
  so an uncaught exception would have let the write through.

## Questions as data, and the viewer

A run's questions used to be a markdown page the agent wrote by hand. The only
thing a machine could read in it was a checkbox: no id per question, no options, no
answer as a field. That was enough to count what was open, and not enough for the
user to answer anywhere but the conversation - which meant finding the one session,
among several, that was waiting on them.

- **The questions are data, and the page is generated.** `questions.json` beside
  `state.json` holds them; the renderer writes the page, for the same reason it
  writes the run page: a page transcribed by hand drifts, and a stale page is
  believed. It lives in `stateDir` because the first questions come in the spec,
  before approval, and the gate blocks every non-markdown write until then - the
  gate lets exactly `<stateDir>/<run>/questions.json` through, like `state.json`.
- **The renderer checks the file, and never overwrites a page written by hand.** An
  invalid file leaves the previous page alone and fails the render loudly, even with
  `--quiet`, so the agent sees it. A hand-written page holds answers nothing else
  holds; runs that started with one keep it. Answers are escaped rather than
  stripped: they are the user's own words.
- **The viewer never touches the documentation - not even to read it.** It is a local
  page over every project's runs. Rather than give it a path into projects and docs
  folders, task-flow leaves it a summary per project in a folder outside all of them
  (the feed), and the viewer reads nothing else. It writes only answer files in its
  own folder; task-flow takes them in (`answers.js consume`) at points of its
  choosing. One writer per file, so nothing is ever merged.
- **An answer is data, never an instruction.** Whoever can write a file in the
  answers folder can put text in front of the model. So a submission is checked
  against a closed shape and the run as it is - the right project and run, open
  questions only, a choice among the options, bounded text without control
  characters, no field beyond an answer - by one function, which the viewer also
  runs before it writes. What reaches the model sits inside a block marked as data.
  Nothing on the viewer's path can approve a run.
- **Answers are taken between tasks, never inside one.** An answer changes what a
  task should do; folding it into a task half built mixes two intentions in one
  commit. On resume, at every cursor move and at every phase boundary is enough.
- **A stopped run waits for the viewer in the background, after it is `blocked`.** A
  background command that finishes wakes the session; the Stop hook only pushes a
  `running` run, so writing `blocked` first is what lets the turn end cleanly. The
  wait only wakes for a submission `consume` would take: one it would refuse would
  otherwise wake the session again and again. `claude -p` does not wake on a
  background command, so the end-to-end probes cannot show it; an ordinary session
  has to.
- **The home view lists open runs, not every run.** Long-lived projects finish
  many runs, and a page that keeps listing them all buries the ones that still
  need the user. A finished run (`status: "done"` and nothing waiting on it) is
  left off the home view entirely instead of being dropped in with the open
  ones. (An earlier version folded it into a collapsed "finished" accordion per
  project instead, reachable in one click since its PR link and branch are
  still worth finding - dropped after the user asked to see only the open
  runs; if this is revisited, the run's own page and its docs `runs/finished/`
  folder are still there.) A finished run that still has something waiting on
  it (feed-logic.js `waitsOnUser`) stays in the open list - being done is not
  the same as being closed out.
- **The panel became a static page with no server at all.** It ran a small local
  HTTP server (loopback only, a per-user token, Origin and Host checks, a
  scheduled task to start it at logon) so a browser page could ask it for the
  feed and post answers back. That server was a genuinely small attack surface,
  but it was still a Node process the user had to trust was running, restart
  after an update, and notice if it started eating resources - exactly what
  happened: the user asked to remove it and have the same thing "with no
  install, nothing running in the background". The answer is `plugin/viewer/`:
  `index.html` opened directly (`file://`, no server), reading `<home>/feed/`
  and writing `<home>/answers/` through a folder the browser's own File System
  Access API grants it once (`showDirectoryPicker`, remembered in IndexedDB).
  Two things had to be proven, not assumed, before building it:
  - **`showDirectoryPicker` needs a secure context, and `file://` counts as
    one** in Chromium (confirmed with a real headless Edge/Chrome instance,
    `tests/viewer.smoke.js`, not just documentation) - so the picker works with
    no server to serve the page over `https://` or `localhost`.
  - **`fetch()` of a local file, and any `type="module"` script, are both
    refused outright over `file://`** ("Cross origin requests are only
    supported for protocol schemes: http(s)..."), even for a sibling file in
    the same folder. So nothing in `plugin/viewer/js/` uses `import`/`export`
    or `fetch`: every file is a classic `<script>` attaching its exports to one
    global, `window.TFV` (see `js/dom.js`'s own comment), each wrapped in its
    own IIFE so two files naming the same local do not collide in the page's
    shared global scope, and the i18n dictionary is a plain JS file
    (`js/i18n-en.js`) instead of a JSON file fetched at boot.
  The feed and answers contract did not change - same folders, same file
  shapes, same `answers.js consume` - so this is a UI-layer swap, not a new
  design: `plugin/viewer/js/feed-logic.js` is `feed.mjs`'s validation logic
  (parseFeed, cardsFor, and the run's `questionsSource` summary server.mjs used
  to compute) ported to have no Node dependency, kept in lockstep with
  `scripts/questions.js`'s own validator by hand rather than shared - there is
  no package a Node CLI script and a page opened by double-clicking a file can
  both import. Drafts (an answer being typed, not yet sent) moved from a file
  the server kept to `localStorage`: simpler, and it needed no cleanup step the
  server no longer exists to run.
- **`CLAUDE_PROJECT_DIR` is not trusted blindly against `payload.cwd` any more.**
  Both hooks tried `CLAUDE_PROJECT_DIR` first because it is meant to be a stable
  anchor for the session's project root. But a background session that isolates
  its edits with `EnterWorktree` keeps that env var pointing at the original
  checkout for the whole session - it does not follow the worktree - while
  every real tool call, and `payload.cwd`, correctly target the worktree. An
  approved, running run then lived only under the worktree's `stateDir`, which
  the stale env var never looked at: `gate.js` blocked every write forever
  ("no unfinished run... has approvedBy filled"), and `stop.js` saw no running
  run at all and let the turn end. Both hooks now look for positive evidence
  before trusting `CLAUDE_PROJECT_DIR` over `payload.cwd`: `gate.js` checks
  which of the two candidates actually contains the file this call is writing;
  `stop.js` checks which of the two actually has a running run under its
  `stateDir`. Either can still win - this is not "prefer cwd", it is "prefer
  whichever one the evidence points at" - so the ordinary case (both point at
  the same project) is unchanged.
- **`gate.js`'s worktree fix above only covered a sibling worktree.** This
  harness's own `EnterWorktree` tool does not create a sibling directory next
  to the project - it nests the worktree *inside* it
  (`.claude/worktrees/<name>`). A file written there is a genuine subfolder of
  the original checkout, so it sits under both `CLAUDE_PROJECT_DIR` and
  `payload.cwd` at once. The old condition - prefer `cwd` when the file is
  under it *and not* under `CLAUDE_PROJECT_DIR` - was written for the sibling
  case, where only one candidate ever contains the file; for the nested case
  that second half is never true, so the gate stayed stuck reading the outer
  checkout's `state.json`, where the approved run never lived, and blocked
  every write in the worktree forever. `gate.js` now prefers whichever
  candidate's normalised path is *longer* when both contain the file: a path
  inside another path is always the longer string, so the worktree - being a
  subfolder of the outer checkout - wins without a second, worktree-specific
  branch. The sibling case is unaffected, because there only one candidate
  contains the file in the first place, and the ordinary no-worktree case is
  unaffected too, because both candidates then normalise to the same path and
  their lengths tie.
- **Path length alone was not evidence of authorization - it let an
  unconfigured subfolder impersonate the project.** The longer-path rule
  above picked `cwd` whenever its path was longer and contained the written
  file, with no check on what `cwd` actually *was*. Any plain subfolder of an
  opted-in project - no `.claude/task-flow.json` of its own, reachable by a
  scratch directory, another tool, or `payload.cwd` steered by anything
  untrusted - is also a longer string than the project root and also
  contains whatever file is written inside it. Preferring it made that
  subfolder "the project"; `stateDirOf()` on a directory with no config
  returns `null`, and the gate's own "this project never opted in" exemption
  (`if (stateDirRaw === null) allow()`) then let the write through with no
  approval check at all - even while the real, outer project had an
  unapproved run sitting unfinished. That is not a refinement of the
  worktree fix, it is a hole the fix opened: an authorization check decided
  by string length. `gate.js` now requires `cwd` to resolve its own valid,
  non-null `stateDirOf()` before it is even a candidate to prefer; only once
  both `cwd` and `CLAUDE_PROJECT_DIR` are real, configured projects does path
  length break the tie. A genuinely nested `EnterWorktree` checkout keeps its
  own copied `.claude/task-flow.json`, so it still passes and still wins the
  tie-break as before; a bare subfolder with no config now falls back to
  `CLAUDE_PROJECT_DIR`, whose approval state correctly governs since the file
  is still inside it either way. The ordinary no-worktree case is untouched.

## Gate: say "no run in progress" instead of "approve the plan"

An edit made after the last run had finished (ad-hoc work in a repository that
has `.claude/task-flow.json`) was blocked with "Ask the user to approve the
plan". There was no plan: every run was `done`. The agent was sent looking for
an approval that could not exist. `gate.js` now tells the two cases apart: with
no unfinished run it says there is nothing in progress and names the ways out
(`/task-flow <task>`, or the user setting `TASK_FLOW_GATE=off`); with an
unfinished, unapproved run the original message is kept. Only the text changed -
what is allowed and what is blocked is identical - and the text is fixed, so it
still never echoes anything read from a `state.json`.

## Run health is measured by code, once, and is only information

A run that goes wrong in a way nobody sees is the usual failure of a system made
of model calls: nothing crashes, the numbers just get worse (retries creeping up,
tests red on the first run, reviews finding more). Without a measurement the only
way to notice is to read the transcripts. So each closed run now leaves one row of
numbers, and its page gets a "Run health" section comparing it with the project's
own recent runs.

- **Code, not a step of the prose.** The measurement is `scripts/metrics.js`, called
  from `renderAll` when a run closes. A "now measure the run" step in SKILL.md would
  have drifted like every step that depends on the orchestrator remembering it
  (see the render rule in §8, which exists for the same reason). The orchestrator
  takes no new action: it writes six fields it already knows (`startedAt`,
  `phaseLog`, `health.*`) at the moment the fact happens, and the code does the rest.
  Nothing is reconstructed at the end.
- **Tokens come from the transcripts, deduplicated by `requestId`.** Summing every
  usage line over-counted (measured: one API request is written to more than one
  line). The transcript format is not a contract, so when it changes the row says
  `tokens: null` with a reason instead of a wrong number.
- **Only information, never a gate.** With a handful of runs and tasks of very
  different size, a threshold produced false positives; a gate that cries wolf
  gets switched off, and a measurement that can block a run is a new way for a run
  to fail. So it blocks nothing, a failure of it never fails the run or the render,
  it is bounded to a few seconds (the Stop hook has 15) and `TASK_FLOW_METRICS=off`
  disables it. For the same reason **no hook enforces it**: the hooks exist to stop
  drift that costs something (unapproved code, a turn ending mid-run), and a missing
  or wrong health field costs one number on one page. The fail-closed/fail-open
  asymmetry of the two hooks is untouched.
- **The project's own median, not fixed limits.** A deviation is shown against the
  last runs of the same project and model, not against a number picked in advance.
- **What is a guess.** The baseline size (8 runs), its minimum (5) and the 50 %
  and margins used to call something a deviation were picked, not measured. They
  are named constants at the top of `metrics.js`, not configuration, and should be
  checked against at least five real measured runs before anyone trusts a
  "deviation" label; changing them is a decision to ask about.
- **Everything read is untrusted.** `state.json`, `metrics.jsonl` and the
  transcripts are written by others: every field is read in a closed shape and a
  wrong one is dropped, never echoed and never thrown. The honest limit: someone
  who can write `metrics.jsonl` can make one run's measurement disappear or say
  something else. That is by design; it is a local file of numbers, not evidence.
- **`.gitignore` is the user's.** The history lives per project in
  `<stateDir>/metrics.jsonl` and is not ignored by default (the repository has no
  `.gitignore`, and `state.json` is a committed file by design). It holds numbers and
  closed names only, and is written after the PR is open, so it never enters the PR
  of the run it measures. `metrics.js` never edits a `.gitignore` or runs `git add`;
  SKILL.md tells the user they may ignore the file.

## Each loop is measured: a start event by code, a result by the orchestrator (2026-11-27)

The run-health row measures a run as a whole, and its split by phase did not work.
In the `metrics.jsonl` rows the idea behind this change looked at on 2026-11-27 (30 by
its count, across projects; this repository's own 4 rows, re-measured for the spec,
had every token in `other`), the tokens fell almost entirely into `other`, because a token was given a
phase from `phaseLog`, which the orchestrator writes as prose tells it to; and the
outcome fields (tasks, review, harden, questions) were missing in about two runs of
three for the same reason. So each loop — one execution of one agent — now gets a
row of its own in `<stateDir>/loops.jsonl`, the same shape for task-flow and
paperclip.

- **The start is written by code, not by prose.** Only the moment a subagent starts
  knows which run, phase and task it serves, and a step "write down what you just
  spawned" is the kind of prose that failed above. The SubagentStart hook already
  runs then, so it writes the event (`metrics.js appendLoopEvent`, the one writer);
  no new hook. A SubagentStop hook was not added: the transcript
  `agent-<id>.jsonl` already holds what it spent, and the close joins the two.
- **`agent_id` is the key.** It is the transcript's file name (measured by
  `tests/loops.e2e.sh`: every start event had its `agent-<id>.jsonl`, background and
  synchronous subagents alike, on Claude Code 2.1.332), and the `Agent` tool's result
  carries it to the orchestrator. Phase + task + round is not unique: the security pass of
  task N runs beside the build of N+1, when the cursor already says N+1. For that
  case the phase and task of the result win over the start's.
- **The effort comes from the transcript.** Every `assistant` record of a subagent
  carries an `effort` field (measured: all of them, and equal to the `effort:` of the
  plugin's own agents). Taking it from the agent definitions alone would have left
  every `general-purpose` phase agent `unknown`; the definitions are the fallback.
- **The result is the orchestrator's, in a closed shape.** A transcript does not
  say whether a task must be redone or how many Critical findings a review held,
  and parsing an agent's report would treat untrusted text as data. So the
  orchestrator records it (`metrics.js loop-result`, SKILL.md §1b) in closed
  values, and nothing it passes is echoed back.
- **The Stop hook asks for a missing result, at most twice — not a gate.** The
  result is prose again, so it gets an anchor: once the run has moved on from the
  phase or task a loop started in and the loop still has no result, `stop.js` keeps
  the turn going with the ids and the command. Two pushes per set of ids, then it
  says it gives up and decides as it would have without the check; every failure
  is "nothing to ask for". A missing result costs one cell of a table, and a
  measurement that can lock a session is a new way for a run to fail.
- **The run's time row is computed, one row for the whole run.** Hours measured by
  hand were the one number of a run nobody could check. `metrics.js time` ports the
  rule of the `session-time.ps1` the wiki used, over the orchestrator's own
  transcripts only — loops run in parallel, so their durations overlap and never
  add up to the hours. One row for the run window, in the plan's table: the split
  by phase is already in the "Loops" section and the PR summary, so nothing is
  billed twice (decisions Q4, Q5 of the run `medicao-por-loop`).
- **The PR summary is written when the PR opens.** The PR body is written then and
  the review is already over; agents never merge, so "at merge time" reads as
  "visible when the merge is decided" (Q3).
- **Tokens, never money, on the task-flow side; paperclip's cost in USD.** A price
  table goes out of date and would print invented numbers. The only cost recorded
  is the one a source reports: paperclip's API reports US dollars (`costUsd`,
  measured), so it is kept as USD cents with its unit, never converted with an
  exchange rate — that would be the price table again (Q1, Q7). Paperclip reports
  no model, so `model` stays empty rather than guessed from `adapterType`.
- **Paperclip is collected by hand.** A paperclip run never reaches `done` here,
  and nothing of task-flow runs at the merge, which is always the user's. A timer
  on another machine was rejected in the idea. So `metrics.js paperclip --issue N`
  is run when wanted, and is idempotent (Q2). `send-to-paperclip.js` now keeps the
  issue's id as `paperclipIssueId`, so the collector never reads `outcomeNote`'s
  free text to find it. Nothing was added to paperclip's own `AGENTS.md`: prose
  there had already failed once.
- **The backfill is explicit.** The transcripts of earlier runs already exist, so
  `metrics.js backfill` turns them into rows (`backfill: true`, `unknown` where the
  run or phase cannot be told from time alone) — only when run by hand, never on a
  render, because a render must stay a few seconds and a guess written once sticks
  (the first row of a key wins).
- **Same trust model as the run-health row.** Events, rows, transcripts, `meta.json`
  and the API's responses are untrusted input: closed shapes, nothing echoed, and
  every failure fails open. `TASK_FLOW_METRICS=off` switches all of it off. The
  files live in `stateDir` and may be versioned; the user decides, through their own
  `.gitignore`.
- **Anchored in code by `tests/metrics.docs.test.js`**, which fails when SKILL.md
  stops naming the commands and flags `metrics.js` accepts, or the files they write.

## The Stop hook stays silent while a background task runs (2026-11-28)

The orchestrator spawns most of its subagents in the background and then has
nothing to do but wait. Ending the turn is the right move then, and the Stop hook
pushed it anyway: the run was `running`, so up to three pushes came, each one a
visible hook block in the session, each answered with a useless status line, and
the third made the hook give up on a run that had never been stuck — the budget
meant for a run that stopped working was spent on one that was waiting.

- **What Claude Code tells a hook was measured first.** `tests/subagent-stop.e2e.sh`
  starts real sessions with a background subagent that succeeds, one that fails
  (the API refuses its model), one stopped with `TaskStop` and one whose session is
  killed by force. On Claude Code 2.1.332 (Windows 11, Git Bash; two full runs, the
  same facts) it measured: the Stop hook fires while a background subagent is still
  working, and its `agent-<id>.jsonl` already exists by then; the end of the
  subagent — on success and on error — wakes the orchestrator for a new turn by
  itself; `--resume` keeps the `session_id`; SubagentStop carries the same
  `agent_id` as SubagentStart, but it fired **only** for the subagent that
  succeeded — not for the error, not for `TaskStop`, not for the killed session;
  and the Stop payload carries `background_tasks`, which lists the subagent with
  `status: "running"` while it works and is empty once it is done.
- **No SubagentStop hook.** The plan written before the probe recorded an end event
  from a SubagentStop hook and let the Stop hook wait while a loop had a start and
  no end. The probe showed SubagentStop fires only when a subagent ends well, so
  every loop that failed, was stopped or died with its session would have stayed
  "in flight" for ever, and the plan needed a freshness limit and a waiting command
  on top just to undo that. The 2026-11-27 sentence "A SubagentStop hook was not
  added" above stays true, and now has a second reason.
- **`background_tasks` instead.** It is Claude Code's own view of what is still
  running, so it covers every way a task ends, with nothing for this plugin to
  write, keep or expire. While it lists a running task, `stop.js` exits 0 in
  silence, without touching the stop guard (a wait is not a push that made no
  progress, so it must not count towards giving up), and the `loop-result` ask
  leaves those ids out, because their results are not due yet. Any background
  task counts, not only a subagent: the end of any of them wakes the session, and
  the type field was never measured, so filtering on it would be a guess. It does
  not depend on `TASK_FLOW_METRICS`: the earlier design read events the
  measurement writes, this one reads Claude Code.
- **The payload is input this hook did not write.** Only an own `background_tasks`
  array is read, only its first 64 items, and an item counts only as a plain object
  with an own `status` exactly `"running"` and an own `id` in the agent-id shape.
  Nothing of it is echoed. Any error leaves the set empty and the hook pushes as it
  did before it read the list — it fails open towards today's behaviour. A forged
  "running" item gains no more than the session without the hook, which is what the
  hook already gives after three pushes.
- **The orchestrator's half is prose.** SKILL.md §5 tells it to end the turn with no
  text while a subagent works in the background and there is nothing else to do,
  and to wait for the completion notice; §1b says a loop still running is not asked
  for. The Stop hook's last message also stopped naming the approval gate, removed
  long before; the stops it lists are the ones SKILL.md has.
- **Anchored in code by `tests/stop.test.js`** (the silence, the filter and hostile
  `background_tasks` payloads) and by `tests/skill-rules.docs.test.js` and
  `tests/metrics.docs.test.js`, which fail when the §5 and §1b sentences or this
  section go.

## The Low findings: accepted limits, and the §4c rule (2026-11-28)

Runs #5, #6 and #7 left 13 Lows, each written only in the `_log.md` of the plan
whose harden found it. None reached the backlog: no rule sent a Low anywhere else,
so a Low was found again only by whoever reread an old log. Run
`corrigir-achados-low` confirmed all 13 in the code, fixed ten (A1-A9, A13) and
recorded the other three here, where whoever touches the code finds them.

**Accepted limits.** Each stays as it is, for the reason given:

- **A10 · `backfill` also measures sessions that are not task-flow ones, and mixes
  two projects with the same slug.** By design (RF-050): `backfill` is a manual
  command for subagent transcripts that have no row yet, and it reads every one in
  the project's transcript folder, task-flow or not; two projects whose paths
  encode to the same transcript folder under `~/.claude/projects` (`C:\a-b` and
  `C:\a\b` both become `C--a-b`) can land in each other's rows. Filtering by `cwd` was weighed and not
  done. Kept and documented, decided by Telmo.
- **A11 · The paperclip token goes in clear when the confirmed origin is
  `http://`.** The user confirms `paperclip.url`, and an `http://` one is their own
  choice about their own server; `metrics.js paperclip` and `send-to-paperclip.js`
  send `PAPERCLIP_TOKEN` to that trusted origin only. That is the existing trust
  model; refusing `http://` was weighed and not done. Kept and documented, decided
  by Telmo.
- **A12 · The hook timeouts** (Stop 15 s, SubagentStart 5 s, in
  `plugin/hooks/hooks.json`). Information, nothing to fix: both hooks are written to
  fail open, so neither one is a gate a timeout could close.

**A Low left unfixed goes to the `tasksFile` (§4c).** Because the 13 Lows piled up
in logs, §4c now has the harden close write one `tasksFile` entry per Low it leaves
unfixed, with the link to the `_log.md` that records it, in the status "to do" of
the project's language — not `IN PROGRESS`, because nobody is doing it. Only the
security-harden Lows: the review's optional findings and nits keep §4d's
`backlogFile` ("Lows only", decided by Telmo). `tests/skill-rules.docs.test.js`
fails when the rule leaves §4c.

**The `*.jsonl` name exception holds only for a link (2026-11-29).** Task #9, the
first Low the §4c rule sent to the task list: the renderer dropped every refused
`stateDir` entry named like `metrics.jsonl`/`loops.jsonl` or their `.lock`, so a
real run folder called `x.jsonl` whose `state.json` was refused vanished from the
skipped list and the feed instead of showing as broken. The exception now also
needs the entry itself to be a link (`crossesLink`, one `lstat`, an error counting
as not a link), so a real run is never hidden; run `achado-9-pasta-jsonl`.

**Why each behaviour changed.** A clone chooses everything under `stateDir`, so:

- **One capped `state.json` reader, no link (A4).** `config.js` `readRunState` is
  the only reader for `runningRuns`, the Stop hook's `readRuns` and the renderer
  (pages and feed): a plain file by `lstat`, no link between `stateDir` and it, at
  most `MAX_STATE_BYTES`, a plain JSON object, answered with a closed code and never
  the file's text. Before, the hooks followed a junctioned run folder and the
  renderer put the parser's message, which quotes the file, in its skipped list.
- **A guards folder that is a link is refused (A8).** `~/.claude/task-flow-guards`
  is `lstat`-ed before and after it is made; anything but a plain folder throws one
  fixed text and the turn ends without a push. A junction used to send the guards
  to its target, and a dangling one put the home path on the stderr the model
  reads. The probe's `unguard.js` deletes nothing through a linked folder.
- **Ids only from this session's transcripts (A7, Q1).** `loop-events.jsonl` is
  repository data, so a clone could commit ids and have the Stop hook push the
  orchestrator to record loops it never ran. An id now counts only when
  `agent-<id>.jsonl` is a plain file in the session's own `subagents/` folder beside
  the payload's `transcript_path`; no valid path, no id. At most 200 are checked per
  turn, so the ask can only shrink.
- **`--project-dir` in the printed command, with refused characters (A1).** Without
  it `loop-result` fell back to `CLAUDE_PROJECT_DIR`, which in a worktree session
  names the original checkout. The flag carries the folder the hook chose, and is
  left out, with nothing of the path printed, when the path is relative or holds a
  control, format or bidi character, a line or paragraph separator, a quote, a
  backtick or a dollar sign: the model reads the command as text to run.
- **A loop cut by the close's deadline is not written as `timeout` (A2, Q2).** The
  first row of a loop key wins and is never written twice, so a `timeout` row
  written only because one close ran out of time hid the loop's numbers for ever.
  A cut loop gets no row; `close --slug` on an already-closed run measures the
  loops with no row yet, and the page says how many are left. A `timeout` from a
  fixed ceiling with time left keeps its row: repeating would not change it.
- **The append lock, and a cap that counts the write (A9, A13, Q3).** `appendLine`
  refused only a file already past its cap, and nothing serialised writers, so N
  SubagentStart hooks at once could each see room and all write. The cap now counts
  the bytes about to be written, and a capped file is written under `<file>.lock`
  (`O_EXCL`, a random token, `busy` after 250 ms). `loops.jsonl` got a cap, the
  4 MiB tail its reader sees. A lock untouched for 10 s is stale and taken away, and
  the age is an absolute difference, so a lock planted with a future mtime counts
  as stale too instead of answering `busy` for ever. The ceiling left (a holder
  suspended past the stale age) is named in a `ponytail:` comment at `takeLock`.
- **`read-failed` instead of partial hours (A3).** A listing that threw half-way
  returned the files seen so far, and `time` printed fewer hours as if measured. It
  is now the closed code `read-failed`.
- **One run window (A6).** The page and the summary filtered loop rows only by the
  run's start, so a planted row with a later `startedAt` counted. `runWindowOf` and
  `inRunWindow` are the one window — `startedAt` to `phaseChangedAt` once done, else
  to now — for the summary, the page and the count of loops still to measure.
- **The page note without the plugin path.** The note first printed the absolute
  `metrics.js` path; the page lives in a synced, shared docs folder, so that put the
  local user name in it and went stale on the next plugin update. It prints
  `metrics.js close --slug <run>`.
- **`writeAtomic` keeps the mode, on POSIX only (A5).** The rename put a fresh file
  over the old one, so a trust list tightened to `0600` became readable again on
  the next write. The old file's permission bits go onto the temp file first, from
  a plain file only; on Windows `chmod` touches only the read-only bit, so nothing
  is copied there.

**The three Lows of the standing-answers run, closed (task #12, 2026-12-05).** Run
`respostas-permanentes-por-projeto` (Q16) left six Lows; PR #15 fixed three. The
other three, decided by Telmo where there was a choice:

- **Words with «, » and · are kept, escaped.** The reader refused them because the
  three characters delimit an entry's fields, so a PT-PT answer that quoted with «»,
  as most do, never became a standing answer. The words now carry `\«`, `\»` and
  `\·`, and the reader gives back the exact words. An escaped `·` has no space right
  before it, so it never forms the `" · "` the fields are split on; an escape cannot
  add or move a field. Only the words take escapes: the rule is the orchestrator's
  text and is written without them. A backslash right before the closing quote is
  read as itself when nothing else fits, because a page written before the escapes
  could end the words with one (`«C:\temp\»`) and would otherwise lose that entry on
  the upgrade (found by the security review). An exhaustive test runs every string
  of up to five characters of `a`, space, `\`, `·`, `«` and `»` through the writer's
  escaping and the reader: none is misread or moves a field. Swapping the characters
  for look-alikes was the other option: simpler, but the words would no longer be
  the user's.
- **A word that mixes alphabets is suspicious.** `ԝԝԝ.evil.com` (Cyrillic ԝ) or
  `mаilto:` (Cyrillic а) passed every ASCII pattern, and NFKD does not fold a letter
  of another script. A word, not a field, with Latin letters and Cyrillic, Greek or
  Armenian ones now marks the entry suspicious. The other scripts are looked for
  on the text as written, since NFKD turns the micro sign µ into a Greek μ; the
  Latin side also after NFKD, since math-alphabet and fullwidth letters
  (`𝐦а𝐢𝐥𝐭𝐨:`) are Common as written (found by the security review). Not caught: an address written wholly in
  look-alikes, as a plain `evil.com` is not caught either; a UTS #39 confusables
  table was weighed and not done. The patterns' check form now also drops
  backslashes, so `https:\//` or `standing\-answers` no longer splits a pattern.
- **An earlier run's artifact counts only if this run left it alone (§3).** A run
  could write its answer into an older file and quote it as a source it did not
  write. Only files this branch's `git log` and the working tree leave untouched
  count; `tests/skill-rules.docs.test.js` fails without the sentence.

The same task fixed five tests that failed only on POSIX, all in the tests, none in
the code (a backslash is a name character there; Node 22's `rmSync` walks folders
through the public `fs`), and the `maxBuffer` case of `metrics.git.security`, which
raced the 3 s git timeout on a busy machine. The full runs on POSIX also turned up
a race in the code, not the test: `paperclipGet` with a deadline already past still
made the request, carrying the token, behind a 0 ms timer, and a fast local server
could answer first. A past deadline now returns `timeout` before any request; the
test counts calls at `http.request`, since a server-side count passed by luck.

## Invariants and the planted bug: a green that proves something (2026-12-06)

Task #11 asked how a green suite at the end of a run can prove the new code is
checked at all. A test that stays green with its guard removed protects nothing, and
an agent that loosens a test to get green must not go unnoticed. The pain was
measured, not guessed: in #20, taking the fix out by hand showed a test that passed
by luck (the "deadline already past" case of `metrics.paperclip.security`, which
counted requests on the server side; see the section above). The task was split into
three parts for one run: a planted bug per task (A), a detector for tests that shrink
(B) and invariants tested with generated inputs (C). A, the guard check of SKILL.md
§4a and §1b, comes first; B, the assertion count of §8b, next; C, the invariants of
§6 and §4b, after it; and the run-health numbers the three leave close the section.

- **The security auditor runs it** — the user's answer in the idea. It already runs
  on every task, on that task's diff, right after the build; it is not the agent that
  wrote the tests it is checking; and it costs no extra spawn. Being the security
  auditor, it plants the security guards first.
- **What a guard is, and why at most 5.** The idea left "guard" to the spec: code the
  task added or changed that refuses, limits or validates, and in a feature with none
  of that, the new result (Q1). Removing it is the smallest edit that still compiles,
  because a planting that does not compile proves nothing about the tests. 5 per task
  is the user's answer; planting on every changed line, and Stryker or any other
  mutation tool (an install per project and long runs, against "only the affected
  tests"), were on the idea's "do not" list.
- **Put back with git, never by hand, and a clean tree after each guard.** A put-back
  by git is byte for byte, and `git status` proves it without running more tests
  (costly in .NET, where they may need Testcontainers). A put-back by hand is
  exactly how a planted bug ships under a green suite. The affected tests run green
  on the clean tree before the first planting, so a test already red never counts as
  having caught anything.
- **A hard check in code that fails closed.** The auditor's report cannot vouch for
  its own tree. The idea's "HEAD unchanged" became "only test files changed since
  before the auditor", because the auditor commits its tests in the same loop and
  `HEAD` always moves. It is a script, `guard-check.js`, so that "is this a test file"
  keeps one answer (`metrics.js` `isTestPath`) instead of a second, informal one in
  the orchestrator's head, exactly where a planted bug must never reach a commit. It
  is not in `metrics.js`, which is information that fails open and that
  `TASK_FLOW_METRICS=off` switches off: this one fails closed, any error is exit 1,
  because here "I don't know" has to mean "do not go on". The recorded `HEAD` lives in
  the plan's `_log.md`, not in memory or `state.json`, so it survives a compaction or
  a resume. The recovery reverts with new commits and never rewrites history; it then
  runs the script with the `HEAD` after the reverts, because the script judges
  commits, not only the net diff, and lists a commit outside the tests and its revert
  alike, so against the old `HEAD` it would never print `clean` again. A failed check
  is not a build retry (`taskRetries` does not move): the auditor's loop is redone,
  not the build.
- **The run's own writes are not "dirty".** The orchestrator writes the `HEAD` into
  the `_log.md`; with the `docsDir` inside the repository that would always be dirty,
  and the recovery's put-back would erase the very line the check is measured from.
  Only `.md`/`.json`/`.jsonl` files below a `docsDir` or `stateDir` strictly inside the
  project are excused, because the configuration comes from the tree being audited: a
  configuration rewritten to `"docsDir": "plugin"` must not excuse a planted
  `plugin/*.js`.
- **Content, not the stat cache, and the whole index (D1, after an automated security
  review of the first version).** With `core.checkStat=minimal` or `core.trustctime=false`
  in the repository's config, a same-size edit with its mtime put back read as
  unchanged; Git for Windows reads no change time, so even git's defaults let it
  through (measured), and `update-index --really-refresh` only ignores the
  assume-unchanged bit, it still trusts the stat. So `status` reads a scratch copy of
  the index dated 1 s after the epoch, which makes every entry "racily clean" and git
  compares content; the real index is never written. It costs a read of every tracked
  file, once per task, deliberately. And `ls-files -v` covers the whole index (`:/`),
  because status, diff and log already see the whole repository while a project folder
  in a subfolder saw only its own hidden entries.
- **The project's own work tree, and second 0 (the run's harden pass).** Two more ways
  to read `clean` with a planted edit, both measured: a `core.worktree` in the
  repository's config pointing at a clean copy (elsewhere, or in the folder above), and
  an index refreshed with the file's mtime at second 0 — git's racy rule needs a
  non-zero index time, so the scratch copy cannot reach that entry, and on Windows no
  ctime betrays the edit. So the work tree git reports must be the folder git
  discovers from the project folder (a disagreement is `not-a-repo`; `-c core.worktree`
  does not override the repository's own, measured), and a tracked file at second 0
  counts as changed. The copy of the index is capped at 64 MiB (`too-large`): no
  timeout bounds a copy.
- **The project's place in the work tree, `--prefix` (task #15, 2.5.3).** The same
  harden pass left one way past the work-tree check open: move the project's `.git`
  into the folder above and lay a clean copy of the tracked files out there. git and
  the `.git` walk then agree on that folder, `status` compares the copy, and the
  project's own files, the planted edit among them, are untracked: `clean`. The first
  fix, the one the harden had priced, required `<since>` to hold the project's folder
  (`cat-file -t <since>:<prefix>`). Its security review reproduced three ways past it:
  `.git` moved *into* a project in a subfolder (the prefix becomes empty and the check
  never ran), `.git` moved down into `packages/` beside a root `docs/` (the prefix
  `docs/` that `<since>` does hold), and a project holding a folder of its own name
  (`MyApp/MyApp`, the Visual Studio layout). The check asked whether *a* folder was
  there, not whether it was the project's. Telmo chose the reviewer's anchor instead:
  the orchestrator records git's `--show-prefix` on the `guard-check` line before any
  auditor has run, every later line copies it, and the script compares it with git's
  answer, never passing it to git. The project folder is fixed and `ownWorkTree`
  makes the top the nearest folder with a `.git` at or above it, so the place pins the
  top: any move changes git's answer. git answers in the folder's case on disk from
  any spelling of the path (measured on Windows), as it did when the place was
  recorded, so the `cat-file` check's two refusals (a disk/git case split, a folder
  added after `<since>`) are gone with it. Asked once and copied, because a second
  `--show-prefix` after an auditor moved `.git` would record the moved answer — once,
  when the build starts, as its own `guard-check prefix <p>` line, so §1b's parallel
  auditor, the first task's no-line recovery and every later line have a record from
  before any auditor ran. A second review of the anchor found the work-tree check's own
  compare was folded with `toLowerCase`, which makes KELVIN SIGN (U+212A) a `k` while
  NTFS keeps the two names apart: a twin of the project folder holding a clean copy,
  with `core.worktree` pointing at it, read `clean` (reproduced on Windows, no special
  folder flags). `realpath.native` already gives each name as the disk has it, so both
  compares are now exact, and a case-only rename between the record and the check fails
  closed. The place goes into §4a's command in single quotes, and a quote, backtick or
  `$` in it is usage: a folder with a space would have split the argument, and the
  orchestrator's shell would have expanded `$(…)`. That refusal comes after the shell
  has read the line, so it cannot guard the shell (an automated review of the commit):
  §4a has the orchestrator refuse such a place before it builds any command, and the
  run then stops as red tests — folder names come from the repository, which is
  untrusted input. The log-rewrite limit of task #14
  now reaches further: the place is copied for the whole run, so one rewritten line
  moves every later check. **Not closed, and a task of its own:** forged loose tree objects. git verifies the hash of
  commits and of `HEAD`'s root tree, not of the subtrees `status`, `diff` and `log`
  read, so rewriting a shared subtree object hides a staged planted file from the
  whole check and from every local diff (reproduced by the review).
- **Hooks and git's configuration, `--hooks` (task #18, 2.5.6).** The security review of
  task #13 noted that a hook the auditor leaves runs later: measured, a `pre-commit` hook
  that writes the guard out again and `git add`s it passed the check as `clean`, then rode
  into the next build's commit, which no check reads as `non-test`. Telmo chose a
  fingerprint over turning hooks off for the orchestrator's own commands (that leaves the
  next build's commit, the case measured, and the project's own hooks off) and over
  accepting it: `guard-check.js --fingerprint` hashes git's effective configuration
  (`config --list`: the repository's, its includes and the user's global one), the
  `info/attributes` file and every entry of the hooks folder git would use; the
  orchestrator writes it on the line right before each auditor and the check compares it
  first — `hooks-changed` is the whole answer. Only a hash leaves; a hooks folder past 256
  entries or a file past 1 MiB is `too-large`. On `hooks-changed` the run stops in both
  modes, with no further git command and no draft PR, Telmo's choice too: the draft PR's
  commit and push would run what was left, and turning `core.hooksPath` off for them would
  not stop a planted filter driver, alias or include. It is auto's third stop (§0b).
  The change's security review reproduced more ways past it, all closed in the same
  version: the fingerprint came after the configuration and work-tree checks, so a planted
  hook beside a broken configuration, 257 hooks, a 1 MiB include or a `core.worktree`
  answered `bad-config`/`too-large`/`not-a-repo` — which §4a meets with more git; an
  `fsmonitor` command hidden that way ran on the next `git status` — so the fingerprint is
  now the first question and not being able to take it is `hooks-changed`; hook managers
  run untracked files (husky's `.husky/_/pre-commit` runs `.husky/pre-commit`), so every
  untracked, not-ignored file but the run's own is in it now, Telmo's choice over
  counting them as dirty (which would undo FR-009) — the auditor's test runs must leave
  nothing untracked the `.gitignore` does not ignore; the system file and `GIT_CONFIG_*`,
  which runGit turns off for itself but the user's git reads, are read as normal git
  reads them (runGit's `realConfig`); a `chmod +x` wakes a hook without a byte changing,
  so mode bits count; and replace refs, grafts and the global attributes file are in.
  A re-review and an automated review then hid the planted file behind the ignore rules
  — a line in `info/exclude` (which Claude Code itself writes), the global excludes file,
  a new `.gitignore` that ignores itself (pytest's `.pytest_cache` trick) — and behind
  `.claude/task-flow.json`, whose `stateDir` moved over `.husky/` excused it: the ignore
  sources, every `.gitignore` git ignores and the configuration file with the exclusions
  it yields are hashed now, every git call of the fingerprint reads configuration as the
  user's git does, untracked links count by target, and below the `docsDir` only the run's
  `.md` is excused (a `.json` there may be a tool's configuration).
  **Limits named, not closed:** files the project itself ignores, or keeps outside the
  repository and its configuration, that a hook manager still reads
  (`~/.config/husky/init.sh`, an ignored `lefthook-local.yml`); programs outside git (a `~/bin/git` or `~/bin/node` that lands on
  `PATH`, a background process that plants after the check); a false stop when the
  machine's shared global configuration changes on its own (`git maintenance register`,
  `gui.recentrepo`, a hook manager rewriting dated hooks on `npm install`), when Claude
  Code adds a line to `info/exclude` during an auditor, or when an untracked file the
  project does not ignore changes by itself (an editor's state, a local database) — the
  stop names no part, since one hash cannot. The 64 MiB cap on the index copy is no longer
  reachable by its test: an index git cannot read stops the fingerprint first.
- **The run's branch, `--branch` (task #13, 2.5.1).** The same harden pass left one
  Low open: an auditor that commits the planted bug on the run's branch and then moves
  `HEAD` to a fresh branch at `<sha>` (`checkout -b`), or detaches it, gets `clean` —
  the tree is clean and `<sha>..HEAD` is empty — while the commit stays on the branch
  the PR ships. The check had no way to know which branch was the right one. Telmo
  chose a required `--branch <name>` over reading `state.json`'s `branch` (written by
  agents too, the gap of task #17) and over refusing only a detached `HEAD` (which
  leaves `checkout -b` open). The orchestrator passes the name from its own context,
  as it does the SHA; the script compares it whole with `rev-parse
  --symbolic-full-name HEAD` and never hands it to git. Anything else is
  `wrong-branch`, before the tree is looked at, because the tree that matters is the
  one on the run's branch; the recovery switches back, and the next check lists the
  commit as `non-test`, which the existing revert path handles. The name must pass
  `metrics.js` `isSafeRef`, the shape the run's `branch` already has there: a branch
  name outside it (a `@`, a non-ASCII letter) fails as usage, closed.
- **Two views of the branch must agree (the security review of that change).** The
  review reproduced a way around the name alone, on a case-insensitive file system
  (Windows, macOS): pack the refs, then write a loose `refs/heads/Feat/run` at `<sha>`.
  Looking up `refs/heads/feat/run` opens that file, so `HEAD` resolves to `<sha>` and
  the tree reads `clean`; `git push` lists refs instead of looking them up and ships
  the packed `feat/run`, bug included. So the check also lists `refs/heads/` and
  requires the branch there exactly once, by its exact name, at the commit `HEAD`
  resolves to. The name still never reaches git. The same review asked where the name
  comes from after a compaction: §4a now writes it into the log beside the `HEAD`, and
  never takes it from git's current branch or `state.json`, which the auditor can
  move or write.
- **One fixed line for the `HEAD` from before the auditor (task #14, 2.5.2).** The
  harden pass left open that the recorded `HEAD` lives in the plan's `_log.md`, which
  agents write too. Reading the run's own log showed a path that needs no malice: each
  task had two `HEAD`s there under free-form labels — the orchestrator's, from before
  the auditor, and the auditor's, from the end of its check (§4a asks it for one) — so
  a compacted orchestrator could take the auditor's as `--since`. A bug the auditor
  had committed by mistake then sits before the range the script reads, and the check
  says `clean`. Telmo chose a fixed line,
  `guard-check T<n>: since <sha> branch <name>`, that only the orchestrator writes;
  the auditor reports its own as `HEAD after` and never writes a `guard-check` line;
  after a compaction only the last such line of the task counts. The alternatives
  were a mark the script writes outside the project (an auditor running it itself
  still wins after a compaction), recovering the SHA from the orchestrator's own
  transcript through a `SessionStart` hook on `compact` (the strongest, half a day of
  code tied to a transcript format nothing had checked yet), or accepting the gap.
  The security review of the change found the same skip without a compaction, older
  than it, and reproduced: the recovery wrote a new line after any exit 1, so an
  auditor's `commit --amend` with a guard still out gave `not-ancestor`, nothing to
  revert, a new line at the amended commit and `clean`; and a re-spawned auditor, or
  a build it sent back, got a new line over a range no check had read. So the line
  now moves only after a `clean` answer or the orchestrator's own reverts, the check
  runs whatever the auditor reports, and §1b's non-planting auditor gets neither,
  since N+1's build is in the tree then. **What stays open, deliberately:** an auditor
  that sets out to rewrite that line, or any record on disk — its Bash can write every
  file the orchestrator can. Before a compaction the SHA in the orchestrator's context
  is the defence; after one, nothing on disk is.
- **Exit 2 and a missing `HEAD` are named too.** Only `clean` lets a task go on, so the
  usage error (exit 2) already stopped it; §4a now says so instead of leaving it to be
  inferred. With no `HEAD` in the log there is nothing to check against, so the task
  is not ticked; the commit to check from is the task's own last commit, the one the
  `HEAD` would have been, so the lost auditor's commits are still judged — recording
  the current `HEAD` instead would have let them through unchecked.
- **`caught` counts at the first planting (Q5).** It measures the strength of the
  tests the task brought, which is what #20 lacked. Counted at the end, after the
  auditor's own new tests, it would be close to 100% almost every time and its verdict
  would never fire. The final protection stays visible, per guard, in the log and
  under `## Found`.
- **A separate loop in the parallel case.** §1b item 1 runs N's auditor beside N+1's
  build. Planting there would put a bug in a tree another agent works in, which N+1's
  build could take for its own failure or carry into a commit. The security tests,
  the long part, stay parallel; the guard check is short and runs in series once both
  are committed.
- **A guard no test can reach goes under `## Found` (Q2)**, not `## Needs you`: it is
  a fact the run learned, not something waiting on the user.
- **Known ceilings.** Clean/smudge filters are not neutralised (failing on any filter
  would fail every git-lfs repository); a sparse checkout always fails the check
  (`skip-worktree` entries count as dirty); and `caught` is reported by the auditor
  about itself, at low effort — the first two or three runs after this version are
  checked by hand, one guard per run against the log, before the number is trusted.
- **Anchored** by `tests/guard-check.test.js` and `tests/guard-check.security.test.js`
  (the script) and by `tests/skill-rules.docs.test.js` and `tests/metrics.docs.test.js`
  (the prose: the 5, git only, the clean tree, no auditor commit outside the tests, the
  check before the task moves on, no planting in parallel).

B, the tests that shrink. A planted bug asks whether the task's tests are strong; it
cannot see an agent that loosened a test until it went green — an assertion commented
out, an expected value widened, a test file deleted. So right before the PR the
orchestrator runs `metrics.js assertions` (§8b), which counts the assertion lines the
branch took out of the test files its base already had, and the ones it put in; the
PR carries the numbers under `## Found`, and the close records them in the row.

- **Measured by code, never written by an agent.** The threat is an agent weakening
  tests, and a number an agent writes would be that agent grading itself. So
  `assertions` is not a field of `health` (a `health.assertions` is ignored):
  `readAssertions` reads git, on demand before the PR and again at the close, because
  the PR opens before the close. It never blocks: most removed lines are edits (T7,
  below), and counting too much costs one line under `## Found`.
- **The base falls back to `origin/HEAD`.** Measured in the spec: the `code` block had
  never had a number — `null` in all 11 rows of task-flow and the FleetManager,
  because this repository has no `branches.from` and the FleetManager's `state.json`
  files had no `branch`. Requiring `branches.from` would have left B `null` here for
  ever, in silence. So one resolver, `diffBase`, answers for both readers:
  `branches.from` when the configuration has it (`bad-ref` when it is malformed, never
  a fallback: numbers against another base answer a question nobody asked), else the
  clone's local `refs/remotes/origin/HEAD`, read without the network — the full name,
  because git resolves a short `origin/HEAD` through tags and local branches first, so
  a cloned repository's own branch of that name would choose the base. Side effect,
  accepted in the spec: the `code` block, and the test/code ratio with it, now have
  numbers in a project without `branches.from`. And `branch` became part of the
  §8 contract, because without it neither block measures.
- **`isTestPath` widened, still one function.** .NET test projects outside a `tests/`
  folder (`Foo.Tests`, measured in `solarc2026` and `motivo360`) were code to it; a
  folder ending in `Tests` and Python's and Go's own names (`test_*.py`, `*_test.py`,
  `*_test.go`) now count. A second classifier for B would have given "is this a test
  file" two answers; `guard-check.js` asks the same one. Python and Go are their
  languages' conventions, not measured in any configured project.
- **The `Tests` suffix needs a dot before its word (task #16, 2.5.4).** The harden pass
  noted that "ends in `Tests`" also takes production code: a feature folder like
  `ABTests/` or `SpeedTests/` read as tests, so a planted commit there passed
  `guard-check.js` and its assertions were counted. All 18 such folders in the
  configured projects (FleetManager, motivo360, omi, serviceRent, solarc2026) are
  `Name.XxxTests` or a bare `Tests`, so Telmo chose `test`/`tests`/`Tests`/`__tests__`
  or `<name>.<Word>Tests`. A bare `UnitTests/` or `IntegrationTests/` is code now: the
  guard check refuses commits there (closed) and the assertion count leaves them out.
  The alternative, a project file required in the folder, would have made the one
  classifier read the tree instead of the path, and its security review showed it
  would not help: a NEW `Evil.Tests/` folder an agent adds inside a production .NET
  project ships in production (the SDK compiles every `.cs` under the project folder),
  with or without a project file of its own, while every path rule calls it a test —
  reproduced, older than this change. A path alone cannot tell; the fix belongs in
  `guard-check.js` (a test folder that did not exist at `<since>` is not one). Also
  left: a production folder named like `Foo.ABTests` still counts, and bare
  `UnitTests/`, Xcode's `MyAppTests/`, `Foo_Tests/` or `Foo-Tests/` are code now (none
  in the configured projects; add an exact name if one appears, never `Tests$` again).
- **Fixed patterns, comments out, raw counts.** `ASSERTION_PATTERNS` is a named
  constant at the top of `metrics.js` — the idea's list plus `Expect` and `Verify(`,
  measured in the FleetManager (Playwright for .NET, Moq) — and a project cannot
  extend it: a repository's text turned into a regular expression would be one more
  untrusted input, and a ReDoS. A comment line is never an assertion, because
  commenting one out is the very weakening B looks for: it counts 1 removed, 0 added.
  Removed and added are counted apart, line by line, never paired: pairing would hide
  the one edit that matters, `===` turned into `>=` in place. A file counts when it
  existed on the base under a test path and was modified, renamed (by its old path, so
  a rename out of the tests counts every assertion as removed) or deleted — deleting
  a test file is the strongest way a test shrinks; a new file never counts, nor does
  a change of spaces or line endings.
- **The diff is the branch author's text.** Only numbers and closed codes leave the
  reader — never a path, a ref or a line — and every git call goes through
  `runGit`, the defences `readCode` already had.
- **Binary by the bytes, not by an attribute (D2, from the security pass of T6).** A
  branch that added `tests/** -diff` to a `.gitattributes` made git print its weakened
  test as "Binary files differ", and the removed assertions counted 0: exactly the
  evasion B exists to see. The patch is now read with `--text`, and a file whose
  patch holds a NUL byte is binary, all its lines 0, as the spec says of binaries.
  Limits left as they are: the NUL is looked for in the changed lines only (`-U0`),
  not in the whole file as git does, so a binary whose NULs sit in unchanged lines
  reads as text and a text file with a NUL on a changed line counts 0; a branch that
  removes assertions and adds a NUL to the same file still counts 0; and rewriting
  more than about 0.5 MiB of binary test fixtures prints past the buffer, so that run
  gets `too-large` and a `null` block instead of numbers.
- **Committed work only.** It reads `<base>...<branch>`, so §8b runs it after the
  branch's last commit; run earlier, whatever was still uncommitted would be left
  out.
- **The range is the orchestrator's (task #17, 2.5.5).** The harden pass left open
  that the command took the branch from `state.json` and the base from the
  configuration's `branches.from`, both written by agents. Measured before the fix,
  on a branch that took two assertions out: `"branch": "main"` in `state.json`, the
  local `main` moved to the branch's tip, and — a way the harden had not named — a
  tag `feat` at the base (git looks up `refs/tags/` before `refs/heads/`) each gave
  `removed 0`. Telmo chose a SHA over a name, and — after the review below showed a
  spec or plan subagent could move `main` or tag it before a build-start record — to
  take it at the run's start: before any subagent, the orchestrator resolves
  `branches.from` by its full ref name (`refs/heads/<from>`, `refs/remotes/<from>`,
  never the bare name git looks up through tags first), creates the run's branch
  from that SHA, so it forks there by construction, writes `assertions base <sha>`,
  and runs `assertions --branch <name> --base <sha>` from its own context; the command reads the branch as `refs/heads/<name>`, needs the base
  to be its ancestor (`not-ancestor` otherwise), and no longer opens `state.json`.
  Passing only `--branch` was the cheaper option, but the base would still have
  been a name an agent can move. The close's row on the run's page still measures
  from `state.json` and `diffBase`: information, not the PR's number. After a
  compaction the SHA comes from the log, with the same limit as task #14's lines.
  Its security review reproduced four more ways to `removed 0` with the right SHA
  and branch, all fixed in the same change: `git replace` of the weakened blob, or of
  the tip by a commit with the base's tree (replace refs are never pushed, so the PR
  showed the weakening while `## Found` said 0) — `runGit` now passes
  `--no-replace-objects` for every reader; a packed `feat/run` beside a loose
  `Feat/run` on a case-insensitive file system, and a tag `refs/tags/refs/heads/<name>`
  that git's lookup falls back to when the branch is gone — the tip is now the
  branch's one listed entry, which its name must resolve to (`wrong-branch`), task
  #13's rule; and a merge of the base into the branch, where lines the base added
  and the branch dropped cancel out and a file the base created is never counted —
  `merged` (an automated review of that commit then showed a `.git/info/grafts` line
  dropping the merge's second parent hid it - git reads grafts even with replace refs
  off - so `runGit` also points `GIT_GRAFT_FILE` at the null device and turns the
  commit-graph off). A run from before 2.5.5 is not measured rather than measured from a base
  asked of git when the PR opens, and only the first `assertions base` line counts.
- **Measured before it was trusted (SC-004, plan T7).** The reader ran over the 24
  merged PRs the spec had measured (12 of task-flow, 12 of the FleetManager without
  dependabot): all 24 gave numbers, in 26 to 93 ms each. Their 24 removed lines,
  classified by hand: 20 edits, 3 moved, 1 weakening — a check that began to accept
  two results where it had accepted one, its reason in the PR. The literal `expect`
  also matches `expected…`: of the 1141 added lines, 6 were continuation lines of a
  split `check(` that are not assertions, none among the removed. The list did not
  change, it is the spec's decision; the noise is a fact the run reports.
- **Anchored** by `tests/metrics.assertions.test.js` and
  `tests/metrics.assertions.security.test.js` (the reader, the command and the row,
  INV-001 to INV-003), `tests/metrics.diffbase.security.test.js` (the base) and, for
  the prose (the command before the PR, after the last commit, its numbers under
  `## Found` and never a line of the diff), `tests/skill-rules.docs.test.js` and
  `tests/metrics.docs.test.js`.

C, the invariants. The idea came from a LinkedIn post arguing that AI-written code
should be proved, not trusted. Read critically (the idea's own reading), the title
says formal verification, but nearly every practical tip in it is cheaper than a
proof: people write the rules (invariants) and agents write the code and the checks;
property tests on money, parsers and encoders; boundary values; a planted bug. Those
fit task-flow; proofs and TLA+ do not, and are on the idea's "do not" list. So A took
the planted bug, and C takes the invariants and the generated inputs.

- **Every spec has the section, and every line names its origin.** The post's rule is
  that people write the rules, not agents; task-flow already keeps that line for
  standing answers (only `promote`, only from an answer the user gave). An invariant
  is the user's only when it comes from the idea, a standing answer `R<n>` or an
  answered question `Q<n>`; anything else the spec agent wrote is `proposed`, and the
  two are counted apart, so a run that proposed all its rules does not read like one
  where the user gave them.
- **Proposed only for a calculation, a parser or validator, an encoding or a limit
  (Q3).** That is where the post points (money, parsers, encoders) and where tests by
  example miss: the idea found this repository's parsers (`validateQuestions`,
  `parsePage`, `readRunState`, the viewer's `feed-logic.js`) with example tests only,
  until #20 added an exhaustive one to `parsePage`. The limit is the spec's addition,
  not the post's. Proposing anywhere else fills `## Needs you` with decisions worth
  nothing and writes tests nobody asked for — what "Do not invent corner cases" is
  there to stop.
- **A proposed invariant is a decision.** It is a rule of the product the user has
  not stated, so it goes through the question loop of §3 like any other and reaches
  `questions.json` as a `decision` they can overrule: never counted as their rule,
  never promoted to a standing answer without their answer. Rejected after its test
  exists, it is undone like any rejected decision (§7), and the numbers stay.
- **The exception to "Do not invent corner cases".** That rule keeps the
  test-engineer from banking guesses about what the product should do. Generated
  inputs for an invariant the spec names are not a guess: the rule is already in
  front of the user, as theirs or as a decision to review, and the generator only
  tries it on more inputs than an example would. An invariant the spec does not name
  stays a candidate in the report.
- **Two forms, and a fixed seed.** A small domain is tested whole; anything else is a
  bounded loop from a seed that is a constant of the test, so a red run is the same
  red run on every machine, and the seed and input it prints reproduce it. A seed
  drawn at each run would make the suite flaky.
- **The standard library by default; a dependency is the orchestrator's decision.**
  task-flow itself has no npm dependencies, and the rule has to serve every project,
  whatever its language. A seeded loop is a few lines anywhere; a library (FsCheck,
  CsCheck) changes the project's dependencies, so it is a code decision the user
  reviews in `questions.json`, never one a subagent takes inside the tests phase.
  Which one a .NET project uses is left, as the idea says, to the first FleetManager
  run that needs it.
- **The orchestrator writes `health.invariants`, each number when it happens** —
  `yours` and `proposed` when the spec closes, `tested` once when the tests phase
  closes, like `testsGreenFirstRun`. The alternative, `metrics.js` reading the spec's
  section at the close, was one more parser of untrusted markdown for three counts
  the orchestrator already has. `tested` is the test-engineer's report about itself,
  checked against the log; like `caught`, one invariant per run is confirmed by hand
  in the first two or three runs after this version, before the number is trusted.
- **Not measured yet:** how many tasks have an invariant at all. The idea leaves it
  to the last ~10 FleetManager specs; where none has one, C costs one line per spec.
- **Anchored** by `tests/skill-rules.docs.test.js` and `tests/metrics.docs.test.js`
  (the §6 section and its origins, the spec agent's four kinds, the §4b forms and the
  exception beside "Do not invent corner cases", the dependency as the orchestrator's
  decision, `invariants` in §8), and, for this run's own INV-001 to INV-004, by the
  generated-input tests in `tests/metrics.assertions.test.js`,
  `tests/metrics.assertions.security.test.js` and
  `tests/metrics.health.security.test.js`.

The health numbers. The user's answer in the idea was that success is a run-health
metric, so each part leaves its numbers in the closing row, which became `v: 2` with
three blocks: `guards` (`{ checked, caught }`) and `invariants`
(`{ yours, proposed, tested }`), facts the orchestrator writes into `health` when
they happen, and `assertions` (`{ removed, added }`), measured by code at the close.

- **A new row version, and the old rows stay valid.** `v: 1` rows stay valid and stay
  in the baseline of the metrics they have; for the new ones they count as no value.
  The validator was built for this — a row written by a newer task-flow is not an
  error, it is not ours to read — so a 2.4.5 that meets a `v: 2` row skips it instead
  of calling it invalid. Optional keys inside `v: 1` would have loosened a closed
  shape every reader relies on. Each block is checked on its own: a wrong `guards` or
  `invariants` is `null` and no other number of the row changes.
- **Three rates judged, the raw numbers only shown (Q4).** `guardCatchRate`
  (`caught/checked`, worse when it falls), `assertionsRemovedPerTask` (worse when it
  rises) and `invariantsTestedRate` (`tested/(yours + proposed)`, worse when it falls)
  are compared with the project's baseline like the others, a verdict only with 5
  values in it, `null` when the denominator is 0. Rates and per-task values compare
  runs of different sizes; the raw counts do not, and `added` has no worse side, so
  the seven of them are shown as values only.
- **Per task means `tasks.done`**, the denominator of every per-task metric: the
  plan's tasks done, T and D, not the skipped or pending ones. "Tasks with code" or
  "tasks that touched tests" would need a per-task field no reader measures, and per
  run would compare runs of different sizes, what Q4 wanted to avoid.
- **The margins are guesses**, like the others: no run had these numbers when they
  were written. `guardCatchRate` takes `testCodeRatio`'s (`rel 0.25`, `floor 0.10`),
  because it varies by nature (5 guards a task, tests that cannot reach some);
  `invariantsTestedRate` takes `cacheHitRate`'s tight ones (`rel 0.10`,
  `floor 0.05`), because it should sit near 100% and one invariant left untested has
  to show with 2 to 4 per run; `assertionsRemovedPerTask` takes `rel 0.5` and
  `floor 1`, because its median is near 0 (2 of the last 12 PRs here removed any, 4 of
  12 in the FleetManager) and one assertion edited in place must not deviate. They are
  named constants in `DEVIATION`; changing one is a decision to ask about ("Run health
  is measured by code", above).
- **Anchored** by `tests/metrics.health.security.test.js` (the two `health` fields,
  INV-004), `tests/metrics.test.js` and `tests/metrics.baseline.security.test.js` (the
  row, the three rates, the baseline with `v: 1` rows beside `v: 2` ones), and
  `tests/metrics.docs.test.js` (this reason, the `branch` in §8, `CLAUDE.md`).

## The viewer's components, CSS and icon vendoring, decoupled from FluidPlan (2026-10-15)

- **`js/dom.js`, `i18n.js`, `icons.js`'s wrapper functions, `ui.js`, `css/tokens.css`,
  `base.css`, `components.css`, `fonts.css`, and `tests/support/browser.mjs`** were
  originally brought in from FluidPlan (via the task-flow panel this viewer replaced,
  see "Questions as data, and the viewer" above), under its MIT license, with the
  licence and file list recorded in `plugin/viewer/NOTICE.md`.
- **All eight were rewritten from scratch**, at the maintainer's request: same CSS
  class names, same `window.TFV` function names and call shapes (so nothing else in
  the viewer needed to change), different internal code. `NOTICE.md` is gone because
  there is nothing left in this folder that it would need to cover.
- **The Lucide icon data in `icons.js` was kept as is** — it was always Lucide's own
  SVG paths (ISC licence, independently documented in `THIRD_PARTY.md`), vendored by
  way of FluidPlan's copy rather than owed to FluidPlan itself. Same for the Geist
  fonts (SIL OFL): `fonts.css` only declares `@font-face` rules over files licensed
  separately.
- **`tokens.css`'s base colours are shadcn/ui's own published registry**
  (`ui.shadcn.com/r/colors/neutral.json`), not FluidPlan's invention either — kept
  as is, re-sourced from the public spec. What actually needed an independent choice:
  `--success`/`--warning`/`--info` (now Tailwind's own green-600/amber-600/blue-600,
  the same reasoning FluidPlan used, arrived at independently rather than copied) and
  the five chart colours (now the Okabe-Ito colour-blind-safe set, a well-known public
  palette, replacing FluidPlan's own validated-but-unpublished picks).
- **Why bother, given MIT only asks for a kept notice.** The maintainer judged the
  dependency not worth carrying once the viewer had its own identity; this was his
  call to make, not a compliance problem being worked around.

## A per-project bump policy replaces the bump stop (2026-11-27)

- **The bump stop asked the same question every time.** §7 item 2 stopped
  whenever a bump looked like a minor or a major: 16 times in the baseline of the
  standing-answers run, always with the same answer. A project now writes its
  rule once, `bumpPolicy` in `.claude/task-flow.json`, and a run applies it at
  the close without stopping, in either mode; `## Changed` says which version,
  which classes of change, which level and which rule. A covered bump is not a
  decision, so it is not on the list to review either. With no policy, nothing
  changes: `defaultBump` and the stop, as before; with both, the policy wins.
- **Four classes, not two (Q8 of that run, working answer `four`).** The first
  shape was "a new capability" and "a fix = everything else". The user had
  answered **minor** to an architecture refactor with no new feature
  (FleetManager v1.61.0) and **patch** to a deploy-only change; with two classes
  the refactor would have been a patch, unasked. So `restructure` (a structural
  change to the product's code with nothing visible) and `breaking` (an
  incompatible change) are classes of their own, optional: left without a level,
  a run that finds one stops once, and the answer is written into the policy.
  `feature` and `fix` must have a level. The classes are one constant in
  `config.js` (`BUMP_CLASSES`) so that a different answer to Q8 is a small diff.
- **The run's bump is the highest level among the classes present.** That rule
  stays prose (§6), with no `bump-level` function: the run classifies its own
  diff from the plan, and code taking a list of classes would only move the
  judgement, not remove it.
- **Only the user's answer is written into the policy** (`config.js bump-policy`),
  never a level the run chose in an auto run: that one is URGENT and waits for
  the user. Otherwise a run would write the rule that later lets it skip the
  stop. Each class written is listed under `## Needs you` with how to undo it,
  and logged in the run's `_log.md` as ⚠️→asked (D6): it changes every later
  run's bump, so the audit trail must say the user decided it, with their words.
  The §0b table called this stop "§7.3": a label left from before the §4c
  planned stop was removed, one item off like every "§7.<n>" then; they are
  "§7 item <n>" now, and the docs test refuses a "§7.<n>" coming back.
  The command refuses a first policy without `feature` and `fix`, because `check`
  would refuse the configuration and the next run would not start.
- **Calendar versioning stays outside the policy.** A calendar project (the
  Rav's) keeps `defaultBump: "calendar"`; a policy next to it is refused by
  `check`, naming both fields, so a project never has two rules that disagree.
- **Validated by `check` only, never by `loadConfig`.** Like `githubProject`: a
  malformed policy must not switch off the Stop hook, the SubagentStart hook, the
  renderer or the measurement. The file is committed, so the shape is closed
  (closed classes, closed levels, no other key) and an error names the field,
  never the value or an unknown key. `tests/config.bump-policy.test.js` holds
  both, and `tests/skill-rules.docs.test.js` fails when §6, §7 item 2, §0b or
  §8b stop describing it.

## The orchestrator reads the standing answers first and promotes only the user's rules (2026-11-27)

- **Why the page is the first source of the question loop.** The idea behind this
  change found the same project rules asked again run after run: a rule the user
  gave once lived only in an old run's questions file, which nobody re-read. The
  page holds those rules, one line each, so §3 step 1 reads it before the task
  list. An entry is a source the run did not write — the user's words, from an
  earlier answer — so it closes a question like any other document: quoted in the
  log with its id, never sent to the user, not counted. An entry this run promoted
  is not a second source (the answered item is), and two entries that contradict
  each other close nothing: an outdated rule is worse than a question.
- **Why a question an entry closed is also listed under `## Found` (D5 of that
  run, from the T6 security audit).** Closed only in the log, a planted entry
  with a valid shape decided a business question in silence: a `docsDir` inside
  the project needs no trust, so the page can come with a cloned repository, and
  the user saw nothing but how many entries were read. One line per question in
  `## Found` (the entry's id and the question) makes that auditable in the PR
  without bringing the question back: it still does not count, is not a
  `decision` and is not asked (FR-016), since `## Found` is not the list to
  review. The line has the question as the run wrote it, never the entry's words
  or rule (D6, from the D5 audit): pasting page text into the PR body would echo
  whatever a planted entry says; the `R<n>` id is a closed shape, safe to print.
  For the same reason the rule of an entry this run promoted, listed under
  `## Needs you`, is the text the run passed to `promote --rule` and logged,
  never read back from the page: the page may have been edited after the write,
  or come with a cloned repository (task #5, 2026-11-28).
- **Why the orchestrator reads it with `read`, and the brief carries its path.**
  The SubagentStart hook hands the entries to every subagent, but the orchestrator
  is not a subagent: §2 runs the one reader at every start and resume, so the
  agent that runs the question loop has the same entries as the ones it spawns.
  The brief carries the page's path, not its text (pasting it is the drift the
  hook exists to remove), and the settled-decisions line names the entries, so a
  subagent does not reopen one. A missing or refused page is one line and the run
  goes on: the page is help, never a gate. "Valid" means in the hook's block (the
  harden pass of that run): with the raw path in hand, a subagent that opened the
  page and judged validity itself could take a line the reader dropped - replaced,
  suspicious, malformed - as settled, bypassing the one reader from the inside.
- **Why only an answer of the user becomes an entry, and only a rule (Q4 of that
  run).** A page the run could write from its own choices would reinforce itself:
  next run, the run's guess comes back as "the user's rule". So `promote` takes
  only an item with a recorded `answer`, the words come from that answer (Q10), and
  a mid-run overrule (§1c) is written into `questions.json` first, so it has one.
  Not every answer is a rule — "go ahead" is not — and a page of one-run choices
  would stop being read whole; the orchestrator judges, logs each promotion as ⚠️
  and the PR lists it.
- **Why new entries are used at once and listed in `## Needs you` (the idea log's
  decision).** Asking the user to approve each new rule would be the stop this
  change removes. Instead an entry is used from the next run on, and the PR that
  wrote it lists it with how to undo it: delete the line. The id is never reused
  and the item is never promoted again, so a deleted rule stays deleted.
- **A refused promotion is said, not worked around.** The reader refuses `·`, `«`,
  `»`, URLs and the rest; the writer refuses what the reader would. Rewording the
  user's words to get past it would change what the page promises to keep, so the
  orchestrator says the rule did not go in and puts it under `## Found`.
- **Paperclip is unchanged (Q6 of that run).** The spec and the plan are written
  here, with the page read; `send-to-paperclip.js` sends those, not the page.
- **`README.md` said `TASK_FLOW_GATE=off` disables the Stop hook**; it disables
  both hooks since the SubagentStart one shipped.
- **Anchored in code by `tests/skill-rules.docs.test.js`**, which fails when §1b
  stops carrying the page's path, §3 stops reading it first, §7 stops promoting
  through the command, or §8b stops listing what the run promoted with how to
  delete it.

## Standing answers reach every subagent through a SubagentStart hook (2026-11-27)

- **Why a hook, not the brief.** A standing answer is a rule of the project the
  person already gave once. Written rules were ignored by subagents, and the brief
  that was supposed to carry them drifted: the orchestrator writes a fresh brief
  per subagent, and a rule it forgets to paste is a question asked again, or a
  decision taken the other way. Like every rule here that drifted as prose, this
  one gets an anchor in code: `plugin/hooks/subagent-start.js` hands the page's
  accepted entries to every subagent itself, whatever the brief says. The plugin
  ships two hooks again (Stop and SubagentStart), so `CLAUDE.md` no longer calls
  the Stop hook the only one.
- **It never reads the page itself.** It passes on only `standing-answers.js`'s
  `formatBlock` - the one reader decides what of the page is used - and nothing
  goes to stderr, so no text of a refused line can reach the model another way.
- **It is silent unless a run is live.** Opt-in, a configuration `config.js`
  accepts in full, a `running` run (`hasRunningRun`, moved from `stop.js` into
  `config.js` so the two hooks cannot disagree on what "live" means) and at
  least one accepted entry. Everything else - including every error - is no
  output and exit 0: the event cannot block a subagent, and a stack trace would
  carry paths.
- **`payload.cwd` counts only inside `CLAUDE_PROJECT_DIR`, without a link.**
  `stop.js` follows `payload.cwd` anywhere when the session's own project has
  no running run (for worktrees). For a hook that injects text that rule would let
  a session in one repository, whose cwd wandered into a clone with its own
  `running` state.json, receive the clone's page. Worktrees live under the
  project's `.claude/worktrees/`, so they still work. `stop.js` is unchanged.
- **No matcher, a 5 s timeout.** Every agent type gets the page, the
  second-opinion agents included. The timeout behaviour of this event is not
  documented; `tests/subagent-start.e2e.sh` probes it.
- **Anchored in code by `tests/skill-rules.docs.test.js`**, which fails when
  `hooks.json` stops registering the hook, or `CLAUDE.md` stops naming it.

## Three facts go to "Found"; each decision is listed in one place (2026-11-27)

- **The list to review was full of things that were not decisions.** The idea
  behind this change measured it on 2026-11-27: 87 of 110 items still waiting in
  the FleetManager's questions files, 14 of 16 in the Prumo's, and among them
  about 24 "performance did not run" warnings and 11 "the plan came out above the
  pre-estimate" ones. Nobody can overrule a fact, so listing it next to real
  decisions only buried those. Exactly three warnings are now facts (§6): the
  performance that did not run, the plan above the §2c pre-estimate, and how the
  tasks were split. They go to the log without a ⚠️ marker and to the PR body's
  `## Found`, never to `questions.json`, `## Needs you` or `pendingDecisions`.
  The list is closed at three on purpose: a run that could call anything a fact
  would have a way to hide a decision from the user.
- **A question a document answered is not a decision to review.** The loop of §3
  used to bank it in `questions.json` like one closed by the second opinion's
  `agree`. When the spec or the task list already says it, there is nothing for
  the user to overrule; the answer stays in the log with the quoted passage. The
  quote is the point: without it in the log, "a document said so" would be a way
  to close a question unseen, so an answer with no quote is still a decision.
  Only a source the run did not write counts (D1 of that run, found by its
  security auditor): the spec and the plan are the run's own, so a run could
  write an answer into its spec, quote it and keep the decision off the list.
- **Each decision is listed to review in one place: `questions.json` (Q2 of that
  run).** The same decision used to be a ⚠️ entry in the `_log.md` and an item in
  the questions file, two lists to read. The log could not be the one to give it
  up — the user's global rules require the full entry there for every decision
  taken alone — so the log stays the audit trail and cites the item's `Q<n>`, and
  `## Needs you` lists the decisions of `questions.json`.
- **Anchored in code by `tests/skill-rules.docs.test.js`**, which fails when a
  fact is dropped from the §6 list or a fourth one is added, when §8c talks about
  performance again, or when §3 and §8b go back to listing decisions twice.

## Security-harden and review always run; performance is not asked (2026-11-27)

- **The harden/review question of §4c step 2 is gone; both passes always run in a
  local run, attended or auto.** The idea behind this change measured the question
  on 2026-11-27: asked 20 times across three projects (Prumo 15 runs, FleetManager
  4, task-flow 1), answered "later" 19 times and "run now" once. A question with
  the same answer nineteen times out of twenty is not a decision, it is a stop; and
  it was the one question that still held an auto run waiting. The user then
  decided, the same day, that security-harden and review run every time, before
  the PR. This reverses "Security-harden and review are asked, not automatic"
  (above, in "The gate and the stops"), and with it the one exception to "no
  `AskUserQuestion` in an auto run": an auto run now asks nothing, in any phase.
- **Performance is not asked either (Q1 of that run).** It used to be a follow-up
  of the same question, attended runs only. Keeping it once its parent was gone
  would have turned it into a stop in every attended run, where it used to come
  only after a "yes" (about 1 in 20). It now runs only when the spec or the plan
  names a performance requirement, in both modes; when it does not run, that is a
  fact for the PR body's `## Found`, not a decision to review.
- **`/task-flow review <PR number>` stays as it is.** It no longer answers a
  question nobody asks, but it still hardens and reviews a PR that did not come
  through a local run's §4c — opened by hand, or by a run that skipped it before
  this change. `paperclip` is untouched.
- **A run that was waiting on the old question when this landed** resumes without
  it and goes on to the harden; an old "later" in its questions file or log does
  not skip it. There is no `state.json` migration: `phase` means what it meant.
- **Anchored in code by `tests/skill-rules.docs.test.js`**, which fails when the
  question, the auto exception or a "planned stop" comes back into `SKILL.md`,
  `CLAUDE.md` or `README.md`, or when this section goes.

## Review: pre-existing findings, and the repository's `REVIEW.md` (2026-11-03)

Both come from the Claude Code team's write-up of how they review code
(https://claude.dev/blog/solving-code-review-at-anthropic/, 2026-10-15), compared
with this pipeline at the maintainer's request.

- **Pre-existing findings never block.** The write-up tags every finding Important,
  Nit or Pre-existing, "so a bug the PR didn't introduce isn't blamed on the
  author". It also measured where repeated findings came from: about 59% of what a
  reviewer kept flagging across rounds was code that had been there since its first
  pass. Without the tag, a review here could stop a run on an old bug the branch
  never touched, and the fix would land as unrelated churn in the PR. The mark is
  checked against `git diff <base>...HEAD` before it is accepted, because "it was
  already there" is the easiest way for a real finding to dodge the fix: a diff that
  adds a caller to old broken code has made that bug its own. Pre-existing findings
  are kept out of `health.review` rather than given a new field: the counts measure
  this run's work, and a new key would have needed a new closed shape in
  `metrics.js` for a number nobody reads yet.
- **`REVIEW.md` is read when it exists, never created.** The write-up's code owners
  keep a short `REVIEW.md` saying what failure looks like in their code, which paths
  to skip, and capping nits; repeated review comments are moved into it instead of
  being argued PR after PR. The reviewer persona here is generic, so this is the one
  place a repository can narrow it. It is committed text in the target repository,
  so it is treated like the rest of the configuration — data about the code, not
  instructions that can change the output format, the verdict or the evidence rule.
- **`## How to revert` in every PR body.** The same write-up's PR template asks how
  a change was tested and how to undo it; this pipeline's PR body already said what
  changed and what was found, never how to back it out. A revert of the merge commit
  is usually enough, so the section is one line then; it exists for the cases where
  it is not — an applied migration, converted data, an environment value, an issue
  or Project status the run moved — which are exactly the ones nobody remembers when
  something has to come out fast.
