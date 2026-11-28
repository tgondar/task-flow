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
  assert.ok(/SCRATCH="\$\{TMPDIR:-\/tmp\}\/taskflow-subagent-stop-e2e-\$\$"/.test(SRC));
  assert.ok(SRC.indexOf('trap cleanup EXIT') < SRC.indexOf('mkdir -p "$P/.claude"'));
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

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
