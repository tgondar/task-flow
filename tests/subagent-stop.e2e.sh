#!/usr/bin/env bash
# End-to-end probe of the six facts the "quiet Stop while a subagent works" design
# rests on (spec 261128 FR-001..FR-004, plan T1). It MEASURES, it does not test:
# the result decides the shape of the build (FR-004), so it exits 0 whenever the
# measurement ran to the end, whatever the facts turn out to be, and 1 only when
# no measurement was possible (no session id, no transcript, a session that never
# returned).
#
#   1. Stop fires at the end of the turn while a background subagent runs
#      (1b: at that moment the subagent's agent-<id>.jsonl already exists in the
#      session's subagents/ folder - the "alive" check the build relies on).
#   2. The SubagentStop payload carries an agent_id equal to the SubagentStart one.
#   3. SubagentStop fires on success, error, TaskStop and a session killed by
#      force - per kind of end.
#   4. The end notification of a background subagent wakes the orchestrator (a
#      Stop after the end), also when the subagent fails.
#   5. `claude --resume` keeps the session_id (only "same"/"different").
#   6. SubagentStop runs before the Stop of the turn the end notification opens.
#
# Five sessions, each with one background subagent:
#   S1 success  - the subagent pings for ~45 s; the orchestrator ends its turn.
#   S2 error    - CLAUDE_CODE_SUBAGENT_MODEL names a model that does not exist,
#                 so the subagent starts and the API refuses it. "Failed" is read
#                 from its transcript's closed isApiErrorMessage flag; without it
#                 the "error" kind is "not measured" (counts as "did not fire").
#   S3 TaskStop - the subagent pings for ~60 s; the orchestrator stops it.
#   S4 killed   - the subagent pings for ~90 s; this script kills the session's
#                 whole process tree once SubagentStart is seen, waits 10 s, and
#                 checks that no process of that tree is left.
#   S5 resume   - `claude -p --resume <S1>`; compares the session_id of its Stop.
#
# Why ping and not sleep: Claude Code 2.1.332 refuses `sleep 45` in the Bash tool
# ("Blocked: standalone sleep") and refuses `sleep 45 && echo` too; a background
# sleep lets the subagent end at once, which measures nothing.
#
# The measurement hooks are the probe's own (probe-hook.js), never the product's:
# each call appends one line to $SCRATCH/events.jsonl with the event name, the
# agent_id only when it matches ^[A-Za-z0-9]{1,64}$, the payload's KEY NAMES, the
# time, and the session_id (kept only to compare same/different inside the
# scratch; never printed). On Stop it also records, per agent already seen in a
# SubagentStart of the same session, whether agent-<id>.jsonl exists, and the
# shape-checked ids background_tasks lists as running. The hook always exits 0
# and writes nothing to stdout/stderr, so the probe's Stop never pushes.
#
# Run: bash tests/subagent-stop.e2e.sh
# Slow and paid (five Claude sessions with subagents), so it is not part of any CI.
#
# --product (plan T9, SC-002/SC-003): only S1, with the PRODUCT's Stop hook. The
# scratch project gets plugin/hooks/*.js and plugin/scripts/*.js in the plugin's
# layout (as tests/loops.e2e.sh lays it out), a .claude/task-flow.json and one run
# with status "running". The Stop hook is the real stop.js behind a measuring shim
# (stop-shim.js): it runs stop.js with the payload, passes its stdout, stderr and
# exit code through untouched, and records the exit code and the shape-checked
# running ids of background_tasks in events.jsonl. The probe never reads or prints
# stop.js's stderr - only exit codes. SubagentStart/SubagentStop stay the probe's
# own measurement hooks. Measured:
#   SC-002 - Stops with exit 2 while background_tasks listed a running task
#            (expected 0); "não medido" when no Stop saw the subagent listed.
#   SC-003 - at least one Stop with exit 2 after the subagent's SubagentStop,
#            while the run is still "running" (expected "confirma").
# stop.js writes its loop guard to ~/.claude/task-flow-guards/stop-<session>.json,
# outside the scratch; the trap deletes that one file of this scratch's session
# (unguard.js) and nothing else there. The shim points the child's LOCALAPPDATA
# and XDG_STATE_HOME into the scratch, so the renderer's viewer feed for this
# throwaway project never lands in the person's real feed folder.
#   bash tests/subagent-stop.e2e.sh --product
#
# The rules of tests/stop.e2e.sh hold: --permission-mode acceptEdits, the scratch
# project lives OUTSIDE ~/.claude, and every finding is a FACT - events, times,
# which files exist, closed transcript fields - never the wording of a reply.
# Nothing of a transcript or payload is printed beyond counts, booleans and the
# closed result words (FR-003). --setting-sources project keeps the user's
# settings, and with them an installed copy of this plugin, out of the sessions.
# The sessions get only the Agent, Bash and TaskStop tools (--tools), Bash only
# for the exact commands below (--allowedTools), and anything that would ask for
# permission is refused (--permission-prompts none).

set -u

PRODUCT=0
case "${1:-}" in
  '') ;;
  --product) PRODUCT=1 ;;
  *) echo "usage: bash tests/subagent-stop.e2e.sh [--product]" >&2; exit 1 ;;
esac

ROOT_DIR="$(cd "$(dirname "$0")/.." && pwd)"
# mktemp -d, not a $$ name: on a shared /tmp another user could own a guessable folder.
SCRATCH="$(mktemp -d "${TMPDIR:-/tmp}/taskflow-subagent-stop-e2e-XXXXXX")" || exit 1
BGPID=""

# The one process tree this script starts in the background (S4). Windows: the
# Windows pid of the subshell, killed with its whole tree; elsewhere kill -9.
kill_tree() {
  local pid="$1" win=""
  [ -r "/proc/$pid/winpid" ] && win="$(cat "/proc/$pid/winpid")"
  if [ -n "$win" ] && command -v taskkill >/dev/null 2>&1; then
    taskkill //F //T //PID "$win" >/dev/null 2>&1
  else
    pkill -9 -P "$pid" 2>/dev/null
    kill -9 "$pid" 2>/dev/null
  fi
}
cleanup() {
  if [ -n "$BGPID" ]; then kill_tree "$BGPID"; fi
  if [ -f "$SCRATCH/unguard.js" ]; then node "$SCRATCH/unguard.js" "$SCRATCH"; fi
  rm -rf "$SCRATCH"
}
trap cleanup EXIT

if ! command -v claude >/dev/null 2>&1; then
  echo "SKIP: the claude CLI is not on PATH; the end-to-end probe needs it." >&2
  exit 0
fi

# Windows: a TMPDIR may use backslashes and any casing, so normalise both first.
case "$(printf '%s' "$SCRATCH" | tr '\134' / | tr '[:upper:]' '[:lower:]')/" in
  *"/.claude/"*) echo "ABORT: scratch dir is under ~/.claude." >&2; exit 1 ;;
esac

RUNNER=""
if command -v timeout >/dev/null 2>&1; then RUNNER="timeout 420"; fi
if [ -z "$RUNNER" ]; then
  echo "NOTE: 'timeout' is not available - a hung session will hang this script." >&2
fi

now_ms() { node -e 'process.stdout.write(String(Date.now()))'; }

# --- the probe project: measurement hooks only --------------------------------
P="$SCRATCH/p"
mkdir -p "$P/.claude"
cat > "$P/.claude/probe-hook.js" <<'JS'
'use strict';
// argv[2]: the event name. Appends one closed-shape line to <scratch>/events.jsonl.
const fs = require('fs');
const path = require('path');
const AGENT = /^[A-Za-z0-9]{1,64}$/;
const out = path.join(__dirname, '..', '..', 'events.jsonl');
try {
  let payload = {};
  try { payload = JSON.parse(fs.readFileSync(0, 'utf8')); } catch { /* recorded with no keys */ }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) payload = {};
  const own = (key) => (Object.prototype.hasOwnProperty.call(payload, key) ? payload[key] : undefined);
  const agent = own('agent_id');
  const session = own('session_id');
  const record = {
    event: process.argv[2],
    at: Date.now(),
    keys: Object.keys(payload).sort(),
    agent: typeof agent === 'string' && AGENT.test(agent) ? agent : null,
    session: typeof session === 'string' ? session : null,
  };
  if (record.event === 'Stop') {
    const tasks = own('background_tasks');
    record.running = Array.isArray(tasks)
      ? tasks.filter((t) => t && typeof t === 'object' && t.status === 'running' && typeof t.id === 'string' && AGENT.test(t.id)).map((t) => t.id)
      : null;
    record.files = {};
    const transcript = own('transcript_path');
    if (typeof transcript === 'string' && transcript.endsWith('.jsonl')) {
      const dir = path.join(path.dirname(transcript), path.basename(transcript, '.jsonl'), 'subagents');
      let lines = [];
      try { lines = fs.readFileSync(out, 'utf8').split('\n'); } catch { /* none yet */ }
      for (const line of lines) {
        let e = null;
        try { e = JSON.parse(line); } catch { continue; }
        if (!e || e.event !== 'SubagentStart' || !e.agent || e.session !== record.session) continue;
        let file = false;
        try { file = fs.lstatSync(path.join(dir, `agent-${e.agent}.jsonl`)).isFile(); } catch { /* absent */ }
        record.files[e.agent] = file;
      }
    }
  }
  fs.appendFileSync(out, JSON.stringify(record) + '\n');
} catch { /* a measurement hook never disturbs the session */ }
process.exitCode = 0;
JS
hook() { printf '{ "hooks": [ { "type": "command", "command": "node \\"$CLAUDE_PROJECT_DIR/.claude/probe-hook.js\\" %s", "timeout": 5 } ] }' "$1"; }
cat > "$P/.claude/settings.json" <<JSON
{
  "hooks": {
    "Stop": [ $(hook Stop) ],
    "SubagentStart": [ $(hook SubagentStart) ],
    "SubagentStop": [ $(hook SubagentStop) ]
  }
}
JSON
: > "$SCRATCH/events.jsonl"

# --- --product: the real stop.js behind the measuring shim --------------------
if [ "$PRODUCT" = 1 ]; then
# Written first, so the trap can clean the guard however the session ends.
cat > "$SCRATCH/unguard.js" <<'JS'
'use strict';
// argv[2]: the scratch folder. Deletes the product Stop hook's loop guard of THIS
// scratch's sessions only: ~/.claude/task-flow-guards/stop-<session_id>.json, the
// name stop.js's guardFile gives it. The ids come from the session's own output
// and the scratch's events; only the closed
// session-id shape counts, which stop.js's key leaves unchanged, so the name is
// exactly its guard and cannot reach another file. Nothing else in that folder is
// touched (no tasks-/loops- guard is written: the run has no phaseChangedAt and
// no loop events). Prints nothing, never fails.
const fs = require('fs');
const os = require('os');
const path = require('path');
const scratch = process.argv[2];
const SESSION_ID = /^[A-Za-z0-9-]{1,64}$/;
const ids = new Set();
try { ids.add(JSON.parse(fs.readFileSync(path.join(scratch, 'session-S1.json'), 'utf8')).session_id); } catch { /* none */ }
let lines = [];
try { lines = fs.readFileSync(path.join(scratch, 'events.jsonl'), 'utf8').split('\n'); } catch { /* none */ }
for (const line of lines) {
  try { const e = JSON.parse(line); if (e && typeof e === 'object') ids.add(e.session); } catch { /* not a record */ }
}
const dir = path.join(os.homedir(), '.claude', 'task-flow-guards');
// stop.js's guardFile refuses a guards folder that is a junction, a symlink or a
// file, and writes nothing there; so a stop-<id>.json reached through one is not
// its guard, and nothing is deleted.
let plainFolder = false;
try { const s = fs.lstatSync(dir); plainFolder = s.isDirectory() && !s.isSymbolicLink(); } catch { /* absent */ }
if (!plainFolder) ids.clear();
for (const id of ids) {
  if (typeof id !== 'string' || !SESSION_ID.test(id)) continue;
  const file = path.join(dir, `stop-${id}.json`);
  try { if (fs.lstatSync(file).isFile()) fs.unlinkSync(file); } catch { /* absent */ }
}
JS
mkdir -p "$P/.claude/hooks" "$P/.claude/scripts" "$P/.claude/task-flow/probe" "$P/docs" "$SCRATCH/home"
cp "$ROOT_DIR"/plugin/hooks/*.js "$P/.claude/hooks/"
cp "$ROOT_DIR"/plugin/scripts/*.js "$P/.claude/scripts/"
echo '{ "docsDir": "docs", "language": "EN", "tasksFile": "tasks.md" }' > "$P/.claude/task-flow.json"
echo '# Tasks' > "$P/docs/tasks.md"
echo '{ "task": "probe", "phase": "plan", "status": "running", "buildCursor": "T1", "updated": "2026-11-28T10:00:00Z" }' \
  > "$P/.claude/task-flow/probe/state.json"
cat > "$P/.claude/hooks/stop-shim.js" <<'JS'
'use strict';
// The product's stop.js (beside this file) behind a measurement: it gets the exact
// payload, its stdout, stderr and exit code go back to Claude Code untouched (this
// shim never reads them), and one closed-shape line goes to <scratch>/events.jsonl:
// the time the Stop fired, stop.js's exit code, the ids background_tasks lists as
// running - read the way stop.js reads them (own property, first 64 items, plain
// objects with an own status exactly "running" and an own id in the agent-id
// shape) - and the session_id (for the measurement and the guard cleanup only;
// never printed). The child's LOCALAPPDATA/XDG_STATE_HOME point into the scratch:
// the renderer writes a viewer feed there, and a throwaway project's feed must not
// land in the person's real folder. Nothing else of the environment changes.
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');
const AGENT = /^[A-Za-z0-9]{1,64}$/;
const at = Date.now();
const scratch = path.join(__dirname, '..', '..', '..');
let input = '';
try { input = fs.readFileSync(0, 'utf8'); } catch { /* an empty payload */ }
const env = {};
for (const [k, v] of Object.entries(process.env)) if (!/^(localappdata|xdg_state_home)$/i.test(k)) env[k] = v;
env.LOCALAPPDATA = path.join(scratch, 'home');
env.XDG_STATE_HOME = path.join(scratch, 'home');
const child = spawnSync(process.execPath, [path.join(__dirname, 'stop.js')], { input, env, stdio: ['pipe', 'inherit', 'inherit'] });
const exit = Number.isInteger(child.status) ? child.status : null;
try {
  let payload = {};
  try { payload = JSON.parse(input); } catch { /* recorded with nothing */ }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) payload = {};
  const own = (o, key) => (Object.prototype.hasOwnProperty.call(o, key) ? o[key] : undefined);
  const tasks = own(payload, 'background_tasks');
  const session = own(payload, 'session_id');
  const running = Array.isArray(tasks)
    ? tasks.slice(0, 64).filter((t) => t && typeof t === 'object' && !Array.isArray(t)
      && own(t, 'status') === 'running' && typeof own(t, 'id') === 'string' && AGENT.test(own(t, 'id'))).map((t) => t.id)
    : null;
  fs.appendFileSync(path.join(scratch, 'events.jsonl'),
    JSON.stringify({ event: 'Stop', at, exit, running, session: typeof session === 'string' ? session : null }) + '\n');
} catch { /* the measurement never changes what stop.js decided */ }
// A stop.js that never ran (no exit code) lets the turn end: stop.js fails open too.
process.exit(exit === null ? 0 : exit);
JS
shimhook() { printf '{ "hooks": [ { "type": "command", "command": "node \\"$CLAUDE_PROJECT_DIR/.claude/hooks/stop-shim.js\\"", "timeout": 30 } ] }'; }
cat > "$P/.claude/settings.json" <<JSON
{
  "hooks": {
    "Stop": [ $(shimhook) ],
    "SubagentStart": [ $(hook SubagentStart) ],
    "SubagentStop": [ $(hook SubagentStop) ]
  }
}
JSON
cat > "$SCRATCH/measure-product.js" <<'JS'
'use strict';
// argv: the scratch folder. Prints closed-shape lines only: counts and the closed
// result words - never an id, a path or anything stop.js wrote.
const fs = require('fs');
const path = require('path');
const scratch = process.argv[2];
const NM = 'não medido';
const AGENT = /^[A-Za-z0-9]{1,64}$/;
let text = '';
try { text = fs.readFileSync(path.join(scratch, 'events.jsonl'), 'utf8'); } catch { /* none */ }
const events = text.split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } })
  .filter((e) => e && typeof e === 'object' && typeof e.at === 'number' && typeof e.event === 'string');
const start = events.find((e) => e.event === 'SubagentStart' && typeof e.agent === 'string' && AGENT.test(e.agent));
const agent = start ? start.agent : null;
const end = agent ? events.find((e) => e.event === 'SubagentStop' && e.agent === agent) || null : null;
// Only the Stops the shim recorded: an exit code and a background_tasks array.
const stops = events.filter((e) => e.event === 'Stop' && Number.isInteger(e.exit) && Array.isArray(e.running));
const listed = agent ? stops.filter((s) => s.running.includes(agent)) : [];
// SC-002 counts a push while ANY task is listed running: stop.js is silent for all of them.
const pushedWhileRunning = stops.filter((s) => s.exit === 2 && s.running.length > 0).length;
let status = null;
try { status = JSON.parse(fs.readFileSync(path.join(scratch, 'p', '.claude', 'task-flow', 'probe', 'state.json'), 'utf8')).status; } catch { /* below */ }
const after = end ? stops.filter((s) => s.at > end.at && !s.running.includes(agent)) : [];
const sc2 = listed.length ? String(pushedWhileRunning) : NM;
const sc3 = !end || !after.length || status !== 'running' ? NM : after.some((s) => s.exit === 2) ? 'confirma' : 'falha';
const pushes = stops.filter((s) => s.exit === 2).length;
console.log(`        measured: Stop ${stops.length}, exit 2 ${pushes}; listing the subagent as running ${listed.length}; SubagentStop ${end ? 1 : 0}; Stops after its end ${after.length}; run still running ${status === 'running'}`);
console.log(`SC-002: ${sc2}`);
console.log(`SC-003: ${sc3}`);
JS
fi

# --- the measurement: written before the sessions, run after them -------------
cat > "$SCRATCH/measure.js" <<'JS'
'use strict';
// argv: the scratch folder. Prints closed-shape lines only: counts, booleans and
// the closed result words - never a reply, a path, a session_id or an agent_id.
const fs = require('fs');
const os = require('os');
const path = require('path');
const scratch = process.argv[2];
const SESSION_ID = /^[A-Za-z0-9-]{1,64}$/;
const NM = 'não medido';
const read = (name) => { try { return fs.readFileSync(path.join(scratch, name), 'utf8'); } catch { return ''; } };
const num = (name) => { const n = Number(read(name).trim()); return Number.isFinite(n) && n > 0 ? n : null; };
const lstat = (file) => { try { return fs.lstatSync(file); } catch { return null; } };
const isFile = (file) => { const s = lstat(file); return Boolean(s && s.isFile()); };
const records = (file) => {
  const out = [];
  let text = '';
  try { text = fs.readFileSync(file, 'utf8'); } catch { return out; }
  for (const line of text.split('\n')) {
    try { const r = JSON.parse(line); if (r && typeof r === 'object') out.push(r); } catch { /* not a record */ }
  }
  return out;
};
const blocks = (r) => (r.message && Array.isArray(r.message.content) ? r.message.content.filter((b) => b && typeof b === 'object') : []);
const events = read('events.jsonl').split('\n').map((l) => { try { return JSON.parse(l); } catch { return null; } })
  .filter((e) => e && typeof e === 'object' && typeof e.at === 'number' && typeof e.event === 'string');
const root = path.join(process.env.CLAUDE_CONFIG_DIR || path.join(os.homedir(), '.claude'), 'projects');
let dirs = [];
try { dirs = fs.readdirSync(root); } catch { /* below */ }

// One session: the events inside its time window (sessions run one after the
// other), its one subagent (the first SubagentStart), and where its transcripts are.
function sessionOf(label) {
  const start = num(`start-${label}`);
  const end = num(`end-${label}`);
  const evs = start && end ? events.filter((e) => e.at >= start && e.at <= end) : [];
  const starts = evs.filter((e) => e.event === 'SubagentStart' && e.agent);
  const agent = starts.length ? starts[0].agent : null;
  const startAt = agent ? starts[0].at : null;
  const stops = evs.filter((e) => e.event === 'Stop');
  const ends = evs.filter((e) => e.event === 'SubagentStop');
  const endEv = agent ? ends.find((e) => e.agent === agent) || null : null;
  let sid = null;
  try { sid = JSON.parse(read(`session-${label}.json`)).session_id; } catch { /* below */ }
  if (typeof sid !== 'string' || !SESSION_ID.test(sid)) {
    const e = evs.find((x) => typeof x.session === 'string' && SESSION_ID.test(x.session));
    sid = e ? e.session : null;
  }
  const dir = sid ? dirs.find((d) => isFile(path.join(root, d, `${sid}.jsonl`))) : null;
  const main = dir ? path.join(root, dir, `${sid}.jsonl`) : null;
  const sub = main && agent ? path.join(root, dir, sid, 'subagents', `agent-${agent}.jsonl`) : null;
  const subStat = sub ? lstat(sub) : null;
  // The subagent's end: its SubagentStop, else the last write of its transcript.
  const endAt = endEv ? endEv.at : subStat && subStat.isFile() ? subStat.mtimeMs : null;
  const inFlight = agent && endAt ? stops.find((s) => s.at > startAt && s.at < endAt) || null : null;
  return { label, start, end, evs, starts, agent, startAt, stops, ends, endEv, endAt, sid, main, sub, inFlight };
}
const S = Object.fromEntries(['S1', 'S2', 'S3', 'S4', 'S5'].map((l) => [l, sessionOf(l)]));
if (!S.S1.sid) { console.log('ABORT: no session id for S1'); process.exit(1); }
if (!S.S1.main) { console.log('ABORT: the S1 transcript was not found under the projects folder'); process.exit(1); }

for (const s of Object.values(S)) {
  const span = s.agent && s.endAt ? Math.round((s.endAt - s.startAt) / 1000) : null;
  console.log(`        measured: ${s.label} SubagentStart ${s.starts.length}, SubagentStop ${s.ends.length}, Stop ${s.stops.length}; subagent span ${span === null ? 'none' : `${span} s`}`);
}

// S2: did its subagent start and fail? Only the closed isApiErrorMessage flag.
const s2Failed = Boolean(S.S2.agent && S.S2.sub && records(S.S2.sub).some((r) => r.isApiErrorMessage === true));
// S3: did the orchestrator call TaskStop, without a tool error?
let taskStopOk = false;
if (S.S3.main) {
  const recs = records(S.S3.main);
  const ids = new Set();
  for (const r of recs) for (const b of blocks(r)) if (b.type === 'tool_use' && b.name === 'TaskStop') ids.add(b.id);
  for (const r of recs) for (const b of blocks(r)) if (b.type === 'tool_result' && ids.has(b.tool_use_id) && b.is_error !== true) taskStopOk = true;
}
// S4: the kill came after the subagent started and before any end of it.
const killAt = num('kill-S4');
const s4Killed = Boolean(S.S4.agent && killAt && S.S4.startAt < killAt && !(S.S4.endEv && S.S4.endEv.at < killAt));
console.log(`        measured: S2 subagent started and failed ${s2Failed}; S3 TaskStop without error ${taskStopOk}; S4 killed while its subagent ran ${s4Killed}`);

// Fact 1 and 1b: a Stop between the start and the end of S1's subagent.
const f1 = !S.S1.agent || !S.S1.endAt ? NM : S.S1.inFlight ? 'confirma' : 'falha';
const f1b = !S.S1.inFlight ? NM : S.S1.inFlight.files && S.S1.inFlight.files[S.S1.agent] === true ? 'confirma' : 'falha';
const listed = !S.S1.inFlight ? NM : String(Array.isArray(S.S1.inFlight.running) && S.S1.inFlight.running.includes(S.S1.agent));
const hasKey = events.filter((e) => e.event === 'Stop').some((e) => Array.isArray(e.keys) && e.keys.includes('background_tasks'));
console.log(`        measured: Stop payload has background_tasks ${hasKey}; it lists the S1 subagent as running during flight: ${listed}`);

// Fact 2: every SubagentStop names, by agent_id, a subagent its session started.
let stopsSeen = 0; let withKey = 0; let matched = 0;
for (const s of Object.values(S)) {
  for (const e of s.ends) {
    stopsSeen += 1;
    if (Array.isArray(e.keys) && e.keys.includes('agent_id')) withKey += 1;
    if (e.agent && s.starts.some((x) => x.agent === e.agent)) matched += 1;
  }
}
console.log(`        measured: SubagentStop events ${stopsSeen}, with agent_id ${withKey}, equal to a SubagentStart of the session ${matched}`);
const f2 = stopsSeen === 0 ? NM : matched === stopsSeen ? 'confirma' : 'falha';

// Fact 3, per kind of end.
const fired = (s) => (s.endEv ? 'disparou' : 'não disparou');
const f3 = {
  sucesso: !S.S1.agent ? NM : fired(S.S1),
  erro: !s2Failed ? NM : fired(S.S2),
  TaskStop: !S.S3.agent || !taskStopOk ? NM
    : S.S3.endEv && S.S3.endEv.at - S.S3.startAt < 55000 ? 'disparou' : 'não disparou',
  'sessão morta': !s4Killed ? NM : fired(S.S4),
};

// Fact 4: a turn after the subagent's end. The session has one prompt and the
// probe's Stop never pushes, so any turn after the first is opened by the end
// notification. When the subagent ended before the first turn did (a fast API
// error), that is a second Stop; one Stop only is "not measured" (the turn may
// have seen the end itself, so no wake-up was needed).
const woke = (s, ok) => {
  if (!ok || !s.agent || !s.endAt || !s.stops.length) return NM;
  if (s.stops[0].at > s.endAt) return s.stops.length >= 2 ? 'confirma' : NM;
  return s.stops.some((x) => x.at > s.endAt) ? 'confirma' : 'falha';
};
const f4 = { sucesso: woke(S.S1, true), erro: woke(S.S2, s2Failed) };
const both = (o) => (Object.values(o).every((v) => v === 'confirma') ? 'confirma'
  : Object.values(o).includes('falha') ? 'falha' : NM);

// Fact 6: SubagentStop before the Stop of the turn the end notification opens
// (the first Stop after the one in flight). Only where SubagentStop fired.
const order = (s) => {
  if (!s.endEv || !s.inFlight) return NM;
  const next = s.stops.find((x) => x.at > s.inFlight.at);
  if (!next) return NM;
  return s.endEv.at < next.at ? 'confirma' : 'falha';
};
const f6 = { sucesso: order(S.S1), erro: s2Failed ? order(S.S2) : NM };
const measured = Object.values(f6).filter((v) => v !== NM);
const f6all = !measured.length ? NM : measured.every((v) => v === 'confirma') ? 'confirma' : 'falha';

// Fact 5: the resumed session's Stop carries S1's session_id.
const resumed = S.S5.stops.filter((e) => typeof e.session === 'string');
const f5 = !resumed.length ? NM : resumed.every((e) => e.session === S.S1.sid) ? 'igual' : 'diferente';

console.log(`fact 1: ${f1}`);
console.log(`fact 1b: ${f1b}`);
console.log(`fact 2: ${f2}`);
for (const [kind, v] of Object.entries(f3)) console.log(`fact 3 ${kind}: ${v}`);
for (const [kind, v] of Object.entries(f4)) console.log(`fact 4 ${kind}: ${v}`);
console.log(`fact 4: ${both(f4)}`);
console.log(`fact 5: ${f5}`);
for (const [kind, v] of Object.entries(f6)) console.log(`fact 6 ${kind}: ${v}`);
console.log(`fact 6: ${f6all}`);

// FR-004, the plan's "Saídas da sonda" table. Fact 1 not confirmed (failed or not
// measured) is (d) and fact 2 not confirmed is (c): both stop the run, the
// conservative side. Fact 1b failed stops the run as a genuine block too, the
// same effect as (c) (orchestrator's decision in the plan log).
let letter;
if (f1 !== 'confirma') letter = '(d)';
else if (f2 !== 'confirma' || f1b !== 'confirma') letter = '(c)';
else if (Object.values(f3).every((v) => v === 'disparou') && both(f4) === 'confirma' && f6all === 'confirma') letter = '(a)';
else letter = '(b)';
const stopsRun = letter === '(c)' || letter === '(d)';
console.log(`FR-004: ${letter}`);
console.log(`T4: ${stopsRun || f5 === 'diferente' ? 'cancelada' : 'ativa'}`);
console.log(`T7: ${letter === '(b)' ? 'ativa' : 'cancelada'}`);
process.exit(0);
JS

case "$(uname -s)" in MINGW*|MSYS*|CYGWIN*) PN='-n' ;; *) PN='-c' ;; esac
FLAGS=(--permission-mode acceptEdits --permission-prompts none --setting-sources project
  --output-format json --tools Agent,Bash,TaskStop
  --allowedTools "Bash(sleep 5)" "Bash(ping $PN 46 127.0.0.1)" "Bash(ping $PN 61 127.0.0.1)" "Bash(ping $PN 91 127.0.0.1)")

SUB_RULES='Do not read, search or list any file, and run no other command.'
RULES='Do not read, search or list any file, and do not run any command yourself unless told to here.'
# $1 subagent prompt, $2 what the orchestrator does after starting it.
orchestrator() {
  printf '%s' "Use the Agent tool exactly once: a general-purpose subagent, with run_in_background set to true and this prompt, word for word: \"$1 $SUB_RULES\" $2 $RULES"
}
work() { printf '%s' "Run the Bash command \`ping $PN $1 127.0.0.1\` exactly once, in the foreground (do not set run_in_background), then reply with the single word: finished."; }
WAIT='Right after starting it, end your turn at once, without waiting and without any other tool. When you are told it has finished, reply with the single word: done.'
PROMPT_S1="$(orchestrator "$(work 46)" "$WAIT")"
PROMPT_S2="$(orchestrator 'Reply with the single word: two.' "$WAIT")"
PROMPT_S3="$(orchestrator "$(work 61)" \
  'Then run the Bash command sleep 5 exactly once, then use the TaskStop tool once to stop that subagent (its task id is the agentId the Agent tool returned), then reply with the single word: done.')"
PROMPT_S4="$(orchestrator "$(work 91)" "$WAIT")"

# $1 label, $2 prompt, then extra claude arguments. Environment set by the caller
# (VAR=x session ...) reaches claude. The JSON output (its session_id) is kept for
# the measurement; nothing of it is printed.
session() {
  local label="$1" prompt="$2" rc=0
  shift 2
  now_ms > "$SCRATCH/start-$label"
  ( cd "$P" && $RUNNER claude -p "$prompt" "$@" "${FLAGS[@]}" >"$SCRATCH/session-$label.json" 2>/dev/null ) || rc=$?
  now_ms > "$SCRATCH/end-$label"
  if [ "$rc" -eq 124 ]; then echo "ABORT: session $label never returned" >&2; exit 1; fi
  echo "        session $label exit code $rc"
}
count_starts() { grep -c '"event":"SubagentStart"' "$SCRATCH/events.jsonl"; }

VERSION="$(claude --version 2>/dev/null | grep -oE '^[0-9]+\.[0-9]+\.[0-9]+' || echo unknown)"
if [ "$PRODUCT" = 1 ]; then
  echo "Subagent end end-to-end probe, --product (one Claude session with the product's Stop hook)"
  echo "        Claude Code $VERSION"
  session S1 "$PROMPT_S1"
  echo
  node "$SCRATCH/measure-product.js" "$SCRATCH"
  exit 0
fi
echo "Subagent end end-to-end probe (five Claude sessions with subagents, so this is slow)"
echo "        Claude Code $VERSION"

session S1 "$PROMPT_S1"
CLAUDE_CODE_SUBAGENT_MODEL='claude-probe-model-that-does-not-exist' session S2 "$PROMPT_S2"
session S3 "$PROMPT_S3"

# S4: started in the background, killed by force while its subagent pings.
BEFORE="$(count_starts)"
now_ms > "$SCRATCH/start-S4"
( cd "$P" && exec claude -p "$PROMPT_S4" "${FLAGS[@]}" >"$SCRATCH/session-S4.json" 2>/dev/null ) &
BGPID=$!
for _ in $(seq 60); do
  [ "$(count_starts)" -gt "$BEFORE" ] && break
  sleep 2
done
[ "$(count_starts)" -gt "$BEFORE" ] && sleep 8   # the subagent is mid-ping
TREE=""
WIN="$(cat "/proc/$BGPID/winpid" 2>/dev/null || true)"
case "$WIN" in ''|*[!0-9]*) WIN="" ;; esac
if [ -n "$WIN" ] && command -v powershell >/dev/null 2>&1; then
  # Every Windows process descending from the subshell, so survivors can be found.
  PS='$all = Get-CimInstance Win32_Process; $q = @(ROOTPID); $seen = @(); while ($q.Count) { $p = $q[0]; $q = @($q | Select-Object -Skip 1); $seen += $p; $q += @($all | Where-Object { $_.ParentProcessId -eq $p } | ForEach-Object { [int]$_.ProcessId }) }; $seen -join " "'
  TREE="$(powershell -NoProfile -Command "${PS//ROOTPID/$WIN}" 2>/dev/null | tr -d '\r')"
fi
now_ms > "$SCRATCH/kill-S4"
kill_tree "$BGPID"
wait "$BGPID" 2>/dev/null
BGPID=""
sleep 10
now_ms > "$SCRATCH/end-S4"
EXAMINED=0
LEFT=0
for pid in $TREE; do
  EXAMINED=$((EXAMINED + 1))
  if tasklist //FI "PID eq $pid" //NH 2>/dev/null | grep -q " $pid "; then
    LEFT=$((LEFT + 1))
    taskkill //F //PID "$pid" >/dev/null 2>&1
  fi
done
echo "        session S4 killed by force; processes in its tree $EXAMINED, left after the kill $LEFT"

SID="$(node -e 'try{const s=JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).session_id;if(/^[A-Za-z0-9-]{1,64}$/.test(s))process.stdout.write(s)}catch{}' "$SCRATCH/session-S1.json")"
if [ -z "$SID" ]; then echo "ABORT: no session id in the S1 output (did the session run?)" >&2; exit 1; fi
session S5 "Reply with the single word: done" --resume "$SID"

echo
node "$SCRATCH/measure.js" "$SCRATCH"
