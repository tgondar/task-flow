#!/usr/bin/env node
// Run health: one line of numbers per finished run, and (later tasks) the
// comparison against the project's own history.
//
// WHY this is code and not a step in SKILL.md: a rule that lives only as prose
// drifts, and a failing LLM system fails silently. The measurement is anchored in
// the renderer (`renderAll`) so it happens once, at the close, whether or not the
// orchestrator remembered. It is INFORMATION: nothing here may block, delay
// (> 5 s) or fail a run or a render.
//
// THIS FILE, so far (T1-T4; T4 adds `readTokens`, the tolerant transcript reader, spec R6): the constants, the closed-shape validator of a
// metrics.jsonl line (spec R2) and the parser of the three optional state.json
// additions (`startedAt`, `phaseLog`, `health`; spec R5). Later tasks add the
// history reader/safe writer of metrics.jsonl (T2; spec R3, R10), baseline, transcript reader, git reader, collect and
// closeRun to this same file. T3 adds `baseline`: a PURE comparison of a run against
// the median of the project's own recent runs (spec R7).
//
// Trust model. state.json, metrics.jsonl, questions.json, plans and transcripts
// are all files somebody else may have written (a cloned repo, a shared folder).
// So every reader here follows the same rules:
//   - a CLOSED shape: an unknown key at any level invalidates the whole thing,
//     the way questions.js does, so nothing unexpected can ride along;
//   - objects are read as lists of allowed keys with hasOwn, never indexed by a
//     key that came from the input, and results are built FRESH from validated
//     values, so `__proto__`/`constructor` can never pollute or be copied;
//   - regexes are anchored and bounded (no catastrophic backtracking);
//   - a wrong shape means "absent" (null), never an exception, and NEVER an echo of
//     the offending value or of a JSON.parse message (those quote the input).
//
// Imports are limited to the stdlib and ./config.js, ./render-run.js,
// ./questions.js (a test reads this file to hold that line). render-run.js will
// require THIS module lazily inside renderAll's try, because we import it at the
// top: a top-level require in both directions would hand back partial exports.

const crypto = require('crypto');
const fs = require('fs');
const http = require('http');
const https = require('https');
const path = require('path');
const {
  crossesLink, isInside, isPaperclipUrlTrusted, loadConfig, parsePaperclipOrigin, runningRuns,
} = require('./config.js');
const { PHASES, SAFE_SEGMENT, STRINGS, formatDuration, readPlanTasks, readSkippedTasks, readPendingTasks } = require('./render-run.js');

// --- constants ---------------------------------------------------------------
// Named, at the top, not configurable: the spec (R7, section 9) fixes these
// values and changing one is a "ask first" change. The baseline and deviation
// numbers land here with T3; the ones below are the limits every reader needs.

const CONSTANTS = Object.freeze({
  /** Baseline: the last N finished runs of the same project and model. A guess. */
  BASELINE_N: 8,
  /** Fewer runs than this in the baseline means no verdict. A guess. */
  BASELINE_MIN: 5,
  /** Total time one closeRun may spend, in ms. The Stop hook has 15 s. */
  BUDGET_MS: 5000,

  /** A metrics.jsonl line. Serialised rows are far smaller; this is a ceiling. */
  MAX_ROW_BYTES: 4096,
  /** Only the tail of the history is read: a huge or hostile file costs 1 MiB. */
  HISTORY_TAIL_BYTES: 1024 * 1024,
  /** More lines than this in the tail: only the newest HISTORY_KEEP_ROWS count. */
  HISTORY_MAX_ROWS: 10000,
  HISTORY_KEEP_ROWS: 200,

  /** Transcripts live outside the project; bound what we are willing to open. */
  MAX_TRANSCRIPT_FILES: 500,
  MAX_TRANSCRIPT_FILE_BYTES: 64 * 1024 * 1024,
  MAX_TRANSCRIPT_TOTAL_BYTES: 512 * 1024 * 1024,
  MAX_TRANSCRIPT_LINE_BYTES: 1024 * 1024,

  /** git --numstat: no shell, a short leash, a small buffer. */
  GIT_TIMEOUT_MS: 3000,
  GIT_MAX_BUFFER: 1024 * 1024,

  /** One line of a run's loop-events.jsonl. A start event is about 150 bytes; a ceiling. */
  LOOP_EVENT_MAX_BYTES: 512,
  /** A loop-events.jsonl gets no line that would take it past this (thousands of loops). */
  LOOP_EVENTS_MAX_FILE_BYTES: 1024 * 1024,

  /** appendLine's lock beside a capped file (corrigir-achados-low A13). Unmeasured guesses: the
   *  lock is held for microseconds, so 250 ms of waiting is far inside the SubagentStart hook's
   *  5 s, and a lock untouched for 10 s belonged to a writer that died. */
  LOCK_WAIT_MS: 250,
  LOCK_RETRY_MS: 5,
  LOCK_STALE_MS: 10000,

  /** One request to paperclip's API (plan T11, RF-042): the whole exchange, connect to last byte. */
  PAPERCLIP_TIMEOUT_MS: 10000,
  /** A paperclip response body past this is refused, not parsed (the request is destroyed). */
  PAPERCLIP_MAX_BODY_BYTES: 1024 * 1024,
});

// --- deviation table (spec R7) --------------------------------------------------
// INITIAL, UNMEASURED GUESSES. Nobody has measured a real run yet: the N and the
// minimum above, every `rel` and every `floor` below are the spec's starting
// numbers, to be validated against >= 5 measured runs. They are named constants and
// not configuration on purpose, and changing one is an "ask first" change (spec
// section 9), never a drive-by edit.
//
// A run deviates on a metric only in the WORSE direction, and only when it is worse
// than the baseline median `m` by more than max(rel * m, floor):
//   worse = 'higher':  value > m + max(rel * m, floor)
//   worse = 'lower':   value < max(0, m - max(rel * m, floor))
// `floor` (absolute) stops a median of 0 or a tiny one from flagging noise;
// `rel` is the relative part. The spec's base rule is rel = 0.5, but for metrics
// bounded to 0..1 that is a huge drop (a cache hit rate of 0.94 would only deviate
// below 0.47), so the two bounded rates carry their own, tighter fraction.
// Order is the order of the page table (R8). `per` = 'task' means "divided by
// tasks.done" so a big run and a small one compare at the same cost per task.
const DEVIATION = Object.freeze([
  { id: 'freshTokensPerTask', per: 'task', worse: 'higher', rel: 0.5, floor: 5000 },
  { id: 'toolCallsPerTask', per: 'task', worse: 'higher', rel: 0.5, floor: 3 },
  { id: 'toolErrorsPerTask', per: 'task', worse: 'higher', rel: 0.5, floor: 1 },
  { id: 'contextPeak', per: null, worse: 'higher', rel: 0.5, floor: 20000 },
  { id: 'cacheHitRate', per: null, worse: 'lower', rel: 0.10, floor: 0.05 },
  { id: 'retriesPerTask', per: 'task', worse: 'higher', rel: 0.5, floor: 0.25 },
  { id: 'findingsPerTask', per: 'task', worse: 'higher', rel: 0.5, floor: 0.25 },
  { id: 'questionsPerTask', per: 'task', worse: 'higher', rel: 0.5, floor: 0.25 },
  { id: 'explainedPerRun', per: null, worse: 'higher', rel: 0.5, floor: 1 },
  { id: 'maxRound', per: null, worse: 'higher', rel: 0.5, floor: 1 },
  { id: 'testCodeRatio', per: null, worse: 'lower', rel: 0.25, floor: 0.10 },
  // Run verificacao-formal-invariantes (plan T5, FR-031, Q4): three more initial,
  // unmeasured guesses - no run had these numbers when they were written (the reasons
  // are in that plan's log). guardCatchRate varies by nature: testCodeRatio's margins.
  // invariantsTestedRate should sit near 100% and one invariant left untested must show:
  // cacheHitRate's tight margins. assertionsRemovedPerTask has a median near 0: floor 1
  // keeps one in-place edit of an assertion from deviating.
  { id: 'guardCatchRate', per: null, worse: 'lower', rel: 0.25, floor: 0.10 },
  { id: 'assertionsRemovedPerTask', per: 'task', worse: 'higher', rel: 0.5, floor: 1 },
  { id: 'invariantsTestedRate', per: null, worse: 'lower', rel: 0.10, floor: 0.05 },
].map((metric) => Object.freeze(metric)));

/** Boundary values are computed in floating point (0.94 - 0.094 is not exactly
 *  0.846): a value ON the limit must be ok, so compare with a hair of tolerance. */
const EPSILON = 1e-9;

/** Every counter in a row is an integer in [0, 1e12]. Beyond that it is not a
 *  measurement, it is a hand-edited file (M-R10.3). */
const MAX_COUNT = 1e12;

const MAX_PHASE_LOG = 16;
const MAX_TASK_RETRY_KEYS = 200;

/** What makes a line of a test file an assertion (run verificacao-formal-invariantes, spec FR-017;
 *  read by `readAssertions`). Fixed here and never configurable: a repository's text turned into a
 *  regular expression would be one more untrusted input (and a ReDoS). A pattern counts only at the
 *  start of a word - not after a letter, digit or `_` - so `reassert`, `checker(` and `unexpect` do
 *  not, while names that start with one do (`assertEquals`, `Assert.Equal`, `.Should()`, `ShouldBe`)
 *  and so, literally, does `expected` (the noise plan T7 measures). A comment line - `//`, `#`,
 *  `/*`, `*` or `--` after the leading spaces - is never an assertion: commenting one out is
 *  exactly the weakening this looks for. Both expressions are anchored or literal: linear. */
const ASSERTION_PATTERNS = Object.freeze({
  assertion: /(?<![\p{L}\p{N}_])(?:assert|Assert|expect|Expect|Should|Verify\(|check\()/u,
  comment: /^\s*(?:\/\/|#|\/\*|\*|--)/,
});

// --- closed shapes -------------------------------------------------------------

const SHAPE = Object.freeze({
  /** `T<n>`, `D<n>`, `T<n>.<m>`: the ids a plan gives its tasks. */
  taskId: /^[TD][0-9]{1,4}(?:\.[0-9]{1,4})?$/,
  /** A model name; the ONLY value from data that the page will ever print. */
  model: /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/,
  date: /^[0-9]{4}-[0-9]{2}-[0-9]{2}$/,
  /** ISO in UTC with a Z; optional milliseconds. Offsets are not accepted. */
  instant: /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,3})?Z$/,
  /** A subagent's id, as the SubagentStart payload gives it and agent-<id>.jsonl names it. */
  agentId: /^[A-Za-z0-9]{1,64}$/,
  /** A subagent's type (`general-purpose`, `task-flow:security-auditor`): a model name's shape. */
  agentType: /^[A-Za-z0-9][A-Za-z0-9._:-]{0,79}$/,
});

const OUTCOMES = ['done', 'failed'];
const MODES = ['attended', 'auto'];
const TOKENS_NULL = ['no-transcripts', 'unreadable-format', 'overlap', 'no-window', 'timeout', 'disabled'];
const BY_PHASE_KEYS = [...PHASES, 'other'];
const ROW_KEYS = [
  'v', 'run', 'created', 'closedAt', 'outcome', 'mode', 'primaryModel', 'models', 'sizePoints',
  'tasks', 'tests', 'review', 'hardenFindings', 'questions', 'code', 'tokens', 'tokensNull', 'agent',
];
// v 2 (run verificacao-formal-invariantes, plan T4, FR-030) = v 1 plus three blocks, each null
// when not measured: guards (the planted-bug check), assertions (test lines removed/added) and
// invariants (spec invariants tested). WHY a new version and not three optional keys: a task-flow
// 2.4.5 reading a v 2 line sees another version and IGNORES it (validateRow's `ignored`), instead
// of counting it as a malformed line; and each version stays ONE closed shape - a v 1 line keeps
// exactly its old keys (one of the new ones in it is invalid), a v 2 line must carry all three.
// v 1 lines already written stay valid and stay in the baseline of today's metrics.
const ROW_KEYS_V2 = [...ROW_KEYS, 'guards', 'assertions', 'invariants'];

const hasOwn = (object, key) => Object.prototype.hasOwnProperty.call(object, key);
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

/** A run's folder name: a safe path segment of at most 100 characters. */
const isSlug = (value) => typeof value === 'string' && value.length <= 100 && SAFE_SEGMENT.test(value);

/** An integer counter in [0, MAX_COUNT]. `typeof` first: "5" and 5n are not numbers here. */
const isCount = (value) => typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= MAX_COUNT;

/** A plain object whose OWN keys are exactly `keys` (any order, none missing, none
 *  extra). hasOwn on both sides: an inherited or `__proto__` key can neither
 *  satisfy nor hide behind the check. */
function hasExactKeys(object, keys) {
  if (!isObject(object)) return false;
  const own = Object.keys(object);
  return own.length === keys.length && keys.every((key) => hasOwn(object, key));
}

/** Calendar-valid `yyyy-MM-dd` (2026-02-31 matches the regex and is not a date). */
function isDate(value) {
  if (typeof value !== 'string' || !SHAPE.date.test(value)) return false;
  const time = Date.parse(`${value}T00:00:00Z`);
  return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 10) === value;
}

/** Calendar-valid ISO UTC instant with a Z. */
function isInstant(value) {
  if (typeof value !== 'string' || value.length > 30 || !SHAPE.instant.test(value)) return false;
  const time = Date.parse(value);
  return !Number.isNaN(time) && new Date(time).toISOString().slice(0, 19) === value.slice(0, 19);
}

/** A rate in [0, 1] with at most 4 decimals (the row stores it rounded). */
const isRate = (value) => typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1 && Math.round(value * 10000) / 10000 === value;

/** `block` is null or an object with exactly `keys`, each passing its own check. */
function isBlock(block, checks) {
  if (block === null) return true;
  if (!hasExactKeys(block, Object.keys(checks))) return false;
  return Object.keys(checks).every((key) => checks[key](block[key]));
}

const counts = (...names) => Object.fromEntries(names.map((name) => [name, isCount]));
const orNull = (check) => (value) => value === null || check(value);
const isBool = (value) => typeof value === 'boolean';

function isByPhase(value) {
  if (!isObject(value)) return false;
  const own = Object.keys(value);
  if (own.length > BY_PHASE_KEYS.length) return false;
  return own.every((key) => BY_PHASE_KEYS.includes(key) && hasExactKeys(value[key], ['in', 'out']) && isCount(value[key].in) && isCount(value[key].out));
}

function isModels(value) {
  return Array.isArray(value) && value.length <= 8 && value.every((model) => typeof model === 'string' && SHAPE.model.test(model));
}

/** `guards: { checked, caught }` (FR-029): exact own keys, counts, and a guard can only be
 *  caught if it was checked. The ONE definition: the row validator and parseHealth both use it. */
const isGuards = (value) => hasExactKeys(value, ['checked', 'caught']) && isCount(value.checked) && isCount(value.caught) && value.caught <= value.checked;

/** `invariants: { yours, proposed, tested }` (FR-029): exact own keys, counts, and no more
 *  invariants tested than the spec has. Shared like isGuards. */
const isInvariants = (value) => hasExactKeys(value, ['yours', 'proposed', 'tested']) &&
  isCount(value.yours) && isCount(value.proposed) && isCount(value.tested) && value.tested <= value.yours + value.proposed;

/**
 * Is `row` a valid version-1 or version-2 metrics line? Never throws.
 *
 * `{ ok: true, row }`, or `{ ok: false }` for a wrong shape, or
 * `{ ok: false, ignored: true }` for another version: a row written by a newer
 * task-flow is not an error, it is not ours to read.
 *
 * The result carries no reason text: a validator that named the failing value would
 * be one more place to echo file content.
 */
function validateRow(row) {
  try {
    if (!isObject(row)) return { ok: false };
    if (hasOwn(row, 'v') && row.v !== 1 && row.v !== 2 && typeof row.v === 'number') return { ok: false, ignored: true };
    const v2 = row.v === 2;
    if (!hasExactKeys(row, v2 ? ROW_KEYS_V2 : ROW_KEYS) || (row.v !== 1 && !v2)) return { ok: false };

    const scalar =
      isSlug(row.run) &&
      isDate(row.created) && isInstant(row.closedAt) &&
      OUTCOMES.includes(row.outcome) && MODES.includes(row.mode) &&
      (row.primaryModel === null || (typeof row.primaryModel === 'string' && SHAPE.model.test(row.primaryModel))) &&
      isModels(row.models) &&
      (row.sizePoints === null || isCount(row.sizePoints)) &&
      (row.hardenFindings === null || isCount(row.hardenFindings));
    if (!scalar) return { ok: false };

    const blocks =
      isBlock(row.tasks, { ...counts('total', 'done', 'skipped', 'pending'), retries: orNull(isCount), firstTime: orNull(isCount) }) &&
      isBlock(row.tests, { greenFirstRun: orNull(isBool) }) &&
      isBlock(row.review, counts('critical', 'required', 'optional', 'nit')) &&
      isBlock(row.questions, counts('total', 'open', 'explained', 'maxRound')) &&
      isBlock(row.code, counts('added', 'removed', 'files', 'testAdded', 'codeAdded')) &&
      isBlock(row.agent, counts('requests', 'toolCalls', 'toolErrors', 'contextPeak')) &&
      isBlock(row.tokens, { ...counts('input', 'cacheCreate', 'cacheRead', 'output'), cacheHitRate: orNull(isRate), byPhase: isByPhase }) &&
      (!v2 || (orNull(isGuards)(row.guards) && isBlock(row.assertions, counts('removed', 'added')) && orNull(isInvariants)(row.invariants)));
    if (!blocks) return { ok: false };

    // tokensNull explains a missing tokens block, and only that: both together, or
    // neither, would be a row that says two different things.
    const reasonOk = row.tokens === null ? TOKENS_NULL.includes(row.tokensNull) : row.tokensNull === null;
    return reasonOk ? { ok: true, row } : { ok: false };
  } catch {
    return { ok: false };
  }
}

/**
 * One metrics.jsonl line (text, without its newline) to a validated row. Never
 * throws and never echoes the line: the JSON.parse message quotes the input, so it
 * is dropped here.
 */
function parseRow(line) {
  try {
    if (typeof line !== 'string') return { ok: false };
    const text = line.replace(/^﻿/, '').replace(/[\r\n]+$/, '');
    if (Buffer.byteLength(text, 'utf8') > CONSTANTS.MAX_ROW_BYTES) return { ok: false };
    return validateRow(JSON.parse(text));
  } catch {
    return { ok: false };
  }
}

// --- state.json additions (spec R5) -------------------------------------------

/** `taskRetries`: `{ "T3": 1 }`. All or nothing: a partly valid map would be a
 *  partly invented count. Built as a null-prototype copy. */
function parseTaskRetries(value) {
  if (!isObject(value)) return null;
  const keys = Object.keys(value);
  if (keys.length > MAX_TASK_RETRY_KEYS) return null;
  const copy = Object.create(null);
  for (const key of keys) {
    const count = value[key];
    if (!SHAPE.taskId.test(key) || typeof count !== 'number' || !Number.isInteger(count) || count < 1 || count > 99) return null;
    copy[key] = count;
  }
  return copy;
}

/** `review`: the four severities as the reviewer labelled them, plus an optional
 *  `notReproduced` kept apart (it is not part of the baseline's counts). */
function parseReview(value) {
  const base = ['critical', 'required', 'optional', 'nit'];
  if (!isObject(value)) return null;
  const withExtra = hasOwn(value, 'notReproduced');
  if (!hasExactKeys(value, withExtra ? [...base, 'notReproduced'] : base)) return null;
  if (![...base, ...(withExtra ? ['notReproduced'] : [])].every((key) => isCount(value[key]))) return null;
  const copy = {};
  for (const key of base) copy[key] = value[key];
  if (withExtra) copy.notReproduced = value.notReproduced;
  return copy;
}

/** `phaseLog`: at most 16 `{ phase, at }` entries, `phase` in PHASES. All or nothing. */
function parsePhaseLog(value) {
  if (!Array.isArray(value) || value.length > MAX_PHASE_LOG) return null;
  const entries = [];
  for (const entry of value) {
    if (!hasExactKeys(entry, ['phase', 'at']) || !PHASES.includes(entry.phase) || !isInstant(entry.at)) return null;
    entries.push({ phase: entry.phase, at: entry.at });
  }
  return entries;
}

/** A fresh object with only `keys` of an already validated `value`, in that order. */
const copyKeys = (value, keys) => Object.fromEntries(keys.map((key) => [key, value[key]]));

/**
 * What metrics.js takes from a state.json: `startedAt`, `phaseLog` and the six
 * `health` facts, each independently null when absent or malformed. Never throws,
 * never mutates `state`, and copies (nothing returned aliases the input).
 * `health.guards`/`health.invariants` (plan T4, FR-029) are all or nothing per field;
 * a `health.assertions` is NOT read: that block is measured from git (T8), never taken
 * from a file the repository carries.
 */
function parseHealth(state) {
  const none = { startedAt: null, phaseLog: null, health: { taskRetries: null, testsGreenFirstRun: null, review: null, hardenFindings: null, guards: null, invariants: null } };
  try {
    if (!isObject(state)) return none;
    const health = hasOwn(state, 'health') && isObject(state.health) ? state.health : null;
    const own = (key) => (health && hasOwn(health, key) ? health[key] : undefined);
    return {
      startedAt: hasOwn(state, 'startedAt') && isInstant(state.startedAt) ? state.startedAt : null,
      phaseLog: hasOwn(state, 'phaseLog') ? parsePhaseLog(state.phaseLog) : null,
      health: {
        taskRetries: parseTaskRetries(own('taskRetries')),
        testsGreenFirstRun: isBool(own('testsGreenFirstRun')) ? own('testsGreenFirstRun') : null,
        review: parseReview(own('review')),
        hardenFindings: isCount(own('hardenFindings')) ? own('hardenFindings') : null,
        guards: isGuards(own('guards')) ? copyKeys(own('guards'), ['checked', 'caught']) : null,
        invariants: isInvariants(own('invariants')) ? copyKeys(own('invariants'), ['yours', 'proposed', 'tested']) : null,
      },
    };
  } catch {
    return none;
  }
}

// --- history: read (spec R10.1-3, R4 read side) and write (spec R3) ---------------

const HISTORY_FILE = 'metrics.jsonl';

/** Where the history lives. `stateDir` comes from config.js's resolution, never from
 *  here: this module does not know how to resolve one, on purpose (spec R10.4). */
const historyPath = (stateDir) => path.join(stateDir, HISTORY_FILE);

/**
 * Is `file` somewhere metrics.js may touch? Text containment in BOTH the state
 * folder and the project, and no link anywhere on the way (lstat only, so a link's
 * target is never opened - it may be a network share, or a file that is not ours).
 * A `stateDir` that is itself a junction is caught here: crossesLink walks every
 * component below the project root, the state folder included.
 */
function isSafeHistoryPath(projectDir, stateDir, file) {
  // absolute only: '' or a relative stateDir would resolve against the process cwd
  // and write metrics.jsonl wherever the hook happened to start
  if (typeof projectDir !== 'string' || typeof stateDir !== 'string' || !path.isAbsolute(projectDir) || !path.isAbsolute(stateDir)) return false;
  return isInside(stateDir, file) && isInside(projectDir, file) && !crossesLink(projectDir, file);
}

/** O_NOFOLLOW where the platform has one (POSIX): closes the window between the lstat
 *  below and the open. Windows has no such flag; there the lstat check is what we
 *  have (a drift/hardening guard, not a security boundary - same as the gate). */
const NOFOLLOW = fs.constants.O_NOFOLLOW || 0;

function closeQuietly(fd) {
  if (fd === null) return;
  try {
    fs.closeSync(fd);
  } catch {
    // nothing to do: a failed close of a file we only read or appended to
  }
}

/**
 * The last `maxBytes` of `file` as text, for this module's bounded line readers
 * (metrics.jsonl, a run's loop-events.jsonl). Returns `{ text, code }`: code null
 * (text '' when the file does not exist yet), `unsafe-path` when the path fails
 * isSafeHistoryPath or is a link/folder/etc. (nothing was opened), or
 * `read-failed`. Never throws, and a code never carries text from the file.
 *
 * One bounded read whatever the size. When the file is bigger than the window, the
 * window starts mid-line and that first fragment is dropped, so every line of
 * `text` is whole as written (the last one may still be cut by a crash).
 */
function readTail(projectDir, stateDir, file, maxBytes) {
  let fd = null;
  try {
    if (!isSafeHistoryPath(projectDir, stateDir, file)) return { text: '', code: 'unsafe-path' };
    let stats;
    try {
      stats = fs.lstatSync(file);
    } catch {
      return { text: '', code: null }; // nothing written yet
    }
    if (!stats.isFile()) return { text: '', code: 'unsafe-path' };

    fd = fs.openSync(file, fs.constants.O_RDONLY | NOFOLLOW);
    const size = fs.fstatSync(fd).size;
    const length = Math.min(size, maxBytes);
    const buffer = Buffer.alloc(length);
    let read = 0;
    while (read < length) {
      const n = fs.readSync(fd, buffer, read, length - read, size - length + read);
      if (n === 0) break;
      read += n;
    }
    let text = buffer.subarray(0, read).toString('utf8');
    if (size > length) {
      // the window starts mid-line: that first fragment is not a line
      const cut = text.indexOf('\n');
      text = cut === -1 ? '' : text.slice(cut + 1);
    }
    return { text, code: null };
  } catch {
    return { text: '', code: 'read-failed' };
  } finally {
    closeQuietly(fd);
  }
}

/**
 * The validated rows of `<stateDir>/metrics.jsonl`, oldest first, one per
 * `run`+`created` (the FIRST line wins: two racing closes may both append, and the
 * earlier one is the measurement that was reported).
 *
 * Returns `{ rows, ignored, code }`. `ignored` counts non-blank lines that were not
 * valid rows (a partial line, garbage, another version, a hand-edited number);
 * `code` is null, `unsafe-path` when the file is a link/folder/etc. (nothing was
 * opened) or `read-failed`. Never throws, and never carries text from the file:
 * only counts and codes.
 *
 * Cost is bounded whatever the file: only the last HISTORY_TAIL_BYTES are read
 * (readTail, which drops the partial first line of a cut window), and when the window
 * still holds more than HISTORY_MAX_ROWS lines only the last HISTORY_KEEP_ROWS are
 * looked at, so a hostile multi-GiB file costs one bounded read and a bounded parse.
 */
function readHistory(projectDir, stateDir) {
  const result = { rows: [], ignored: 0, code: null };
  try {
    const tail = readTail(projectDir, stateDir, historyPath(stateDir), CONSTANTS.HISTORY_TAIL_BYTES);
    if (tail.code) return { ...result, code: tail.code };
    let lines = tail.text.split('\n');
    if (lines.length > CONSTANTS.HISTORY_MAX_ROWS) lines = lines.slice(-CONSTANTS.HISTORY_KEEP_ROWS);

    const seen = new Set();
    for (const raw of lines) {
      if (raw.replace(/^﻿/, '').trim() === '') continue;
      const parsed = parseRow(raw);
      if (!parsed.ok) {
        result.ignored += 1;
        continue;
      }
      const key = `${parsed.row.run}\n${parsed.row.created}`;
      if (seen.has(key)) continue;
      seen.add(key);
      result.rows.push(parsed.row);
    }
    return result;
  } catch {
    return { rows: [], ignored: 0, code: 'read-failed' };
  }
}

/**
 * Appends one row to `<stateDir>/metrics.jsonl`. `{ ok: true }` or
 * `{ ok: false, code }` with code `invalid-row`, `unsafe-path` or `write-failed`;
 * never throws, never creates `stateDir` (no state folder means no run to measure).
 *
 * The row is re-validated here so that nothing that is not a closed-shape v1 or v2 row can
 * reach the file, whoever the caller is, and it is serialised from the validated
 * object, then written by appendLine (no size cap on the file: the reader reads a
 * bounded tail of it).
 */
function appendRow(projectDir, stateDir, row) {
  try {
    const checked = validateRow(row);
    if (!checked.ok) return { ok: false, code: 'invalid-row' };
    const body = JSON.stringify(checked.row);
    if (Buffer.byteLength(body, 'utf8') + 1 > CONSTANTS.MAX_ROW_BYTES) return { ok: false, code: 'invalid-row' };

    return appendLine(projectDir, stateDir, historyPath(stateDir), body, Infinity);
  } catch {
    return { ok: false, code: 'write-failed' };
  }
}

/** Sleeps `ms` without the event loop: appendLine and every caller of it are synchronous. */
function pause(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function unlinkQuietly(file) {
  try {
    fs.unlinkSync(file);
  } catch {
    // nothing to do: it is gone already, or it is not ours to remove
  }
}

/**
 * Takes `<file>.lock` for appendLine (corrigir-achados-low A13): `{ token }`, or `{ code }` with
 * `busy` (somebody holds it for longer than LOCK_WAIT_MS, or the lock is not a plain file) or
 * `write-failed` (no folder to put it in, or the token could not be written). Never throws.
 *
 * WHY a lock at all: without one, N writers can each fstat the file, each see room for its line,
 * and all write - the file ends N-1 lines past its cap. O_EXCL makes the creation of the lock
 * the one atomic step; the random token inside says whose it is, so a release never removes
 * somebody else's. A `.lock` that is a folder, a symlink or a junction (a clone may carry one)
 * fails isSafeHistoryPath or the isFile check: it is never followed, written or removed - the
 * write is refused (`busy`), which for a measurement is a gap, never a failure of the run.
 *
 * ponytail: the lock has two known ceilings, each one extra line once, never a lost or torn one:
 * a holder suspended for more than LOCK_STALE_MS between taking and releasing it has its lock
 * taken away as abandoned; and a steal whose rename lands on a lock created in the microseconds
 * after another writer removed the dead one moves that live lock aside (it is linked back as
 * soon as it is seen to be fresh, but a third writer may have got in meanwhile). Closing them
 * needs a lock the OS drops when its process dies (flock/LockFileEx), which the stdlib does not
 * offer. metrics.jsonl has no cap (Infinity) and takes no lock: there is no cap to pass.
 */
function takeLock(projectDir, stateDir, lock) {
  if (!isSafeHistoryPath(projectDir, stateDir, lock)) return { code: 'busy' };
  try {
    if (!fs.lstatSync(path.dirname(lock)).isDirectory()) return { code: 'write-failed' };
  } catch {
    return { code: 'write-failed' }; // no run folder: as the open of the file itself would fail
  }
  const token = crypto.randomBytes(16).toString('hex');
  const deadline = Date.now() + CONSTANTS.LOCK_WAIT_MS;
  for (;;) {
    let fd = null;
    try {
      fd = fs.openSync(lock, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY | NOFOLLOW, 0o644);
    } catch {
      fd = null; // held by somebody (looked at below), or not creatable (then it times out: busy)
    }
    if (fd !== null) {
      let wrote = false;
      try {
        fs.writeSync(fd, token);
        wrote = true;
      } catch {
        // below: the lock just created is removed again
      }
      closeQuietly(fd);
      if (wrote) return { token };
      unlinkQuietly(lock);
      return { code: 'write-failed' };
    }

    let held = null;
    try {
      held = fs.lstatSync(lock);
    } catch {
      held = null; // released between our open and this lstat: try again
    }
    if (held && !held.isFile()) return { code: 'busy' };
    if (Date.now() >= deadline) return { code: 'busy' };
    if (held && Math.abs(Date.now() - held.mtimeMs) > CONSTANTS.LOCK_STALE_MS) { // abs: a planted future mtime would otherwise never age
      if (stealStaleLock(lock)) continue;
      return { code: 'busy' };
    }
    if (held) pause(Math.min(CONSTANTS.LOCK_RETRY_MS, Math.max(1, deadline - Date.now())));
  }
}

/**
 * Removes an abandoned lock. Rename first, to a name only this call uses, then look again: the
 * lstat that found it old and the rename are two steps, and in between its writer may have
 * finished and a new writer taken a fresh lock - which the rename then moved. That one is put
 * back (linkSync: refused when yet another lock is in place, so it never overwrites one) and the
 * write is `busy`. true: an old lock was removed (or another writer moved it first), try again.
 */
function stealStaleLock(lock) {
  const aside = `${lock}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.stale`;
  try {
    fs.renameSync(lock, aside);
  } catch {
    return true; // another writer moved it first, or it was released: try again
  }
  let moved = null;
  try {
    moved = fs.lstatSync(aside);
  } catch {
    return true;
  }
  if (!moved.isFile()) {
    try {
      fs.renameSync(aside, lock); // not a lock this code judges: back where it was
    } catch {
      // nothing more to do
    }
    return false;
  }
  if (Math.abs(Date.now() - moved.mtimeMs) > CONSTANTS.LOCK_STALE_MS) {
    unlinkQuietly(aside);
    return true;
  }
  try {
    fs.linkSync(aside, lock);
  } catch {
    // a newer lock is in place already: that one is left alone
  }
  unlinkQuietly(aside);
  return false;
}

/** Releases a lock taken by takeLock: removed only while it still holds our token (a lock taken
 *  away from us as abandoned belongs to somebody else now). Never throws. */
function releaseLock(lock, token) {
  let fd = null;
  try {
    if (!fs.lstatSync(lock).isFile()) return;
    fd = fs.openSync(lock, fs.constants.O_RDONLY | NOFOLLOW);
    const buffer = Buffer.alloc(token.length + 1);
    const n = fs.readSync(fd, buffer, 0, buffer.length, 0);
    closeQuietly(fd);
    fd = null;
    if (buffer.toString('utf8', 0, n) === token) fs.unlinkSync(lock);
  } catch {
    // gone already, or unreadable: not ours to remove
  } finally {
    closeQuietly(fd);
  }
}

/**
 * Appends `body` and a newline to `file`: the one write path of this module's line
 * files. `{ ok: true }` or `{ ok: false, code }` with code `unsafe-path`, `full`
 * (the line would take the file past `maxFileBytes`; nothing written), `busy` (the
 * file's lock is held by another writer, or is not a plain file; nothing written) or
 * `write-failed`. Never throws, never creates a folder (no state folder means nothing
 * to measure). Validating `body` is the caller's job: each file has its own closed shape.
 *
 * The cap counts the bytes about to be written (the newline prefix included), so a
 * capped file never ends above its cap; with a finite cap the fstat -> cap -> write
 * runs under takeLock's `<file>.lock`, so concurrent writers cannot all pass the check
 * at once. If the last byte on disk is not a newline (a crash cut the previous line) a
 * newline is written first, so the new line is never glued to the fragment. The
 * write is one append-mode write on a descriptor we fstat'ed (the same effect as
 * fs.appendFileSync with flag 'a', but the file we checked is the file we wrote).
 */
function appendLine(projectDir, stateDir, file, body, maxFileBytes) {
  let fd = null;
  let lock = null;
  try {
    if (!isSafeHistoryPath(projectDir, stateDir, file)) return { ok: false, code: 'unsafe-path' };
    try {
      if (!fs.lstatSync(file).isFile()) return { ok: false, code: 'unsafe-path' };
    } catch {
      // does not exist yet: it is created below
    }
    if (Number.isFinite(maxFileBytes)) {
      const taken = takeLock(projectDir, stateDir, `${file}.lock`);
      if (!taken.token) return { ok: false, code: taken.code };
      lock = { file: `${file}.lock`, token: taken.token };
    }

    fd = fs.openSync(file, fs.constants.O_RDWR | fs.constants.O_APPEND | fs.constants.O_CREAT | NOFOLLOW, 0o644);
    const stats = fs.fstatSync(fd);
    if (!stats.isFile()) return { ok: false, code: 'unsafe-path' };
    let prefix = '';
    if (stats.size > 0) {
      const last = Buffer.alloc(1);
      fs.readSync(fd, last, 0, 1, stats.size - 1);
      if (last[0] !== 0x0a) prefix = '\n';
    }
    const text = `${prefix}${body}\n`;
    if (stats.size + Buffer.byteLength(text, 'utf8') > maxFileBytes) return { ok: false, code: 'full' };
    fs.writeSync(fd, text);
    return { ok: true };
  } catch {
    return { ok: false, code: 'write-failed' };
  } finally {
    closeQuietly(fd);
    if (lock) releaseLock(lock.file, lock.token);
  }
}

// --- code metrics from git (spec R9, R1) -----------------------------------------------
//
// `readCode({ projectDir, branch, base })` measures the branch's diff against its base
// with `git diff --numstat`. `branch` and `base` come from state.json / the project's
// config, so they are UNTRUSTED text that ends up in a process argument list. Defences,
// in order: (1) a strict closed shape (no leading '-', no '..', no control characters,
// at most 200 chars) checked BEFORE git is ever spawned - a value that fails it means
// git is not run at all; (2) execFileSync with an argument array and shell:false, so no
// shell ever parses a ref; (3) `--end-of-options` is not used (older gits lack it) but
// the shape already forbids a leading '-', and the revisions are followed by `--` so git
// cannot read them as paths; (4) cwd is the project dir, stdout is bounded (maxBuffer),
// the call has a timeout, stderr is never inherited or captured (git's messages can
// contain paths); (5) config that could run programs (external diff, textconv,
// fsmonitor, pager) is switched off on the command line.
//
// Only numbers leave this function. Paths are read to classify a file as test or code
// and dropped. Every failure ends as `{ code: null, reason }` with a closed reason;
// nothing here throws and nothing here can fail a run.
//
// Defences (2) to (5) live in `runGit`, the one way this file asks git anything, so the
// readers that came later (the base of the diff here, the guard check and the assertion
// reader of task #11) get the same ones by construction instead of by copy. `diffBase`
// is the one answer to "against what is this branch measured", and `isTestPath` the one
// answer to "is this a test file": the `code` block and everything after it share both
// (spec 261206 FR-014, FR-016), so two readers can never disagree about either.

const { execFileSync } = require('child_process');

const SAFE_REF = /^[A-Za-z0-9][A-Za-z0-9._/-]{0,199}$/;
/** Sanity ceiling per count, as for the other readers: bigger is not a measurement. */
const MAX_CODE_COUNT = 1e9;

function isSafeRef(value) {
  return typeof value === 'string' && SAFE_REF.test(value) && !value.includes('..') && !value.includes('//') && !value.endsWith('/') && !value.endsWith('.lock');
}

/** Fixed patterns: a `test`/`tests`/`Tests`/`__tests__` folder, or a .NET test project's folder,
 *  `<name>.<Word>Tests` (`Foo.Tests`, `Foo.UnitTests`, `Foo.Api.IntegrationTests`: outside any
 *  `tests/`); a `*.test.*` / `*.spec.*` file, or the Python and Go conventions `test_*.py`,
 *  `*_test.py`, `*_test.go`. Case-sensitive and anchored, so `Testsuite/`, `contests/`,
 *  `contest_x.py` and `latest.py` stay code. The dot before the word (task #16): any folder
 *  ending in `Tests` used to count, so production code in `ABTests/` or `SpeedTests/` read as a
 *  test - a planted commit there passed guard-check.js and its assertions were counted. All 18
 *  such folders measured in the configured projects are `Name.XxxTests` or a bare `Tests`; a bare
 *  `UnitTests/` is code now, which guard-check refuses (closed). Left open (security review of
 *  task #16, reproduced): a production folder named like `Foo.ABTests` still counts, and so does
 *  a NEW `X.Tests/` folder an agent adds inside a production project - .NET compiles every `.cs`
 *  under the project folder, so a file there ships in production while this calls it a test, a
 *  project file in it included. A path alone cannot tell; the fix belongs in guard-check (a test
 *  folder that did not exist at <since> is not one). */
function isTestPath(file) {
  const parts = file.split('/');
  const name = parts[parts.length - 1];
  return parts.slice(0, -1).some((p) => /^(test|tests|Tests|__tests__)$|.\.[A-Za-z0-9]*Tests$/.test(p)) || /\.(test|spec)\.[^./]+$|^test_.*\.py$|_test\.(py|go)$/.test(name);
}

/** Inherited GIT_* variables (GIT_DIR, GIT_WORK_TREE, GIT_CONFIG_*, GIT_OBJECT_DIRECTORY, ...) could point git at another repo or inject config: none reach the child. */
function cleanEnv() {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) if (!/^GIT_/i.test(k)) env[k] = v;
  return env;
}

/** runGit's `realConfig`: the inherited GIT_CONFIG_* variables back, and the system file on unless
 *  the caller's own environment turns it off (GIT_CONFIG_NOSYSTEM set there). */
function realConfigEnv() {
  // undefined overrides runGit's '1' and Node leaves an undefined variable out of the child's
  // environment: the system file is read unless the caller's own environment turned it off
  const env = { GIT_CONFIG_NOSYSTEM: process.env.GIT_CONFIG_NOSYSTEM };
  for (const [k, v] of Object.entries(process.env)) if (/^GIT_CONFIG_/.test(k)) env[k] = v;
  return env;
}

const noCode = (reason) => ({ code: null, reason });

function readCode(options) {
  try {
    const { projectDir, branch, base } = options && typeof options === 'object' ? options : {};
    if (!isSafeRef(branch) || !isSafeRef(base)) return noCode('bad-ref');
    const git = runGit(projectDir, ['diff', '--numstat', '-z', '-M', '--no-ext-diff', '--no-textconv', `${base}...${branch}`, '--']);
    if (git.reason) return noCode(git.reason);
    // -z records: "<added>\t<removed>\t<path>\0"; a rename is "<a>\t<r>\t\0<old>\0<new>\0".
    const tokens = git.out.split('\0');
    if (tokens[tokens.length - 1] === '') tokens.pop();
    const total = { added: 0, removed: 0, files: 0, testAdded: 0, codeAdded: 0 };
    for (let i = 0; i < tokens.length; i += 1) {
      const m = /^(\d+|-)\t(\d+|-)\t(.*)$/s.exec(tokens[i]);
      if (!m) return noCode('unreadable-output');
      let file = m[3];
      if (file === '') { // rename: the next two tokens are the old and new path
        if (i + 2 > tokens.length - 1) return noCode('unreadable-output');
        file = tokens[i + 2];
        i += 2;
      }
      // binary files ("-") count as a touched file with 0 lines
      const added = m[1] === '-' ? 0 : Number(m[1]);
      const removed = m[2] === '-' ? 0 : Number(m[2]);
      total.files += 1;
      total.added += added;
      total.removed += removed;
      if (isTestPath(file)) total.testAdded += added; else total.codeAdded += added;
    }
    if (!Object.values(total).every((n) => Number.isSafeInteger(n) && n <= MAX_CODE_COUNT)) return noCode('unreadable-output');
    return { code: total, reason: null };
  } catch {
    return noCode('internal');
  }
}

/** One read-only git call in `projectDir`: `{ out, reason: null }` with stdout as text, or
 *  `{ out: null, reason }` with a closed reason. The caller has already shape-checked every
 *  untrusted argument. No shell; config that could run a program (fsmonitor, an external
 *  diff, a pager) is off on the command line and every inherited GIT_* variable is dropped;
 *  replace refs are off too (`--no-replace-objects`): a `git replace` of a weakened test's blob
 *  by the original, or of a branch's tip by a commit with the base's tree, read `removed 0`
 *  while the push - which never carries replace refs - shipped the weakening (task #17's
 *  security review, reproduced); and so are the two other places history can be rewritten
 *  outside the objects: GIT_GRAFT_FILE is the null device (git reads .git/info/grafts even
 *  with replace refs off, and a graft dropping a merge's second parent hid it from
 *  `rev-list --merges`, reproduced) and the commit-graph is not read (it caches parents and
 *  trees, and nothing checks it against the objects on load);
 *  stdin and stderr are ignored (git's messages can quote paths); bounded by a timeout and
 *  maxBuffer. The error itself is never kept, only what kind it was. An empty or NUL dir is
 *  refused before git runs: an empty cwd would silently mean the current folder.
 *  `indexFile`, when a string, is the one GIT_* variable a caller may set (GIT_INDEX_FILE):
 *  guard-check.js points `status` at a scratch copy of the index so it can compare content
 *  without trusting, or ever writing, the real one. Every other caller leaves it out, so
 *  their environment is cleaned exactly as before. `timeoutMs`, when given, is the caller's time
 *  left (readAssertions' deadline): it can only shorten GIT_TIMEOUT_MS, in whole milliseconds
 *  (child_process refuses a fraction), and with less than 1 ms left git never starts - a timeout
 *  of 0 would mean no timeout at all. `realConfig`, when true, is the one other opt-in, for
 *  guard-check.js's reads of git's configuration only (task #18): the configuration the user's
 *  own git commands will read - the system file, and the GIT_CONFIG_* variables (GIT_CONFIG_GLOBAL,
 *  GIT_CONFIG_SYSTEM, GIT_CONFIG_COUNT/KEY_n/VALUE_n) - kept instead of dropped. `config --list`
 *  runs no hook, fsmonitor or filter, so nothing of that configuration runs here. */
function runGit(projectDir, args, indexFile, timeoutMs, realConfig) {
  if (typeof projectDir !== 'string' || projectDir === '' || projectDir.includes('\0')) return { out: null, reason: 'bad-input' };
  const timeout = timeoutMs === undefined ? CONSTANTS.GIT_TIMEOUT_MS : Math.min(CONSTANTS.GIT_TIMEOUT_MS, Math.floor(timeoutMs));
  if (!(timeout >= 1)) return { out: null, reason: 'timeout' };
  try {
    const out = execFileSync(
      'git',
      ['--no-pager', '--no-replace-objects', '-c', 'core.commitGraph=false', '-c', 'core.quotepath=false', '-c', 'core.fsmonitor=false', '-c', 'diff.external=', '-c', 'core.pager=cat', ...args],
      {
        cwd: projectDir, shell: false, timeout, maxBuffer: CONSTANTS.GIT_MAX_BUFFER,
        stdio: ['ignore', 'pipe', 'ignore'], windowsHide: true, encoding: 'utf8',
        env: { ...cleanEnv(), ...(typeof indexFile === 'string' ? { GIT_INDEX_FILE: indexFile } : {}),
          GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', GIT_EXTERNAL_DIFF: '', GIT_PAGER: 'cat', GIT_GRAFT_FILE: os.devNull,
          ...(realConfig === true ? realConfigEnv() : {}) },
      },
    );
    return { out, reason: null };
  } catch (error) {
    const c = error && error.code;
    return { out: null, reason: c === 'ETIMEDOUT' ? 'timeout' : c === 'ENOBUFS' ? 'too-large' : c === 'ENOENT' ? 'no-git' : 'git-failed' };
  }
}

/** The base every diff of a run is measured against: `{ base, reason: null }` or
 *  `{ base: null, reason }`. `branches.from`, when the configuration has that key of its own
 *  (prototype keys do not count), is the base if it passes isSafeRef, and `bad-ref` if not:
 *  the configuration named a base, and numbers against another one would answer a question
 *  nobody asked, so there is no fallback then. Without the key, the clone's local
 *  `refs/remotes/origin/HEAD` (`git clone` creates it; read without the network) when it
 *  names a commit; without that, `no-base` - never a guessed `main`. What git printed is
 *  never returned: only the constant or the already-checked configuration value. The
 *  constant is the full ref name, never the short `origin/HEAD`: git resolves a short name
 *  through refs/tags/ and refs/heads/ before refs/remotes/, so a cloned repository's own
 *  branch or tag `origin/HEAD` would otherwise choose the base the diff is measured against,
 *  while the full name is git's first lookup rule and nothing else can stand in for it. */
function diffBase(projectDir, config) {
  try {
    const raw = isObject(config) && isObject(config.raw) ? config.raw : {};
    if (hasOwn(raw, 'branches') && isObject(raw.branches) && hasOwn(raw.branches, 'from')) {
      const from = raw.branches.from;
      return isSafeRef(from) ? { base: from, reason: null } : { base: null, reason: 'bad-ref' };
    }
    const git = runGit(projectDir, ['rev-parse', '--verify', '--quiet', 'refs/remotes/origin/HEAD^{commit}']);
    if (git.reason === null) return { base: 'refs/remotes/origin/HEAD', reason: null };
    // a missing ref is git's ordinary non-zero exit: no base; a git that timed out or is absent says so
    return { base: null, reason: git.reason === 'git-failed' ? 'no-base' : git.reason };
  } catch {
    return { base: null, reason: 'internal' };
  }
}

// --- assertion lines a branch removed from its base's tests (spec 261206 FR-015..FR-020; plan T6) --
//
// `readAssertions({ projectDir, branch, base, deadline })` -> `{ assertions: { removed, added,
// files }, reason: null }` or `{ assertions: null, reason }` with a closed reason. WHY: an agent
// that loosens a test until it is green is the one threat no agent can be asked to report on itself,
// so the count is the code's (story 2). It never blocks, never throws, and never returns a byte of
// the diff - only three counts or a code (FR-019, FR-020).
//
// Two reads, both through runGit (its defences are this reader's) and both shape-checked refs first:
//   1. `--name-status -z -M`: which files count. A file counts when its path IN THE BASE is a test
//      path (isTestPath, the one classification) and it was modified (M), changed type (T), renamed
//      (R) or deleted (D); a file the branch added (A, or C, a copy) never does (FR-015).
//   2. `-U0 -w` over exactly those paths, `--literal-pathspecs` so no name is a glob or magic. A
//      file renamed inside the tests is given by both paths (git pairs them, only the edits show); a
//      file renamed OUT of the tests by its old path alone, so git shows it deleted and every
//      assertion counts as removed - a pathspec filters before rename detection (proven by a test
//      before anything here relied on it). `-w` drops changes of spaces and of line ends (it already
//      ignores a CR; `--ignore-cr-at-eol` says so out loud).
//   `--relative` on the first read: its names are relative to the project folder, as a pathspec
//   always is, also when the project is a folder below the repository root.
// The patch is read with state: a header up to its first `@@`, then `+`/`-` lines are content up to
// the next `diff --git` (a removed `-- note` prints as `--- note` and is content, not a header);
// context lines and `\ No newline at end of file` are skipped.
// Binary (plan D2): the second read runs with `--text`, because an attribute (`-diff`, `binary`; from
// the branch, the base, the work tree or .git/info) would otherwise make git print a weakened test as
// "Binary files differ" and hide its removed lines - the very evasion this count exists to see.
// Instead a file whose patch holds a NUL byte is binary, git's own sign read from the bytes and not
// from an attribute, and ALL its lines count 0, those before the NUL too (spec: binary = 0 lines).
// The sign is read in the PATCH, not the whole blob as git does: under `-U0` a binary whose NULs all
// sit in unchanged lines reads as text (pinned by a test, reported with D2). A big binary printed by
// `--text` can pass GIT_MAX_BUFFER: `too-large`, as a big text test is.
// Removed and added are counted apart, line by line, never paired (FR-018). Each count is at most
// the number of lines of an output bounded by GIT_MAX_BUFFER, so far below MAX_CODE_COUNT.
// `deadline` (ms since the epoch) can only bring BUDGET_MS forward, and each git call gets
// min(GIT_TIMEOUT_MS, the time left), taken again before the second one.

const noAssertions = (reason) => ({ assertions: null, reason });
const NAME_STATUS = /^([ACDMRTUXB])[0-9]{0,3}$/;
const isAssertionLine = (text) => !ASSERTION_PATTERNS.comment.test(text) && ASSERTION_PATTERNS.assertion.test(text);

function readAssertions(options) {
  try {
    const { projectDir, branch, base, deadline: given } = options && typeof options === 'object' ? options : {};
    if (!isSafeRef(branch) || !isSafeRef(base)) return noAssertions('bad-ref');
    const deadline = deadlineWithin(given, CONSTANTS.BUDGET_MS);
    const range = `${base}...${branch}`;
    const names = runGit(projectDir, ['diff', '--name-status', '-z', '-M', '--relative', '--no-ext-diff', '--no-textconv', range, '--'], undefined, deadline - Date.now());
    if (names.reason) return noAssertions(names.reason);
    // -z records: "<status>\0<path>\0", a rename or copy "<R|C><score>\0<old>\0<new>\0"
    const tokens = names.out.split('\0');
    if (tokens.pop() !== '') return noAssertions('unreadable-output');
    const paths = [];
    let files = 0;
    for (let i = 0; i < tokens.length; i += 1) {
      const m = NAME_STATUS.exec(tokens[i]);
      const pair = !!m && (m[1] === 'R' || m[1] === 'C');
      const old = tokens[i + 1];
      const now = pair ? tokens[i + 2] : old;
      if (!m || !old || !now) return noAssertions('unreadable-output');
      i += pair ? 2 : 1;
      if (!'MTDR'.includes(m[1]) || !isTestPath(old)) continue;
      files += 1;
      paths.push(old);
      if (m[1] === 'R' && isTestPath(now)) paths.push(now);
    }
    // nothing counted: no second read (with no pathspec it would be the whole diff)
    if (files === 0) return { assertions: { removed: 0, added: 0, files: 0 }, reason: null };
    const patch = runGit(projectDir, ['--literal-pathspecs', 'diff', '--text', '-U0', '-M', '-w', '--ignore-cr-at-eol', '--no-color', '--no-ext-diff', '--no-textconv', range, '--', ...paths], undefined, deadline - Date.now());
    if (patch.reason) return noAssertions(patch.reason);
    const sections = []; // one per file, so a NUL drops that file's lines and no other's
    let state = 'none';
    for (const line of patch.out.split('\n')) {
      const at = sections[sections.length - 1];
      if (line.startsWith('diff --git ')) { sections.push({ removed: 0, added: 0, nul: false }); state = 'header'; }
      else if (state !== 'none' && line.includes('\0')) at.nul = true;
      else if (state !== 'none' && line.startsWith('@@')) state = 'hunk';
      else if (state === 'hunk' && (line[0] === '+' || line[0] === '-')) {
        if (isAssertionLine(line.slice(1))) at[line[0] === '+' ? 'added' : 'removed'] += 1;
      } else if ((state === 'none' && line !== '') || (state === 'hunk' && !(line === '' || line[0] === ' ' || line[0] === '\\'))) {
        return noAssertions('unreadable-output'); // a header line is anything up to its first `@@`
      }
    }
    const text = sections.filter((s) => !s.nul);
    const sum = (key) => text.reduce((n, s) => n + s[key], 0);
    return { assertions: { removed: sum('removed'), added: sum('added'), files }, reason: null };
  } catch {
    return noAssertions('internal');
  }
}

// --- collect: one row for one finished run (spec R1, R2, R4.4, R9) ------------------------
//
// `collect({ projectDir, config, slug, now, readers })` builds the closed-shape row of a
// run from its state.json, questions.json and plan and from the readers around it. It
// only READS: T7's closeRun decides whether and where to append.
//
// Everything it reads is untrusted (a cloned repo, a shared folder). So: (1) each file is
// lstat-ed, refused if it is a link or not a plain file or over MAX_SMALL_FILE bytes,
// BEFORE a byte is read; (2) nothing from a file is copied into the row except numbers,
// booleans and members of closed sets - titles, reasons, questions, branch names and tool
// names are only ever counted or used as lookup keys, never stored; model names come
// through readTokens already checked against the closed shape; (3) a source that is
// missing, malformed or throws makes ITS block null (with the closed reason where the
// row has one) and nothing else - never "all or nothing", never a guess; (4) every block
// is re-checked on its own against the row validator before it goes in, so a reader
// that misbehaves (or is injected by a test) can only lose its own block; (5) the result
// is `{ ok: true, row }` or `{ ok: false, code }` with a closed code and NOTHING else:
// no message, no path. It never throws. The row validator is also what T3 noted must run
// before a row can reach `baseline` (which does not validate `current`): it runs here.
//
// closedAt is the state's `phaseChangedAt` (the moment the run reached `done`), so a
// repair run days later, or the backstop of the next Stop hook, records the same
// instant; only without one does the injected clock (`now`) stand in. That instant also
// ends the transcript window.

const { readQuestionsFile } = require('./questions.js');

const MAX_SMALL_FILE = 1024 * 1024;
const MAX_OTHER_RUNS = 200;
const NULLABLE_BLOCKS = ['tasks', 'tests', 'review', 'questions', 'code', 'tokens', 'agent', 'guards', 'assertions', 'invariants'];
const OFFSET_INSTANT = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,3})?(?:Z|[+-][0-9]{2}:[0-9]{2})$/;

const failure = (code) => ({ ok: false, code });

/** A parsed plain JSON object, or null. Links and non-files are refused by lstat, the
 *  size is checked before reading, the parser's message is dropped (it quotes input). */
function readSmallObject(projectDir, file) {
  try {
    if (!isInside(projectDir, file) || crossesLink(projectDir, file)) return null;
    const stats = fs.lstatSync(file);
    if (!stats.isFile() || stats.size > MAX_SMALL_FILE) return null;
    const value = JSON.parse(fs.readFileSync(file, 'utf8').replace(/^﻿/, ''));
    return isObject(value) ? value : null;
  } catch {
    return null;
  }
}

/** An ISO instant with `Z` or an offset, as UTC seconds with `Z`; null otherwise. Strict
 *  shape first: Date.parse alone would turn "1" into a date in 2001. */
function toUtcInstant(value) {
  if (typeof value !== 'string' || value.length > 40 || !OFFSET_INSTANT.test(value)) return null;
  const time = Date.parse(value);
  if (Number.isNaN(time)) return null;
  const text = new Date(time).toISOString().replace(/\.\d{3}Z$/, 'Z');
  return isInstant(text) ? text : null;
}

/** The plan, only if it is a plain file inside docsDir, without a link on the way. */
function resolvePlan(config, state) {
  const docsDir = config.docsDir;
  const given = isObject(state.artifacts) && hasOwn(state.artifacts, 'plan') ? state.artifacts.plan : null;
  if (typeof given !== 'string' || given === '' || given.length > 1024 || given.includes('\0') || typeof docsDir !== 'string' || !path.isAbsolute(docsDir)) return null;
  const file = path.resolve(docsDir, given);
  if (!isInside(docsDir, file) || crossesLink(docsDir, file)) return null;
  try {
    const stats = fs.lstatSync(file);
    return stats.isFile() && stats.size <= MAX_SMALL_FILE * 2 ? file : null;
  } catch {
    return null;
  }
}

/** Windows of the project's other runs (startedAt..end), read only for `overlap`. A run
 *  still going has no end yet: it lasts until `nowIso`. Unreadable ones are skipped. */
function otherWindows(projectDir, stateDir, slug, nowIso) {
  const windows = [];
  try {
    const names = fs.readdirSync(stateDir).slice(0, MAX_OTHER_RUNS);
    for (const name of names) {
      if (name === slug || !SAFE_SEGMENT.test(name)) continue;
      const other = readSmallObject(projectDir, path.join(stateDir, name, 'state.json'));
      if (!other || !isInstant(other.startedAt)) continue;
      const end = other.phase === 'done' ? toUtcInstant(other.phaseChangedAt) : nowIso;
      if (end) windows.push({ startedAt: other.startedAt, closedAt: end });
    }
  } catch {
    // a folder we cannot list means no known overlap, not a failed measurement
  }
  return windows;
}

/** Task counts by the page's own rules (readSkippedTasks / readPendingTasks): a
 *  finished run counts every task done except the skipped and the parked ones. Retries
 *  come from health.taskRetries, which the orchestrator writes when a retry happens:
 *  with a health object and no map nothing was retried; a map that failed validation
 *  means we do not know (null); no health object at all means null too. */
function taskBlock(state, planFile, health, present, readers) {
  if (!planFile) return null;
  const tasks = readers.readPlanTasks(planFile);
  if (!Array.isArray(tasks) || tasks.length === 0) return null;
  const skipped = readSkippedTasks(state, tasks);
  const pending = readPendingTasks(state, tasks);
  const doneTasks = tasks.filter((task) => !skipped.has(task.id) && !pending.has(task.id));
  let retries = null;
  let firstTime = null;
  if (present.health && (health.taskRetries || !present.taskRetries)) {
    const map = health.taskRetries || Object.create(null);
    retries = Object.keys(map).reduce((sum, key) => sum + map[key], 0);
    firstTime = doneTasks.filter((task) => !hasOwn(map, task.id)).length;
  }
  return { total: tasks.length, done: doneTasks.length, skipped: skipped.size, pending: pending.size, retries, firstTime };
}

/** Counts from a validated questions.json (readQuestionsFile already refused anything
 *  off-shape): every item counts, open = no answer, explained = explanation requests. */
function questionsBlock(file, stateDir, slug, readQuestions) {
  const read = readQuestions(file, stateDir, slug);
  if (!isObject(read) || !read.exists || (Array.isArray(read.errors) && read.errors.length) || !isObject(read.data) || !Array.isArray(read.data.items)) return null;
  const items = read.data.items;
  let explained = 0;
  let maxRound = 0;
  let open = 0;
  for (const item of items) {
    if (!item.answer) open += 1;
    if (Array.isArray(item.explanations)) explained += item.explanations.length;
    for (const round of Array.isArray(item.rounds) ? item.rounds : []) if (Number.isInteger(round.round)) maxRound = Math.max(maxRound, round.round);
  }
  return { total: items.length, open, explained, maxRound };
}

/** Runs one source; whatever it throws becomes null (never the exception). */
function attempt(fn) {
  try {
    return fn();
  } catch {
    return null;
  }
}

/** A reader's answer as plain data: a copy through JSON, so a Proxy, a throwing getter
 *  or a shared reference in it costs only that source's block (null), never the row. */
const plain = (fn) => attempt(() => JSON.parse(JSON.stringify(fn())));

function collect(options) {
  const started = Date.now();
  try {
    const opts = isObject(options) ? options : {};
    const { projectDir, config, slug } = opts;
    if (typeof projectDir !== 'string' || !path.isAbsolute(projectDir) || !isSlug(slug)) return failure('bad-state');
    const stateDir = isObject(config) ? config.stateDir : null;
    if (typeof stateDir !== 'string' || !path.isAbsolute(stateDir)) return failure('bad-state');
    const statePath = path.join(stateDir, slug, 'state.json');
    if (!isInside(stateDir, statePath) || !isInside(projectDir, statePath) || crossesLink(projectDir, statePath)) return failure('unsafe-path');

    const state = readSmallObject(projectDir, statePath);
    if (!state) return failure('bad-state');

    const clock = typeof opts.now === 'function' ? opts.now : Date.now;
    const nowMs = attempt(() => clock());
    const nowIso = Number.isFinite(nowMs) ? toUtcInstant(new Date(nowMs).toISOString()) : null;
    const given = isObject(opts.readers) ? opts.readers : {};
    const pick = (name, fallback) => (typeof given[name] === 'function' ? given[name] : fallback);
    const readers = {
      parseHealth: pick('parseHealth', parseHealth),
      readPlanTasks: pick('readPlanTasks', readPlanTasks),
      readQuestions: pick('readQuestions', readQuestionsFile),
      readCode: pick('readCode', readCode),
      readAssertions: pick('readAssertions', readAssertions),
      readTokens: pick('readTokens', readTokens),
    };

    // eligibility (R4.4): only a run that reached `done`, and that has a start instant
    const own = parseHealth(state);
    if (state.phase !== 'done' || !own.startedAt) return failure('not-eligible');

    const mode = hasOwn(state, 'mode') ? state.mode : 'attended';
    if (!MODES.includes(mode) || !isDate(state.created)) return failure('bad-state');
    const closedAt = toUtcInstant(state.phaseChangedAt) || nowIso;
    if (!closedAt) return failure('bad-state');
    const failed = typeof state.status === 'string' && state.status.toLowerCase() === 'failed';

    const parsed = plain(() => readers.parseHealth(state));
    const facts = isObject(parsed) && isObject(parsed.health) ? parsed : { phaseLog: null, health: { taskRetries: null, testsGreenFirstRun: null, review: null, hardenFindings: null } };
    const health = facts.health;
    const healthObject = isObject(parsed) && hasOwn(state, 'health') && isObject(state.health);
    const present = { health: healthObject, taskRetries: healthObject && hasOwn(state.health, 'taskRetries') };

    const planFile = attempt(() => resolvePlan(config, state));
    const tasks = attempt(() => taskBlock(state, planFile, health, present, readers));
    const tests = healthObject ? { greenFirstRun: typeof health.testsGreenFirstRun === 'boolean' ? health.testsGreenFirstRun : null } : null;
    const review = isObject(health.review) ? { critical: health.review.critical, required: health.review.required, optional: health.review.optional, nit: health.review.nit } : null;
    const questions = attempt(() => questionsBlock(path.join(stateDir, slug, 'questions.json'), stateDir, slug, readers.readQuestions));

    // the base comes from diffBase, the one place every diff of a run gets it (FR-014)
    const resolved = attempt(() => diffBase(projectDir, config));
    const base = isObject(resolved) ? resolved.base : null;
    const codeResult = plain(() => readers.readCode({ projectDir, branch: state.branch, base }));
    const code = isObject(codeResult) && isObject(codeResult.code) ? codeResult.code : null;

    // the assertion lines (plan T8, FR-013): the same branch and base, after code and before the
    // tokens; its git calls get GIT_TIMEOUT_MS at most, and never more than is left of the budget
    // (FR-019). The row keeps removed/added: `files` is the command's, for the PR.
    const assertionResult = plain(() => readers.readAssertions({ projectDir, branch: state.branch, base, deadline: Math.min(Date.now() + CONSTANTS.GIT_TIMEOUT_MS, started + CONSTANTS.BUDGET_MS) }));
    const counted = isObject(assertionResult) && isObject(assertionResult.assertions) ? assertionResult.assertions : null;

    // tokens last: they are the slow source and get whatever is left of the budget
    const budgetMs = Math.max(0, CONSTANTS.BUDGET_MS - (Date.now() - started));
    const tokenResult = plain(() => readers.readTokens({
      projectDir,
      window: { startedAt: own.startedAt, closedAt },
      cwd: projectDir,
      otherWindows: otherWindows(projectDir, stateDir, slug, nowIso || closedAt),
      phaseLog: facts.phaseLog,
      budgetMs,
    }));
    const usable = isObject(tokenResult) && isObject(tokenResult.tokens);
    const models = usable && Array.isArray(tokenResult.models) ? tokenResult.models.filter((m) => typeof m === 'string' && SHAPE.model.test(m)).slice(0, 8) : [];

    const row = {
      v: 2,
      run: slug,
      created: state.created,
      closedAt,
      outcome: failed ? 'failed' : 'done',
      mode,
      primaryModel: models.length ? models[0] : null,
      models,
      sizePoints: isObject(state.size) && hasOwn(state.size, 'points') && isCount(state.size.points) ? state.size.points : null,
      tasks,
      tests,
      review,
      hardenFindings: isCount(health.hardenFindings) ? health.hardenFindings : null,
      questions,
      code,
      tokens: usable ? tokenResult.tokens : null,
      tokensNull: usable ? null : (isObject(tokenResult) && TOKENS_NULL.includes(tokenResult.reason) ? tokenResult.reason : 'unreadable-format'),
      agent: usable && isObject(tokenResult.agent) ? tokenResult.agent : null,
      // FR-029: health's two closed-shape fields; the probe below re-checks whatever came
      guards: isObject(health.guards) ? health.guards : null,
      // measured from git just above (plan T8); never read from the state.json's health
      assertions: counted ? { removed: counted.removed, added: counted.added } : null,
      invariants: isObject(health.invariants) ? health.invariants : null,
    };

    // Each block on its own: a reader that returned something off-shape loses its own
    // block, not the row. The probe is the row with every block null except the one tested.
    const probe = { ...row, tokensNull: 'unreadable-format' };
    for (const key of NULLABLE_BLOCKS) probe[key] = null;
    for (const key of NULLABLE_BLOCKS) {
      if (row[key] === null) continue;
      const candidate = key === 'tokens' ? { ...probe, tokens: row.tokens, tokensNull: null } : { ...probe, [key]: row[key] };
      if (!validateRow(candidate).ok) row[key] = null;
    }
    if (row.tokens === null) {
      if (row.tokensNull === null) row.tokensNull = 'unreadable-format';
      row.primaryModel = null;
      row.models = [];
    }
    const checked = validateRow(row);
    return checked.ok ? { ok: true, row: checked.row } : failure('invalid-row');
  } catch {
    return failure('internal');
  }
}

// --- transcript reader (spec R6) -------------------------------------------------
//
// Tokens are read from the subagents' transcripts under
// ~/.claude/projects/<slug>/<session>/subagents/agent-<id>.jsonl. That format is
// NOT a public contract and the files are written by someone else, so this reader
// is a fail-open boundary: whatever it meets, it returns `tokens: null` and a
// closed reason code, or a partial read that skips the odd part. It never throws,
// never fails a run, and nothing of the transcripts' TEXT comes out - only numbers,
// counts and model names that match a closed shape (a transcript line is data, and
// a JSON.parse message would quote it).
//
// Cost is bounded whatever is on disk: at most MAX_TRANSCRIPT_FILES files, sizes
// decided by lstat/fstat BEFORE anything is read, files read in 64 KiB blocks with
// a per-line ceiling (an oversize line is dropped as it streams, never held), and a
// time budget checked between entries and blocks.

const os = require('os');

const TRANSCRIPT_NAME = /^agent-[A-Za-z0-9]+\.jsonl$/;
/** requestId / tool_use id: an id from the API. Anything else is not counted. */
const API_ID = /^[A-Za-z0-9_-]{1,128}$/;
const READ_BLOCK = 64 * 1024;
/** Ceilings on what one call may remember; a transcript cannot exhaust memory. */
const MAX_REQUESTS = 200000;
const MAX_TOOL_IDS = 200000;
const MAX_DIR_ENTRIES = 20000;

/** A path made comparable: separators unified, no trailing one, case folded on
 *  Windows only (its file system does not tell `C:\X` from `c:\x`). */
function foldCwd(value) {
  if (typeof value !== 'string' || value.length > 1024) return null;
  const unified = value.replace(/[\\/]+/g, '/').replace(/\/$/, '');
  return process.platform === 'win32' ? unified.toLowerCase() : unified;
}

/** `usage` as four counts, or null when the shape is not the one we know. The two
 *  fields every request has must be counts; a cache field that is absent is 0, but
 *  one that is present must be a count too (a string or an object is not a number
 *  we can trust). */
function readUsage(usage) {
  if (!isObject(usage)) return null;
  const pick = (key, required) => {
    if (!hasOwn(usage, key) || usage[key] === undefined) return required ? null : 0;
    return isCount(usage[key]) ? usage[key] : null;
  };
  const input = pick('input_tokens', true);
  const output = pick('output_tokens', true);
  const cacheCreate = pick('cache_creation_input_tokens', false);
  const cacheRead = pick('cache_read_input_tokens', false);
  if ([input, output, cacheCreate, cacheRead].includes(null)) return null;
  return { input, output, cacheCreate, cacheRead };
}

/** The phase a request belongs to: the one AFTER the last phase completed before it
 *  (phaseLog records completions, spec R6.6); `other` without a log or past the last
 *  phase. `log` is already validated and sorted by time. */
function phaseAt(log, ms) {
  if (!log) return 'other';
  let last = -1;
  for (const entry of log) {
    if (entry.ms <= ms) last = PHASES.indexOf(entry.phase);
    else break;
  }
  return PHASES[last + 1] || 'other';
}

/** Streams `file` in blocks, calling onLine(text) per line and onOversize() for a
 *  line over the ceiling (dropped while streaming: never held whole). Returns
 *  'ok', 'timeout' or 'skip' (could not be opened / not a plain file / too big). */
function scanFile(file, deadline, onLine, onOversize) {
  let fd = null;
  try {
    fd = fs.openSync(file, fs.constants.O_RDONLY | NOFOLLOW);
    const stats = fs.fstatSync(fd);
    if (!stats.isFile() || stats.size > CONSTANTS.MAX_TRANSCRIPT_FILE_BYTES) return 'skip';
    const block = Buffer.alloc(READ_BLOCK);
    let parts = [];
    let length = 0;
    let over = false;
    const flush = () => {
      if (over) onOversize();
      else if (length > 0) onLine(Buffer.concat(parts, length).toString('utf8'));
      parts = [];
      length = 0;
      over = false;
    };
    let position = 0;
    while (position < stats.size) {
      if (Date.now() > deadline) return 'timeout';
      const n = fs.readSync(fd, block, 0, Math.min(READ_BLOCK, stats.size - position), position);
      if (n === 0) break;
      position += n;
      let start = 0;
      for (;;) {
        const newline = block.indexOf(0x0a, start);
        const end = newline === -1 || newline >= n ? n : newline;
        if (!over) {
          if (length + (end - start) > CONSTANTS.MAX_TRANSCRIPT_LINE_BYTES) {
            over = true;
            parts = [];
            length = 0;
          } else if (end > start) {
            parts.push(Buffer.from(block.subarray(start, end)));
            length += end - start;
          }
        }
        if (end === n) break;
        flush();
        start = end + 1;
      }
    }
    flush();
    return 'ok';
  } catch {
    return 'skip';
  } finally {
    closeQuietly(fd);
  }
}

function closeDirQuietly(dir) {
  try {
    if (dir) dir.closeSync();
  } catch {
    // nothing to do
  }
}

/** Lists the candidate transcript files, or `{ reason }`. Every entry is lstat'ed
 *  (a link is never followed) and its path checked against the projects root. */
function listTranscripts(projectsRoot, base, startMs, limits, expired) {
  const files = [];
  let total = 0;
  let oversize = 0;
  let sessions = null;
  try {
    sessions = fs.opendirSync(base);
    for (let seen = 0, entry; (entry = sessions.readSync()) !== null; seen += 1) {
      if (seen >= MAX_DIR_ENTRIES || expired()) return { reason: 'timeout' };
      if (!SAFE_SEGMENT.test(entry.name)) continue;
      const sub = path.join(base, entry.name, 'subagents');
      let stats;
      try {
        if (!fs.lstatSync(path.join(base, entry.name)).isDirectory()) continue;
        stats = fs.lstatSync(sub);
      } catch {
        continue;
      }
      if (!stats.isDirectory() || crossesLink(projectsRoot, sub)) continue;
      let dir = null;
      try {
        dir = fs.opendirSync(sub);
        for (let inner = 0, item; (item = dir.readSync()) !== null; inner += 1) {
          if (inner >= MAX_DIR_ENTRIES || expired()) return { reason: 'timeout' };
          if (!TRANSCRIPT_NAME.test(item.name)) continue;
          const file = path.join(sub, item.name);
          let fstats;
          try {
            fstats = fs.lstatSync(file);
          } catch {
            continue;
          }
          if (!fstats.isFile() || !isInside(projectsRoot, file) || crossesLink(projectsRoot, file)) continue;
          // last written before the run began: it cannot hold a line of this run
          if (fstats.mtimeMs < startMs) continue;
          if (files.length + 1 > limits.maxFiles) return { reason: 'timeout' };
          if (fstats.size > CONSTANTS.MAX_TRANSCRIPT_FILE_BYTES) {
            oversize += 1;
            // the name (already TRANSCRIPT_NAME) lets the loop join tell an oversize transcript from a missing one
            files.push({ file: null, name: item.name });
            continue;
          }
          total += fstats.size;
          if (total > limits.maxTotalBytes) return { reason: 'timeout' };
          files.push({ file });
        }
      } catch {
        // an unreadable folder is skipped, like any other odd entry
      } finally {
        closeDirQuietly(dir);
      }
    }
    return { files, oversize };
  } catch {
    return { files, oversize };
  } finally {
    closeDirQuietly(sessions);
  }
}

const noTokens = (reason, skipped) => ({ tokens: null, agent: null, models: [], primaryModel: null, reason, skipped: skipped || { lines: 0, files: 0 } });

/**
 * `readTokens({ projectDir, window, cwd, otherWindows, phaseLog, budgetMs, limits })`
 * -> `{ tokens, agent, models, primaryModel, reason, skipped }`. Never throws.
 *
 * `window` is `{ startedAt, closedAt }` (instants in UTC with a Z); `cwd` defaults to
 * `projectDir`; `otherWindows` are the windows of the other runs of the project
 * (their overlap makes attribution impossible: nothing in a transcript names a run);
 * `phaseLog` is the run's `phaseLog` (validated again here). `budgetMs`/`limits` can
 * only TIGHTEN the defaults (tests, and a caller that has already spent part of the
 * budget).
 *
 * `tokens: null` comes with one of `no-window`, `overlap`, `no-transcripts` (nothing
 * usable belongs to this run), `unreadable-format` (files exist but no line has the
 * shape we know) or `timeout` (a limit was hit). `skipped` counts what was dropped:
 * lines (bad JSON, oversize, bad usage) and files (oversize, unopenable).
 */
function readTokens(options) {
  try {
    const opts = isObject(options) ? options : {};
    const window = isObject(opts.window) ? opts.window : {};
    if (!isInstant(window.startedAt) || !isInstant(window.closedAt)) return noTokens('no-window');
    const startMs = Date.parse(window.startedAt);
    const endMs = Date.parse(window.closedAt);
    if (!(startMs <= endMs)) return noTokens('no-window');

    const others = Array.isArray(opts.otherWindows) ? opts.otherWindows : [];
    for (const other of others.slice(0, 1000)) {
      if (!isObject(other) || !isInstant(other.startedAt) || !isInstant(other.closedAt)) continue;
      if (Date.parse(other.startedAt) <= endMs && Date.parse(other.closedAt) >= startMs) return noTokens('overlap');
    }

    if (typeof opts.projectDir !== 'string' || opts.projectDir === '' || opts.projectDir.length > 1024) return noTokens('no-transcripts');
    // the slug has only [A-Za-z0-9-]: whatever the projectDir holds, this is ONE folder name
    const slug = opts.projectDir.replace(/[^A-Za-z0-9]/g, '-');
    const projectsRoot = path.join(os.homedir(), '.claude', 'projects');
    const base = path.join(projectsRoot, slug);
    if (!isInside(projectsRoot, base) || crossesLink(projectsRoot, base)) return noTokens('no-transcripts');
    try {
      if (!fs.lstatSync(base).isDirectory()) return noTokens('no-transcripts');
    } catch {
      return noTokens('no-transcripts');
    }

    const budget = typeof opts.budgetMs === 'number' && Number.isFinite(opts.budgetMs) ? Math.min(opts.budgetMs, CONSTANTS.BUDGET_MS) : CONSTANTS.BUDGET_MS;
    const deadline = Date.now() + budget;
    const expired = () => Date.now() > deadline;
    const given = isObject(opts.limits) ? opts.limits : {};
    const limits = {
      maxFiles: isCount(given.maxFiles) ? Math.min(given.maxFiles, CONSTANTS.MAX_TRANSCRIPT_FILES) : CONSTANTS.MAX_TRANSCRIPT_FILES,
      maxTotalBytes: isCount(given.maxTotalBytes) ? Math.min(given.maxTotalBytes, CONSTANTS.MAX_TRANSCRIPT_TOTAL_BYTES) : CONSTANTS.MAX_TRANSCRIPT_TOTAL_BYTES,
    };

    const listed = listTranscripts(projectsRoot, base, startMs, limits, expired);
    if (listed.reason) return noTokens(listed.reason);

    const phaseLog = parsePhaseLog(opts.phaseLog);
    const log = phaseLog ? phaseLog.map((e) => ({ phase: e.phase, ms: Date.parse(e.at) })).sort((a, b) => a.ms - b.ms) : null;
    const wantCwd = foldCwd(typeof opts.cwd === 'string' ? opts.cwd : opts.projectDir);
    if (wantCwd === null) return noTokens('no-transcripts');

    const skipped = { lines: 0, files: listed.oversize };
    const requests = new Map();
    const toolIds = new Set();
    const errorIds = new Set();
    let anonymousErrors = 0;
    let recognised = 0;
    let scanned = listed.oversize;
    let overflow = false;

    const onLine = (text) => {
      let line;
      try {
        line = JSON.parse(text);
      } catch {
        skipped.lines += 1; // never the parser's message: it quotes the input
        return;
      }
      if (!isObject(line)) {
        skipped.lines += 1;
        return;
      }
      const message = isObject(line.message) ? line.message : {};
      const usage = line.type === 'assistant' ? readUsage(message.usage) : null;
      if (line.type === 'assistant') {
        if (!usage) {
          skipped.lines += 1;
          return;
        }
        recognised += 1;
      }
      // in scope: inside the run's window and under this project's cwd
      if (!isInstant(line.timestamp)) return;
      const ms = Date.parse(line.timestamp);
      if (ms < startMs || ms > endMs || foldCwd(line.cwd) !== wantCwd) return;
      const content = Array.isArray(message.content) ? message.content.slice(0, 500) : [];

      if (line.type === 'user') {
        for (const item of content) {
          if (!isObject(item) || item.type !== 'tool_result' || item.is_error !== true) continue;
          if (typeof item.tool_use_id === 'string' && API_ID.test(item.tool_use_id)) {
            if (errorIds.size < MAX_TOOL_IDS) errorIds.add(item.tool_use_id);
          } else {
            anonymousErrors += 1;
          }
        }
        return;
      }
      if (line.type !== 'assistant') return;
      if (typeof line.requestId !== 'string' || !API_ID.test(line.requestId) || message.model === '<synthetic>') return;

      let request = requests.get(line.requestId);
      if (!request) {
        if (requests.size >= MAX_REQUESTS) {
          overflow = true;
          return;
        }
        request = { input: 0, output: 0, cacheCreate: 0, cacheRead: 0, model: null, ms };
        requests.set(line.requestId, request);
      }
      // the same request is written once per content block and only `output` grows:
      // the largest value of each field is the request's final one
      for (const key of ['input', 'output', 'cacheCreate', 'cacheRead']) request[key] = Math.max(request[key], usage[key]);
      if (request.model === null && typeof message.model === 'string' && SHAPE.model.test(message.model)) request.model = message.model;
      for (const item of content) {
        if (isObject(item) && item.type === 'tool_use' && typeof item.id === 'string' && API_ID.test(item.id) && toolIds.size < MAX_TOOL_IDS) toolIds.add(item.id);
      }
    };
    const onOversize = () => {
      skipped.lines += 1;
    };

    for (const { file } of listed.files) {
      if (file === null) continue;
      if (expired()) return noTokens('timeout', skipped);
      const outcome = scanFile(file, deadline, onLine, onOversize);
      if (outcome === 'timeout') return noTokens('timeout', skipped);
      if (outcome === 'skip') skipped.files += 1;
      scanned += 1;
    }
    if (overflow) return noTokens('timeout', skipped);

    if (requests.size === 0) return noTokens(recognised === 0 && scanned > 0 ? 'unreadable-format' : 'no-transcripts', skipped);

    const totals = { input: 0, cacheCreate: 0, cacheRead: 0, output: 0 };
    const phases = new Map();
    const perModel = new Map();
    let contextPeak = 0;
    for (const request of requests.values()) {
      for (const key of Object.keys(totals)) totals[key] += request[key];
      contextPeak = Math.max(contextPeak, request.input + request.cacheCreate + request.cacheRead);
      const phase = phaseAt(log, request.ms);
      const slot = phases.get(phase) || { in: 0, out: 0 };
      slot.in += request.input + request.cacheCreate;
      slot.out += request.output;
      phases.set(phase, slot);
      if (request.model !== null) perModel.set(request.model, (perModel.get(request.model) || 0) + 1);
    }
    const denominator = totals.input + totals.cacheCreate + totals.cacheRead;
    const byPhase = {};
    for (const key of BY_PHASE_KEYS) if (phases.has(key)) byPhase[key] = phases.get(key);
    const tokens = {
      input: totals.input,
      cacheCreate: totals.cacheCreate,
      cacheRead: totals.cacheRead,
      output: totals.output,
      cacheHitRate: denominator === 0 ? null : Math.round((totals.cacheRead / denominator) * 10000) / 10000,
      byPhase,
    };
    const agent = { requests: requests.size, toolCalls: toolIds.size, toolErrors: errorIds.size + anonymousErrors, contextPeak };
    // sums of many bounded counts can still pass the ceiling: that is not a measurement
    const sane = [tokens.input, tokens.cacheCreate, tokens.cacheRead, tokens.output, ...Object.values(agent), ...Object.values(byPhase).flatMap((s) => [s.in, s.out])].every(isCount);
    if (!sane) return noTokens('unreadable-format', skipped);
    const models = [...perModel.entries()].sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1)).slice(0, 8).map(([name]) => name);
    return { tokens, agent, models, primaryModel: models.length ? models[0] : null, reason: null, skipped };
  } catch {
    return noTokens('unreadable-format');
  }
}

// --- baseline (spec R7) ---------------------------------------------------------

/** The number of `row`'s metric, or null. A row is read through isCount/isRate
 *  again here, so even a row that skipped validation cannot produce NaN, Infinity or
 *  a value from an inherited key. Per-task metrics need tasks.done > 0. */
function metricValue(row, id) {
  const block = (name) => (isObject(row) && hasOwn(row, name) && isObject(row[name]) ? row[name] : null);
  const count = (object, key) => (object && hasOwn(object, key) && isCount(object[key]) ? object[key] : null);
  const tasks = block('tasks');
  const done = count(tasks, 'done');
  const perTask = (total) => (total === null || !done ? null : total / done);
  const sum = (...parts) => (parts.some((part) => part === null) ? null : parts.reduce((a, b) => a + b, 0));
  // a rate in [0, 1] or null: no 0/0 and no x/0, and a part above its whole (a row that skipped
  // validation: FR-029 says caught <= checked, tested <= yours + proposed) is not a rate either
  const rate = (part, whole) => (whole && part !== null && part <= whole ? part / whole : null);
  const tokens = block('tokens');
  const agent = block('agent');
  const review = block('review');
  const questions = block('questions');
  const code = block('code');
  const guards = block('guards');
  const invariants = block('invariants');
  switch (id) {
    case 'freshTokensPerTask': return perTask(sum(count(tokens, 'input'), count(tokens, 'cacheCreate'), count(tokens, 'output')));
    case 'toolCallsPerTask': return perTask(count(agent, 'toolCalls'));
    case 'toolErrorsPerTask': return perTask(count(agent, 'toolErrors'));
    case 'contextPeak': return count(agent, 'contextPeak');
    case 'cacheHitRate': return tokens && hasOwn(tokens, 'cacheHitRate') && isRate(tokens.cacheHitRate) ? tokens.cacheHitRate : null;
    case 'retriesPerTask': return perTask(count(tasks, 'retries'));
    case 'findingsPerTask': return perTask(sum(count(review, 'critical'), count(review, 'required')));
    case 'questionsPerTask': return perTask(count(questions, 'total'));
    case 'explainedPerRun': return count(questions, 'explained');
    case 'maxRound': return count(questions, 'maxRound');
    case 'testCodeRatio': {
      const codeAdded = count(code, 'codeAdded');
      const testAdded = count(code, 'testAdded');
      return codeAdded && testAdded !== null ? testAdded / codeAdded : null;
    }
    case 'guardCatchRate': return rate(count(guards, 'caught'), count(guards, 'checked'));
    case 'assertionsRemovedPerTask': return perTask(count(block('assertions'), 'removed'));
    case 'invariantsTestedRate': return rate(count(invariants, 'tested'), sum(count(invariants, 'yours'), count(invariants, 'proposed')));
    default: return null;
  }
}

/** Median of a non-empty list of finite numbers: the middle one, or for an even
 *  count the mean of the two middle ones. Sorts a copy. */
function median(values) {
  const sorted = [...values].sort((a, b) => a - b);
  const mid = sorted.length >> 1;
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/** ok / deviation for one value against a baseline median, by the rule above. */
function judge(spec, value, m) {
  const slack = Math.max(spec.rel * m, spec.floor);
  if (spec.worse === 'higher') return value > m + slack + EPSILON ? 'deviation' : 'ok';
  return value < Math.max(0, m - slack) - EPSILON ? 'deviation' : 'ok';
}

const sameRun = (a, b) => a.run === b.run && a.created === b.created;
const byClosedAt = (a, b) => (Date.parse(a.closedAt) - Date.parse(b.closedAt)) || (a.run < b.run ? -1 : a.run > b.run ? 1 : 0);

/**
 * Compares `current` (a row) with the median of the last `n` finished runs of the
 * same model in `history` (rows). PURE: no I/O, no clock, inputs not mutated, never
 * throws, and nothing in the result comes from the inputs but numbers.
 *
 * Returns { hasVerdict, reason, have, min, n, metrics: [{ id, value, median, verdict }] }
 *   reason: null | 'too-few' (have < min) | 'no-model-base' (no baseline row of this
 *   model, also when the current run has no model) | 'failed' (current run failed:
 *   values, never a verdict, and failed rows are never in the baseline either) |
 *   'bad-current'.
 *   verdict: 'ok' | 'deviation' | 'n/d' (no value, or fewer than `min` non-null baseline
 *   values for this metric) | null (the run has no verdict at all).
 *
 * The baseline is filtered FIRST (validated, outcome done, same primaryModel, not the
 * current run) and only THEN cut to the last `n` by closedAt (ties by run). Taking the
 * newest n and filtering afterwards would let a burst of failed or other-model runs
 * empty the baseline of the runs that are actually comparable.
 */
function baseline(history, current, options) {
  // The options are read defensively and only whole numbers survive: n and min are
  // echoed in the result, so a string/object/NaN/getter must never get through (and a
  // `null` options object must not throw at a destructuring outside the try below).
  const wholeOr = (key, fallback, low) => {
    try {
      const value = isObject(options) ? options[key] : undefined;
      return Number.isInteger(value) && value >= low && value <= CONSTANTS.HISTORY_MAX_ROWS ? value : fallback;
    } catch { return fallback; }
  };
  const n = wholeOr('n', CONSTANTS.BASELINE_N, 0);
  const min = wholeOr('min', CONSTANTS.BASELINE_MIN, 1);
  const result = { hasVerdict: false, reason: 'bad-current', have: 0, min, n, metrics: [] };
  try {
    if (!isObject(current)) return result;
    const values = DEVIATION.map((spec) => ({ id: spec.id, value: metricValue(current, spec.id) }));
    const out = (extra) => ({
      ...result,
      ...extra,
      metrics: values.map((v, i) => ({ id: v.id, value: v.value, median: null, verdict: null, ...(extra.metrics ? extra.metrics[i] : {}) })),
    });

    const modelOk = typeof current.primaryModel === 'string' && SHAPE.model.test(current.primaryModel);
    // bounded: the history reader already caps rows, this caps a caller that did not
    const rows = Array.isArray(history) ? history.slice(-CONSTANTS.HISTORY_MAX_ROWS) : [];
    const base = [];
    for (const row of rows) {
      if (modelOk && validateRow(row).ok && row.outcome === 'done' && row.primaryModel === current.primaryModel && !sameRun(row, current)) base.push(row);
    }
    base.sort(byClosedAt);
    const used = base.slice(-Math.max(0, n));
    const have = used.length;

    if (current.outcome === 'failed') return out({ reason: 'failed', have });
    if (have === 0) return out({ reason: 'no-model-base', have });
    if (have < min) return out({ reason: 'too-few', have });

    const metrics = DEVIATION.map((spec, i) => {
      const own = used.map((row) => metricValue(row, spec.id)).filter((v) => v !== null);
      const value = values[i].value;
      if (own.length < min || value === null) return { verdict: 'n/d' };
      const m = median(own);
      return { median: m, verdict: judge(spec, value, m) };
    });
    return out({ hasVerdict: true, reason: null, have, metrics });
  } catch {
    return { ...result, reason: 'bad-current' };
  }
}

module.exports = {
  CONSTANTS,
  PHASES,
  validateRow,
  parseRow,
  parseHealth,
  readHistory,
  appendRow,
  DEVIATION,
  baseline,
  readTokens,
  readCode,
  isTestPath,
  isSafeRef,
  cleanEnv,
  runGit,
  diffBase,
  ASSERTION_PATTERNS,
  readAssertions,
  collect,
  closeRun,
};

// --- loop start events (spec 6.1, RF-001..RF-004, RF-060..RF-062; plan T1) --------------------
//
// One line per subagent of a live run, written by the SubagentStart hook at the moment the
// subagent starts, in `<stateDir>/<run>/loop-events.jsonl`. WHY a start event at all: the
// transcript of a subagent (`agent-<id>.jsonl`) says what it spent, but not which run, phase
// or task it served - only the hook knows that, and only at that moment, from state.json. The
// close (closeRun, a later task) joins each start to its transcript and writes one line per
// loop to the project's history.
//
// Deliberately AFTER module.exports and BEFORE closeRun: the security suites scan slices of
// this file that end at module.exports and that start at closeRun, and the code here does I/O
// and reads TASK_FLOW_METRICS, which those slices forbid or count. Exported with
// Object.assign for the same reason.
//
// Trust. The hook's payload, state.json and the events file are all input somebody else may
// have written. So: the payload gives two values and only when they match their closed shape
// (`agent_id`, `agent_type`) - session_id, transcript_path, cwd and the rest are never read,
// let alone stored (RF-003, RF-062); state.json gives a phase from PHASES and a task id in
// SHAPE.taskId, anything else becomes `unknown` / ''; the run folder must be a SAFE_SEGMENT;
// the file goes through appendLine (contained in the project and the state folder, no link,
// a plain file, append-only, no folder created, nothing once it is over 1 MiB). The reader
// rebuilds every line fresh from validated values and only counts what it rejects.
//
// It FAILS OPEN (RF-061): every failure is a closed `{ ok, code }`, never an exception, and
// the hook ignores the result. A subagent must start whatever happens here.

const LOOP_EVENTS_FILE = 'loop-events.jsonl';
const LOOP_EVENT_KEYS = ['v', 'kind', 'agent', 'type', 'phase', 'task', 'at'];
const LOOP_PHASES = [...PHASES, 'unknown'];

const loopResult = (ok, code) => ({ ok, code });
/** An own property or undefined: an inherited or polluted key never answers. */
const ownValue = (object, key) => (hasOwn(object, key) ? object[key] : undefined);
/** The switch, read from `env` (process.env, or a caller's). The one spelling for every writer
 *  and command of these sections; closeRun keeps its own check, its first statement. */
const metricsOff = (env) => String(env.TASK_FLOW_METRICS || '').toLowerCase() === 'off';
/** The project's accepted configuration when it names a stateDir, else null: the first step of
 *  every writer and command of these sections. */
function stateConfig(projectDir) {
  const loaded = loadConfig(projectDir);
  return loaded.ok && loaded.config && typeof loaded.config.stateDir === 'string' ? loaded.config : null;
}
/** A deadline `ms` from now, which `given` (ms since the epoch: a caller's or a test's) can only
 *  bring forward. */
function deadlineWithin(given, ms) {
  const limit = Date.now() + ms;
  return typeof given === 'number' && Number.isFinite(given) ? Math.min(given, limit) : limit;
}

/** The phase a subagent started now works in: state.json's `phase` is the last stage
 *  COMPLETED (SKILL.md section 8), so the work in flight is the next one. Past the last
 *  phase, or for anything that is not a phase, `unknown` - never a guess. */
function phaseInFlight(done) {
  const index = typeof done === 'string' ? PHASES.indexOf(done) : -1;
  return index >= 0 && index + 1 < PHASES.length ? PHASES[index + 1] : 'unknown';
}

/** Where a run's state.json says the work is now, as a start event records it: the phase in
 *  flight and the cursor in SHAPE.taskId, else ''. Only its own `phase` and `buildCursor` are read. */
function whereNow(state) {
  const cursor = ownValue(state, 'buildCursor');
  return { phase: phaseInFlight(ownValue(state, 'phase')), task: typeof cursor === 'string' && SHAPE.taskId.test(cursor) ? cursor : '' };
}

/**
 * Appends the start event of one subagent to the live run's loop-events.jsonl.
 * `options`: `{ projectDir, payload, env }` - the hook's project, its parsed stdin and
 * the environment (only TASK_FLOW_METRICS is read from it; the configuration expands
 * its folder variables from the real environment, as in closeRun).
 *
 * Checks, in this order (RF-001): the switch; a valid configuration; exactly one running
 * run, whose folder is a safe segment (two live runs: no way to tell which one the
 * subagent serves, so none); the payload's two values in shape. Returns `{ ok, code }`:
 * `written`, `disabled` (ok), or `bad-input`, `bad-config`, `no-single-run`, `bad-payload`,
 * `bad-state`, `too-long`, `unsafe-path`, `full`, `busy`, `write-failed`, `internal`. Never throws.
 */
function appendLoopEvent(options) {
  try {
    const opts = isObject(options) ? options : {};
    const env = isObject(opts.env) ? opts.env : process.env;
    if (metricsOff(env)) return loopResult(true, 'disabled');
    const { projectDir, payload } = opts;
    if (typeof projectDir !== 'string' || !path.isAbsolute(projectDir) || !isObject(payload)) return loopResult(false, 'bad-input');

    const config = stateConfig(projectDir);
    if (!config) return loopResult(false, 'bad-config');
    const stateDir = config.stateDir;

    const runs = runningRuns(projectDir);
    if (runs.length !== 1 || !isSlug(runs[0])) return loopResult(false, 'no-single-run');
    const run = runs[0];

    const agent = ownValue(payload, 'agent_id');
    const type = ownValue(payload, 'agent_type');
    if (typeof agent !== 'string' || !SHAPE.agentId.test(agent) || typeof type !== 'string' || !SHAPE.agentType.test(type)) {
      return loopResult(false, 'bad-payload');
    }

    const state = readSmallObject(projectDir, path.join(stateDir, run, 'state.json'));
    if (!state) return loopResult(false, 'bad-state');
    const { phase, task } = whereNow(state);
    const event = { v: 1, kind: 'start', agent, type, phase, task, at: new Date().toISOString() };
    const body = JSON.stringify(event);
    if (Buffer.byteLength(body, 'utf8') + 1 > CONSTANTS.LOOP_EVENT_MAX_BYTES) return loopResult(false, 'too-long');
    const file = path.join(stateDir, run, LOOP_EVENTS_FILE);
    const written = appendLine(projectDir, stateDir, file, body, CONSTANTS.LOOP_EVENTS_MAX_FILE_BYTES);
    return written.ok ? loopResult(true, 'written') : loopResult(false, written.code);
  } catch {
    return loopResult(false, 'internal');
  }
}

/** One line of loop-events.jsonl as parsed JSON, or null. Length first (a long line is never
 *  parsed); the parser's message, which quotes the input, is dropped. */
function parseEventLine(line) {
  if (line.length > CONSTANTS.LOOP_EVENT_MAX_BYTES || Buffer.byteLength(line, 'utf8') > CONSTANTS.LOOP_EVENT_MAX_BYTES) return null;
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

/** A parsed event as a fresh start event, or null: the closed shape of every field. */
function parseStartEvent(value) {
  if (!hasExactKeys(value, LOOP_EVENT_KEYS) || value.v !== 1 || value.kind !== 'start') return null;
  const { agent, type, phase, task, at } = value;
  if (typeof agent !== 'string' || !SHAPE.agentId.test(agent)) return null;
  if (typeof type !== 'string' || !SHAPE.agentType.test(type)) return null;
  if (!LOOP_PHASES.includes(phase)) return null;
  if (task !== '' && !(typeof task === 'string' && SHAPE.taskId.test(task))) return null;
  if (!isInstant(at)) return null;
  return { v: 1, kind: 'start', agent, type, phase, task, at };
}

/**
 * The events of run `slug`, oldest first: `{ starts, results, ignored }`. `results` are the
 * loop-result events (plan T5, toResultEvent); `ignored` counts the non-blank lines that are
 * not a valid event of either kind. Only the bounded tail is read (the writer's cap plus
 * one line, so a file the writer filled is read whole). A missing, refused or unreadable
 * file is simply no events. Never throws, never carries text from the file.
 */
function readLoopEvents(projectDir, stateDir, slug) {
  const empty = () => ({ starts: [], results: [], ignored: 0 });
  try {
    if (!isSlug(slug) || typeof stateDir !== 'string') return empty();
    const file = path.join(stateDir, slug, LOOP_EVENTS_FILE);
    const tail = readTail(projectDir, stateDir, file, CONSTANTS.LOOP_EVENTS_MAX_FILE_BYTES + CONSTANTS.LOOP_EVENT_MAX_BYTES);
    const result = empty();
    if (tail.code) return result;
    for (const raw of tail.text.split('\n')) {
      const line = raw.replace(/^﻿/, '');
      if (line.trim() === '') continue;
      const value = parseEventLine(line);
      const start = parseStartEvent(value);
      const outcome = start ? null : toResultEvent(value);
      if (start) result.starts.push(start);
      else if (outcome) result.results.push(outcome);
      else result.ignored += 1;
    }
    return result;
  } catch {
    return empty();
  }
}

/**
 * The agent ids of run `slug`'s loops still owed a result, sorted and each once (spec 6.2,
 * RF-024; plan T6) - what the Stop hook asks the orchestrator to record with loop-result.
 * A loop is owed one when it has a start event, no result event, AND the run has moved on
 * from where it started: the phase or the task a start event would record now differ from the
 * start's - both from whereNow, the function appendLoopEvent records them with, so the
 * comparison is like for like. A loop still running in
 * the background while the run has not moved is not owed anything yet.
 *
 * `state` is the run's parsed state.json, untrusted: only its own `phase` and `buildCursor`
 * are read, through closed shapes. The ids come from readLoopEvents, so each is in
 * SHAPE.agentId - the only thing of the file the caller may show. Never throws; any failure
 * (no file, a refused or unreadable one, no state) is [] - nothing to ask for (RF-026).
 */
function loopsWithoutResult(projectDir, stateDir, slug, state) {
  try {
    if (!isObject(state)) return [];
    const events = readLoopEvents(projectDir, stateDir, slug);
    const { phase, task } = whereNow(state);
    const answered = new Set(events.results.map((r) => r.agent));
    const owed = new Set();
    for (const start of events.starts) {
      if (!answered.has(start.agent) && (start.phase !== phase || start.task !== task)) owed.add(start.agent);
    }
    return [...owed].sort();
  } catch {
    return [];
  }
}

Object.assign(module.exports, { appendLoopEvent, readLoopEvents });
Object.assign(module.exports, { loopsWithoutResult });

// --- loop rows: the closed shape and the history loops.jsonl (spec 6.1, RF-009; plan T3) ---------
//
// One line per loop - one execution of an agent - in `<stateDir>/loops.jsonl`, the project's
// loop history beside metrics.jsonl. The SAME validator takes the three origins (SC-007): a
// task-flow subagent joined to its transcript at the close, a paperclip loop read from its API,
// and a backfilled old run. WHY one shape for all three: the page, the PR summary and any later
// comparison read one file and never ask where a line came from beyond `source`.
//
// Same section placement as the start events above (after module.exports, before closeRun), for
// the same reason. Same trust model as metrics.jsonl: the file is repository data anybody may
// have edited, so a line is a row only when every field is in its closed shape, an unknown key
// at any level invalidates it, and the row handed back is rebuilt from the validated values
// (never the parsed object: no prototype pollution, no smuggled key). A wrong line is counted,
// never echoed. The key of a row is `source` + `run` + `id`; the FIRST line of a key wins on
// read, and the writer never appends a key that is already there (RF-052: idempotent backfill).

const LOOPS_FILE = 'loops.jsonl';
const LOOP_KEYS = [
  'v', 'source', 'run', 'id', 'agentType', 'phase', 'task', 'round', 'model', 'effort', 'startedAt', 'durationS',
  'tokens', 'costCents', 'outcome', 'tests', 'critical', 'required', 'reason', 'backfill',
];
const LOOP_TOKEN_KEYS = ['input', 'cacheCreate', 'cacheRead', 'output'];
const LOOP_SOURCES = ['taskflow', 'paperclip'];
const LOOP_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'unknown'];
const LOOP_OUTCOMES = ['ok', 'retry', 'failed', 'unknown'];
const LOOP_TESTS = ['green', 'red'];
const LOOP_REASONS = ['no-transcript', 'unreadable-format', 'timeout'];
/** RF-009: one line of loops.jsonl. A full row is about 800 bytes; past this it is not ours. */
const LOOP_ROW_MAX_BYTES = 1024;
/** Only the tail is read. Bigger than the metrics.jsonl tail on purpose: the writer checks it
 *  for keys already present, and a backfill must still see the rows it wrote earlier (about
 *  5 000 rows fit). More lines than LOOPS_MAX_LINES in it: only the newest are parsed. It is
 *  also the file's cap (appendLoopRows): a file the writer cannot see whole could get a key
 *  twice. A full loops.jsonl is the user's to rotate; nothing here deletes history. */
const LOOPS_TAIL_BYTES = 4 * 1024 * 1024;
const LOOPS_MAX_LINES = 20000;
/** A paperclip id: a lower-case UUID, the form its API uses in paths. One spelling only, so
 *  that the same loop can never be two keys. */
const PAPERCLIP_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const isShape = (re) => (value) => typeof value === 'string' && re.test(value);
const isRound = (value) => typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 99;

/**
 * Is `row` a valid version-1 loop line? Never throws. `{ ok: true, row }` with `row` rebuilt
 * from the validated values, in LOOP_KEYS order; `{ ok: false }` for a wrong shape;
 * `{ ok: false, ignored: true }` for another version (a newer task-flow's line is not an
 * error). No reason text, as in validateRow.
 *
 * Two rules tie fields together: `costCents` can only be a number on a paperclip line (RF-045:
 * money only from paperclip, never priced by task-flow), and `reason` explains missing tokens,
 * so it can only be set when `tokens` is null (tokens null with no reason is allowed: a
 * paperclip loop may simply report none).
 */
function validateLoopRow(row) {
  try {
    if (!isObject(row)) return { ok: false };
    if (hasOwn(row, 'v') && row.v !== 1 && typeof row.v === 'number') return { ok: false, ignored: true };
    if (!hasExactKeys(row, LOOP_KEYS) || row.v !== 1 || !LOOP_SOURCES.includes(row.source)) return { ok: false };
    const paperclip = row.source === 'paperclip';
    const tokens = row.tokens;
    if (tokens !== null && !(hasExactKeys(tokens, LOOP_TOKEN_KEYS) && LOOP_TOKEN_KEYS.every((key) => isCount(tokens[key])))) return { ok: false };

    const fields =
      (row.run === 'unknown' || isSlug(row.run)) &&
      (paperclip ? isShape(PAPERCLIP_ID)(row.id) : isShape(SHAPE.agentId)(row.id)) &&
      isShape(SHAPE.agentType)(row.agentType) &&
      LOOP_PHASES.includes(row.phase) &&
      (row.task === '' || isShape(SHAPE.taskId)(row.task)) &&
      orNull(isRound)(row.round) &&
      orNull(isShape(SHAPE.model))(row.model) &&
      (row.effort === null || LOOP_EFFORTS.includes(row.effort)) &&
      orNull(isInstant)(row.startedAt) &&
      orNull(isCount)(row.durationS) &&
      (row.costCents === null || (paperclip && isCount(row.costCents))) &&
      (row.outcome === null || LOOP_OUTCOMES.includes(row.outcome)) &&
      (row.tests === null || LOOP_TESTS.includes(row.tests)) &&
      orNull(isCount)(row.critical) &&
      orNull(isCount)(row.required) &&
      (row.reason === null || (tokens === null && LOOP_REASONS.includes(row.reason))) &&
      isBool(row.backfill);
    if (!fields) return { ok: false };

    const fresh = {};
    for (const key of LOOP_KEYS) fresh[key] = row[key];
    fresh.tokens = tokens === null ? null : { input: tokens.input, cacheCreate: tokens.cacheCreate, cacheRead: tokens.cacheRead, output: tokens.output };
    if (Buffer.byteLength(JSON.stringify(fresh), 'utf8') > LOOP_ROW_MAX_BYTES) return { ok: false };
    return { ok: true, row: fresh };
  } catch {
    return { ok: false };
  }
}

/** One loops.jsonl line (text, without its newline) to a validated row. Never throws, never
 *  echoes: length before parsing, and the JSON.parse message (which quotes the input) dropped. */
function parseLoopRow(line) {
  try {
    if (typeof line !== 'string') return { ok: false };
    const text = line.replace(/^﻿/, '').replace(/[\r\n]+$/, '');
    if (text.length > LOOP_ROW_MAX_BYTES || Buffer.byteLength(text, 'utf8') > LOOP_ROW_MAX_BYTES) return { ok: false };
    return validateLoopRow(JSON.parse(text));
  } catch {
    return { ok: false };
  }
}

const loopKey = (row) => `${row.source}\n${row.run}\n${row.id}`;

/**
 * The validated rows of `<stateDir>/loops.jsonl`, oldest first, one per key (the first line
 * wins). `{ rows, ignored, code }` exactly as readHistory: `ignored` counts non-blank lines that
 * are not a row (a duplicate key is a valid row, not counted); `code` null, `unsafe-path` or
 * `read-failed`. Bounded whatever the file; never throws, never carries text from the file.
 */
function readLoops(projectDir, stateDir) {
  const result = { rows: [], ignored: 0, code: null };
  try {
    if (typeof stateDir !== 'string') return { ...result, code: 'unsafe-path' };
    const tail = readTail(projectDir, stateDir, path.join(stateDir, LOOPS_FILE), LOOPS_TAIL_BYTES);
    if (tail.code) return { ...result, code: tail.code };
    let lines = tail.text.split('\n');
    if (lines.length > LOOPS_MAX_LINES) lines = lines.slice(-LOOPS_MAX_LINES);
    const seen = new Set();
    for (const raw of lines) {
      if (raw.replace(/^﻿/, '').trim() === '') continue;
      const parsed = parseLoopRow(raw);
      if (!parsed.ok) {
        result.ignored += 1;
        continue;
      }
      const key = loopKey(parsed.row);
      if (seen.has(key)) continue;
      seen.add(key);
      result.rows.push(parsed.row);
    }
    return result;
  } catch {
    return { rows: [], ignored: 0, code: 'read-failed' };
  }
}

/**
 * Appends to `<stateDir>/loops.jsonl` the rows of `rows` that are valid and whose key is not in
 * the history yet (nor earlier in the same batch), each serialised from its validated object,
 * all in ONE append (appendLine: contained, no link, no folder created). Returns
 * `{ ok, code, written, invalid }`: code null on success (`written` 0 means nothing new, and
 * then no file is created), or `bad-input`, `unsafe-path`, `read-failed`, `full` (the batch
 * would take the file past LOOPS_TAIL_BYTES, the window readLoops reads - past it the writer
 * could no longer see every key already there), `busy`, `write-failed`.
 * A history that cannot be read is not written either: without it the keys already there are
 * unknown, and a blind append would duplicate them. Never throws.
 */
function appendLoopRows(projectDir, stateDir, rows) {
  const outcome = (ok, code, written, invalid) => ({ ok, code, written, invalid });
  try {
    if (!Array.isArray(rows)) return outcome(false, 'bad-input', 0, 0);
    const history = readLoops(projectDir, stateDir);
    if (history.code) return outcome(false, history.code, 0, 0);
    const seen = new Set(history.rows.map(loopKey));
    const lines = [];
    let invalid = 0;
    for (const row of rows) {
      const checked = validateLoopRow(row);
      if (!checked.ok) {
        invalid += 1;
        continue;
      }
      const key = loopKey(checked.row);
      if (seen.has(key)) continue;
      seen.add(key);
      lines.push(JSON.stringify(checked.row));
    }
    if (lines.length === 0) return outcome(true, null, 0, invalid);
    const written = appendLine(projectDir, stateDir, path.join(stateDir, LOOPS_FILE), lines.join('\n'), LOOPS_TAIL_BYTES);
    return written.ok ? outcome(true, null, lines.length, invalid) : outcome(false, written.code, 0, invalid);
  } catch {
    return outcome(false, 'write-failed', 0, 0);
  }
}

Object.assign(module.exports, { LOOP_KEYS, validateLoopRow, parseLoopRow, readLoops, appendLoopRows });

// --- the join: each loop's start event with its transcript, at the close (spec 6.1, RF-005..RF-008; plan T4)
//
// A start event says which run, phase and task a subagent served; its transcript
// `agent-<id>.jsonl` says what it spent. At the close (closeRun, below) the two are joined into
// one loop row per start event and appended to loops.jsonl. WHY at the close and not in the hook:
// the transcript is only complete once the subagent is done, and the close already runs once per
// run with a time budget.
//
// The transcripts are the same untrusted, unversioned format readTokens reads, so the same rules:
// ONE bounded listing of the project's transcript folder (listTranscripts: lstat, no link, names
// in TRANSCRIPT_NAME only, under ~/.claude/projects), files opened through scanFile (O_NOFOLLOW,
// fstat, size and line ceilings), only `assistant` records with an API_ID requestId and a usage in
// the known shape count, deduplicated by requestId with the max of each field. Nothing of the
// messages is read into a row: numbers, a model in SHAPE.model and an effort from a closed set.
// The agent id is never joined into a path - it only looks a listed name up.
//
// Fail open (RF-008): a loop whose transcript is missing, unreadable or out of time still gets
// its row, with tokens/duration/model/effort null and a closed reason, and never stops the others.

/** RF-007: the `effort:` of each agent this plugin ships (plugin/agents/*.md), by the type a
 *  SubagentStart payload gives it. A test compares it with the files, both ways. */
const AGENT_EFFORT = Object.freeze({
  'task-flow:code-reviewer': 'low',
  'task-flow:security-auditor': 'low',
  'task-flow:second-opinion-low': 'low',
  'task-flow:second-opinion-medium': 'medium',
  'task-flow:second-opinion-high': 'high',
  'task-flow:second-opinion-xhigh': 'xhigh',
  'task-flow:second-opinion-max': 'max',
});
const TRANSCRIPT_EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'];
/** The listing skips transcripts last written before the run's first start event, less this
 *  margin (clock rounding between the hook and the transcript writer). Not measured: a guess. */
const LOOP_MTIME_SLACK_MS = 60 * 1000;

/** The most frequent non-null value; a tie goes to the one that sorts first (deterministic). */
function mostFrequent(values) {
  const counts = new Map();
  for (const value of values) if (value !== null) counts.set(value, (counts.get(value) || 0) + 1);
  let best = null;
  for (const [value, n] of counts) {
    const top = best === null ? 0 : counts.get(best);
    if (n > top || (n === top && value < best)) best = value;
  }
  return best;
}

/** Counts one parsed transcript record into `requests` (requestId -> the max of each token field,
 *  the first model in SHAPE.model, the first effort from the closed set): only an `assistant`
 *  record with an API_ID requestId and a usage in the known shape, never a `<synthetic>` one.
 *  False when the record is a new request and `requests` already holds MAX_REQUESTS: the
 *  caller's overflow. Shared by the loop transcripts and the main ones (readMainTranscripts). */
function addRequest(requests, line) {
  if (ownValue(line, 'type') !== 'assistant') return true;
  const id = ownValue(line, 'requestId');
  const message = ownValue(line, 'message');
  if (typeof id !== 'string' || !API_ID.test(id) || !isObject(message)) return true;
  const model = ownValue(message, 'model');
  if (model === '<synthetic>') return true;
  const usage = readUsage(ownValue(message, 'usage'));
  if (!usage) return true;
  let request = requests.get(id);
  if (!request) {
    if (requests.size >= MAX_REQUESTS) return false;
    request = { input: 0, cacheCreate: 0, cacheRead: 0, output: 0, model: null, effort: null };
    requests.set(id, request);
  }
  // one request is written once per content block and only `output` grows: the max is final
  for (const key of LOOP_TOKEN_KEYS) request[key] = Math.max(request[key], usage[key]);
  if (request.model === null && typeof model === 'string' && SHAPE.model.test(model)) request.model = model;
  const effort = ownValue(line, 'effort');
  if (request.effort === null && TRANSCRIPT_EFFORTS.includes(effort)) request.effort = effort;
  return true;
}

/** addRequest's map summed: `{ tokens, model, effort }`, the most frequent model and effort
 *  counted once per request. `tokens` is null when a sum passes the count ceiling (sums of many
 *  bounded counts can): that is not a measurement. */
function sumRequests(requests) {
  const tokens = { input: 0, cacheCreate: 0, cacheRead: 0, output: 0 };
  for (const request of requests.values()) for (const key of LOOP_TOKEN_KEYS) tokens[key] += request[key];
  const list = [...requests.values()];
  return {
    tokens: LOOP_TOKEN_KEYS.every((key) => isCount(tokens[key])) ? tokens : null,
    model: mostFrequent(list.map((r) => r.model)),
    effort: mostFrequent(list.map((r) => r.effort)),
  };
}

/** The project's transcript folder `{ projectsRoot, base }`, or null when it is not a plain
 *  folder inside ~/.claude/projects reached without a link. The folder readTokens reads: the
 *  slug has only [A-Za-z0-9-], so whatever `projectDir` holds this is ONE folder name. */
function transcriptFolder(projectDir) {
  const projectsRoot = path.join(os.homedir(), '.claude', 'projects');
  const base = path.join(projectsRoot, projectDir.replace(/[^A-Za-z0-9]/g, '-'));
  if (!isInside(projectsRoot, base) || crossesLink(projectsRoot, base)) return null;
  try {
    return fs.lstatSync(base).isDirectory() ? { projectsRoot, base } : null;
  } catch {
    return null;
  }
}

/**
 * What one loop's transcript says: `{ tokens, durationS, model, effort, reason: null }`, or
 * `{ reason }` (`timeout`, `unreadable-format`). `effort` is the most frequent closed value in the
 * records, or null (the caller applies RF-007's fallback). Never throws.
 */
function readLoopTranscript(file, deadline) {
  try {
    const requests = new Map();
    let first = null;
    let last = null;
    let overflow = false;
    const onLine = (text) => {
      let line;
      try {
        line = JSON.parse(text);
      } catch {
        return; // the parser's message quotes the input: dropped
      }
      if (!isObject(line)) return;
      const timestamp = ownValue(line, 'timestamp');
      if (isInstant(timestamp)) {
        const ms = Date.parse(timestamp);
        first = first === null ? ms : Math.min(first, ms);
        last = last === null ? ms : Math.max(last, ms);
      }
      if (!addRequest(requests, line)) overflow = true;
    };
    const scanned = scanFile(file, deadline, onLine, () => {});
    if (scanned === 'timeout' || overflow) return { reason: 'timeout' };
    if (scanned !== 'ok' || requests.size === 0) return { reason: 'unreadable-format' };

    const { tokens, model, effort } = sumRequests(requests);
    const durationS = first === null ? null : Math.round((last - first) / 1000);
    // a sum past the ceiling, or a duration that is not a count: not a measurement
    if (tokens === null || !orNull(isCount)(durationS)) return { reason: 'unreadable-format' };
    return {
      tokens,
      durationS,
      model,
      effort,
      // the first record of any type: the backfill's run window (plan T13); joinLoops keeps the event's
      startedAt: first === null ? null : new Date(first).toISOString(),
      reason: null,
    };
  } catch {
    return { reason: 'unreadable-format' };
  }
}

/**
 * `joinLoops({ projectDir, slug, events, deadline })` -> the loop rows of run `slug`, in memory
 * (nothing is written): one per start event of `events` (readLoopEvents' result), the first start
 * of an agent id winning, in event order. The LAST result event of an agent (plan T5: a later
 * result is a correction) gives outcome, tests, critical, required and round, and its phase/task,
 * when set, beat the start's (RF-022: a security pass started while buildCursor had already
 * moved on is put right by its result); round comes only from a result (RF-023). A result with
 * no start adds no row (RF-005: one row per start event). `deadline` (ms since the epoch) can
 * only tighten the BUDGET_MS from now. Every row passes validateLoopRow; a start that would not is dropped.
 *
 * `dropCut: true` (recordLoops only) gives NO row to a loop the DEADLINE cut - spent before the
 * listing, during it, before the loop's turn or inside its transcript - instead of a `timeout`
 * row. WHY (run corrigir-achados-low, A2/Q2): the first row of a key wins forever, so a
 * `timeout` row written because this close ran out of time would hide the loop's real numbers
 * from every later close; with no row the next close measures it. A `timeout` that is a fixed
 * ceiling (a listing past maxFiles/maxTotalBytes, a transcript past MAX_REQUESTS) with time
 * still left would be the same on every try, so its row is written as before. A ceiling hit in
 * the very instant the deadline passes counts as a cut (the backfill's rule): it is retried.
 * Without `dropCut` (the summary, in memory) a cut loop still shows as `timeout`.
 * Never throws.
 */
function joinLoops(options) {
  try {
    const opts = isObject(options) ? options : {};
    const { projectDir, slug } = opts;
    if (typeof projectDir !== 'string' || !path.isAbsolute(projectDir) || projectDir.length > 1024 || !isSlug(slug)) return [];
    const given = isObject(opts.events) && Array.isArray(opts.events.starts) ? opts.events.starts : [];
    const deadline = deadlineWithin(opts.deadline, CONSTANTS.BUDGET_MS);
    const expired = () => Date.now() > deadline;
    const dropCut = opts.dropCut === true;

    const starts = [];
    const seen = new Set();
    for (const s of given.slice(0, 20000)) {
      if (!isObject(s) || typeof s.agent !== 'string' || !SHAPE.agentId.test(s.agent) || !isInstant(s.at) || seen.has(s.agent)) continue;
      seen.add(s.agent);
      starts.push(s);
    }
    if (starts.length === 0) return [];
    const results = new Map();
    const givenResults = isObject(opts.events) && Array.isArray(opts.events.results) ? opts.events.results : [];
    for (const r of givenResults.slice(-20000)) {
      const checked = toResultEvent(r);
      if (checked) results.set(checked.agent, checked);
    }

    const row = (s, read) => {
      const found = read.reason === null;
      const result = results.get(s.agent) || null;
      const from = (key) => (result === null ? null : result[key]);
      const fallback = typeof s.type === 'string' && hasOwn(AGENT_EFFORT, s.type) ? AGENT_EFFORT[s.type] : 'unknown';
      return {
        v: 1, source: 'taskflow', run: slug, id: s.agent, agentType: s.type,
        phase: from('phase') || s.phase,
        task: from('task') || s.task,
        round: from('round'),
        model: found ? read.model : null,
        effort: found ? read.effort || fallback : null,
        startedAt: s.at,
        durationS: found ? read.durationS : null,
        tokens: found ? read.tokens : null,
        costCents: null, outcome: from('outcome'), tests: from('tests'), critical: from('critical'), required: from('required'),
        reason: read.reason,
        backfill: false,
      };
    };
    const finish = (rows) => rows.filter((r) => r !== null).map(validateLoopRow).filter((r) => r.ok).map((r) => r.row);
    const all = (reason) => finish(starts.map((s) => row(s, { reason })));

    const folder = transcriptFolder(projectDir);
    if (!folder) return all('no-transcript');
    const { projectsRoot, base } = folder;
    if (expired()) return dropCut ? [] : all('timeout');
    const startMs = Math.min(...starts.map((s) => Date.parse(s.at))) - LOOP_MTIME_SLACK_MS;
    const limits = { maxFiles: CONSTANTS.MAX_TRANSCRIPT_FILES, maxTotalBytes: CONSTANTS.MAX_TRANSCRIPT_TOTAL_BYTES };
    const listed = listTranscripts(projectsRoot, base, startMs, limits, expired);
    if (listed.reason) return dropCut && expired() ? [] : all('timeout');
    // name -> file (null: listed but over the size ceiling); the first listed wins
    const byName = new Map();
    for (const entry of listed.files) {
      const name = entry.file === null ? entry.name : path.basename(entry.file);
      if (typeof name === 'string' && !byName.has(name)) byName.set(name, entry.file);
    }

    return finish(starts.map((s) => {
      if (expired()) return dropCut ? null : row(s, { reason: 'timeout' });
      const name = `agent-${s.agent}.jsonl`;
      if (!byName.has(name)) return row(s, { reason: 'no-transcript' });
      const file = byName.get(name);
      const read = file === null ? { reason: 'unreadable-format' } : readLoopTranscript(file, deadline);
      return dropCut && read.reason === 'timeout' && expired() ? null : row(s, read);
    }));
  } catch {
    return [];
  }
}

/** closeRun's loop step: the run's start events joined and appended to loops.jsonl. A run with
 *  no start event reads no transcript and creates no file. The result is information only;
 *  `orphans` counts the result events whose agent has no start (ignored, plan T5).
 *  Only the starts with no taskflow row of this run yet are joined, with `dropCut`: a loop the
 *  deadline cut is left for the next close (closeRun runs this step even on already-closed),
 *  and a loop already measured costs no transcript read. A history that cannot be read joins
 *  nothing: appendLoopRows would refuse to write anyway, so the reads would be wasted. */
function recordLoops(projectDir, stateDir, slug, deadline) {
  try {
    const events = readLoopEvents(projectDir, stateDir, slug);
    const started = new Set(events.starts.map((s) => s.agent));
    const orphans = events.results.filter((r) => !started.has(r.agent)).length;
    const nothing = { ok: true, code: null, written: 0, invalid: 0, orphans };
    if (events.starts.length === 0) return nothing;
    const history = readLoops(projectDir, stateDir);
    if (history.code) return { ...nothing, ok: false, code: history.code };
    const measured = new Set(history.rows.filter((r) => r.source === 'taskflow' && r.run === slug).map((r) => r.id));
    const starts = events.starts.filter((s) => !measured.has(s.agent));
    if (starts.length === 0) return nothing;
    return { ...appendLoopRows(projectDir, stateDir, joinLoops({ projectDir, slug, events: { ...events, starts }, deadline, dropCut: true })), orphans };
  } catch {
    return { ok: false, code: 'internal', written: 0, invalid: 0, orphans: 0 };
  }
}

/**
 * How many loops of run `slug` have no row yet (run corrigir-achados-low, A2/Q2: a loop the
 * close's deadline cut gets no row, so the page says how many are still to be measured): the
 * distinct agents of the run's start events with no taskflow row of this run in `rows` (the
 * page's rows). Only starts inside the run window count (runWindowOf/inRunWindow, the rows'
 * window, A6): a folder name reused by a later run does not count the earlier run's loops, and
 * a start after a done run's phaseChangedAt is not this run's. 0 on any failure: information,
 * never a gate.
 */
function unmeasuredLoops(projectDir, stateDir, slug, state, rows) {
  try {
    const window = runWindowOf(state, Date.now());
    const measured = new Set((Array.isArray(rows) ? rows : []).filter((r) => isObject(r) && r.source === 'taskflow' && r.run === slug).map((r) => r.id));
    const left = new Set();
    for (const s of readLoopEvents(projectDir, stateDir, slug).starts) {
      if (inRunWindow({ startedAt: s.at }, window) && !measured.has(s.agent)) left.add(s.agent);
    }
    return left.size;
  } catch {
    return 0;
  }
}

Object.assign(module.exports, { AGENT_EFFORT, joinLoops, unmeasuredLoops });

// --- the loop result: the loop-result CLI and its event (spec 6.2, RF-020..RF-023; plan T5) -------
//
// Only the orchestrator knows how a loop ended (a transcript does not say whether a review
// passed or a task must be redone), so after each loop it records it:
//
//   node plugin/scripts/metrics.js loop-result --slug <run> --agent <id> --outcome ok|retry|failed|unknown
//     [--tests green|red] [--critical <n>] [--required <n>] [--round <1-99>] [--phase <phase>]
//     [--task <id>] [--project-dir <dir>]
//
// It appends one `kind: "result"` event to the run's loop-events.jsonl, through the same writer
// as the start events (appendLine: contained, no link, no folder created, capped at 1 MiB);
// closeRun's join (above) puts the last one of each agent on that loop's row. A start event is
// not required (the CLI would have to read the file first); the close ignores and counts it.
//
// Trust. Every argument is untrusted text: the parse is all-or-nothing - each flag known, at most
// once, with a value in its closed shape - and anything else is exit 1 with ONE fixed message,
// nothing written. Nothing the caller passed is ever printed back (RF-021), not even on success:
// the output is `metrics: <closed code> loop-result`. A count is decimal digits with no leading
// zero (`08`, `1e3`, `-1`, ` 1` are not counts), turned into a number only after the regex.
//
// Here, before closeRun, for the same reasons as the sections above: this reads
// TASK_FLOW_METRICS (counted once from closeRun to the end of the file), and the CLI block only
// hands it control through `runCommand(argv, projectDir)`, so that block stays as it was.

const RESULT_KEYS = ['v', 'kind', 'agent', 'outcome', 'tests', 'critical', 'required', 'round', 'phase', 'task'];
const COUNT_ARG = /^(?:0|[1-9][0-9]{0,11})$/;
const ROUND_ARG = /^[1-9][0-9]?$/;
const CLI_USAGE = [
  'usage: metrics.js close --slug <slug> [--project-dir <dir>] [--quiet]',
  '       metrics.js loop-result --slug <run> --agent <id> --outcome ok|retry|failed|unknown',
  '         [--tests green|red] [--critical <n>] [--required <n>] [--round <1-99>]',
  `         [--phase ${PHASES.join('|')}] [--task <id>] [--project-dir <dir>]`,
  '       metrics.js time --slug <run> [--project-dir <dir>]',
  '       metrics.js summary --slug <run> [--project-dir <dir>]',
  '       metrics.js paperclip --issue <n> [--paperclip-issue <id>] [--project-dir <dir>]',
  '       metrics.js backfill [--project-dir <dir>]',
  '       metrics.js assertions --branch <name> --base <sha> [--project-dir <dir>]',
  '',
].join('\n');

/** A result event (parsed JSON, or the CLI's) as a fresh object, or null: exactly RESULT_KEYS,
 *  each value in its closed shape, every optional one null when absent. */
function toResultEvent(value) {
  if (!hasExactKeys(value, RESULT_KEYS) || value.v !== 1 || value.kind !== 'result') return null;
  const { agent, outcome, tests, critical, required, round, phase, task } = value;
  const ok =
    isShape(SHAPE.agentId)(agent) &&
    LOOP_OUTCOMES.includes(outcome) &&
    (tests === null || LOOP_TESTS.includes(tests)) &&
    orNull(isCount)(critical) &&
    orNull(isCount)(required) &&
    orNull(isRound)(round) &&
    (phase === null || PHASES.includes(phase)) &&
    orNull(isShape(SHAPE.taskId))(task);
  return ok ? { v: 1, kind: 'result', agent, outcome, tests, critical, required, round, phase, task } : null;
}

/** The flags of loop-result and the closed shape of each value. A Map: a flag from argv is never
 *  used as an object key (`__proto__`, `constructor` are simply unknown flags). */
const RESULT_FLAGS = new Map([
  ['--slug', isSlug],
  ['--agent', isShape(SHAPE.agentId)],
  ['--outcome', (v) => LOOP_OUTCOMES.includes(v)],
  ['--tests', (v) => LOOP_TESTS.includes(v)],
  ['--critical', (v) => COUNT_ARG.test(v)],
  ['--required', (v) => COUNT_ARG.test(v)],
  ['--round', (v) => ROUND_ARG.test(v)],
  ['--phase', (v) => PHASES.includes(v)],
  ['--task', isShape(SHAPE.taskId)],
  ['--project-dir', () => true], // resolved and checked by the CLI block, as for close
]);

/** `--flag value` pairs as a Map, or null: every flag in `flags` (a Map flag -> check), at most
 *  once, with a string value its check accepts. All or nothing. Shared by the CLI commands. */
function parseFlags(args, flags) {
  const given = new Map();
  for (let i = 0; i < args.length; i += 2) {
    const flag = args[i];
    const value = args[i + 1];
    const check = typeof flag === 'string' ? flags.get(flag) : undefined;
    if (!check || given.has(flag) || typeof value !== 'string' || !check(value)) return null;
    given.set(flag, value);
  }
  return given;
}

/** loop-result's arguments (after the command) as `{ slug, event }`, or null. All or nothing. */
function parseResultArgs(args) {
  const given = parseFlags(args, RESULT_FLAGS);
  if (!given || !given.has('--slug') || !given.has('--agent') || !given.has('--outcome')) return null;
  const text = (flag) => (given.has(flag) ? given.get(flag) : null);
  const number = (flag) => (given.has(flag) ? Number(given.get(flag)) : null);
  const event = toResultEvent({
    v: 1, kind: 'result', agent: text('--agent'), outcome: text('--outcome'), tests: text('--tests'),
    critical: number('--critical'), required: number('--required'), round: number('--round'),
    phase: text('--phase'), task: text('--task'),
  });
  return event ? { slug: given.get('--slug'), event } : null;
}

/** loop-result's write: a closed code (`written`, `invalid`, `bad-config`, `too-long`,
 *  appendLine's `unsafe-path` / `full` / `busy` / `write-failed`, `internal`). Never throws. */
function appendLoopResult(projectDir, args) {
  try {
    const parsed = parseResultArgs(args);
    if (!parsed || typeof projectDir !== 'string' || !path.isAbsolute(projectDir)) return 'invalid';
    const config = stateConfig(projectDir);
    if (!config) return 'bad-config';
    const stateDir = config.stateDir;
    const body = JSON.stringify(parsed.event);
    if (Buffer.byteLength(body, 'utf8') + 1 > CONSTANTS.LOOP_EVENT_MAX_BYTES) return 'too-long';
    const file = path.join(stateDir, parsed.slug, LOOP_EVENTS_FILE);
    const written = appendLine(projectDir, stateDir, file, body, CONSTANTS.LOOP_EVENTS_MAX_FILE_BYTES);
    return written.ok ? 'written' : written.code;
  } catch {
    return 'internal';
  }
}

/**
 * Every CLI command but `close` (which the CLI block runs itself). Writes its own output and
 * sets process.exitCode, which it also returns. An unknown command is the usage text and 2, as
 * before this existed. `time` goes to timeCommand (plan T8, below), `summary` to summaryCommand (plan T9). loop-result: 0 when
 * written, or with TASK_FLOW_METRICS=off (checked first: nothing parsed, nothing done); else 1;
 * one fixed line either way. `projectDir` is the CLI block's resolution (--project-dir, CLAUDE_PROJECT_DIR, the cwd), or null.
 */
function runCommand(argv, projectDir) {
  const exit = (code, stream, text) => {
    stream.write(text);
    process.exitCode = code;
    return code;
  };
  try {
    const args = Array.isArray(argv) ? argv : [];
    if (args[0] === 'time') return timeCommand(args.slice(1), projectDir, exit); // plan T8, below
    if (args[0] === 'summary') return summaryCommand(args.slice(1), projectDir, exit); // plan T9, below
    // plan T12, below: asynchronous (HTTP), so this one returns a promise; it never rejects
    if (args[0] === 'paperclip') return paperclipCommand(args.slice(1), projectDir, exit);
    if (args[0] === 'backfill') return backfillCommand(args.slice(1), projectDir, exit); // plan T13, below
    if (args[0] === 'assertions') return assertionsCommand(args.slice(1), projectDir, exit); // run verificacao-formal-invariantes, plan T8, below
    if (args[0] !== 'loop-result') return exit(2, process.stderr, CLI_USAGE);
    if (metricsOff(process.env)) return exit(0, process.stdout, 'metrics: disabled loop-result\n');
    const code = appendLoopResult(projectDir, args.slice(1));
    return code === 'written' ? exit(0, process.stdout, 'metrics: written loop-result\n') : exit(1, process.stderr, `metrics: ${code} loop-result\n`);
  } catch {
    return exit(1, process.stderr, 'metrics: internal loop-result\n');
  }
}

Object.assign(module.exports, { runCommand });

// --- the main transcripts and the time CLI (spec 6.3, RF-035..RF-037; plan T8) -------------------
//
// The run's row of the plan's `## Registo de tempo` table, computed instead of measured by hand
// with session-time.ps1 (decisions Q4, Q5: ONE row for the whole run window, in the plan's table):
//
//   node plugin/scripts/metrics.js time --slug <run> [--project-dir <dir>]
//   -> | <local date> | run /task-flow (spec → PR) | <session h> | <Claude h> | <effort> | <model> |
//
// The hours are the ps1's rule, ported: per main transcript (one session), the session runs from
// its first to its last event, and Claude works from each real user message to the last event
// before the next one; the sessions add up. Only the orchestrator's <session>.jsonl files at the
// top of ~/.claude/projects/<slug> are read - a subagent's transcript lives under
// <session>/subagents/ and is never listed, so loops running in parallel can never add up to more
// hours than the wall clock (pressuposto 5): their time is already inside the orchestrator's turn.
//
// Window: the run's startedAt to now while it is open, to phaseChangedAt once phase is `done`
// (repeated after the close, it must not count later sessions). An event counts only inside the
// window AND under the project's cwd; a record without a cwd does not count (as in readTokens).
//
// Trust. The main transcripts are the same untrusted, unversioned format as the subagents', so
// the same rules (RF-037 -> RF-006): one bounded listing (lstat, no link, a closed file name,
// mtime, file/total size ceilings), files read through scanFile, the time budget BUDGET_MS. A
// "real user message" is decided by FIELDS only (type, isMeta, isSidechain, toolUseResult), never
// by text: a message saying `"isMeta":true` is still the user's (the ps1 matched raw text; this
// does not). Nothing of a message reaches the output: numbers, the local date, a fixed phrase per
// language, an effort from a closed set and a model in SHAPE.model (which has no `|`), else
// `unknown`. It writes nothing. Without data, one fixed line `metrics: <code> time`, exit 0;
// arguments out of shape: the fixed usage, exit 2 - nothing the caller passed is printed back.

/** A main transcript: `<session id>.jsonl` (a UUID today). `agent-*.jsonl` live one level down. */
const MAIN_TRANSCRIPT_NAME = /^[A-Za-z0-9][A-Za-z0-9-]{0,127}\.jsonl$/;
/** Events one call may remember (each in-window, in-cwd timestamped record is one). A ceiling. */
const MAX_MAIN_EVENTS = 1000000;
const TIME_PHRASE = Object.freeze({ 'pt-PT': 'run /task-flow (spec → PR)', en: '/task-flow run (spec → PR)' });
const TIME_FLAGS = new Map([
  ['--slug', isSlug],
  ['--project-dir', () => true], // resolved and checked by the CLI block, as for close
]);

const noMain = (reason) => ({ reason, sessions: [], tokens: null, model: null, effort: null });

/** The main transcripts of `base`, or `{ reason }`: lstat'ed, never a link, inside the root.
 *  An I/O error half-way through the listing is `read-failed`, never the files seen so far: a
 *  partial list would print fewer hours (and fewer orchestrator tokens) as if they were measured
 *  (run corrigir-achados-low, A3). */
function listMainTranscripts(projectsRoot, base, startMs, expired) {
  const files = [];
  let total = 0;
  let dir = null;
  try {
    dir = fs.opendirSync(base);
    for (let seen = 0, entry; (entry = dir.readSync()) !== null; seen += 1) {
      if (seen >= MAX_DIR_ENTRIES || expired()) return { reason: 'timeout' };
      if (!MAIN_TRANSCRIPT_NAME.test(entry.name)) continue;
      const file = path.join(base, entry.name);
      let stats;
      try {
        stats = fs.lstatSync(file);
      } catch {
        continue;
      }
      if (!stats.isFile() || !isInside(projectsRoot, file) || crossesLink(projectsRoot, file)) continue;
      // last written before the run began: it cannot hold an event of this run
      if (stats.mtimeMs < startMs) continue;
      // a limit hit, never read: skipping a session would print fewer hours as if measured
      if (stats.size > CONSTANTS.MAX_TRANSCRIPT_FILE_BYTES) return { reason: 'timeout' };
      total += stats.size;
      if (files.length + 1 > CONSTANTS.MAX_TRANSCRIPT_FILES || total > CONSTANTS.MAX_TRANSCRIPT_TOTAL_BYTES) return { reason: 'timeout' };
      files.push(file);
    }
    return { files };
  } catch {
    return { reason: 'read-failed' };
  } finally {
    closeDirQuietly(dir);
  }
}

/**
 * `readMainTranscripts({ projectDir, window, deadline })` -> `{ reason: null, sessions, tokens,
 * model, effort }` or `{ reason }` with sessions [] and the rest null. Never throws.
 *
 * `window` is `{ startedAt, closedAt }` (UTC instants with a Z). `sessions` has one
 * `{ events: [{ ms, real }] }` per main transcript with at least one event in the window and the
 * project's cwd, in file order (any timestamped record is an event, a sidechain one included, as
 * in the ps1). `tokens` are the orchestrator's (`assistant`, not sidechain, a usage in shape),
 * deduplicated by requestId with the max of each field; `model`/`effort` the most frequent of
 * those requests, counted once per request (as joinLoops), or null. `deadline` (ms since the
 * epoch) can only tighten BUDGET_MS from now. Reasons: `no-window`, `no-transcripts`, `timeout`,
 * `read-failed` (the listing of the transcript folder failed half-way).
 */
function readMainTranscripts(options) {
  try {
    const opts = isObject(options) ? options : {};
    const window = isObject(opts.window) ? opts.window : {};
    if (!isInstant(window.startedAt) || !isInstant(window.closedAt)) return noMain('no-window');
    const startMs = Date.parse(window.startedAt);
    const endMs = Date.parse(window.closedAt);
    if (!(startMs <= endMs)) return noMain('no-window');
    const { projectDir } = opts;
    if (typeof projectDir !== 'string' || !path.isAbsolute(projectDir) || projectDir.length > 1024) return noMain('no-transcripts');
    const deadline = deadlineWithin(opts.deadline, CONSTANTS.BUDGET_MS);
    const expired = () => Date.now() > deadline;

    const folder = transcriptFolder(projectDir);
    if (!folder) return noMain('no-transcripts');
    const listed = listMainTranscripts(folder.projectsRoot, folder.base, startMs, expired);
    if (listed.reason) return noMain(listed.reason);
    const wantCwd = foldCwd(projectDir);

    const sessions = [];
    const requests = new Map();
    let eventCount = 0;
    let overflow = false;
    for (const file of listed.files) {
      if (expired()) return noMain('timeout');
      const events = [];
      const onLine = (text) => {
        let line;
        try {
          line = JSON.parse(text);
        } catch {
          return; // the parser's message quotes the input: dropped
        }
        if (!isObject(line)) return;
        const timestamp = ownValue(line, 'timestamp');
        if (!isInstant(timestamp)) return;
        const ms = Date.parse(timestamp);
        if (ms < startMs || ms > endMs || foldCwd(ownValue(line, 'cwd')) !== wantCwd) return;
        if (eventCount >= MAX_MAIN_EVENTS) {
          overflow = true;
          return;
        }
        eventCount += 1;
        const type = ownValue(line, 'type');
        const sidechain = ownValue(line, 'isSidechain');
        // RF-037: by fields, never by text - typed by the human: not meta, not a subagent's, not a tool result
        const real = type === 'user' && ownValue(line, 'isMeta') !== true && sidechain === false && !hasOwn(line, 'toolUseResult');
        events.push({ ms, real });

        // the orchestrator's own requests only: a sidechain record is a subagent's
        if (sidechain !== true && !addRequest(requests, line)) overflow = true;
      };
      if (scanFile(file, deadline, onLine, () => {}) === 'timeout' || overflow) return noMain('timeout');
      if (events.length > 0) sessions.push({ events });
    }
    if (sessions.length === 0) return noMain('no-transcripts');
    // a sum past the count ceiling is tokens null: no token count at all, the hours still stand
    return { reason: null, sessions, ...sumRequests(requests) };
  } catch {
    return noMain('timeout');
  }
}

/** session-time.ps1's rule on one session's events (not empty): `{ firstMs, sessionMs, claudeMs }`. */
function sessionTime(events) {
  const sorted = events.slice().sort((a, b) => a.ms - b.ms); // stable: file order on a tie
  const starts = [];
  for (let i = 0; i < sorted.length; i += 1) if (sorted[i].real) starts.push(i);
  let claudeMs = 0;
  for (let k = 0; k < starts.length; k += 1) {
    const end = k + 1 < starts.length ? starts[k + 1] - 1 : sorted.length - 1;
    if (end > starts[k]) claudeMs += Math.max(0, sorted[end].ms - sorted[starts[k]].ms);
  }
  return { firstMs: sorted[0].ms, sessionMs: sorted[sorted.length - 1].ms - sorted[0].ms, claudeMs };
}

/** Hours as the ps1 prints them: rounded to 2 decimals, invariant (`2`, `0.5`, `1.23`).
 *  ponytail: half-up rounding, .NET's Math.Round is half-even; differs only on an exact .xx5. */
const hours = (ms) => String(Math.round(ms / 36000) / 100);

/** The local date of an instant, `yyyy-MM-dd` (the ps1's `Data` column). */
function localDate(ms) {
  const d = new Date(ms);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/**
 * THE run window, one definition for every reader of loop rows (run corrigir-achados-low, A6:
 * the summary and the page filtered only by the start, so a row planted with a later startedAt
 * counted in a closed run). Pure, never throws: `{ startMs, endMs }`, each null when unknown.
 * `startMs` is the state's valid startedAt (parseHealth); `endMs` is its valid phaseChangedAt
 * once phase is `done` (a repeated close must not count later loops), else `nowMs` - an open
 * run's phase in progress is after its phaseChangedAt and still counts.
 */
function runWindowOf(state, nowMs) {
  try {
    const own = (key) => (isObject(state) ? ownValue(state, key) : undefined);
    const startedAt = parseHealth(state).startedAt;
    const changed = own('phaseChangedAt');
    const endMs = own('phase') === 'done' ? (isInstant(changed) ? Date.parse(changed) : null) : Number.isFinite(nowMs) ? nowMs : null;
    return { startMs: startedAt === null ? null : Date.parse(startedAt), endMs };
  } catch {
    return { startMs: null, endMs: null };
  }
}

/** Does loop row `row` (or a start event given as `{ startedAt: at }`) fall in `window`
 *  (runWindowOf)? Inclusive at both ends; an unknown end is no upper limit, an unknown start no
 *  lower one. A row without a valid startedAt counts only when the run has no start either (as
 *  before: nothing to compare it with). Anything out of shape is false; never throws. */
function inRunWindow(row, window) {
  try {
    if (!isObject(row) || !isObject(window)) return false;
    const { startMs, endMs } = window;
    const startedAt = ownValue(row, 'startedAt');
    if (!isInstant(startedAt)) return startMs === null;
    const ms = Date.parse(startedAt);
    return (startMs === null || ms >= startMs) && (endMs === null || ms <= endMs);
  } catch {
    return false;
  }
}

/** Run `slug`'s state.json as `{ state }`, or `{ code }`: `unsafe-path` unless it is inside the
 *  state folder and the project with no link on the way, `bad-state` unless readSmallObject reads a
 *  plain object from it (a plain file, capped, never echoed). Shared by the on-demand commands. */
function runState(projectDir, stateDir, slug) {
  const statePath = path.join(stateDir, slug, 'state.json');
  if (!isInside(stateDir, statePath) || !isInside(projectDir, statePath) || crossesLink(projectDir, statePath)) return { code: 'unsafe-path' };
  const state = readSmallObject(projectDir, statePath);
  return state ? { state } : { code: 'bad-state' };
}

/** The run's window `{ startedAt, closedAt, startMs, endMs }` from its state.json (runWindowOf,
 *  both ends known), or `{ code }` (`bad-state`, `no-window`, `unsafe-path`). */
function runWindow(projectDir, stateDir, slug) {
  const read = runState(projectDir, stateDir, slug);
  if (read.code) return { code: read.code };
  const { startMs, endMs } = runWindowOf(read.state, Date.now());
  if (startMs === null || endMs === null || startMs > endMs) return { code: 'no-window' };
  return { startedAt: new Date(startMs).toISOString(), closedAt: new Date(endMs).toISOString(), startMs, endMs };
}

/** The time row, or `{ code }`. Never throws. */
function timeRow(projectDir, slug) {
  try {
    const config = stateConfig(projectDir);
    if (!config) return { code: 'bad-config' };
    const window = runWindow(projectDir, config.stateDir, slug);
    if (window.code) return { code: window.code };
    const read = readMainTranscripts({ projectDir, window });
    if (read.reason) return { code: read.reason };
    let sessionMs = 0;
    let claudeMs = 0;
    let first = Infinity; // a loop, not Math.min(...): a million events would overflow the stack
    for (const s of read.sessions) {
      const t = sessionTime(s.events);
      sessionMs += t.sessionMs;
      claudeMs += t.claudeMs;
      first = Math.min(first, t.firstMs);
    }
    const phrase = TIME_PHRASE[config.pageLanguage] || TIME_PHRASE.en;
    const effort = TRANSCRIPT_EFFORTS.includes(read.effort) ? read.effort : 'unknown';
    const model = typeof read.model === 'string' && SHAPE.model.test(read.model) ? read.model : 'unknown';
    return { line: `| ${localDate(first)} | ${phrase} | ${hours(sessionMs)} | ${hours(claudeMs)} | ${effort} | ${model} |\n` };
  } catch {
    return { code: 'internal' };
  }
}

/** runCommand's `time`: TASK_FLOW_METRICS=off first (nothing read), then the arguments (all or
 *  nothing: the usage and 2), then the row on stdout or `metrics: <code> time`, exit 0 either way. */
function timeCommand(args, projectDir, exit) {
  if (metricsOff(process.env)) return exit(0, process.stdout, 'metrics: disabled time\n');
  const given = parseFlags(args, TIME_FLAGS);
  if (!given || !given.has('--slug') || typeof projectDir !== 'string' || !path.isAbsolute(projectDir)) return exit(2, process.stderr, CLI_USAGE);
  const row = timeRow(projectDir, given.get('--slug'));
  return exit(0, process.stdout, row.line || `metrics: ${row.code} time\n`);
}

Object.assign(module.exports, { readMainTranscripts, runWindowOf, inRunWindow });

// --- the PR summary CLI (spec 6.3, RF-033, RF-034; plan T9) ---------------------------------------
//
// The cost block of the PR body, put in its `## Changed` section when the PR is opened (Q3):
//
//   node plugin/scripts/metrics.js summary --slug <run> [--project-dir <dir>]
//
// Computed on demand, and NOTHING is written: the PR opens before `phase: "done"`, so the run's
// loop rows are not in loops.jsonl yet (spec-log decision "Linhas finais no fecho"). The rows are
// therefore the run's start events joined to their transcripts in memory (joinLoops, as the close
// would), plus the rows loops.jsonl already holds for the run (a run summarised after its close,
// or a paperclip run that has rows and no events) - a recorded row wins over a fresh join of the
// same loop, so the PR body and the page agree. A row counts only when it started inside the run
// window (inRunWindow: from startedAt, as a folder name can be reused; until phaseChangedAt once
// the run is done, so a row planted later does not count; run corrigir-achados-low, A6). The orchestrator's own tokens
// come from the main transcripts in the run window (readMainTranscripts, plan T8) on a line of
// their own, not as a loop (spec-log decision "Tokens do orquestrador").
//
// Tokens only, never money (Q1: euros only ever come from paperclip). FRESH tokens - input +
// cache creation + output - and the block says so (Q6, the definition the page uses). A loop with
// no measured tokens is left out of the sums and counted on a line of its own, so a number that
// is short is never printed as if complete. Review rounds: the highest `round` of the review
// loops; without any, the count of those loops, said as such (RF-033).
//
// Trust: the block goes into a PR body on GitHub, read by people and by models. It holds only
// numbers formatted here, phase names from PHASES and fixed phrases per language (render-run's
// strings where the page has the same words) - nothing from a file, an exception or an argument,
// not even the slug. Arguments: all or nothing, the usage and exit 2. Without data, one fixed
// line `metrics: <code> summary`, exit 0. One budget, BUDGET_MS, for the join and the main read.

const SUMMARY_STRINGS = Object.freeze({
  en: {
    heading: '### Run cost',
    fresh: 'Fresh tokens = input + cache creation + output, without cache reads.',
    orchestrator: 'orchestrator',
    rounds: (n) => `Review rounds: ${n}.`,
    noRounds: (n) => `Review rounds: ${n} review ${n === 1 ? 'loop' : 'loops'}, no round recorded.`,
    unmeasured: (n) => `Loops without measured tokens: ${n} (not in the sums).`,
  },
  'pt-PT': {
    heading: '### Custo da run',
    fresh: 'Tokens frescos = input + cache creation + output, sem cache reads.',
    orchestrator: 'orquestrador',
    rounds: (n) => `Rondas de review: ${n}.`,
    noRounds: (n) => `Rondas de review: ${n} ${n === 1 ? 'loop' : 'loops'} de review, sem ronda registada.`,
    unmeasured: (n) => `Loops sem tokens medidos: ${n} (fora das somas).`,
  },
});
/** readMainTranscripts' reasons in the words the page already has for a loop's missing tokens. */
const MAIN_REASON = Object.freeze({ 'no-transcripts': 'no-transcript', timeout: 'timeout' });

/** The block, from validated loop rows (not empty) and readMainTranscripts' result. */
function summaryBlock(rows, main, lang) {
  const page = (STRINGS[lang] || STRINGS.en).loops;
  const s = SUMMARY_STRINGS[lang] || SUMMARY_STRINGS.en;
  const DASH = '—';
  const number = (value) => (Number.isSafeInteger(value) && value >= 0 ? String(value) : DASH);
  const fresh = (tokens) => tokens.input + tokens.cacheCreate + tokens.output;
  // [fresh tokens, seconds] of some rows, each null when no row has one
  const sums = (list) => {
    const measured = list.filter((row) => row.tokens !== null);
    const timed = list.filter((row) => row.durationS !== null);
    return [
      measured.length ? measured.reduce((n, row) => n + fresh(row.tokens), 0) : null,
      timed.length ? timed.reduce((n, row) => n + row.durationS, 0) : null,
    ];
  };

  const out = [s.heading, '', s.fresh, '', `| ${page.byPhaseHeader.join(' | ')} |`, '| --- | ---: | ---: | ---: |'];
  for (const phase of LOOP_PHASES) {
    const inPhase = rows.filter((row) => row.phase === phase);
    if (inPhase.length === 0) continue;
    const [tokens, seconds] = sums(inPhase);
    out.push(`| ${phase === 'unknown' ? page.unknown : phase} | ${inPhase.length} | ${tokens === null ? DASH : number(tokens)} | ${formatDuration(seconds)} |`);
  }
  const mainTokens = main.reason === null && main.tokens !== null ? fresh(main.tokens) : null;
  const mainCell = mainTokens !== null ? number(mainTokens)
    : hasOwn(MAIN_REASON, main.reason) ? `${DASH} (${page.reasons[MAIN_REASON[main.reason]]})` : DASH;
  out.push(`| ${s.orchestrator} | ${DASH} | ${mainCell} | ${DASH} |`);
  const [loopTokens, seconds] = sums(rows);
  const total = loopTokens === null && mainTokens === null ? null : (loopTokens || 0) + (mainTokens || 0);
  out.push(`| **Total** | ${rows.length} | ${total === null ? DASH : number(total)} | ${formatDuration(seconds)} |`, '', page.overlap);

  const unmeasured = rows.filter((row) => row.tokens === null).length;
  if (unmeasured > 0) out.push('', s.unmeasured(unmeasured));
  const review = rows.filter((row) => row.phase === 'review');
  const rounds = review.map((row) => row.round).filter(isRound);
  out.push('', rounds.length ? s.rounds(Math.max(...rounds)) : s.noRounds(review.length), '');
  return out.join('\n');
}

/** The summary text of run `slug`, or `{ code }`. Reads only; never throws. */
function summaryText(projectDir, slug) {
  try {
    const config = stateConfig(projectDir);
    if (!config) return { code: 'bad-config' };
    const stateDir = config.stateDir;
    const window = runWindow(projectDir, stateDir, slug);
    if (window.code) return { code: window.code };
    const deadline = Date.now() + CONSTANTS.BUDGET_MS;
    // a history that cannot be read could hold this run's rows: no block rather than a short one
    const history = readLoops(projectDir, stateDir);
    if (history.code) return { code: history.code };
    const joined = joinLoops({ projectDir, slug, events: readLoopEvents(projectDir, stateDir, slug), deadline });

    const byKey = new Map();
    for (const row of [...history.rows, ...joined]) { // recorded first: the first of a key wins
      if (row.run !== slug || !inRunWindow(row, window) || byKey.has(loopKey(row))) continue;
      byKey.set(loopKey(row), row);
    }
    if (byKey.size === 0) return { code: 'no-loops' };
    const main = readMainTranscripts({ projectDir, window, deadline });
    return { text: summaryBlock([...byKey.values()], main, config.pageLanguage) };
  } catch {
    return { code: 'internal' };
  }
}

/** runCommand's `summary`, the shape of timeCommand: TASK_FLOW_METRICS=off first (nothing read),
 *  then the arguments (all or nothing: the usage and 2), then the block or one fixed line, exit 0. */
function summaryCommand(args, projectDir, exit) {
  if (metricsOff(process.env)) return exit(0, process.stdout, 'metrics: disabled summary\n');
  const given = parseFlags(args, TIME_FLAGS); // the same two flags as time
  if (!given || !given.has('--slug') || typeof projectDir !== 'string' || !path.isAbsolute(projectDir)) return exit(2, process.stderr, CLI_USAGE);
  const result = summaryText(projectDir, given.get('--slug'));
  return exit(0, process.stdout, result.text || `metrics: ${result.code} summary\n`);
}


// --- the one request to paperclip's API (spec 6.4, RF-042, RF-060; plan T11) ------------------------
//
// `paperclipGet({ projectDir, url, pathname, env, deadline })` -> a Promise that always resolves to
// `{ ok, code, body }`: `{ ok: true, code: 'ok', body: <parsed JSON> }`, or `ok: false`, `body: null`
// and one closed code - untrusted-url, no-token, timeout, http-status, too-large, bad-json, network.
// It never rejects and never throws: the caller (metrics.js paperclip, plan T12) is information,
// and a down or slow paperclip must cost it one fixed line, not a stack.
//
// Trust. The request carries the board token, so where it goes is decided the way
// send-to-paperclip.js decides it: `url` (a project's committed `paperclip.url`) counts only once
// config.js `parsePaperclipOrigin` reads it as a plain http(s) origin and `isPaperclipUrlTrusted`
// finds that pair confirmed on this machine; only that ORIGIN is used, never the raw string. The
// token comes only from PAPERCLIP_TOKEN (fixed name, never configurable) and a value that is not a
// plain header token is treated as missing. Neither check passing means no request at all.
// `pathname` is built by the caller from closed-shape ids (encodeURIComponent all the same); it
// must start with /api/, hold only path/query characters, and survive `new URL` unchanged - so a
// dot segment, %2e%2e (which the URL parser folds into ..), a scheme-relative //host or a fragment
// is refused as untrusted-url before anything leaves the process.
//
// Response. Untrusted data: no redirect is followed (Node's http never does; a 3xx is http-status,
// so the token never reaches a Location), only 2xx counts, the body is cut at
// PAPERCLIP_MAX_BODY_BYTES by destroying the request, one timer covers the whole exchange
// (PAPERCLIP_TIMEOUT_MS, or less when `deadline`, ms since the epoch, comes first - a slow drip
// cannot keep a socket-idle timeout alive), and JSON.parse runs in a try. Nothing of a body, a
// status line, an error message or the token is ever put in a code. `agent: false`: a fresh agent
// per request, never a shared or environment-configured one (Node can be told to route the global
// agent through a proxy, which would hand the bearer token to that proxy).

const PAPERCLIP_CODES = ['untrusted-url', 'no-token', 'timeout', 'http-status', 'too-large', 'bad-json', 'network'];
const PAPERCLIP_PATHNAME = /^\/api(?:\/[A-Za-z0-9._~%-]+)+(?:\?[A-Za-z0-9._~%=&-]*)?$/;
const HEADER_TOKEN = /^[\x21-\x7e]{1,4096}$/;

const paperclipFailure = (code) => ({ ok: false, code: PAPERCLIP_CODES.includes(code) ? code : 'network', body: null });

/** The URL to request, or null: origin trusted for projectDir and a pathname of the closed shape. */
function paperclipTarget(projectDir, url, pathname) {
  if (typeof projectDir !== 'string' || !path.isAbsolute(projectDir) || typeof pathname !== 'string' || !PAPERCLIP_PATHNAME.test(pathname)) return null;
  const origin = parsePaperclipOrigin(url);
  if (!origin || !isPaperclipUrlTrusted(projectDir, url)) return null;
  const target = new URL(pathname, origin);
  return target.origin === origin && target.pathname + target.search === pathname ? target : null;
}

function paperclipGet(options) {
  return new Promise((resolve) => {
    let settled = false;
    let timer = null;
    let req = null;
    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (req) req.destroy();
      resolve(result);
    };
    try {
      const opts = isObject(options) ? options : {};
      const target = paperclipTarget(opts.projectDir, opts.url, opts.pathname);
      if (!target) return finish(paperclipFailure('untrusted-url'));
      const env = isObject(opts.env) ? opts.env : process.env;
      const token = hasOwn(env, 'PAPERCLIP_TOKEN') ? env.PAPERCLIP_TOKEN : undefined;
      if (typeof token !== 'string' || !HEADER_TOKEN.test(token)) return finish(paperclipFailure('no-token'));
      const deadline = deadlineWithin(opts.deadline, CONSTANTS.PAPERCLIP_TIMEOUT_MS);
      // A deadline already past sends nothing: a 0 ms timer raced a fast server's
      // answer (and the request carried the token for a result nobody would wait for).
      if (deadline <= Date.now()) return finish(paperclipFailure('timeout'));
      timer = setTimeout(() => finish(paperclipFailure('timeout')), Math.max(0, deadline - Date.now()));
      const client = target.protocol === 'https:' ? https : http;
      req = client.request(target, {
        method: 'GET', agent: false, headers: { Accept: 'application/json', Authorization: `Bearer ${token}` },
      }, (res) => {
        if (res.statusCode < 200 || res.statusCode > 299) return finish(paperclipFailure('http-status'));
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > CONSTANTS.PAPERCLIP_MAX_BODY_BYTES) return finish(paperclipFailure('too-large'));
          chunks.push(chunk);
          return undefined;
        });
        res.on('end', () => {
          let body;
          try {
            body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
          } catch {
            return finish(paperclipFailure('bad-json'));
          }
          return finish({ ok: true, code: 'ok', body });
        });
        res.on('error', () => finish(paperclipFailure('network')));
        return undefined;
      });
      req.on('error', () => finish(paperclipFailure('network')));
      req.end();
    } catch {
      finish(paperclipFailure('network'));
    }
    return undefined;
  });
}

Object.assign(module.exports, { paperclipGet });

// --- metrics.js paperclip --issue N: paperclip's runs as loop rows (spec 6.4, RF-040..RF-045; plan T12)
//
//   node plugin/scripts/metrics.js paperclip --issue <n> [--paperclip-issue <id>] [--project-dir <dir>]
//
// A run handed to paperclip never reaches `done` here, so its loops are collected by hand (Q2),
// with this command, as often as wanted: a row is keyed by source+run+id and appendLoopRows never
// writes a key twice, so a second call only adds what finished since.
//
// Steps, and why each one is where it is:
//   1. `--issue N` (^[1-9][0-9]*$) finds THE run whose state.json `paperclipIssue` is a JSON number
//      whose decimal form is N (SKILL.md §0d); zero or several is a code and nothing is asked.
//   2. The paperclip issue: state.json `paperclipIssueId` (plan T10) or `--paperclip-issue`, both a
//      UUID or a GON-12 identifier (RF-041); both given and different is a code. None: no request.
//   3. GET the issue (an identifier is resolved to its UUID there), its sub-issues (one level:
//      `?parentId=`, and each one must really name the parent - a server that ignored the query
//      would otherwise hand us every issue of the company), and the runs of each.
//   4. Per FINISHED run (a `finishedAt` instant: the status values were never measured) not yet in
//      the history: one GET of its agent, once per distinct agentId, for `name`/`role` through the
//      closed role table. An agent lookup that fails leaves its runs for the next call instead of
//      writing them as `unknown` - the first row of a key wins forever, so a guess would stick.
//   5. Rows through validateLoopRow (inside appendLoopRows), the same validator as the other
//      origins (SC-007). `model` and `effort` are null: paperclip reports neither (`adapterType`
//      is not a model). Tokens and cost are paperclip's own figures (RF-045, Q7): integer USD cents,
//      unit USD, never converted or priced here.
//
// Trust: every value of a response is untrusted data. Ids are taken only in their closed shape
// and lower-cased (one spelling per key, T3), objects are read by own keys, nothing of a response
// is ever printed, and the output is one fixed line `metrics: <code> paperclip`, exit 0 (RF-044),
// with TASK_FLOW_METRICS=off checked before anything is read. Every request goes through
// paperclipGet (trusted origin, token from PAPERCLIP_TOKEN, 10 s each), all of them inside ONE
// command deadline, so a slow paperclip costs at most PAPERCLIP_COMMAND_MS.

/** The whole command, every request included. A guess: a handful of issues and agents each. */
const PAPERCLIP_COMMAND_MS = 60 * 1000;
const PAPERCLIP_MAX_SUBISSUES = 100;
const PAPERCLIP_MAX_RUNS = 5000;
const PAPERCLIP_MAX_AGENTS = 50;
const ISSUE_ARG = /^[1-9][0-9]*$/;
const PAPERCLIP_UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PAPERCLIP_IDENTIFIER = /^[A-Z][A-Z0-9]{0,9}-[1-9][0-9]{0,6}$/;
/** The closed role table (RF-043): lower-cased name or role -> [agentType, phase]. */
const PAPERCLIP_ROLES = new Map([
  ['builder', ['Builder', 'build']], ['tester', ['Tester', 'tests']], ['security', ['Security', 'harden']], ['reviewer', ['Reviewer', 'review']],
]);
/** usageJson's names for each token count, first present wins (camelCase is paperclip's own). */
const PAPERCLIP_TOKEN_FIELDS = new Map([
  ['input', ['inputTokens', 'input_tokens']],
  ['cacheCreate', ['cacheCreationInputTokens', 'cache_creation_input_tokens']],
  ['cacheRead', ['cachedInputTokens', 'cached_input_tokens', 'cache_read_input_tokens']],
  ['output', ['outputTokens', 'output_tokens']],
]);
const PAPERCLIP_COST_FIELDS = ['costUsd', 'cost_usd', 'total_cost_usd'];
const PAPERCLIP_FLAGS = new Map([
  ['--issue', (v) => ISSUE_ARG.test(v)],
  ['--paperclip-issue', (v) => PAPERCLIP_UUID.test(v) || PAPERCLIP_IDENTIFIER.test(v)],
  ['--project-dir', () => true], // resolved and checked by the CLI block, as for close
]);

/** A UUID in its one spelling (lower case), or null. */
const uuidOf = (value) => (typeof value === 'string' && PAPERCLIP_UUID.test(value) ? value.toLowerCase() : null);
/** A paperclip issue reference (UUID lower-cased, or an identifier), or null. */
const issueRefOf = (value) => uuidOf(value) || (typeof value === 'string' && PAPERCLIP_IDENTIFIER.test(value) ? value : null);

/** Every run folder of `stateDir` (a slug, the first MAX_OTHER_RUNS) whose state.json reads as an
 *  object: `[{ slug, state }]`. Read only (readSmallObject: lstat, no link, size first); no
 *  folder is no run. Shared by the paperclip lookup and the backfill's windows. */
function readRunStates(projectDir, stateDir) {
  let names = [];
  try {
    names = fs.readdirSync(stateDir).filter(isSlug).slice(0, MAX_OTHER_RUNS); // filtered first: junk names cannot use up the cap
  } catch {
    // no folder: no run
  }
  const runs = [];
  for (const name of names) {
    const state = readSmallObject(projectDir, path.join(stateDir, name, 'state.json'));
    if (state) runs.push({ slug: name, state });
  }
  return runs;
}

/** The one run recorded for GitHub issue `issue`: `{ slug, state }`, or `{ code }` (no-run, many-runs). */
function findPaperclipRun(projectDir, stateDir, issue) {
  const found = readRunStates(projectDir, stateDir).filter(({ state }) => {
    const recorded = ownValue(state, 'paperclipIssue');
    return Number.isSafeInteger(recorded) && String(recorded) === issue;
  });
  if (found.length === 0) return { code: 'no-run' };
  return found.length === 1 ? found[0] : { code: 'many-runs' };
}

/** usageJson's tokens, or null: input and output must be there; a count that is present but not a
 *  count spoils the block. No cache-creation field (none measured, T11) counts as 0. */
function paperclipTokens(usage) {
  if (!isObject(usage)) return null;
  const tokens = {};
  for (const [key, names] of PAPERCLIP_TOKEN_FIELDS) {
    const name = names.find((n) => hasOwn(usage, n));
    if (name === undefined && (key === 'input' || key === 'output')) return null;
    if (name !== undefined && !isCount(usage[name])) return null;
    tokens[key] = name === undefined ? 0 : usage[name];
  }
  return tokens;
}

/** usageJson's cost in integer USD cents, or null. Every cost field present must be a finite
 *  amount >= 0 and they must agree to the cent; when they disagree no figure is chosen. Rounded
 *  half up after dropping binary float noise (1.005 USD is 101 cents, not 100). */
function paperclipCostCents(usage) {
  if (!isObject(usage)) return null;
  const cents = PAPERCLIP_COST_FIELDS.filter((n) => hasOwn(usage, n)).map((n) => {
    const usd = usage[n];
    return typeof usd === 'number' && Number.isFinite(usd) && usd >= 0 ? Math.round(Number((usd * 100).toPrecision(12))) : NaN;
  });
  return cents.length > 0 && cents.every((c) => c === cents[0] && isCount(c)) ? cents[0] : null;
}

/** An agent object to its [agentType, phase] from the role table, by `name` then `role`; else null. */
function paperclipRole(agent) {
  if (!isObject(agent)) return null;
  for (const field of ['name', 'role']) {
    const value = ownValue(agent, field);
    if (typeof value === 'string' && value.length <= 100 && PAPERCLIP_ROLES.has(value.toLowerCase())) return PAPERCLIP_ROLES.get(value.toLowerCase());
  }
  return null;
}

/** One finished paperclip run as a loop row (validated later, by appendLoopRows). */
function paperclipRow(slug, id, run, role) {
  const startedAt = toUtcInstant(ownValue(run, 'startedAt'));
  const ms = startedAt ? Date.parse(ownValue(run, 'finishedAt')) - Date.parse(ownValue(run, 'startedAt')) : NaN;
  const usage = ownValue(run, 'usageJson');
  return {
    v: 1, source: 'paperclip', run: slug, id,
    agentType: role ? role[0] : 'unknown', phase: role ? role[1] : 'unknown', task: '', round: null,
    model: null, effort: null, startedAt, durationS: ms >= 0 ? Math.round(ms / 1000) : null,
    tokens: paperclipTokens(usage), costCents: paperclipCostCents(usage),
    outcome: null, tests: null, critical: null, required: null, reason: null, backfill: false,
  };
}

/**
 * The command's work: `{ code, written }`, never rejects, never carries text from a response.
 * Codes: written, up-to-date, partial (some request failed: what was read is written, the rest
 * waits for the next call), invalid, bad-config, no-run, many-runs, no-issue-id, id-mismatch,
 * bad-response, paperclipGet's codes for the issue itself, appendLoopRows' codes, internal.
 * `deadline` (ms since the epoch) is a test seam: it can only tighten PAPERCLIP_COMMAND_MS.
 */
async function collectPaperclip(options) {
  const done = (code, written) => ({ code, written: written || 0 });
  try {
    const opts = isObject(options) ? options : {};
    const { projectDir, issue } = opts;
    if (typeof projectDir !== 'string' || !path.isAbsolute(projectDir) || typeof issue !== 'string' || !ISSUE_ARG.test(issue)) return done('invalid');
    const flag = opts.paperclipIssue === undefined ? null : issueRefOf(opts.paperclipIssue);
    if (opts.paperclipIssue !== undefined && !flag) return done('invalid');

    const config = stateConfig(projectDir);
    if (!config) return done('bad-config');
    const stateDir = config.stateDir;
    const found = findPaperclipRun(projectDir, stateDir, issue);
    if (found.code) return done(found.code);
    const recorded = issueRefOf(ownValue(found.state, 'paperclipIssueId'));
    if (recorded && flag && recorded !== flag) return done('id-mismatch');
    const ref = recorded || flag;
    if (!ref) return done('no-issue-id');
    const raw = isObject(config.raw) ? ownValue(config.raw, 'paperclip') : undefined;
    const company = isObject(raw) ? uuidOf(ownValue(raw, 'companyId')) : null;
    if (!company) return done('bad-config');
    const history = readLoops(projectDir, stateDir);
    if (history.code) return done(history.code);
    const known = new Set(history.rows.map(loopKey));

    const deadline = deadlineWithin(opts.deadline, PAPERCLIP_COMMAND_MS);
    const env = isObject(opts.env) ? opts.env : process.env;
    const get = (pathname) => (Date.now() >= deadline
      ? paperclipFailure('timeout')
      : paperclipGet({ projectDir, url: ownValue(raw, 'url'), pathname, env, deadline }));
    const enc = encodeURIComponent;

    const head = await get(`/api/issues/${enc(ref)}`);
    if (!head.ok) return done(head.code);
    const parent = isObject(head.body) ? uuidOf(ownValue(head.body, 'id')) : null;
    if (!parent || (parent !== ref && ownValue(head.body, 'identifier') !== ref)) return done('bad-response');

    let partial = false;
    const issues = [parent];
    const subs = await get(`/api/companies/${enc(company)}/issues?parentId=${enc(parent)}`);
    if (!subs.ok || !Array.isArray(subs.body)) partial = true;
    else {
      for (const sub of subs.body) {
        const id = isObject(sub) ? uuidOf(ownValue(sub, 'id')) : null;
        if (!id || issues.includes(id) || uuidOf(ownValue(sub, 'parentId')) !== parent) continue;
        if (issues.length > PAPERCLIP_MAX_SUBISSUES) { partial = true; break; }
        issues.push(id);
      }
    }

    const runs = new Map(); // runId -> run, finished and not in the history yet
    for (const id of issues) {
      const got = await get(`/api/issues/${enc(id)}/runs`); // eslint-disable-line no-await-in-loop
      if (!got.ok || !Array.isArray(got.body)) { partial = true; continue; }
      for (const run of got.body) {
        const runId = isObject(run) ? uuidOf(ownValue(run, 'runId')) : null;
        if (!runId || runs.has(runId) || !toUtcInstant(ownValue(run, 'finishedAt'))) continue;
        if (known.has(loopKey({ source: 'paperclip', run: found.slug, id: runId }))) continue;
        if (runs.size >= PAPERCLIP_MAX_RUNS) { partial = true; break; }
        runs.set(runId, run);
      }
    }

    const roles = new Map(); // agentId -> { role } once answered, { failed: true } once failed
    const rows = [];
    for (const [runId, run] of runs) {
      const agentId = uuidOf(ownValue(run, 'agentId'));
      if (agentId && !roles.has(agentId)) {
        if (roles.size >= PAPERCLIP_MAX_AGENTS) { partial = true; continue; }
        const got = await get(`/api/agents/${enc(agentId)}`); // eslint-disable-line no-await-in-loop
        roles.set(agentId, got.ok ? { role: paperclipRole(got.body) } : { failed: true });
      }
      const entry = agentId ? roles.get(agentId) : { role: null };
      if (entry.failed) { partial = true; continue; }
      rows.push(paperclipRow(found.slug, runId, run, entry.role));
    }

    const appended = appendLoopRows(projectDir, stateDir, rows);
    if (!appended.ok) return done(appended.code);
    if (partial) return done('partial', appended.written);
    return done(appended.written > 0 ? 'written' : 'up-to-date', appended.written);
  } catch {
    return done('internal');
  }
}

/** runCommand's `paperclip`: TASK_FLOW_METRICS=off first (nothing read), then the arguments (all
 *  or nothing: the usage and 2), then one fixed line `metrics: <code> paperclip`, exit 0. Never
 *  rejects (the CLI block does not wait on it). */
async function paperclipCommand(args, projectDir, exit) {
  try {
    if (metricsOff(process.env)) return exit(0, process.stdout, 'metrics: disabled paperclip\n');
    const given = parseFlags(args, PAPERCLIP_FLAGS);
    if (!given || !given.has('--issue') || typeof projectDir !== 'string' || !path.isAbsolute(projectDir)) return exit(2, process.stderr, CLI_USAGE);
    const result = await collectPaperclip({
      projectDir, issue: given.get('--issue'), paperclipIssue: given.has('--paperclip-issue') ? given.get('--paperclip-issue') : undefined,
    });
    return exit(0, process.stdout, `metrics: ${result.code} paperclip\n`);
  } catch {
    return exit(0, process.stdout, 'metrics: internal paperclip\n');
  }
}

Object.assign(module.exports, { collectPaperclip });

// --- metrics.js backfill: the transcripts already there as loop rows (spec 6.5, RF-050..RF-052; plan T13)
//
//   node plugin/scripts/metrics.js backfill [--project-dir <dir>]
//
// Run by hand (spec-log decision «Backfill explícito»: never on a render), once or as often as
// wanted: every subagent transcript `agent-<id>.jsonl` of the project that has no task-flow row in
// loops.jsonl yet (under ANY run: a loop measured at a close, or backfilled as `unknown` before, is
// never measured twice) becomes one row with `backfill: true`, read by the same readLoopTranscript
// as the close (RF-006, RF-007), through the same bounded listing (listTranscripts, without its
// mtime filter: old transcripts are the point). A loop whose start event sits in a run still
// going is left alone - that run's close owns it, and a backfill row first would leave the loop
// with two keys (backfill `unknown` + the close's).
//
// Attribution (RF-051), from data that has no link to the transcript but time: the run is the ONE
// run whose window (state.json `startedAt`..`phaseChangedAt`, both validated instants) holds the
// loop's first record, else `unknown`; the phase is phaseAt over that run's validated phaseLog
// (no log, or past the last phase: `unknown`); task, round and result stay empty. The agent type
// comes only from `agentType` of the `agent-<id>.meta.json` beside the transcript (readSmallObject:
// lstat, no link, size first), in SHAPE.agentType, else `unknown` - no other key of it is used
// (`description` is free text). Every state.json is only read (RF-052).
//
// Budget: BACKFILL_MS for the whole command (RF-050: not a hook, so more than the close's 5 s).
// When it runs out, the rows already read are written and the rest is left for the next call (a
// `timeout` row would stick: the first row of a key wins). Output: one fixed line
// `metrics: <code> backfill`, exit 0 (usage errors: the usage text and 2); TASK_FLOW_METRICS=off
// first, before anything is read. Nothing of a transcript, a meta.json or a state.json is printed.

/** The whole backfill, listing and every transcript read. A ceiling, not measured. */
const BACKFILL_MS = 60 * 1000;
const BACKFILL_FLAGS = new Map([['--project-dir', () => true]]); // resolved by the CLI block

/** The project's runs that have a window: `[{ slug, startMs, endMs, log }]`, `log` the validated
 *  phaseLog sorted for phaseAt (or null). A run without both instants, or with them reversed, has
 *  no window. Read only; never throws. */
function backfillWindows(projectDir, stateDir) {
  const windows = [];
  for (const { slug, state } of readRunStates(projectDir, stateDir)) {
    const { startedAt, phaseLog } = parseHealth(state);
    const end = ownValue(state, 'phaseChangedAt');
    if (!startedAt || !isInstant(end) || Date.parse(startedAt) > Date.parse(end)) continue;
    const log = phaseLog ? phaseLog.map((e) => ({ phase: e.phase, ms: Date.parse(e.at) })).sort((a, b) => a.ms - b.ms) : null;
    windows.push({ slug, startMs: Date.parse(startedAt), endMs: Date.parse(end), log });
  }
  return windows;
}

/** The `agentType` of the meta.json beside `transcript`, in its shape, else `unknown`. */
function backfillAgentType(projectsRoot, transcript) {
  const meta = readSmallObject(projectsRoot, transcript.replace(/\.jsonl$/, '.meta.json'));
  const type = meta ? ownValue(meta, 'agentType') : undefined;
  return isShape(SHAPE.agentType)(type) ? type : 'unknown';
}

/** One backfilled row from readLoopTranscript's `read` (RF-051). */
function backfillRow(id, agentType, read, windows) {
  const found = read.reason === null;
  const firstMs = found && isInstant(read.startedAt) ? Date.parse(read.startedAt) : NaN;
  const holding = windows.filter((w) => firstMs >= w.startMs && firstMs <= w.endMs);
  const owner = holding.length === 1 ? holding[0] : null;
  const phase = owner ? phaseAt(owner.log, firstMs) : 'other';
  const fallback = hasOwn(AGENT_EFFORT, agentType) ? AGENT_EFFORT[agentType] : 'unknown';
  return {
    v: 1, source: 'taskflow', run: owner ? owner.slug : 'unknown', id, agentType,
    phase: LOOP_PHASES.includes(phase) ? phase : 'unknown', task: '', round: null,
    model: found ? read.model : null,
    effort: found ? read.effort || fallback : null,
    startedAt: found ? read.startedAt : null,
    durationS: found ? read.durationS : null,
    tokens: found ? read.tokens : null,
    costCents: null, outcome: null, tests: null, critical: null, required: null,
    reason: read.reason,
    backfill: true,
  };
}

/**
 * The backfill's work: `{ code, written }`. Codes: written, up-to-date, timeout (the budget ran
 * out: what was read is written), no-transcripts, invalid, bad-config, readLoops' and
 * appendLoopRows' codes, internal. `deadline` (ms since the epoch) is a test seam: it can only
 * tighten BACKFILL_MS. Never throws.
 */
function backfillLoops(options) {
  const done = (code, written) => ({ code, written: written || 0 });
  try {
    const opts = isObject(options) ? options : {};
    const { projectDir } = opts;
    if (typeof projectDir !== 'string' || !path.isAbsolute(projectDir) || projectDir.length > 1024) return done('invalid');
    const deadline = deadlineWithin(opts.deadline, BACKFILL_MS);
    const expired = () => Date.now() > deadline;

    const config = stateConfig(projectDir);
    if (!config) return done('bad-config');
    const stateDir = config.stateDir;
    const history = readLoops(projectDir, stateDir);
    if (history.code) return done(history.code);
    // RF-052: any task-flow row of the loop, whatever its run; and the loops a live run's close owns
    const skip = new Set(history.rows.filter((row) => row.source === 'taskflow').map((row) => row.id));
    for (const name of runningRuns(projectDir)) {
      if (isSlug(name)) for (const s of readLoopEvents(projectDir, stateDir, name).starts) skip.add(s.agent);
    }

    // the same folder readTokens and joinLoops read
    const folder = transcriptFolder(projectDir);
    if (!folder) return done('no-transcripts');
    const { projectsRoot, base } = folder;
    const limits = { maxFiles: CONSTANTS.MAX_TRANSCRIPT_FILES, maxTotalBytes: CONSTANTS.MAX_TRANSCRIPT_TOTAL_BYTES };
    const listed = listTranscripts(projectsRoot, base, 0, limits, expired);
    if (listed.reason) return done('timeout');

    const windows = backfillWindows(projectDir, stateDir);
    const rows = [];
    let timedOut = false;
    for (const entry of listed.files) {
      const name = entry.file === null ? entry.name : path.basename(entry.file);
      const id = typeof name === 'string' ? name.slice('agent-'.length, -'.jsonl'.length) : '';
      if (!SHAPE.agentId.test(id) || skip.has(id)) continue;
      if (expired()) { timedOut = true; break; }
      // over the size ceiling: listed by name only (no path, so no meta.json either)
      const read = entry.file === null ? { reason: 'unreadable-format' } : readLoopTranscript(entry.file, deadline);
      // out of time mid-file: left for the next call; a request-count overflow is a row, as in joinLoops
      if (read.reason === 'timeout' && expired()) { timedOut = true; break; }
      skip.add(id);
      rows.push(backfillRow(id, entry.file === null ? 'unknown' : backfillAgentType(projectsRoot, entry.file), read, windows));
    }

    const appended = appendLoopRows(projectDir, stateDir, rows);
    if (!appended.ok) return done(appended.code);
    if (timedOut) return done('timeout', appended.written);
    return done(appended.written > 0 ? 'written' : 'up-to-date', appended.written);
  } catch {
    return done('internal');
  }
}

/** runCommand's `backfill`: TASK_FLOW_METRICS=off first (nothing read), then the arguments (only
 *  --project-dir; anything else: the usage and 2), then one fixed line, exit 0. */
function backfillCommand(args, projectDir, exit) {
  if (metricsOff(process.env)) return exit(0, process.stdout, 'metrics: disabled backfill\n');
  const given = parseFlags(args, BACKFILL_FLAGS);
  if (!given || typeof projectDir !== 'string' || !path.isAbsolute(projectDir)) return exit(2, process.stderr, CLI_USAGE);
  return exit(0, process.stdout, `metrics: ${backfillLoops({ projectDir }).code} backfill\n`);
}

Object.assign(module.exports, { backfillLoops });

// --- metrics.js assertions: the assertion lines a branch took out of its tests, before the PR ------
// (run verificacao-formal-invariantes, spec 261206 FR-013, FR-014, FR-019..FR-021; plan T8)
//
//   node plugin/scripts/metrics.js assertions --branch <name> --base <sha> [--project-dir <dir>]
//   -> assertions: removed <n>, added <n>, files <n>      or      metrics: <code> assertions
//
// WHY a command and not only the close: the close measures after `phase: "done"`, when the PR is
// already open. An agent that loosened a test until it went green is the one thing no agent can be
// asked to report on itself (story 2), so the orchestrator runs this before it opens the PR and puts
// the three numbers - or the code - in the `## Found` section (FR-021, SKILL.md section 8b). The
// close then records the same reader's removed/added in the metrics.jsonl row (collect, above).
//
// The range is the orchestrator's, never a file's (task #17): --branch is the run's branch from its
// own context, read as `refs/heads/<name>`, and --base the commit the branch came from, the SHA it
// wrote into the plan's _log.md as `assertions base <sha>` when the build started (SKILL.md §4a,
// §8b). This command used to take the branch from state.json and the base from the configuration's
// branches.from (else the local origin/HEAD), and an agent can write all three: `"branch": "main"`
// in state.json, branches.from pointed at the run's own branch, the local base ref moved to the
// branch's tip, or a tag named like the branch at the base (git looks up refs/tags/ before
// refs/heads/) - each measured `removed 0` over a branch that took two assertions out. A SHA does
// not move; a full ref name has no tag in front of it. The close's own row (closeRun) still reads
// state.json and diffBase: it is information on the run's page, not the PR's number.
//
// Trust: TASK_FLOW_METRICS=off first, nothing read; the arguments all or nothing, the branch in
// isSafeRef's shape and the base a full lower-case SHA, else the usage and exit 2 - so neither ever
// reaches git out of shape; the configuration must load (only a task-flow project answers); then
// the tip as the branch's one listed entry, which its name must resolve to (else `wrong-branch`),
// `merge-base --is-ancestor <base> <tip>` (a base that is not the tip's ancestor, or one the
// repository does not have, is `not-ancestor`), no merge in `<base>..<tip>` (else `merged`) -
// never a number measured from somewhere else - then readAssertions over `<base>...<tip>` with its
// own BUDGET_MS; runGit keeps replace refs off. It prints one of two fixed lines: three integers,
// or a code of the closed set (bad-config, wrong-branch, not-ancestor, merged, timeout,
// too-large, no-git, git-failed, unreadable-output, internal) - never a path, a ref or a byte of
// the diff (FR-019, INV-001). Exit 0 either way (FR-020: information, never a gate). It writes
// nothing.

const FULL_SHA = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const ASSERTIONS_FLAGS = new Map([
  ['--branch', isSafeRef],
  ['--base', (v) => FULL_SHA.test(v)],
  ['--project-dir', () => true], // resolved and checked by the CLI block, as for close
]);

/** The three counts of `<base>...refs/heads/<branch>` as `{ counts }`, or `{ code }`. Reads only; never throws. */
function assertionsOf(projectDir, branch, base) {
  try {
    if (!stateConfig(projectDir)) return { code: 'bad-config' };
    const failed = (reason, code) => ({ code: reason === 'git-failed' ? code : reason === 'bad-input' ? 'internal' : reason });
    // The tip, as guard-check.js finds it (task #13): the branch listed exactly once by its exact
    // full name, at the commit its name resolves to. On a case-insensitive file system a loose
    // `refs/heads/Feat` is the file git opens when it looks `feat` up, while a push of `feat`
    // lists refs and sends the packed one; and with no branch at all, the lookup falls back to a
    // tag `refs/tags/refs/heads/<name>`. Either way the two views disagree: wrong-branch.
    const head = `refs/heads/${branch}`;
    const listed = runGit(projectDir, ['for-each-ref', '--format=%(objectname) %(refname)', 'refs/heads/']);
    if (listed.reason) return failed(listed.reason, 'git-failed');
    // a ref name holds no space or newline (git refuses them), so "<sha> <name>" lines split cleanly
    const tips = listed.out.split('\n').filter((line) => line.slice(line.indexOf(' ') + 1) === head);
    const tip = tips.length === 1 ? tips[0].slice(0, tips[0].indexOf(' ')) : null;
    if (!tip || !FULL_SHA.test(tip)) return { code: 'wrong-branch' };
    const looked = runGit(projectDir, ['rev-parse', '--verify', '--quiet', `${head}^{commit}`]);
    if (looked.reason || looked.out !== `${tip}\n`) return looked.reason && looked.reason !== 'git-failed' ? failed(looked.reason) : { code: 'wrong-branch' };
    const ancestor = runGit(projectDir, ['merge-base', '--is-ancestor', base, tip]);
    if (ancestor.reason) return failed(ancestor.reason, 'not-ancestor');
    // A merge in the range makes the count wrong either way: lines the base added after the fork
    // and the branch dropped while merging cancel out, a file the base created after the fork is
    // never counted, and the base's own removals land on the branch (reproduced). A closed code.
    const merges = runGit(projectDir, ['rev-list', '--merges', '--count', `${base}..${tip}`]);
    if (merges.reason) return failed(merges.reason, 'git-failed');
    if (merges.out !== '0\n') return { code: merges.out !== null && /^[1-9][0-9]*\n$/.test(merges.out) ? 'merged' : 'git-failed' };
    const measured = readAssertions({ projectDir, branch: tip, base });
    return measured.assertions ? { counts: measured.assertions } : { code: measured.reason };
  } catch {
    return { code: 'internal' };
  }
}

/** runCommand's `assertions`: the switch first (metricsOff: nothing read), then the arguments (all
 *  or nothing: the usage and 2), then one of the two lines, exit 0. */
function assertionsCommand(args, projectDir, exit) {
  if (metricsOff(process.env)) return exit(0, process.stdout, 'metrics: disabled assertions\n');
  const given = parseFlags(args, ASSERTIONS_FLAGS);
  if (!given || !given.has('--branch') || !given.has('--base') || typeof projectDir !== 'string' || !path.isAbsolute(projectDir)) return exit(2, process.stderr, CLI_USAGE);
  const { counts: n, code } = assertionsOf(projectDir, given.get('--branch'), given.get('--base'));
  return exit(0, process.stdout, n ? `assertions: removed ${n.removed}, added ${n.added}, files ${n.files}\n` : `metrics: ${code} assertions\n`);
}

// --- closeRun and the CLI (spec R3, R4, R9; plan T7) -----------------------------------------------
//
// Deliberately AFTER module.exports: the security suites of the pure/reader sections scan
// slices of this file that end at the baseline marker and at module.exports, and the
// rules they check there (no fs, no require in the baseline; no I/O beyond the readers)
// are about THOSE sections. closeRun is the one orchestrating step and lives on its own.
//
// closeRun({ projectDir, slug, env, steps, readers }) is what the renderer's close and
// the `close` CLI call. It answers `{ ok, code, verdict? }`. It NEVER throws and never
// carries text from a file or from an exception: a failing step becomes one of a closed
// set of codes (unsafe-path, write-failed, bad-state, timeout, internal; not-eligible,
// disabled, already-closed and closed are the non-failures), because the measurement is
// information and must not fail or slow a run (spec R9).
//
// Order, cheapest first, because renderAll and the Stop hook call this on EVERY render
// of a finished run and collect can cost seconds of transcript reading:
//   1. TASK_FLOW_METRICS=off - before anything is read (D7, like TASK_FLOW_GATE in gate.js);
//   2. arguments and config, then only state.json: eligible (phase done + startedAt)?
//   3. is run+created already in metrics.jsonl? then stop: no collect, no write;
//   4. collect -> baseline over the history -> re-check the history -> appendRow;
//      just before appendRow, the loop rows of the run's start events (plan T4), inside the
//      same 5 s budget counted from the start of the close.
// Only a row that came out of collect (which validates it) is ever handed to baseline
// (T3's note: baseline does not validate `current`). The token reader's time budget
// lives in collect (BUDGET_MS): out of budget the row is written with tokensNull
// "timeout", so 'timeout' is never a closeRun failure of its own.
//
// Concurrency, honestly. Steps 3 and 4 are a check followed by an append, not one atomic
// step: no lock is taken (a lock file needs stale-lock handling, which is more machinery
// than a best-effort measurement deserves). Two processes closing the same run in the
// same instant can therefore BOTH append. The window is made small (the history is read
// again right before the append, so it is microseconds, not the seconds collect takes)
// and the backstop is on the read side: readHistory keeps the FIRST line per
// run+created, so a duplicate line costs a few bytes and nothing else. That is the
// ceiling; upgrading it means an O_EXCL lock file around steps 3-4.
//
// `steps` and `readers` are seams for tests (inject a failure per step); production
// callers pass neither.

const CLOSE_FAILURES = ['unsafe-path', 'write-failed', 'bad-state', 'timeout', 'internal'];
const closeResult = (ok, code, verdict) => (verdict === undefined ? { ok, code } : { ok, code, verdict });
/** A failure code from a step, reduced to the closed set: anything else is 'internal'. */
const closedFailure = (code) => closeResult(false, typeof code === 'string' && CLOSE_FAILURES.includes(code) ? code : 'internal');

function hasKey(history, key) {
  return Array.isArray(history.rows) && history.rows.some((row) => `${row.run}\n${row.created}` === key);
}

function closeRun(options) {
  try {
    const opts = isObject(options) ? options : {};
    // 1. the escape hatch, first of all: no file is read when it is set
    const env = isObject(opts.env) ? opts.env : process.env;
    if (String(env.TASK_FLOW_METRICS || '').toLowerCase() === 'off') return closeResult(true, 'disabled');
    // the one budget of this close; `budgetMs` (a test seam, like steps) can only tighten it
    const budget = typeof opts.budgetMs === 'number' && Number.isFinite(opts.budgetMs) ? Math.min(opts.budgetMs, CONSTANTS.BUDGET_MS) : CONSTANTS.BUDGET_MS;
    const deadline = Date.now() + budget;

    const { projectDir, slug } = opts;
    if (typeof projectDir !== 'string' || !path.isAbsolute(projectDir) || !isSlug(slug)) return closeResult(false, 'bad-state');
    const given = isObject(opts.steps) ? opts.steps : {};
    const step = (name, fallback) => (typeof given[name] === 'function' ? given[name] : fallback);

    // docsDir variables (OneDrive...) expand from the real environment, not from the switch's
    const loaded = loadConfig(projectDir);
    if (!loaded.ok || !loaded.config || typeof loaded.config.stateDir !== 'string') return closeResult(false, 'bad-state');
    const config = loaded.config;
    const stateDir = config.stateDir;

    // already-closed still measures the loops left (A2/Q2): a loop the deadline cut has no row,
    // and `close --slug` is how it gets one. Idempotent by key, inside this close's budget.
    const alreadyClosed = () => {
      attempt(() => step('loops', recordLoops)(projectDir, stateDir, slug, deadline));
      return closeResult(true, 'already-closed');
    };

    // 2. eligible? (only state.json is read)
    const statePath = path.join(stateDir, slug, 'state.json');
    if (!isInside(stateDir, statePath) || !isInside(projectDir, statePath) || crossesLink(projectDir, statePath)) return closeResult(false, 'unsafe-path');
    const state = readSmallObject(projectDir, statePath);
    if (!state) return closeResult(false, 'bad-state');
    if (state.phase !== 'done' || !parseHealth(state).startedAt) return closeResult(true, 'not-eligible');
    if (!isDate(state.created)) return closeResult(false, 'bad-state');
    const key = `${slug}\n${state.created}`;

    // 3. already measured? A history that cannot be read is not fatal (the row can still be
    // written and the reader deduplicates), but a refused path is: nothing may be written there.
    const readHist = step('readHistory', readHistory);
    const history = plain(() => readHist(projectDir, stateDir)) || { rows: [], ignored: 0, code: null };
    if (history.code === 'unsafe-path') return closeResult(false, 'unsafe-path');
    if (hasKey(history, key)) return alreadyClosed();

    // 4. collect -> baseline -> append
    const collected = attempt(() => step('collect', collect)({ projectDir, config, slug, readers: opts.readers }));
    if (!isObject(collected)) return closeResult(false, 'internal');
    if (!collected.ok) return collected.code === 'not-eligible' ? closeResult(true, 'not-eligible') : closedFailure(collected.code);
    const row = collected.row;

    const judged = attempt(() => step('baseline', baseline)(Array.isArray(history.rows) ? history.rows : [], row));
    const verdict = isObject(judged)
      ? { hasVerdict: judged.hasVerdict === true, reason: typeof judged.reason === 'string' ? judged.reason : null, have: isCount(judged.have) ? judged.have : 0 }
      : null;

    // the window between step 3 and here can be seconds (transcripts): look again
    const again = plain(() => readHist(projectDir, stateDir));
    if (isObject(again) && again.code === 'unsafe-path') return closeResult(false, 'unsafe-path');
    if (isObject(again) && hasKey(again, key)) return alreadyClosed();

    // 5. the loop rows (plan T4), BEFORE the metrics.jsonl line: a close cut short here is
    // repeated by the next render (no line yet, so not already-closed), and the loop append is
    // idempotent by key. With what is left of the budget; whatever it returns or throws, the
    // close goes on to its own line and its own code.
    attempt(() => step('loops', recordLoops)(projectDir, stateDir, slug, deadline));

    let appended;
    try {
      appended = step('appendRow', appendRow)(projectDir, stateDir, row);
    } catch {
      return closeResult(false, 'write-failed');
    }
    if (!isObject(appended) || appended.ok !== true) return closedFailure(isObject(appended) ? appended.code : null);
    return closeResult(true, 'closed', verdict);
  } catch {
    return closeResult(false, 'internal');
  }
}

if (require.main === module) {
  const argv = process.argv.slice(2);
  const value = (flag) => {
    const index = argv.indexOf(flag);
    return index >= 0 ? argv[index + 1] : undefined;
  };
  // For close, usage errors are the only non-zero exit, and print only the fixed usage text:
  // the offending argument is never echoed. Everything else exits 0 (spec R9): a run must
  // not change its exit code because its measurement failed. Every other command goes to
  // runCommand (above closeRun), which owns its output and exit code.
  const slug = value('--slug');
  let projectDir = null;
  try {
    // an explicit but empty --project-dir must not silently mean the cwd (path.resolve('') is the cwd)
    const explicit = argv.includes('--project-dir') ? String(value('--project-dir')) : null;
    if (explicit === '') throw new Error('empty');
    const candidate = path.resolve(explicit !== null ? explicit : (process.env.CLAUDE_PROJECT_DIR || process.cwd()));
    if (fs.statSync(candidate).isDirectory()) projectDir = candidate;
  } catch {
    // stays null: reported as a usage error below
  }
  if (argv[0] !== 'close') {
    runCommand(argv, projectDir); // every other command (plan T5): its own output and exit code
  } else if (!isSlug(slug) || projectDir === null) {
    process.stderr.write(CLI_USAGE);
    process.exitCode = 2;
  } else {
    const result = closeRun({ projectDir, slug });
    const line = `metrics: ${result.code} ${slug}\n`;
    if (!result.ok) process.stderr.write(line);
    else if (!argv.includes('--quiet')) process.stdout.write(line);
  }
}
