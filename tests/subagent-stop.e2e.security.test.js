'use strict';
// Security tests for tests/subagent-stop.e2e.sh without running it (it is slow and
// paid). The probe embeds two Node scripts in heredocs: probe-hook.js (the
// measurement hook, fed hook payloads by Claude Code) and measure.js (reads the
// scratch events and the session transcripts, prints the result). Both are
// extracted from the script source and run against hostile input in a temp
// folder, so the tests exercise the exact text the probe writes. The rest of the
// script is shell and is checked on its source: narrow permissions, cleanup trap,
// the ~/.claude refusal (that one is run with bash when bash is available).
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const SRC = fs.readFileSync(path.join(__dirname, 'subagent-stop.e2e.sh'), 'utf8');
let pass = 0; let fail = 0;
function test(name, fn) {
  try { fn(); pass += 1; console.log(`ok - ${name}`); } catch (e) { fail += 1; console.log(`not ok - ${name}\n  ${e.message}`); }
}
function heredoc(target) {
  const m = SRC.match(new RegExp(`cat > "${target.replace(/[$/.]/g, '\\$&')}" <<'JS'\\n([\\s\\S]*?)\\nJS\\n`));
  assert.ok(m, `heredoc for ${target} not found`);
  return m[1];
}
const HOOK = heredoc('$P/.claude/probe-hook.js');
const MEASURE = heredoc('$SCRATCH/measure.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'tf-substop-sec-'));
process.on('exit', () => fs.rmSync(tmp, { recursive: true, force: true }));
const scratch = path.join(tmp, 'scratch');
const hookPath = path.join(scratch, 'p', '.claude', 'probe-hook.js');
fs.mkdirSync(path.dirname(hookPath), { recursive: true });
fs.writeFileSync(hookPath, HOOK);
const events = path.join(scratch, 'events.jsonl');

function runHook(event, input) {
  return spawnSync(process.execPath, [hookPath, event], { input, encoding: 'utf8' });
}
function lastEvent() {
  const lines = fs.readFileSync(events, 'utf8').trim().split('\n');
  return JSON.parse(lines[lines.length - 1]);
}

test('hook: non-JSON payload exits 0, silent, recorded with no keys', () => {
  const r = runHook('Stop', 'not json {');
  assert.strictEqual(r.status, 0); assert.strictEqual(r.stdout, ''); assert.strictEqual(r.stderr, '');
  assert.deepStrictEqual(lastEvent().keys, []);
});

test('hook: array / null payloads exit 0 and record no keys', () => {
  for (const p of ['[1,2]', 'null', '42']) {
    const r = runHook('SubagentStart', p);
    assert.strictEqual(r.status, 0); assert.strictEqual(r.stdout + r.stderr, '');
    assert.deepStrictEqual(lastEvent().keys, []); assert.strictEqual(lastEvent().agent, null);
  }
});

test('hook: __proto__ payload does not pollute, agent_id from prototype ignored', () => {
  const r = runHook('SubagentStart', '{"__proto__":{"agent_id":"abc123"},"constructor":{"prototype":{"x":1}}}');
  assert.strictEqual(r.status, 0);
  assert.strictEqual(lastEvent().agent, null);
  assert.strictEqual({}.x, undefined);
});

test('hook: agent_id with traversal / too long / non-string dropped', () => {
  for (const id of ['../../etc', 'a/b', 'a'.repeat(65), 123, { a: 1 }, 'id\n', '']) {
    runHook('SubagentStart', JSON.stringify({ agent_id: id, session_id: 's1' }));
    assert.strictEqual(lastEvent().agent, null, `accepted ${JSON.stringify(id)}`);
  }
});

test('hook: background_tasks bad ids and shapes filtered, non-array is null', () => {
  runHook('Stop', JSON.stringify({ background_tasks: [
    { id: '../x', status: 'running' }, { id: 'ok1', status: 'running' }, { id: 'ok2', status: 'done' },
    null, 'str', { id: 5, status: 'running' }, { id: 'a'.repeat(65), status: 'running' },
  ] }));
  assert.deepStrictEqual(lastEvent().running, ['ok1']);
  runHook('Stop', JSON.stringify({ background_tasks: { id: 'ok1', status: 'running' } }));
  assert.strictEqual(lastEvent().running, null);
});

test('hook: transcript_path not .jsonl is never followed; traversal agent never probed', () => {
  // A SubagentStart with a hostile agent was dropped above, so files only lists shape-checked ids.
  runHook('SubagentStart', JSON.stringify({ agent_id: 'good1', session_id: 'sX' }));
  runHook('Stop', JSON.stringify({ session_id: 'sX', transcript_path: path.join(tmp, 'x.txt') }));
  assert.deepStrictEqual(lastEvent().files, {});
  runHook('Stop', JSON.stringify({ session_id: 'sX', transcript_path: path.join(tmp, 't.jsonl') }));
  assert.deepStrictEqual(Object.keys(lastEvent().files), ['good1']);
  assert.strictEqual(lastEvent().files.good1, false);
});

test('hook: oversized key-only record keeps only key names, never values', () => {
  runHook('Stop', JSON.stringify({ secret_reply: 'TOPSECRET-VALUE', prompt: 'TOPSECRET-VALUE' }));
  assert.ok(!fs.readFileSync(events, 'utf8').includes('TOPSECRET-VALUE'));
});

// measure.js: hostile events and session files must not leak ids/paths and must
// not reach outside the projects folder.
fs.writeFileSync(path.join(tmp, 'measure.js'), MEASURE);
function measure(setup) {
  const s = fs.mkdtempSync(path.join(tmp, 'm-'));
  const home = fs.mkdtempSync(path.join(tmp, 'h-'));
  setup(s, home);
  return spawnSync(process.execPath, [path.join(tmp, 'measure.js'), s], {
    encoding: 'utf8', env: { ...process.env, CLAUDE_CONFIG_DIR: path.join(home, '.claude') },
  });
}

test('measure: traversal session_id in output file and events is refused (ABORT, exit 1)', () => {
  const r = measure((s, home) => {
    fs.mkdirSync(path.join(home, '.claude', 'projects', 'd'), { recursive: true });
    fs.writeFileSync(path.join(home, 'evil.jsonl'), '{}');
    fs.writeFileSync(path.join(s, 'start-S1'), '1'); fs.writeFileSync(path.join(s, 'end-S1'), '9999999999999');
    fs.writeFileSync(path.join(s, 'session-S1.json'), JSON.stringify({ session_id: '../../evil' }));
    fs.writeFileSync(path.join(s, 'events.jsonl'), JSON.stringify({ event: 'Stop', at: 5, session: '../../../evil' }) + '\nnot json\n');
  });
  assert.strictEqual(r.status, 1);
  assert.ok(!r.stdout.includes('evil'));
});

test('measure: full run prints only closed lines, no session_id, agent_id or path', () => {
  const SID = 'sess-SECRET-1'; const AG = 'agentSECRET9';
  const r = measure((s, home) => {
    const proj = path.join(home, '.claude', 'projects', 'proj');
    fs.mkdirSync(path.join(proj, SID, 'subagents'), { recursive: true });
    fs.writeFileSync(path.join(proj, `${SID}.jsonl`), '{"message":{"content":"x"}}\nbroken\n');
    fs.writeFileSync(path.join(proj, SID, 'subagents', `agent-${AG}.jsonl`), '{}');
    for (const l of ['S1', 'S2', 'S3', 'S4', 'S5']) { fs.writeFileSync(path.join(s, `start-${l}`), '1'); fs.writeFileSync(path.join(s, `end-${l}`), '100'); }
    fs.writeFileSync(path.join(s, 'session-S1.json'), JSON.stringify({ session_id: SID, result: 'REPLYTEXT' }));
    const ev = [
      { event: 'SubagentStart', at: 10, agent: AG, session: SID, keys: ['agent_id'] },
      { event: 'Stop', at: 20, session: SID, keys: ['background_tasks'], running: [AG], files: { [AG]: true } },
      { event: 'SubagentStop', at: 30, agent: AG, session: SID, keys: ['agent_id'] },
      { event: 'Stop', at: 40, session: SID, keys: [] },
      { event: '__proto__', at: 50 },
    ];
    fs.writeFileSync(path.join(s, 'events.jsonl'), ev.map((e) => JSON.stringify(e)).join('\n') + '\n');
  });
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  for (const bad of [SID, AG, 'REPLYTEXT', tmp, 'proj']) assert.ok(!r.stdout.includes(bad), `leaked ${bad}`);
  assert.ok(/^fact 1: confirma$/m.test(r.stdout));
  for (const line of r.stdout.trimEnd().split('\n')) {
    assert.ok(/^( {8}(measured|session)|fact |FR-004: |T4: |T7: )/.test(line), `unexpected line: ${line}`);
  }
});

// Shell side, on source.
test('script: no permission bypass flags, narrow tools and allowlist', () => {
  assert.ok(!/dangerously-skip-permissions|bypassPermissions/.test(SRC));
  assert.ok(/--permission-prompts none/.test(SRC));
  assert.ok(/--setting-sources project/.test(SRC));
  assert.ok(/--tools Agent,Bash,TaskStop/.test(SRC));
  const allowed = SRC.match(/--allowedTools ([^)]*\)[^\n]*)/)[1];
  assert.ok(!/Bash\(\*|Bash\)|:\*/.test(allowed), 'wildcard Bash permission');
});

test('script: cleanup trap kills the background tree and removes the scratch', () => {
  assert.ok(/trap cleanup EXIT/.test(SRC));
  assert.ok(/cleanup\(\) \{[\s\S]*?kill_tree "\$BGPID"[\s\S]*?rm -rf "\$SCRATCH"/.test(SRC));
  assert.ok(SRC.indexOf('trap cleanup EXIT') < SRC.indexOf('mkdir -p "$P/.claude"'));
});

// A shared /tmp (Linux, macOS) lets another user pre-create a folder named after a
// guessable pid and own it: the probe's `mkdir -p` would then write its settings.json
// - the hook commands the claude session runs - into a folder that user can rewrite.
// mktemp -d creates a new folder, owned by this user, with a random name, or fails.
test('script: the scratch is a fresh mktemp -d folder, never a guessable $$ name', () => {
  assert.ok(!/SCRATCH="[^"\n]*\$\$/.test(SRC), 'scratch named after the pid');
  assert.ok(/SCRATCH="\$\(mktemp -d "\$\{TMPDIR:-\/tmp\}\/taskflow-subagent-stop-e2e-XXXXXX"\)" \|\| exit 1/.test(SRC));
  assert.ok(SRC.indexOf('|| exit 1') < SRC.indexOf('trap cleanup EXIT'), 'no trap before the scratch exists');
});

test('script: ~/.claude guard refuses backslash and mixed-case scratch paths (run in bash)', () => {
  const guard = SRC.match(/(case "\$\(printf '%s' "\$SCRATCH"[\s\S]*?esac)/)[1];
  assert.ok(SRC.indexOf(guard) < SRC.indexOf('mkdir -p "$P/.claude"'), 'guard must run before any write');
  const bash = spawnSync('bash', ['-c', 'echo ok'], { encoding: 'utf8' });
  if (bash.status !== 0) { console.log('  (bash not available: guard checked on source only)'); return; }
  const cases = [
    ['C:\\Users\\x\\.Claude\\tmp\\p', 1], ['/home/x/.claude/tmp', 1], ['/home/x/.CLAUDE', 1],
    ['/tmp/taskflow-x', 0], ['/tmp/.claudeX/y', 0],
  ];
  for (const [dir, want] of cases) {
    const r = spawnSync('bash', ['-c', `SCRATCH="$1"\n${guard}\nexit 0`, '_', dir], { encoding: 'utf8' });
    assert.strictEqual(r.status, want, `${dir} exit ${r.status}`);
  }
});

test('script: session ids passed to --resume are shape-checked first', () => {
  assert.ok(/SID="\$\(node -e '[^']*\/\^\[A-Za-z0-9-\]\{1,64\}\$\/\.test\(s\)/.test(SRC));
  assert.ok(/if \[ -z "\$SID" \]; then echo "ABORT/.test(SRC));
});

// --product mode (plan T9): the shim in front of the real stop.js, the guard
// cleanup run by the trap, and the SC-002/SC-003 measurement.
const SHIM = heredoc('$P/.claude/hooks/stop-shim.js');
const UNGUARD = heredoc('$SCRATCH/unguard.js');
const MEASURE_PRODUCT = heredoc('$SCRATCH/measure-product.js');

function shimScratch(stopSource) {
  const s = fs.mkdtempSync(path.join(tmp, 'shim-'));
  const hooks = path.join(s, 'p', '.claude', 'hooks');
  fs.mkdirSync(hooks, { recursive: true });
  fs.writeFileSync(path.join(hooks, 'stop-shim.js'), SHIM);
  if (stopSource) fs.writeFileSync(path.join(hooks, 'stop.js'), stopSource);
  return { s, shim: path.join(hooks, 'stop-shim.js'), events: path.join(s, 'events.jsonl'), child: path.join(hooks, 'child.json') };
}
// A stand-in for stop.js: records what it was given, writes a secret to stderr,
// exits with FAKE_EXIT.
const FAKE_STOP = `const fs = require('fs');
const input = fs.readFileSync(0, 'utf8');
fs.writeFileSync(require('path').join(__dirname, 'child.json'), JSON.stringify({ input, local: process.env.LOCALAPPDATA, xdg: process.env.XDG_STATE_HOME }));
process.stderr.write('STOP-SECRET-STDERR\\n');
process.stdout.write('STOP-SECRET-STDOUT');
process.exit(Number(process.env.FAKE_EXIT || 0));`;
const shimRun = (x, input, exit) => spawnSync(process.execPath, [x.shim], {
  input, encoding: 'utf8', env: { ...process.env, FAKE_EXIT: String(exit) },
});
const shimEvents = (x) => fs.readFileSync(x.events, 'utf8').trim().split('\n').map((l) => JSON.parse(l));

test('shim: passes the real exit code, stdout, stderr and payload through', () => {
  const x = shimScratch(FAKE_STOP);
  const payload = JSON.stringify({ session_id: 's-1', background_tasks: [] });
  for (const code of [0, 2]) {
    const r = shimRun(x, payload, code);
    assert.strictEqual(r.status, code);
    assert.strictEqual(r.stderr, 'STOP-SECRET-STDERR\n');
    assert.strictEqual(r.stdout, 'STOP-SECRET-STDOUT');
    assert.strictEqual(JSON.parse(fs.readFileSync(x.child, 'utf8')).input, payload);
  }
  assert.deepStrictEqual(shimEvents(x).map((e) => e.exit), [0, 2]);
});

test('shim: the events file never holds stop.js output or payload values', () => {
  const x = shimScratch(FAKE_STOP);
  shimRun(x, JSON.stringify({ session_id: 's-1', prompt: 'TOPSECRET-VALUE', background_tasks: [] }), 2);
  const text = fs.readFileSync(x.events, 'utf8');
  for (const bad of ['STOP-SECRET', 'TOPSECRET-VALUE']) assert.ok(!text.includes(bad), `leaked ${bad}`);
  assert.deepStrictEqual(Object.keys(shimEvents(x)[0]).sort(), ['at', 'event', 'exit', 'running', 'session']);
});

test('shim: hostile background_tasks filtered like stop.js (own props, shape, first 64)', () => {
  const x = shimScratch(FAKE_STOP);
  const many = Array.from({ length: 10000 }, (_, i) => ({ id: `t${i}`, status: 'running' }));
  shimRun(x, JSON.stringify({ background_tasks: many }), 0);
  assert.strictEqual(shimEvents(x).pop().running.length, 64);
  shimRun(x, JSON.stringify({ background_tasks: [
    { id: '../x', status: 'running' }, { id: 'ok1', status: 'running' }, { id: 'ok2', status: 'completed' },
    null, 'str', [1], { id: 5, status: 'running' }, { id: 'ok3', status: ['running'] },
    JSON.parse('{"__proto__":{"id":"inh1","status":"running"}}'),
  ] }), 0);
  assert.deepStrictEqual(shimEvents(x).pop().running, ['ok1']);
  shimRun(x, '{"__proto__":{"background_tasks":[{"id":"inh2","status":"running"}]}}', 0);
  assert.strictEqual(shimEvents(x).pop().running, null);
  assert.strictEqual({}.background_tasks, undefined);
  shimRun(x, JSON.stringify({ background_tasks: { id: 'ok1', status: 'running' } }), 0);
  assert.strictEqual(shimEvents(x).pop().running, null);
});

test('shim: non-JSON payload still reaches stop.js; its exit code still comes back', () => {
  const x = shimScratch(FAKE_STOP);
  const r = shimRun(x, 'not json {', 2);
  assert.strictEqual(r.status, 2);
  assert.strictEqual(JSON.parse(fs.readFileSync(x.child, 'utf8')).input, 'not json {');
  const e = shimEvents(x).pop();
  assert.strictEqual(e.running, null); assert.strictEqual(e.session, null);
});

test('shim: stop.js gets LOCALAPPDATA/XDG_STATE_HOME inside the scratch (no real viewer feed)', () => {
  const x = shimScratch(FAKE_STOP);
  shimRun(x, '{}', 0);
  const child = JSON.parse(fs.readFileSync(x.child, 'utf8'));
  for (const dir of [child.local, child.xdg]) {
    assert.ok(path.resolve(dir).startsWith(path.resolve(x.s) + path.sep), `outside scratch: ${dir}`);
  }
});

test('shim: a missing stop.js never turns into a push (no exit 2)', () => {
  const x = shimScratch(null);
  const r = shimRun(x, '{}', 2);
  // node starts but cannot find stop.js: exit 1 is a non-blocking hook error, passed through
  assert.notStrictEqual(r.status, 2);
  assert.ok(!r.stdout.includes('STOP-SECRET'));
});

// unguard.js: the trap deletes this scratch session's own stop-<session> guard
// and nothing else in ~/.claude/task-flow-guards.
function unguard(setup) {
  const s = fs.mkdtempSync(path.join(tmp, 'ug-'));
  const home = fs.mkdtempSync(path.join(tmp, 'ughome-'));
  const guards = path.join(home, '.claude', 'task-flow-guards');
  fs.mkdirSync(guards, { recursive: true });
  for (const name of ['stop-own-1.json', 'stop-own-1', 'stop-own-2.json', 'stop-other.json', 'loops-own-1.json', 'tasks-own-1.json', 'evil.json']) fs.writeFileSync(path.join(guards, name), '{}');
  fs.writeFileSync(path.join(home, 'outside'), '{}');
  setup(s);
  fs.writeFileSync(path.join(s, 'unguard.js'), UNGUARD);
  const r = spawnSync(process.execPath, [path.join(s, 'unguard.js'), s], {
    encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home },
  });
  return { r, left: fs.readdirSync(guards).sort(), outside: fs.existsSync(path.join(home, 'outside')) };
}

test('unguard: deletes only stop-<id> of the session ids this scratch recorded', () => {
  const { r, left, outside } = unguard((s) => {
    fs.writeFileSync(path.join(s, 'session-S1.json'), JSON.stringify({ session_id: 'own-1' }));
    fs.writeFileSync(path.join(s, 'events.jsonl'), `${JSON.stringify({ event: 'Stop', at: 1, exit: 0, running: [], session: 'own-2' })}\nnot json\n`);
  });
  assert.strictEqual(r.status, 0); assert.strictEqual(r.stdout + r.stderr, '');
  // stop.js names its guard stop-<key>.json; a stop-<id> without .json is not its file
  assert.deepStrictEqual(left, ['evil.json', 'loops-own-1.json', 'stop-other.json', 'stop-own-1', 'tasks-own-1.json']);
  assert.ok(outside);
});

test('unguard: hostile session ids (traversal, separators, long, non-string) delete nothing', () => {
  const { r, left, outside } = unguard((s) => {
    fs.writeFileSync(path.join(s, 'session-S1.json'), JSON.stringify({ session_id: '../../outside' }));
    const bad = ['../evil', '..\\evil', 'x/../../outside', 'a'.repeat(65), 42, null, { a: 1 }, '', 'own-1\n'];
    fs.writeFileSync(path.join(s, 'events.jsonl'), bad.map((session) => JSON.stringify({ event: 'Stop', at: 1, exit: 0, session })).join('\n'));
  });
  assert.strictEqual(r.status, 0);
  assert.deepStrictEqual(left, ['evil.json', 'loops-own-1.json', 'stop-other.json', 'stop-own-1', 'stop-own-1.json', 'stop-own-2.json', 'tasks-own-1.json']);
  assert.ok(outside);
});

test('unguard: a link in place of the guard file is not followed or deleted', () => {
  // unguard() writes regular files only, so this fixture is built by hand.
  let linked = false;
  const s = fs.mkdtempSync(path.join(tmp, 'ugl-'));
  const home = fs.mkdtempSync(path.join(tmp, 'uglhome-'));
  const guards = path.join(home, '.claude', 'task-flow-guards');
  fs.mkdirSync(guards, { recursive: true });
  const target = path.join(home, 'victim.json');
  fs.writeFileSync(target, '{}');
  try { fs.symlinkSync(target, path.join(guards, 'stop-lnk.json'), 'file'); linked = true; } catch { /* no symlink privilege */ }
  fs.writeFileSync(path.join(s, 'session-S1.json'), JSON.stringify({ session_id: 'lnk' }));
  fs.writeFileSync(path.join(s, 'unguard.js'), UNGUARD);
  const r2 = spawnSync(process.execPath, [path.join(s, 'unguard.js'), s], { encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home } });
  assert.strictEqual(r2.status, 0);
  assert.ok(fs.existsSync(target), 'link target deleted');
  if (linked) assert.ok(fs.lstatSync(path.join(guards, 'stop-lnk.json')).isSymbolicLink(), 'link removed');
});

test('unguard: a guards folder that is a junction (symlink on POSIX), dangling or a file deletes nothing', () => {
  // the same refusal as stop.js guardFile: a stop-<id>.json reached through a link
  // to another folder is not this scratch's guard, even with the right name
  for (const kind of ['junction', 'dangling', 'file']) {
    const s = fs.mkdtempSync(path.join(tmp, 'ugj-'));
    const home = fs.mkdtempSync(path.join(tmp, 'ugjhome-'));
    fs.mkdirSync(path.join(home, '.claude'));
    const guards = path.join(home, '.claude', 'task-flow-guards');
    const target = path.join(home, 'elsewhere');
    if (kind === 'file') fs.writeFileSync(guards, '{}');
    else {
      if (kind === 'junction') {
        fs.mkdirSync(target);
        fs.writeFileSync(path.join(target, 'stop-own-1.json'), '{}');
      }
      fs.symlinkSync(target, guards, 'junction');
    }
    fs.writeFileSync(path.join(s, 'session-S1.json'), JSON.stringify({ session_id: 'own-1' }));
    fs.writeFileSync(path.join(s, 'unguard.js'), UNGUARD);
    const r = spawnSync(process.execPath, [path.join(s, 'unguard.js'), s], { encoding: 'utf8', env: { ...process.env, HOME: home, USERPROFILE: home } });
    assert.strictEqual(r.status, 0, kind);
    assert.strictEqual(r.stdout + r.stderr, '', kind);
    if (kind === 'junction') assert.ok(fs.existsSync(path.join(target, 'stop-own-1.json')), 'deleted through the junction');
    if (kind === 'dangling') assert.ok(!fs.existsSync(target), 'the dangling target was created');
    if (kind === 'file') assert.strictEqual(fs.readFileSync(guards, 'utf8'), '{}');
  }
});

test('unguard: no session output and no events is a no-op', () => {
  const { r, left } = unguard(() => {});
  assert.strictEqual(r.status, 0);
  assert.strictEqual(left.length, 7);
});

// measure-product.js: SC-002 / SC-003 from the scratch's events and state.
fs.writeFileSync(path.join(tmp, 'measure-product.js'), MEASURE_PRODUCT);
function measureProduct(events, status = 'running') {
  const s = fs.mkdtempSync(path.join(tmp, 'mp-'));
  const run = path.join(s, 'p', '.claude', 'task-flow', 'probe');
  fs.mkdirSync(run, { recursive: true });
  if (status !== null) fs.writeFileSync(path.join(run, 'state.json'), JSON.stringify({ status }));
  fs.writeFileSync(path.join(s, 'events.jsonl'), events.map((e) => (typeof e === 'string' ? e : JSON.stringify(e))).join('\n') + '\n');
  const r = spawnSync(process.execPath, [path.join(tmp, 'measure-product.js'), s], { encoding: 'utf8' });
  return r;
}
const AGP = 'agentSECRET7';
const flight = [
  { event: 'SubagentStart', at: 10, agent: AGP, session: 'sess-SECRET' },
  { event: 'Stop', at: 20, exit: 0, running: [AGP], session: 'sess-SECRET' },
  { event: 'SubagentStop', at: 30, agent: AGP, session: 'sess-SECRET' },
];
const lineOf = (r, key) => (r.stdout.match(new RegExp(`^${key}: (.*)$`, 'm')) || [])[1];

test('measure-product: silent while listed, pushed after the end => SC-002 0, SC-003 confirma', () => {
  const r = measureProduct([...flight, { event: 'Stop', at: 40, exit: 2, running: [], session: 'sess-SECRET' }]);
  assert.strictEqual(r.status, 0, r.stdout + r.stderr);
  assert.strictEqual(lineOf(r, 'SC-002'), '0');
  assert.strictEqual(lineOf(r, 'SC-003'), 'confirma');
  for (const bad of [AGP, 'sess-SECRET', tmp]) assert.ok(!r.stdout.includes(bad), `leaked ${bad}`);
  for (const line of r.stdout.trimEnd().split('\n')) {
    assert.ok(/^( {8}measured: |SC-002: |SC-003: )/.test(line), `unexpected line: ${line}`);
  }
});

test('measure-product: a push while listed counts; no push after the end fails SC-003', () => {
  const r = measureProduct([
    flight[0], { event: 'Stop', at: 20, exit: 2, running: [AGP] }, flight[2],
    { event: 'Stop', at: 40, exit: 0, running: [] },
  ]);
  assert.strictEqual(lineOf(r, 'SC-002'), '1');
  assert.strictEqual(lineOf(r, 'SC-003'), 'falha');
});

test('measure-product: nothing measured, hostile lines, or run no longer running => não medido', () => {
  let r = measureProduct(['not json', '{"event":"__proto__"}', { event: 'Stop', at: 'x', exit: 2, running: [AGP] }]);
  assert.strictEqual(r.status, 0);
  assert.strictEqual(lineOf(r, 'SC-002'), 'não medido');
  assert.strictEqual(lineOf(r, 'SC-003'), 'não medido');
  r = measureProduct([...flight, { event: 'Stop', at: 40, exit: 2, running: [] }], 'blocked');
  assert.strictEqual(lineOf(r, 'SC-003'), 'não medido');
  r = measureProduct([{ ...flight[0], agent: '../x' }, flight[1]]);
  assert.strictEqual(lineOf(r, 'SC-002'), 'não medido');
});

test('script: --product runs only S1 through the shim, cleans its guard, refuses unknown args', () => {
  assert.ok(/case "\$\{1:-\}" in[\s\S]*?--product\) PRODUCT=1 ;;[\s\S]*?exit 1 ;;[\s\S]*?esac/.test(SRC));
  assert.ok(/cleanup\(\) \{[\s\S]*?node "\$SCRATCH\/unguard\.js" "\$SCRATCH"[\s\S]*?rm -rf "\$SCRATCH"/.test(SRC));
  const product = SRC.slice(SRC.indexOf('if [ "$PRODUCT" = 1 ]; then\n  echo'));
  const block = product.slice(0, product.indexOf('\nfi\n'));
  assert.ok(/session S1 "\$PROMPT_S1"/.test(block) && !/session S[2-5]/.test(block));
  assert.ok(/node "\$SCRATCH\/measure-product\.js" "\$SCRATCH"/.test(block));
  assert.ok(/\.claude\/hooks\/stop-shim\.js/.test(SRC));
  assert.ok(!/stop-shim\.js[^\n]*2>&1/.test(SRC), 'stop.js stderr must not be redirected into the probe output');
});

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
