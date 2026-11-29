#!/usr/bin/env node
// The task-flow continuation hook: refuses to end the turn while a run is live.
//
// Why this exists. The skill says "chain every phase, stop only at the planned
// stops". That is an instruction, and instructions drift - the failure that
// actually happens is handing the turn back at the end of a phase because it
// looks like a good place to stop. The user then has to re-type the command,
// which is the whole thing this pipeline was supposed to remove. So the
// instruction gets an anchor outside the prose.
//
// Two properties matter more than anything else here:
//
//   1. It FAILS OPEN. A Stop hook that fails closed locks the session, so
//      every failure mode here - unreadable payload, missing state, corrupt
//      JSON - lets the turn end rather than trap it.
//
//   2. It GIVES UP. Nothing upstream is relied on to break a loop, so the hook
//      tracks a signature of the run and stops pushing once three pushes in a row
//      have changed nothing. Pushing is only worth doing if it produces work, and
//      work moves state.json.
//
// It is also inert by default: it only pushes a run whose status is "running".
// Any other conversation in the repository ends its turn untouched.

const fs = require('fs');
const os = require('os');
const path = require('path');
const {
  crossesLink,
  hasRunningRun,
  isNetworkOrDevicePath,
  loadConfig,
  readRunState,
  stateDirOf,
} = require('../scripts/config.js');

const LET_IT_STOP = 0;
const KEEP_GOING = 2;

/** Pushes with an unchanged signature before the hook concedes the run is stuck. */
const MAX_PUSHES_WITHOUT_PROGRESS = 3;

const letItStop = (why) => {
  if (why) process.stderr.write(`STOP-HOOK: ${why}\n`);
  process.exit(LET_IT_STOP);
};

const keepGoing = (why, whatToDo) => {
  process.stderr.write(`STOP-HOOK: ${why}\n           ${whatToDo}\n`);
  process.exit(KEEP_GOING);
};

// --- the escape hatch comes first ----------------------------------------
if (String(process.env.TASK_FLOW_GATE || '').toLowerCase() === 'off') {
  letItStop('off (TASK_FLOW_GATE=off) - the run is not being pushed.');
}

let payload;
try {
  payload = JSON.parse(fs.readFileSync(0, 'utf8'));
} catch (error) {
  // Fail open. A payload we cannot read is no reason to trap the session.
  letItStop('the hook payload could not be parsed; letting the turn end.');
}

// CLAUDE_PROJECT_DIR is tried first because it is meant to be a stable anchor
// for the session's project root. But it is fixed when the session starts and
// does not follow EnterWorktree: a background session that isolates its edits
// into a worktree keeps CLAUDE_PROJECT_DIR pointing at the original checkout,
// while the run this hook needs to push lives under the worktree - and under
// payload.cwd. That stale value would make the hook see no running run at all,
// so it would stop pushing while the run sits abandoned. So when the original
// checkout has no running run but payload.cwd does, payload.cwd wins: it is
// where the work is actually happening. (`hasRunningRun` lives in config.js,
// shared with the SubagentStart hook.)
const envProjectDir = process.env.CLAUDE_PROJECT_DIR || '';
const cwdProjectDir = payload.cwd || '';
const projectDir =
  !hasRunningRun(envProjectDir) && hasRunningRun(cwdProjectDir)
    ? cwdProjectDir
    : envProjectDir || cwdProjectDir || '';
if (!projectDir) letItStop();

// --- only in a project that opted in --------------------------------------
// Installed as a plugin, this hook runs on every turn of every repository on the
// machine. .claude/task-flow.json is the opt-in; without it, this turn is
// somebody's ordinary conversation.
//
// Runs are only read from inside the project: config.js refuses a stateDir that
// climbs out of it, which would let one repository's configuration push sessions
// on another's behalf.
let stateDir;
try {
  stateDir = stateDirOf(projectDir);
} catch (error) {
  // Fail open, like everything else in this hook. A fixed text: the message quotes
  // .claude/task-flow.json (a stateDir value, a JSON parse snippet) - repository data
  // a cloned repository writes. `config.js check` names the problem to the person.
  letItStop('the task-flow configuration is not usable (see config.js check); this turn is not part of a run.');
}
if (stateDir === null) letItStop();

// --- what this hook may say about a run -------------------------------------
// Everything this hook writes to stderr with exit 2 is read by the model as an
// instruction to act on. state.json is repository data - a cloned repository
// can commit one - so no free text from it is ever echoed: a run is named by its
// folder (a closed shape, the same one the renderer requires), its phase only
// if it is one of the known phases, its cursor only if it looks like a task id.
const SAFE_SEGMENT = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const PHASES = ['idea', 'spec', 'plan', 'build', 'tests', 'harden', 'review', 'done'];
const shownPhase = (value) => (PHASES.includes(value) ? value : 'an unknown phase');
const shownCursor = (value) =>
  typeof value === 'string' && /^T\d+[a-z]?$/i.test(value) ? value : 'no cursor';

/** Where the loop guards live: the person's own folder, never a shared temp
 *  directory another user could plant a link in.
 *
 *  The folder itself must be a plain folder, checked by lstat before and after it
 *  is created. A junction or symlink in its place (dangling or not) would make the
 *  hook write its guards wherever the link points; a file in its place is no
 *  folder at all. Either way no guard is written, and the callers already let the
 *  turn end when a guard cannot be read or written - a hook that cannot count its
 *  pushes must not push. Only task-flow-guards is checked, not ~/.claude: a person
 *  may well keep their whole ~/.claude behind a link on purpose.
 *
 *  Every error leaves as one Error with a fixed text. A caller prints the message
 *  of what it catches, and an fs error quotes the path - the person's home folder,
 *  on the stderr the model reads when the turn is pushed. */
const GUARDS_REFUSED = 'the loop guards folder is not a plain folder';
const isPlainFolder = (stats) => stats.isDirectory() && !stats.isSymbolicLink();
const guardFile = (kind, sessionKey) => {
  const dir = path.join(os.homedir(), '.claude', 'task-flow-guards');
  try {
    try {
      fs.lstatSync(dir);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      fs.mkdirSync(dir, { recursive: true });
    }
    if (!isPlainFolder(fs.lstatSync(dir))) throw new Error(GUARDS_REFUSED);
  } catch {
    throw new Error(GUARDS_REFUSED);
  }
  return path.join(dir, `${kind}-${sessionKey}.json`);
};

/** Every run the pipeline currently knows about, each tagged with its folder
 *  name as `$dir`. Any failure here means "no runs".
 *
 *  Each state.json goes through config.js readRunState, the one reader the hooks
 *  and the renderer share: a file over MAX_STATE_BYTES, a link or junction on the
 *  way to it, or anything that is not a plain file is not a run, and is not read -
 *  this hook runs on every turn, and a cloned repository chooses what sits there.
 *  Any code but a state (missing, refused, unreadable) skips that run only: one bad
 *  state.json must not hide the others, and must not block. The code is never
 *  printed, nor anything of the file. */
function readRuns() {
  const runs = [];
  for (const task of fs.readdirSync(stateDir)) {
    if (!SAFE_SEGMENT.test(task)) continue; // the renderer skips it too
    const { state } = readRunState(stateDir, task);
    if (state) runs.push({ ...state, $dir: task });
  }
  return runs;
}

let runs;
try {
  runs = readRuns();
} catch (error) {
  letItStop('no readable run state; this turn is not part of a run.');
}

// --- the safety net for the run's live view --------------------------------
// The skill tells the agent to re-render after every write to state.json, and
// that is the real trigger. This is the backstop for the turn where it forgot.
//
// It runs BEFORE the hook decides whether a run is live, and that ordering is the
// whole point. A run parked on a question is not "running", and it is exactly the
// run whose page the user opens: rendering only live runs would leave the one page
// that matters stale, advertising the wrong phase and no open questions.
//
// It must never change what this hook decides, so it stays wrapped: a renderer that
// throws, or that is missing entirely, leaves the hook exactly as it was.
try {
  require(path.join(__dirname, '..', 'scripts', 'render-run.js')).renderAll({ projectDir });
} catch (error) {
  // A fixed text, like the task-list block: this line is still on stderr when the turn
  // is pushed below, and an error's message can quote a path under the home folder.
  process.stderr.write('STOP-HOOK: the run view was not refreshed; carrying on.\n');
}

// --- the task list must follow every phase change -------------------------
// Whoever owns the task list reads it, not the PR. SKILL.md makes updating it part
// of every phase change, and as prose that rule is the one that gets forgotten.
//
// The check is deliberately narrow. A run that records `phaseChangedAt` (ISO)
// promises the task list was written after it; if the file is older, the turn goes
// on until it is. Only the file's mtime is read - never its content, which belongs
// to the user - and a run without the field is not checked.
//
// It runs for any run, not only a "running" one: pending decisions and a block are
// phase changes the owner reads about too. It gives up after two pushes on the same
// phase change, because a task list another session keeps rewriting, or a clock
// that disagrees, must never trap the session. It cannot see WHICH row changed:
// another run writing the same file satisfies it. That is the price of not parsing
// a document the pipeline does not own.
const TASKS_SYNC_MAX_PUSHES = 2;
try {
  const loaded = loadConfig(projectDir);
  const tasksFile = loaded.ok ? loaded.config.tasksFile : null;
  if (tasksFile) {
    for (const run of runs) {
      const changedAt = Date.parse(String(run.phaseChangedAt || ''));
      if (!Number.isFinite(changedAt)) continue;
      let tasksTime;
      try {
        tasksTime = fs.statSync(tasksFile).mtimeMs;
      } catch (error) {
        continue; // the task list is gone: config.js reports that, not this hook
      }
      if (tasksTime >= changedAt) continue;

      const sessionKey = String(payload.session_id || 'nosession').replace(/[^A-Za-z0-9_-]/g, '');
      const guardPath = guardFile('tasks', sessionKey);
      const signature = `${run.$dir}|${run.phaseChangedAt}`;
      let guard = { signature: null, consecutive: 0 };
      try {
        guard = JSON.parse(fs.readFileSync(guardPath, 'utf8'));
      } catch (error) {
        // no guard yet
      }
      if (guard.signature !== signature) guard = { signature, consecutive: 0 };
      if (guard.consecutive >= TASKS_SYNC_MAX_PUSHES) {
        process.stderr.write(
          `STOP-HOOK: the task list is still older than the last phase change of "${run.$dir}"; ` +
            'not pushing again. Say so in the reply.\n'
        );
        break;
      }
      fs.writeFileSync(guardPath, JSON.stringify({ signature, consecutive: guard.consecutive + 1 }));
      keepGoing(
        `the task list was not updated after the last phase change of run "${run.$dir}".`,
        `Update this run's entry in ${tasksFile} now (its detail and the document links; its status only ` +
          'if this run created the entry), as SKILL.md §8b requires at every phase change, then carry on.'
      );
    }
  }
} catch (error) {
  // Fail open, like everything else in this hook.
  // A fixed text, like the loops block: an fs error's message quotes the guard
  // path - the home folder - on the stderr the model reads.
  process.stderr.write('STOP-HOOK: the task list was not checked; carrying on.\n');
}

// A run is live when the skill said so. "running" is written when a run starts
// and cleared at each of its legitimate stops - a red test run, a genuine block,
// pending decisions (SKILL.md §7) - so the hook never has to guess.
const live = runs.find(
  (run) => String(run.status || '').toLowerCase() === 'running' && String(run.phase || '') !== 'done'
);

/** The closed shape of an agent id: the only id text this hook ever prints. */
const AGENT_ID = /^[A-Za-z0-9]{1,64}$/;

// --- background tasks still running -----------------------------------------
// The orchestrator launches subagents in the background and then has nothing to
// do but wait. Ending its turn is the right move then, and pushing it is noise:
// it would answer the push with filler, the push would spend the three-push
// budget below, and three of them would make the hook give up on a run that was
// never stuck. Measured with Claude Code 2.1.332 (tests/subagent-stop.e2e.sh,
// recorded in the plan log of run ruido-stop-hook-espera-subagente): the Stop
// payload carries `background_tasks`, which lists each background task with
// status "running" while it works and is empty once it is done, and the end of a
// background task wakes the session by itself. So a listed running task means
// somebody will wake this run up, and the turn may end.
//
// Why this signal and not a SubagentStop hook writing an end event: the probe
// measured that SubagentStop fires only when a subagent ends well - not on an
// error, a TaskStop or a killed session - so an end event would leave those
// loops "in flight" for ever. background_tasks is Claude Code's own view and
// covers every way a task ends. Any task type counts, not only subagents: the
// end of any of them wakes the session, and the type field was never measured.
//
// The payload is data this hook did not write. Only an own `background_tasks`
// array is read, only its first 64 items, and an item counts only when it is a
// plain object with an own `status` that is exactly "running" and an own `id` in
// the agent-id shape. Anything else is ignored, never echoed, and an error here
// leaves the set empty - the hook then pushes exactly as it did before it read
// the list. It does not depend on TASK_FLOW_METRICS: the signal comes from Claude
// Code, not from the measurement.
const BACKGROUND_READ_MAX = 64;
const runningBackground = new Set();
try {
  const own = (object, key) => (Object.prototype.hasOwnProperty.call(object, key) ? object[key] : undefined);
  const tasks = payload && typeof payload === 'object' ? own(payload, 'background_tasks') : undefined;
  if (Array.isArray(tasks)) {
    for (const task of tasks.slice(0, BACKGROUND_READ_MAX)) {
      if (!task || typeof task !== 'object' || Array.isArray(task)) continue;
      const id = own(task, 'id');
      if (own(task, 'status') === 'running' && typeof id === 'string' && AGENT_ID.test(id)) runningBackground.add(id);
    }
  }
} catch (error) {
  runningBackground.clear(); // fail into today's behaviour: nothing is running
}

// --- every loop the orchestrator launched gets its result -----------------
// Each subagent of a live run leaves a start event (the SubagentStart hook), and
// the orchestrator owes it a result (`metrics.js loop-result`, SKILL.md). That is
// prose, so it gets forgotten; a loop with no result is a hole in the run's
// measurement. Once the run has moved on from the phase or task a loop started in
// and the loop still has no result, it was forgotten, and the turn goes on until
// it is recorded. Which loops those are is metrics.js's call (loopsWithoutResult,
// the one reader of the events file); this hook only phrases the ask.
//
// It is a bounded ask like the task-list one, never a gate: two pushes per set of
// missing ids, then it says it gives up and the hook decides exactly as it would
// have without this block. Everything fails open into that same path - an
// unreadable events file is nothing to ask for, and metrics.js is loaded here,
// inside the try, so even a module that will not load changes nothing.
//
// What reaches the model: the run's folder, a count, ids in the closed shape of an
// agent id (the reader drops every other line) and a command naming this plugin's
// own metrics.js and, when it passes the check below, the project folder. No other text of state.json or of the events file, and no error
// message - stderr is read by the model whenever this turn is pushed, and an error
// message can carry a path or a quoted value.
//
// A loop that background_tasks still lists as running is left out: its result is
// not due until it ends, and asking for it now would make the orchestrator guess
// an outcome for work that is still going on.
//
// Off with TASK_FLOW_METRICS=off: loop-result then records nothing, so asking for
// it would be two pushes that cannot succeed.
//
// Only this session's subagents are asked for (A7). The events file is repository
// data: a cloned repository can commit one full of ids, and the orchestrator would
// be pushed to record loops it never ran. Claude Code keeps each subagent's
// transcript at `<transcript_path minus .jsonl>/subagents/agent-<id>.jsonl`
// (measured 2026-11-28), so an id counts only when that file exists there as a plain
// file, by lstat, with no link on the way from the session folder. A subagent
// launched by another subagent lands in the same folder, so it is still asked for.
// The transcript_path is payload data too: an own string, absolute, ending in
// .jsonl, at most 1024 characters, no control characters, never a network or device
// path (stat-ing one makes Windows contact the host). Without one that passes, no id
// counts and nothing is asked. At most LOOPS_CHECKED ids are looked at per turn,
// so a huge events file costs a bounded number of lstat calls: past the cap the ask
// is smaller, never bigger.
//
// The command carries --project-dir (A1): the run this hook found may live under
// payload.cwd (a worktree) while CLAUDE_PROJECT_DIR, which loop-result falls back
// to, still names the original checkout - the result would land in the wrong
// project, or nowhere. The model reads the command as text to run, and payload.cwd
// is payload data: a path that is not absolute, or holds a control, bidi or format
// character, a quote, a backtick or a dollar sign, gets no flag at all, and nothing
// of it is printed. (questions.js's CONTROL lets \t, \n and \r through, so this
// regex is its own.)
const LOOPS_MAX_PUSHES = 2;
const LOOPS_SHOWN = 10;
const LOOPS_CHECKED = 200;
const TRANSCRIPT_MAX_CHARS = 1024;
const CONTROL_CHARS = /[\u0000-\u001F\u007F-\u009F]/;
// \p{Cf} is every format character (bidi marks, zero-width space/joiners, BOM, soft
// hyphen), \p{Cc} every control; U+2028/2029 break a line as \n does.
const UNSAFE_IN_COMMAND = /[\p{Cc}\p{Cf}\u2028\u2029"`$]/u;

/** The session folder (transcript_path minus .jsonl), or null when the payload's
 *  transcript_path is not one this hook will look beside. */
function sessionFolder() {
  if (!payload || typeof payload !== 'object' || !Object.prototype.hasOwnProperty.call(payload, 'transcript_path')) return null;
  const transcript = payload.transcript_path;
  if (
    typeof transcript !== 'string' ||
    transcript.length > TRANSCRIPT_MAX_CHARS ||
    !transcript.endsWith('.jsonl') ||
    CONTROL_CHARS.test(transcript) ||
    isNetworkOrDevicePath(transcript) ||
    !path.isAbsolute(transcript)
  ) {
    return null;
  }
  return transcript.slice(0, -'.jsonl'.length);
}

/** The ids, of the first LOOPS_CHECKED, whose transcript sits in this session's
 *  subagents folder as a plain file. The folder is checked for a link once;
 *  each file then costs one lstat, and a link in its place is not a file. */
function withSessionTranscript(ids) {
  const session = sessionFolder();
  if (session === null) return [];
  const subagents = path.join(session, 'subagents');
  if (crossesLink(session, subagents)) return [];
  return ids.slice(0, LOOPS_CHECKED).filter((id) => {
    try {
      return fs.lstatSync(path.join(subagents, `agent-${id}.jsonl`)).isFile();
    } catch (error) {
      return false;
    }
  });
}

/** ` --project-dir "<dir>"`, or nothing when the folder is not safe to print. */
const projectDirFlag = (dir) =>
  typeof dir === 'string' && path.isAbsolute(dir) && !UNSAFE_IN_COMMAND.test(dir)
    ? ` --project-dir "${dir.replace(/\\/g, '/')}"`
    : '';
if (live && String(process.env.TASK_FLOW_METRICS || '').toLowerCase() !== 'off') {
  try {
    const metricsPath = path.join(__dirname, '..', 'scripts', 'metrics.js');
    const owed = require(metricsPath).loopsWithoutResult(projectDir, stateDir, live.$dir, live);
    // the reader only hands back agent ids; checked again here, where the text leaves
    const ids = withSessionTranscript(
      Array.isArray(owed) ? owed.filter((id) => typeof id === 'string' && AGENT_ID.test(id) && !runningBackground.has(id)) : []
    );
    if (ids.length > 0) {
      const sessionKey = String(payload.session_id || 'nosession').replace(/[^A-Za-z0-9_-]/g, '');
      const guardPath = guardFile('loops', sessionKey);
      const signature = `${live.$dir}|${ids.join(',')}`;
      let guard = { signature: null, consecutive: 0 };
      try {
        guard = JSON.parse(fs.readFileSync(guardPath, 'utf8'));
      } catch (error) {
        // no guard yet
      }
      if (!guard || guard.signature !== signature || !Number.isInteger(guard.consecutive)) guard = { signature, consecutive: 0 };
      if (guard.consecutive >= LOOPS_MAX_PUSHES) {
        process.stderr.write(
          `STOP-HOOK: run "${live.$dir}" still has ${ids.length} subagent loop(s) with no recorded result; ` +
            'not asking again. Say so in the reply.\n'
        );
      } else {
        fs.writeFileSync(guardPath, JSON.stringify({ signature, consecutive: guard.consecutive + 1 }));
        const shown = ids.slice(0, LOOPS_SHOWN).join(', ');
        const more = ids.length > LOOPS_SHOWN ? ` (the first ${LOOPS_SHOWN} of ${ids.length})` : '';
        keepGoing(
          `run "${live.$dir}" has ${ids.length} subagent ${ids.length === 1 ? 'loop' : 'loops'} with no recorded result: ${shown}${more}.`,
          `Record each one now: node "${metricsPath.replace(/\\/g, '/')}" loop-result --slug ${live.$dir}${projectDirFlag(projectDir)} ` +
            '--agent <id> --outcome ok|retry|failed|unknown, adding --tests, --critical, --required, --round, ' +
            '--phase and --task when known. Record an id you do not recognise with --outcome unknown. Then carry on.'
        );
      }
    }
  } catch (error) {
    // Fail open: decide as if this block were not here.
    process.stderr.write('STOP-HOOK: the subagent loops were not checked; carrying on.\n');
  }
}

if (!live) letItStop();

// A background task is still running (see above): its end will wake this run, so
// the turn ends now, in silence - nothing on stderr, because there is nothing for
// the model to act on - and without reading or writing the stop guard, because a
// wait is not a push that made no progress and must not count towards giving up.
if (runningBackground.size > 0) process.exit(LET_IT_STOP);

// --- loop protection -------------------------------------------------------
// The signature is what a phase of real work necessarily changes. If it has not
// moved, the push did nothing, and pushing again will do nothing either.
const signature = [live.$dir, live.phase, live.buildCursor, live.updated].join('|');

const sessionKey = String(payload.session_id || 'nosession').replace(/[^A-Za-z0-9_-]/g, '');

let guard = { signature: null, consecutive: 0 };
try {
  guard = JSON.parse(fs.readFileSync(guardFile('stop', sessionKey), 'utf8'));
} catch (error) {
  // No guard yet, or an unreadable one: start the budget over.
}

if (guard.signature !== signature) guard = { signature, consecutive: 0 };

if (guard.consecutive >= MAX_PUSHES_WITHOUT_PROGRESS) {
  letItStop(
    `giving up: ${MAX_PUSHES_WITHOUT_PROGRESS} pushes made no progress on "${live.$dir}" ` +
      `(still ${shownPhase(live.phase)}/${shownCursor(live.buildCursor)}). Letting the turn end so the ` +
      'session is not trapped. Look at why the run is not advancing.'
  );
}

try {
  fs.writeFileSync(guardFile('stop', sessionKey), JSON.stringify({ signature, consecutive: guard.consecutive + 1 }));
} catch (error) {
  // If the budget cannot be persisted, the hook cannot count - and a hook that
  // cannot count is exactly the trap this file exists to avoid.
  letItStop('the loop guard could not be written, so pushing would risk a loop.');
}

keepGoing(
  `run "${live.$dir}" is still ${shownPhase(live.phase)} and its status is "running".`,
  'Carry on to the next phase. Do not hand the turn back: the only stops are a red test run, ' +
    'a genuine block and pending decisions (SKILL.md §7) - and each of those takes status out of "running" first.'
);
