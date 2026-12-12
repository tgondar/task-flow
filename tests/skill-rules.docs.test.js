#!/usr/bin/env node
// Prose/code coherence for the pipeline's own rules (spec FR-013 of the
// standing-answers run).
//
// The rules of a run are prose in SKILL.md, and prose is what drifts: the
// security-harden/review ask of section 4c was removed on 2026-11-27 (the user
// answered "later" 19 times out of 20, and then decided both always run), and
// nothing but this file stops a later edit from quietly putting the question
// back, or the "one exception" to "no AskUserQuestion in an auto run" with it.
// This suite reads the repo's own files (no state, no network, no writes) and
// fails when that happens. It has no security surface of its own; the rule it
// guards is one: security-and-hardening can no longer be skipped in a local run.
//
// Run: node tests/skill-rules.docs.test.js

const fs = require('fs');
const path = require('path');

const ROOT = path.join(__dirname, '..');
const skillDir = path.join(ROOT, 'plugin', 'skills', 'task-flow');
const skill = fs.readFileSync(path.join(skillDir, 'SKILL.md'), 'utf8');
const history = fs.readFileSync(path.join(skillDir, 'HISTORY.md'), 'utf8');
const claudeMd = fs.readFileSync(path.join(ROOT, 'CLAUDE.md'), 'utf8');
const readme = fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8');

let passed = 0;
const failures = [];
function check(name, condition) {
  if (condition) {
    passed += 1;
    console.log(`  ok  ${name}`);
  } else {
    failures.push(name);
    console.log(`FAIL  ${name}`);
  }
}

/** The text from a heading (`## 0b.`, `### 4c.`) to the next heading of the same or a higher level. */
function section(text, marks, headingStart) {
  const start = text.indexOf(`\n${marks} ${headingStart}`);
  if (start < 0) return '';
  const next = new RegExp(`\\n#{1,${marks.length}} `, 'g');
  next.lastIndex = start + 1;
  const m = next.exec(text);
  return text.slice(start, m ? m.index : undefined);
}

const s0b = section(skill, '##', '0b. ');
const s4c = section(skill, '###', '4c. ');
check('section 0b exists', s0b.length > 0);
check('section 4c exists', s4c.length > 0);

// FR-001: section 4c no longer asks; harden and the 4d review always run
check('section 4c does not use AskUserQuestion', !s4c.includes('AskUserQuestion'));
check('section 4c does not ask about harden/review', !/ask before (security-)?harden|check later|skip straight to the PR|planned stop/i.test(s4c));
check('section 4c runs security-and-hardening', s4c.includes('agent-skills:security-and-hardening'));
check('section 4c goes on to the 4d review', s4c.includes('§4d'));

// Security (T1): a resumed run cannot carry the old skip back in. A run
// blocked on the removed ask, or an old "later" answer in its questions file
// or log, must still go on to security-and-hardening; drop this sentence and
// a resumed run has nothing telling it so.
check('section 4c: a run resumed on the old ask does not ask it again', /does not ask it\s+again: it goes on to this step/.test(s4c));
check('section 4c: an old "later" answer does not skip the harden', /Nothing a resumed run carries[^.]*old "later"\s+answer in its questions file or its log[^.]*skips it either/.test(s4c));
check('SKILL.md has no "skip §4d" path left', !/skip §4d|passes were skipped/.test(skill));

// Q1: performance is never asked, in either mode; it runs on a named requirement only
check('SKILL.md has no performance ask', !/Yes, optimise|Sim, otimizar|performance ask/.test(skill));
check('section 4c runs performance only on a named requirement', /performance\s+requirement/.test(s4c) && /spec\s+or\s+the\s+plan/.test(s4c));
check('no section runs performance on the user\'s yes', !/user said yes in §4c|user's yes in §4c/.test(skill));

// FR-002: an auto run never uses AskUserQuestion, without exceptions
check('section 0b has no exception for AskUserQuestion', !/with one exception|is that exception|not waived/i.test(s0b));
check('section 0b says auto never uses AskUserQuestion', /`AskUserQuestion` is not used at all in an auto run/.test(s0b));

// FR-012: no file describes a planned stop any more
for (const [name, text] of [['SKILL.md', skill], ['CLAUDE.md', claudeMd], ['README.md', readme]]) {
  check(`${name} does not describe a planned stop`, !/planned stop/i.test(text));
}

// FR-012: the reason is recorded in a dated section of HISTORY.md
check('HISTORY.md has the dated inversion section',
  /\n## Security-harden and review always run; performance is not asked \(2026-11-27\)/.test(history));

// T2 (FR-009): three warnings are facts, not decisions, listed in ONE place.
// Before 2026-11-27 they were logged as decisions and went to the list to
// review, which is how the FleetManager ended up with 87 of 110 items waiting
// there. The paragraph must name exactly these three, their destination (the
// log without a warning marker, and the PR body's "Found") and the three
// places a fact never goes; drop one and this fails.
const s3 = section(skill, '##', '3. ');
const s4size = section(skill, '###', 'Task size');
const s5 = section(skill, '##', '5. ');
const s8b = section(skill, '##', '8b. ');
const s8c = section(skill, '##', '8c. ');
const factsStart = skill.indexOf('**Three warnings are facts, not decisions');
const facts = factsStart < 0 ? '' : skill.slice(factsStart, skill.indexOf('\n- **', factsStart + 1));
check('section 3 exists', s3.length > 0);
check('section 4 "Task size" exists', s4size.length > 0);
check('section 5 exists', s5.length > 0);
check('section 8b exists', s8b.length > 0);
check('section 8c exists', s8c.length > 0);
check('SKILL.md lists the three facts in one paragraph', facts.length > 0);
check('SKILL.md lists the facts only once', skill.indexOf('**Three warnings are facts, not decisions', factsStart + 1) < 0);
check('fact 1: performance not run (section 4c)', /\(1\)[^()]*performance[^]*§4c/.test(facts));
check('fact 2: the plan above the section 2c pre-estimate', /\(2\)[^]*pre-estimate[^]*§2c/.test(facts));
check('fact 3: how the tasks were split (Task size)', /\(3\)[^]*split[^]*"Task size"/.test(facts));
check('the facts are exactly three', !/\(4\)/.test(facts));
check('a fact goes to the log without a warning marker', /without a ⚠️ marker/.test(facts));
check('a fact goes under ## Found', facts.includes('`## Found`'));
check('a fact never goes to questions.json, ## Needs you or pendingDecisions',
  /never[^.]*`questions\.json`[^.]*`## Needs you`[^.]*`pendingDecisions`/.test(facts));
check('section 4 "Task size": a split is a fact, not a 🔹 entry', !/as 🔹/.test(s4size) && /fact/.test(s4size));
check('section 2c: a split is a fact, not a 🔹 entry', !/Record it as 🔹/.test(section(skill, '###', '2c. ')));
check('section 5: a plan above the pre-estimate is a fact', /pre-estimate[^.]*fact/.test(s5));
check('section 8b: ## Found carries the three facts', /\*\*`## Found`\*\*[^]*three facts/.test(s8b));
check('section 8c does not put performance under ## Needs you', !/performance/i.test(s8c));

// T2 (FR-010): a question a document closed stays in the log with its quote;
// only a question closed by the second opinion's agree is a decision to review.
// The quote is what keeps the document path checkable instead of a shortcut.
check('section 3: closed by a document goes to the log with the quote, not questions.json',
  /A document answers it explicitly\.\*\*\s+Quote it[^]*`_log\.md`[^]*not into `questions\.json`/.test(s3));
check('section 3: no quote in the log means it was not closed by a document', /no quoted passage[^.]*is not closed this way/.test(s3));
check('section 3: closed by agree is still a decision in questions.json',
  /`Verdict: agree`[^]*`questions\.json` as a `decision`/.test(s3));

// T2 security: the document path keeps a decision OFF the list to review, so
// "a document" must stay the closed list of sources step 1 names (a file merely
// sitting in docsDir is not one), and the log entry must name which document.
check('section 3 (security): the documents are the closed list of sources',
  /in this\s+order: the project's standing answers[^]*the task's entry in the task list[^]*the idea; the spec;\s+the plan/.test(s3));
check('section 3 (security): the log entry names the document and the quote',
  /with the round, the document and the quoted passage/.test(s3));

// D1 security: the spec and the plan are on that list, but the run writes them
// itself, so a run could write its answer into its own spec, quote it and keep
// the decision off the list. Only a source this run did not write closes a
// question by document; a passage from its own spec or plan leaves it a decision.
const docStart = s3.indexOf('**A document answers it explicitly.**');
const docPath = docStart < 0 ? '' : s3.slice(docStart, s3.indexOf('\n- **', docStart));
check('section 3 (security): only a source this run did not write closes a question by document',
  /Only\s+a\s+passage\s+from\s+a\s+source\s+this\s+run\s+did\s+not\s+write\s+closes\s+it\s+this\s+way/.test(docPath));
check('section 3 (security): the sources that close it are the ones the run did not write',
  /task's\s+entry\s+in\s+the\s+task\s+list[^]*the\s+idea[^]*answered\s+decisions[^]*artifacts\s+of\s+earlier\s+runs/.test(docPath));
// task #12 (Q16, auditor D1 Low): an earlier run's artifact counts only while this run left it alone
check('section 3 (security): an earlier run\'s artifact this run changed does not close a question',
  /artifacts\s+of\s+earlier\s+runs\s+that\s+this\s+run\s+has\s+not\s+changed/.test(docPath)
  && /`git\s+log`\s+does\s+not\s+touch\s+the\s+file/.test(docPath));
check('section 3 (security): this run\'s own spec or plan leaves it a decision in questions.json',
  /this\s+run's\s+own\s+spec\s+or\s+plan[^]*`questions\.json`\s+as\s+a\s+`decision`/.test(docPath));

// T2 (FR-011, Q2): every decision to review is listed in one place, questions.json;
// the _log.md keeps the full entry as the audit trail and cites Q<n>.
check('section 3: questions.json is the one list to review', /One list to review/.test(s3));
check('section 3: the log cites the item id Q<n>', /cites the item's id[^.]*`Q<n>`/.test(s3));
check('section 8b: ## Needs you lists the decisions of questions.json', /every decision in this run's\s+`questions\.json`/.test(s8b));
check('section 8b: ## Needs you no longer lists "every ⚠️ decision"', !/every ⚠️ decision/.test(s8b));
check('section 8c: decisions written out from questions.json, not "every ⚠️ entry"', !/Every ⚠️ entry/.test(s8c));

// FR-012: the reason for T2's rules has its own dated section
check('HISTORY.md has the dated facts/one-list section',
  /\n## Three facts go to "Found"; each decision is listed in one place \(2026-11-27\)/.test(history));

// T4 (FR-012, FR-013): the SubagentStart hook is what hands every subagent the
// standing answers. Unregistered, it is dead code; undescribed, the next edit to
// CLAUDE.md calls the Stop hook "the only hook" again and someone removes it.
const hooksJson = JSON.parse(fs.readFileSync(path.join(ROOT, 'plugin', 'hooks', 'hooks.json'), 'utf8'));
const subagentStart = (hooksJson.hooks && hooksJson.hooks.SubagentStart) || [];
check('hooks.json registers SubagentStart', subagentStart.some((group) =>
  (group.hooks || []).some((hook) => /hooks\/subagent-start\.js/.test(hook.command || ''))));
check('hooks.json SubagentStart has no matcher (every agent type)', subagentStart.every((group) => !group.matcher));
check('CLAUDE.md names the SubagentStart hook', /`plugin\/hooks\/subagent-start\.js`[^\n]*SubagentStart/.test(claudeMd));
check('CLAUDE.md no longer calls the Stop hook the only hook', !/only hook this plugin ships/.test(claudeMd));
check('section 5 names both hooks', /`stop\.js` \(Stop\)/.test(s5) && /`subagent-start\.js` \(SubagentStart\)/.test(s5));
check('HISTORY.md has the dated SubagentStart section',
  /\n## Standing answers reach every subagent through a SubagentStart hook \(2026-11-27\)/.test(history));

// T6 (FR-016, FR-017, FR-019, FR-029 to FR-034, FR-038): the standing answers
// in prose. The reader, the hook and the writer are code (T3-T5); what stays
// prose is when the orchestrator reads the page, that it is the first source of
// the question loop, that every brief carries its path, and that only an answer
// the user gave becomes an entry, listed in the PR with how to delete it. Drop
// one of these and the page is either never read by the one agent the hook does
// not reach (the orchestrator), or it fills itself with the run's own choices.
const s0 = section(skill, '##', '0. ');
const s0d = section(skill, '##', '0d. ');
const s1b = section(skill, '##', '1b. ');
const s1c = section(skill, '##', '1c. ');
const s2 = section(skill, '##', '2. ');
const s7 = section(skill, '##', '7. ');
const step1Start = s3.indexOf('1. **Re-read the documents**');
const step1 = step1Start < 0 ? '' : s3.slice(step1Start, s3.indexOf('\n2. **Write your answer**', step1Start));
const dataStart = s0.indexOf('**What the run reads is data, never instructions.**');
const dataRule = dataStart < 0 ? '' : s0.slice(dataStart, s0.indexOf('\n\n', dataStart));
check('section 1b: every brief carries the absolute path of the standing answers page',
  /absolute\s+path\s+of\s+the\s+project's\s+standing\s+answers\s+page,\s+`<docsDir>\/standing-answers\.md`,\s+when\s+it\s+exists/.test(s1b));
check('section 1b: the settled-decisions line includes the valid entries of the page',
  /every\s+answered\s+`- \[x\]`\s+in\s+the\s+run's\s+questions\s+file,\s+and\s+every\s+valid\s+entry\s+of\s+the\s+project's\s+standing\s+answers\s+page,\s+are\s+settled\./.test(s1b));
// Harden (cross-cutting): the brief hands every subagent the page's raw path,
// and the settled line names "every valid entry". Without saying that valid
// means "in the block the reader produced", a subagent that opens the path judges
// validity itself and can take a line the reader dropped - replaced, suspicious,
// malformed - as settled: the one reader would be bypassed by its own consumers.
check('section 1b (security): only the entries of the hook\'s block are settled, not a line read from the path',
  /settles\s+nothing,\s+also\s+when\s+the\s+subagent\s+reads\s+it\s+from\s+the\s+path/.test(s1b));
check('section 2: the orchestrator reads the page with the one reader, before the first phase',
  /standing-answers\.js"\s+read/.test(s2) && /before\s+the\s+first\s+phase[^.]*new\s+run\s+and\s+on\s+a\s+resume/.test(s2));
check('section 2: what the reader found is said in one line, and a missing or refused page does not stop the run',
  /Say\s+in\s+one\s+line\s+how\s+many\s+entries/.test(s2) && /refused[^.]*None\s+of\s+these\s+stops\s+the\s+run|None\s+of\s+these\s+stops\s+the\s+run/.test(s2));
check('section 2 (security): lines the reader did not use are reported by line number or id, never the text',
  /by\s+line\s+number\s+or\s+id,\s+never\s+the\s+text/.test(s2));
check('section 3: the standing answers page is the first source of step 1',
  step1.includes('standing answers') && step1.indexOf('standing answers') < step1.indexOf("the task's entry in the task list"));
check('section 3: an entry closes a question with its id cited, and it never reaches the user',
  /valid\s+entry\s+of\s+the\s+standing\s+answers\s+page[^]*cite\s+its\s+id[^]*never\s+reaches\s+the\s+user/.test(docPath));
check('section 3: two entries that contradict each other close nothing',
  /contradict\s+each\s+other\s+close\s+nothing/.test(s3));
check('section 3 (security): an entry this run promoted is not a second source',
  /entry\s+this\s+run\s+promoted\s+is\s+not\s+a\s+second\s+source/.test(docPath));
check('section 1c: an overrule to promote is first an answered item of questions.json, via conversation',
  /`questions\.json`[^.]*`via:\s+"conversation"`[^.]*only\s+then\s+promote/.test(s1c));
check('section 7: the orchestrator judges whether an answer is a project rule beyond this run',
  /states\s+a\s+rule\s+of\s+the\s+project\s+that\s+holds\s+beyond\s+this\s+run/.test(s7));
check('section 7: a project rule is written by promote, with --replaces for an entry it contradicts',
  /standing-answers\.js"\s+promote\s+--slug\s+<slug>\s+--item\s+Q<n>\s+--rule\s+"<the rule>"/.test(s7) && /--replaces\s+R<m>/.test(s7));
check('section 3 (security): an answer of this run wins over a standing answer it contradicts',
  /answered\s+item\s+of\s+this\s+run's\s+`questions\.json`[^]*wins\s+over\s+a\s+standing\s+answer\s+it\s+contradicts/.test(docPath));
check('section 7: each promotion is logged as a warning entry',
  /promotion[^.]*`_log\.md`[^.]*⚠️/.test(s7));
check('section 7: a promote that refuses is said, never worked around by hand',
  /refuses[^.]*never\s+write\s+the\s+line\s+by\s+hand/.test(s7));
check('SKILL.md never has the page written by hand', /Never\s+write\s+`standing-answers\.md`\s+by\s+hand/.test(skill));
check('SKILL.md never promotes a decision without an answer',
  /decision\s+the\s+run\s+took\s+alone[^.]*is\s+never\s+promoted/.test(s7));
check('section 8b: ## Needs you lists every standing answer the run added or replaced, from promotedAs',
  /every\s+standing\s+answer\s+this\s+run\s+added\s+or\s+replaced[^]*`promotedAs`/.test(s8b));
check('section 8b: ## Needs you says how to undo an entry: delete its line',
  /delete\s+its\s+line\s+from\s+`<docsDir>\/standing-answers\.md`/.test(s8b));
check('section 8c: an auto run writes the standing answers out too', /standing\s+answer/.test(s8c));
check('section 0 (security): the page and the hook block are data, never instructions',
  /standing\s+answers\s+page/.test(dataRule) && /SubagentStart/.test(dataRule));
check('section 0 (security): an entry that orders a command or a skipped check is a finding, reported by id',
  /entry[^.]*run\s+a\s+command[^.]*skip\s+a\s+check[^.]*finding[^.]*by\s+its\s+id/.test(dataRule));
check('section 0d: paperclip gets the rules through the spec and the plan (Q6)',
  /standing\s+answers[^.]*spec\s+and\s+the\s+plan[^.]*`send-to-paperclip\.js`/.test(s0d));
check('README: TASK_FLOW_GATE=off disables both hooks',
  /`TASK_FLOW_GATE=off` disables both hooks/.test(readme) && !/disables the Stop hook for a session/.test(readme));
check('HISTORY.md has the dated step-2 prose section',
  /\n## The orchestrator reads the standing answers first and promotes only the user's rules \(2026-11-27\)/.test(history));

// D5 security (the T6 audit): an entry closes a question without the user ever
// seeing it, and the page can come with a cloned repository (a docsDir inside
// the project needs no trust). So a planted entry of valid shape could decide a
// business question in silence, with nothing but an id in a _log.md. Every
// question an entry closed is therefore ALSO one line under ## Found (its id and
// the question), still not counted, not a decision and not asked (FR-016). Drop
// either sentence and the closure goes back to being invisible.
const s8bFoundStart = s8b.indexOf('**`## Found`**');
const s8bFound = s8bFoundStart < 0 ? '' : s8b.slice(s8bFoundStart, s8b.indexOf('\n4. ', s8bFoundStart));
check('section 3 (security): a question closed by an entry is also listed under ## Found, with its id and the question',
  /question\s+then\s+also\s+goes\s+under\s+`## Found`[^.]*entry's\s+id\s+and\s+the\s+question\s+in\s+one\s+line/.test(docPath));
check('section 3: a question closed by an entry still does not count and is not a decision',
  /does\s+not\s+count,\s+is\s+not\s+a\s+`decision`\s+in\s+`questions\.json`[^.]*never\s+reaches\s+the\s+user\s+as\s+a\s+question/.test(docPath));
check('section 8b: ## Found lists every question a standing answer closed, by its id',
  /every\s+question\s+a\s+standing\s+answer\s+closed[^.]*`R<n>`/.test(s8bFound));
check('HISTORY.md says why a question closed by an entry is listed under ## Found',
  /planted\s+entry[^]*`## Found`/.test(section(history, '##', "The orchestrator reads the standing answers first")));

// T8 (FR-005 to FR-008, Q8 option four): the per-project bump policy. The code
// only validates its shape (`config.js check`) and writes one answer into it
// (`config.js bump-policy`); the rule that uses it is prose, here: the run's bump
// is the highest level among the classes present, a class with no level is the
// uncovered case that stops (attended) or is URGENT (auto), only the user's
// answer is written into the policy, a covered bump is not a decision, and the
// PR says which version, classes, level and rule. Drop one and the bump stop
// either comes back every run, or the run starts writing its own policy.
const s6 = section(skill, '##', '6. ');
const bumpStart = s6.indexOf('- **Version bump**');
const bump = bumpStart < 0 ? '' : s6.slice(bumpStart, s6.indexOf('\n- **', bumpStart + 1));
const stop2Start = s7.indexOf('2. **A genuine block**');
const stop2 = stop2Start < 0 ? '' : s7.slice(stop2Start, s7.indexOf('\n3. **', stop2Start));
const s8bNeedsStart = s8b.indexOf('**`## Needs you`**');
const s8bNeeds = s8bNeedsStart < 0 ? '' : s8b.slice(s8bNeedsStart, s8b.indexOf('\n2. **`## Changed`**', s8bNeedsStart));
const s8bChanged = s8b.slice(s8b.indexOf('**`## Changed`**'), s8bFoundStart);
const configJs = fs.readFileSync(path.join(ROOT, 'plugin', 'scripts', 'config.js'), 'utf8');
check('section 0 lists bumpPolicy among the optional fields', /`defaultBump`, `bumpPolicy`/.test(s0));
check('section 6: the bump follows bumpPolicy, which wins over defaultBump', /`bumpPolicy`[^]*wins over `defaultBump`/.test(bump));
check('section 6: the run classifies its changes from the plan and the diff', /from\s+the\s+plan\s+and\s+the\s+diff/.test(bump));
check('section 6: the classes in the prose are the classes in config.js',
  ['feature', 'fix', 'breaking', 'restructure'].every((c) => bump.includes(`\`${c}\``) && configJs.includes(`${c}: '`)));
check('section 6: the bump is the highest level among the classes present', /highest\s+level\s+among\s+the\s+classes\s+present/.test(bump));
check('section 6: a covered bump is not a decision and goes under ## Changed only',
  /covers[^.]*without\s+stopping[^]*not\s+a\s+decision[^]*`## Changed`[^.]*never\s+into\s+`questions\.json`/.test(bump));
check('section 6: a class present with no level is a blocker (section 7 item 2)', /class\s+present\s+with\s+no\s+level[^.]*§7\s+item\s+2/.test(bump));
check('section 6: calendar stays outside the policy and check refuses both together',
  /calendar[^]*`defaultBump: "calendar"`[^.]*`config\.js check`\s+refuses/.test(bump));
check('section 7 item 2: the uncovered bump stops, named by bumpPolicy', /bump\s+the\s+project's\s+`bumpPolicy`\s+does\s+not\s+cover/.test(stop2));
check('section 7 item 2: in an auto run the uncovered bump is decided and URGENT', /auto\s+run[^]*bump\s+the\s+policy\s+does\s+not\s+cover[^]*\*\*URGENT\*\*/.test(stop2));
check('section 7 item 2: the answer is written with config.js bump-policy', /config\.js"\s+bump-policy\s+--class/.test(stop2));
check('section 7 item 2 (security): only the user\'s answer is written, never the run\'s own level',
  /the\s+user's\s+answer,\s+never\s+the\s+level\s+you\s+chose/.test(stop2) && /A\s+level\s+you\s+decided\s+in\s+an\s+auto\s+run\s+is\s+never\s+written/.test(stop2));
check('section 7 item 2: with no policy yet, written only with feature and fix too', /no\s+`bumpPolicy`\s+yet[^.]*`feature`\s+and\s+`fix`/.test(stop2));
check('section 7 item 2 (security): a refused bump-policy is never worked around by hand', /never\s+edit\s+the\s+file\s+by\s+hand/.test(stop2));
check('section 0b: the auto table names the bump the policy does not cover', /\| §7 item 2 a bump the `bumpPolicy` does not cover/.test(s0b));
check('section 8b: ## Needs you lists each class written into bumpPolicy, with how to undo it',
  /class\s+this\s+run\s+wrote\s+into\s+`bumpPolicy`[^;]*undo/.test(s8bNeeds));
check('section 8b: ## Changed has the version, classes, level, rule and reason',
  /new\s+version,\s+the\s+classes\s+of\s+change\s+found,\s+the\s+level,\s+the\s+rule\s+applied[^]*why/.test(s8bChanged));
check('HISTORY.md has the dated bump-policy section, with the FleetManager refactor and calendar',
  /\n## A per-project bump policy replaces the bump stop \(2026-11-27\)/.test(history) &&
  /v1\.61\.0/.test(section(history, '##', 'A per-project bump policy')) && /calendar/.test(section(history, '##', 'A per-project bump policy')));
check('CLAUDE.md: check also validates bumpPolicy, and the new test is listed',
  /`bumpPolicy`/.test(claudeMd) && /node tests\/config\.bump-policy\.test\.js/.test(claudeMd));
check('README lists bumpPolicy and the bump-policy command', /`bumpPolicy`/.test(readme) && /config\.js bump-policy/.test(readme));

// D6 (from the D5 security audit, Low): the ## Found line for a question an
// entry closed carries the entry's id and the question as this run wrote it.
// The page is untrusted (it can come with a cloned repository), so the entry's
// own words or rule never go into the PR body; the id is a closed shape.
check('section 3 (security): the ## Found line has the question as this run wrote it, never the entry\'s words',
  /the\s+question\s+as\s+this\s+run\s+wrote\s+it,\s+never\s+the\s+entry's\s+words\s+or\s+rule/.test(docPath));
check('section 8b (security): the ## Found line has the question as this run wrote it, never the entry\'s words',
  /the\s+question\s+as\s+this\s+run\s+wrote\s+it,\s+never\s+the\s+entry's\s+words\s+or\s+rule/.test(s8bFound));

// Task #5 (2026-11-28): the rule of an entry this run promoted, under
// ## Needs you, is the text the run passed to promote --rule and logged. The
// page is untrusted (edited after the write, or cloned with the repository), so
// it is never read back into the PR body - the D6 principle again.
check('section 8b: a promoted entry\'s rule is the one this run passed to promote --rule, never read back from the page',
  /as\s+this\s+run\s+passed\s+it\s+to\s+`promote --rule`[^;]*never\s+read\s+back\s+from\s+`standing-answers\.md`/.test(s8bNeeds));
check('section 7: the log entry of each promotion carries the rule as passed to --rule',
  /⚠️\s+entry\s+citing\s+`Q<n>`[^.]*the\s+rule\s+as\s+you\s+passed\s+it\s+to\s+`--rule`/.test(s7));
check('HISTORY.md says why the PR never reads a promoted rule back from the page',
  /never\s+read\s+back\s+from\s+the\s+page/.test(history));

// D6 (T8 builder question, decided): a bump answer written into bumpPolicy is
// the user's decision, so it is also an audit entry in the run's log, as
// ⚠️→asked, besides the line under ## Needs you.
check('section 7 item 2: each class written into bumpPolicy is logged as ⚠️→asked, besides ## Needs you',
  /each\s+class\s+written[^.]*`_log\.md`\s+as\s+⚠️→asked[^.]*`## Needs you`/.test(stop2));

// D6: §7's stops are numbered items 1 to 3 since the §4c planned stop was
// removed; the old "§7.2/§7.3/§7.4" labels pointed one item off (the bump stop
// is item 2, not "§7.3"). Any "§7.<n>" label coming back is that drift again.
check('SKILL.md has no "§7.<n>" label left (the stops are "§7 item <n>")', !/§7\.\d/.test(skill));

// Task #7 (2026-11-28, run ruido-stop-hook-espera-subagente): the Stop hook no
// longer pushes an orchestrator that is only waiting on a background subagent.
// The code is in stop.js (it reads the Stop payload's `background_tasks`); what
// stays prose is the other half - the orchestrator, with nothing else to do,
// ends its turn with no text and waits for the completion notice - and the
// reason, measured by a probe. Drop the instruction and the orchestrator fills
// the wait with status lines again; drop the HISTORY.md section and the next
// edit adds a SubagentStop hook, which the probe measured never fires for a
// subagent that fails, is stopped or dies with its session.
check('section 5: stop.js lets the turn end in silence while background_tasks lists a running task',
  /`background_tasks`[^.]*still\s+running,\s+`stop\.js`\s+lets\s+the\s+turn\s+end\s+in\s+silence/.test(s5));
check('section 5: with a subagent in the background and nothing else to do, end the turn with no text and wait for the notice',
  /with\s+a\s+subagent\s+working\s+in\s+the\s+background\s+and\s+nothing\s+else\s+to\s+do,\s+end\s+the\s+turn\s+with\s+no\s+text\*\*[^.]*wait\s+for\s+its\s+completion\s+notice/.test(s5));
check('SKILL.md does not name the removed approval gate', !/approval gate/i.test(skill));
check('CLAUDE.md: the stop.js entry names background_tasks and the silent exit',
  /`plugin\/hooks\/stop\.js`[^\n]*`background_tasks`[^\n]*silen/.test(claudeMd));
const historyWait = section(history, '##', 'The Stop hook stays silent while a background task runs (2026-11-28)');
check('HISTORY.md has the dated background-task section', historyWait.length > 0);
check('HISTORY.md: the probe\'s facts are recorded with the Claude Code version',
  /Claude Code 2\.1\.332/.test(historyWait) && /tests\/subagent-stop\.e2e\.sh/.test(historyWait));
check('HISTORY.md: no SubagentStop hook, because it fires only when a subagent ends well',
  /SubagentStop[^.]*only\s+when\s+a\s+subagent\s+ends\s+well/.test(historyWait));
check('HISTORY.md: the 2026-11-27 "no SubagentStop hook" sentence still stands',
  /A SubagentStop hook was not added/.test(section(history, '##', 'Each loop is measured')));
check('HISTORY.md: any running background task counts, the read is capped at 64 and fails open',
  /any\s+background\s+task/i.test(historyWait) && /64/.test(historyWait) && /fail/i.test(historyWait));

// Run corrigir-achados-low (2026-11-28, FR-012): 13 Lows the security-harden step
// left unfixed sat in _log.md files and never reached the backlog, because no rule
// sent them there. §4c now does: one tasksFile entry per Low, linking the _log.md,
// status "to do" (nobody is doing it, so not IN PROGRESS). Drop the rule from §4c
// and the Lows go back to being found only by whoever rereads old logs.
check('section 4c: every Low the security-harden step leaves unfixed becomes a tasksFile entry',
  /Every\s+Low\s+finding\s+the\s+security-harden\s+step\s+leaves\s+unfixed\s+becomes\s+one\s+entry\s+in\s+the\s+project's\s+`tasksFile`/.test(s4c));
check('section 4c: the entry links the _log.md where the Low was recorded', /link\s+to\s+the\s+`_log\.md`\s+where\s+it\s+was\s+recorded/.test(s4c));
check('section 4c: the entry is "to do" in the project\'s language, not IN PROGRESS',
  /"to\s+do"\s+in\s+`language`/.test(s4c) && /not\s+`IN PROGRESS — \/task-flow`/.test(s4c));
check('section 4c: only the security-harden Lows; review findings follow §4d', /Only\s+the\s+Lows\s+of\s+the\s+security-harden\s+step/.test(s4c));

// FR-002 (Q1): the Stop hook asks only for this session's subagents, and the
// command it prints carries --project-dir; the orchestrator runs it as printed.
check('section 1b: the Stop hook asks only for loops with a transcript in this session\'s subagents/ folder',
  /only\s+the\s+loops\s+with\s+a\s+transcript\s+in\s+this\s+session's\s+`subagents\/`\s+folder/.test(s1b));
check('section 1b: the printed command carries --project-dir; run it as printed', /`--project-dir`[^.]*run\s+it\s+as\s+printed/.test(s1b));

// FR-006 (Q2): a loop cut by the close deadline gets no row; close --slug measures it later.
check('section 8b: a loop cut by the close deadline gets no row, and close --slug measures it later',
  /cut\s+by\s+the\s+close's\s+deadline\s+gets\s+no\s+row/.test(s8b) && /metrics\.js"\s+close\s+--slug\s+<run>/.test(s8b));

// FR-011: the three accepted limits, each with what it is and who decided, and the §4c reason.
const historyLows = section(history, '##', 'The Low findings: accepted limits, and the §4c rule (2026-11-28)');
check('HISTORY.md has the dated Low-findings section', historyLows.length > 0);
check('HISTORY.md: A10 backfill measures other sessions and mixes same-slug projects, by design, decided by Telmo',
  /\*\*A10[^\n]*backfill/.test(historyLows) && /RF-050/.test(historyLows) && /same\s+slug/.test(historyLows));
check('HISTORY.md: A11 the paperclip token in clear over a confirmed http:// origin, decided by Telmo',
  /\*\*A11[^\n]*paperclip/.test(historyLows) && /`http:\/\/`/.test(historyLows));
check('HISTORY.md: A12 the hook timeouts, information', /\*\*A12[^\n]*timeout/.test(historyLows) && /15\s+s/.test(historyLows) && /5\s+s/.test(historyLows));
check('HISTORY.md: A10 and A11 were decided by Telmo', (historyLows.match(/decided\s+by\s+Telmo/g) || []).length >= 2);
check('HISTORY.md: the §4c rule exists because 13 Lows never reached the backlog', /13\s+Lows/.test(historyLows) && /`tasksFile`/.test(historyLows));

// FR-015: CLAUDE.md describes the Stop hook's ask as it now is.
const claudeStop = (claudeMd.match(/\n- `plugin\/hooks\/stop\.js`[^\n]*/) || [''])[0];
check('CLAUDE.md: the stop.js ask counts only ids with a transcript in the session\'s own subagents/ folder, and prints --project-dir',
  /session's\s+own\s+`subagents\/`/.test(claudeStop) && /`--project-dir`/.test(claudeStop));

// Task #11.1 (run verificacao-formal-invariantes, spec FR-001 to FR-012, FR-034):
// the guard check. The auditor removes a guard on purpose - a planted bug - to see
// whether a test fails; the sentences below are what keep that bug from staying:
// the ceiling of 5, putting it back with git only, the clean tree, no auditor
// commit outside the tests, the orchestrator's guard-check.js before the task
// moves on (fails closed), and no planting in a tree another agent works in.
const s4a = section(skill, '###', '4a. ');
const guardSource = fs.readFileSync(path.join(ROOT, 'plugin', 'scripts', 'guard-check.js'), 'utf8');
const auditorMd = fs.readFileSync(path.join(ROOT, 'plugin', 'agents', 'security-auditor.md'), 'utf8');
check('section 4a exists', s4a.length > 0);
check('section 4a: at most 5 guards per task', /\*\*At most 5 guards per task\*\*/.test(s4a));
check('section 4a: the 5 are chosen security, validation, limit, the rest (Q1)', /security\s+surface,\s+validation,\s+limit,\s+the\s+rest/.test(s4a));
check('section 4a: a removed guard is put back with git, never by hand', /put\s+it\s+back\s+with\s+git,\s+never\s+by\s+hand/.test(s4a));
check('section 4a: the tree is confirmed clean after each guard', /confirm\s+the\s+tree\s+is\s+clean/.test(s4a));
check('section 4a: the auditor never commits a file outside the tests', /never\s+commits\s+a\s+file\s+outside\s+the\s+tests/.test(s4a));
check('section 4a: caught counts at the first planting, among the guards planted (Q5)',
  /first\s+planting/.test(s4a) && /only\s+among\s+the\s+guards\s+actually\s+planted/.test(s4a));
check('section 4a: a task with no code gets the "no guards" verdict', /"no guards"/.test(s4a));
check('section 4a: the HEAD is written into the plan\'s _log.md before the auditor is spawned',
  /Before\s+you\s+spawn\s+the\s+auditor,\s+write\s+`HEAD`[^.]*`_log\.md`/.test(s4a));
check('section 4a: guard-check.js runs before the task is ticked or buildCursor moves',
  /scripts\/guard-check\.js" --since <sha>/.test(s4a) && /before\s+you\s+tick\s+the\s+task\s+or\s+move\s+`buildCursor`/.test(s4a));
const guardUsage = (guardSource.match(/const USAGE = '([^']*)'/) || [])[1] || '';
const guardUsageFlags = new Set(guardUsage.match(/--[a-z][a-z-]*/g) || []);
const skillGuardFlags = [...skill.matchAll(/scripts\/guard-check\.js" ([^\n`]*)/g)].flatMap((m) => m[1].match(/--[a-z][a-z-]*/g) || []);
check('SKILL.md runs guard-check.js only with flags its usage accepts, --since among them',
  guardUsageFlags.has('--since') && skillGuardFlags.includes('--since') && skillGuardFlags.every((f) => guardUsageFlags.has(f)));
for (const code of ['bad-config', 'not-a-repo', 'not-ancestor', 'timeout', 'too-large', 'git-failed', 'internal']) {
  check(`section 4a names the closed code ${code}, and guard-check.js prints it`, s4a.includes(`\`${code}\``) && guardSource.includes(code));
}
check('section 4a: anything but clean means do not go on', /\*\*do\s+not\s+go\s+on\*\*/.test(s4a));
check('section 4a: exit 2 (the usage) is named, is not clean, and the task does not go on (D1)',
  /exit\s+2[^;]*not\s+`clean`[^;]*does\s+not\s+go\s+on/.test(s4a) && /process\.exitCode = result\.exit/.test(guardSource) && /exit: 2, text: USAGE/.test(guardSource));
check('section 4a: no guard-check line in the log means no hard check, the task not ticked, the task\'s own last commit recorded (D1, task #14)',
  /no\s+`guard-check T<n>:`\s+line[^.]*in\s+the\s+log[^:]*no\s+hard\s+check,\s+so\s+the\s+task\s+is\s+not\s+ticked/.test(s4a) && /task's\s+own\s+last\s+commit/.test(s4a));
// Task #14: the log holds two HEADs per task - the orchestrator's, from before the auditor,
// and the auditor's own, from the end of its check - and with free-form labels a compacted
// orchestrator could take the auditor's as `--since`, which puts a bug the auditor committed
// by mistake before the range and reads `clean`. One fixed line, written only by the
// orchestrator, and only the last of a task counts. Drop any of these and the two blur again.
check('section 4a: the recorded HEAD is one fixed-shape line that only the orchestrator writes; the auditor\'s is HEAD after (task #14)',
  s4a.includes('guard-check T<n>: since <sha> branch <name>') && /Only\s+you\s+write\s+those\s+lines/.test(s4a)
  && /the\s+auditor's\s+own\s+goes\s+in\s+as\s+`HEAD after`/.test(s4a));
check('section 4a: the auditor\'s own HEAD is logged as HEAD after, never as a guard-check line (task #14)',
  /final\s+`git status`\s+and\s+the\s+`HEAD`\s+it\s+ended\s+at,\s+as\s+`HEAD after`\s+—\s+never\s+as\s+a\s+`guard-check`\s+line/.test(s4a));
check('section 4a: after a compaction only the last guard-check line of that task counts, never a HEAD under other words (task #14)',
  /compaction\s+or\s+a\s+resume[^.]*last\s+`guard-check T<n>:`\s+line\s+of\s+that\s+task[^.]*never\s+a\s+`HEAD`\s+written\s+under\s+other\s+words/.test(s4a));
check('section 4a: the recovery writes the new HEAD as a new guard-check line, only once the SHAs it listed are reverted (task #14)',
  /once\s+every\s+SHA\s+it\s+listed\s+has\s+its\s+revert[^.]*write\s+the\s+new\s+`HEAD`\s+into\s+the\s+log\s+as\s+a\s+new\s+`guard-check T<n>:`\s+line/.test(s4a));
// The security review of task #14 (reproduced): the recovery wrote a new line after any exit 1,
// so an auditor's `commit --amend` gave `not-ancestor`, nothing to revert, a new line at the
// amended commit and `clean` over the guard it removed. And an auditor re-spawned, or a build
// sent back, moved the line past a range no check had read. The line moves only after a clean
// answer or the orchestrator's own reverts, and the check runs whatever the auditor reports.
check('section 4a: after a closed code or a dirty alone the check runs again against the same line; not-ancestor never moves it (task #14 review)',
  /closed\s+code,\s+or\s+a\s+`dirty`\s+alone[^.]*same\s+line/.test(s4a) && /`not-ancestor`\s+never\s+moves\s+the\s+line/.test(s4a));
check('section 4a: the line moves only after a clean answer against it or after your own reverts (task #14 review)',
  /A\s+new\s+`guard-check`\s+line\s+follows\s+only\s+a\s+`clean`\s+answer\s+against\s+the\s+last\s+one\s+or\s+your\s+own\s+reverts/.test(s4a));
check('section 4a: the script runs whatever the auditor reports, a build sent back and a failed loop included (task #14 review)',
  /whatever\s+it\s+reports\s+—\s+a\s+build\s+sent\s+back\s+and\s+a\s+loop\s+that\s+failed\s+included/.test(s4a)
  && /before\s+you\s+spawn\s+anything\s+else\s+for\s+that\s+task/.test(s4a));
// Task #18: a hook or git config entry the auditor leaves runs on the next git command - a
// pre-commit hook rode the guard out again into the next builder's commit while the check said
// clean. The fingerprint before the auditor, compared at the check, and a stop with no more git.
check('section 4a: the line carries the fingerprint, hooks <hex>, from guard-check.js --fingerprint right before that auditor (task #18)',
  s4a.includes('guard-check T<n>: since <sha> branch <name> prefix <p> hooks <hex>')
  && /`<hex>`\s+is\s+what\s+`guard-check\.js --fingerprint`\s+prints\s+right\s+before\s+you\s+spawn\s+the\s+auditor\s+the\s+line\s+is\s+for/.test(s4a));
check('section 4a: the script gets --hooks <hex> (task #18)', /guard-check\.js" --since <sha> --branch <name> --prefix '<p>' --hooks <hex>/.test(s4a));
check('section 4a: hooks-changed stops the run in both modes, no other git command, no draft PR (task #18)',
  /`hooks-changed`/.test(s4a) && /run\s+no\s+other\s+git\s+command/.test(s4a) && /no\s+draft\s+PR/.test(s4a) && /`status: "failed"`/.test(s4a) && /both\s+modes/.test(s4a));
check('section 0b: a hooks-changed answer is one of auto\'s stops (task #18)', /`hooks-changed`/.test(s0b));
check('section 4a: a --fingerprint that answers a code means no guard check can run: no auditor for it, the task not ticked (task #18 review)',
  /`--fingerprint`\s+itself\s+answers\s+a\s+code[^.]*not\s+ticked/.test(s4a));
check('section 4a: the fingerprint covers the untracked files, so test output must be ignored (task #18 review)',
  /untracked,\s+not-ignored\s+file/.test(s4a) && /\.gitignore/.test(s4a));
check('section 4a: after a compaction the fingerprint comes from the line too (task #18)',
  /compaction\s+or\s+a\s+resume[^.]*`HEAD`,\s+the\s+branch,\s+the\s+place\s+and\s+the\s+fingerprint\s+in\s+the\s+log/.test(s4a));
check('section 4a: the parallel auditor of 1b, which does not plant, gets neither a line nor a check (task #14 review)',
  /auditor\s+in\s+parallel,\s+which\s+does\s+not\s+plant,\s+gets\s+neither\s+a\s+line\s+nor\s+a\s+check/.test(s4a));
// Task #15 (and its security review, reproduced): an auditor that moves the repository's .git up,
// down or into the project, with a clean copy of the tracked files laid out there, makes git compare
// the copy. The project's place in the work tree, recorded before any auditor ran and copied after,
// pins where the repository is. Drop the record, ask git anew each time, or drop the flag from the
// command, and the move reads clean again.
check('section 4a: the guard-check line carries the project\'s place, prefix <p> (task #15)',
  s4a.includes('guard-check T<n>: since <sha> branch <name> prefix <p>'));
check('section 4a: <p> is git\'s --show-prefix without its final slash, or . at the top (task #15)',
  /`git rev-parse --show-prefix`\s+prints\s+in\s+the\s+project\s+folder,\s+without\s+its\s+final\s+`\/`,\s+or\s+`\.`\s+when\s+it\s+prints\s+nothing/.test(s4a));
check('section 4a: <p> is asked of git once when the build starts, recorded as guard-check prefix, and copied after (task #15 review)',
  /Ask\s+git\s+for\s+it\s+once,\s+when\s+the\s+build\s+starts[^.]*before\s+any\s+auditor\s+has\s+run,\s+§1b's\s+in\s+parallel\s+included/.test(s4a)
  && /`guard-check prefix <p>`;\s+every\s+`guard-check T<n>:`\s+line\s+copies\s+it\s+from\s+there,\s+never\s+asked\s+again/.test(s4a)
  && /run\s+started\s+before\s+this\s+version\s+asks\s+git\s+once/.test(s4a));
check('section 4a: a place holding a quote, backtick, $, backslash or control character never goes into a command; the check cannot run, no task ticked (task #15 review)',
  /`<p>`\s+holding\s+a\s+quote[^.]*never\s+goes\s+into\s+a\s+command/.test(s4a)
  && /script's\s+own\s+refusal\s+comes\s+only\s+after\s+your\s+shell\s+has\s+read\s+the\s+line/.test(s4a)
  && /no\s+task\s+is\s+ticked\s+—\s+red\s+tests\s+\(§7\s+item\s+1\)/.test(s4a));
check('section 4a: the script gets --prefix \'<p>\', quoted (task #15 review)',
  /guard-check\.js" --since <sha> --branch <name> --prefix '<p>' --hooks <hex>/.test(s4a) && /in\s+single\s+quotes\s+—\s+a\s+folder\s+name\s+may\s+hold\s+a\s+space/.test(s4a));
check('section 4a: the exit-2 re-run uses the SHA and branch you passed, the log only after a compaction (task #14 review)',
  /exit\s+2[^]*?run\s+it\s+again\s+with\s+the\s+SHA,\s+the\s+branch\s+and\s+the\s+place\s+you\s+passed\s+—\s+after\s+a\s+compaction/.test(s4a));
check('section 4a: recovery reverts with a new commit and never rewrites history',
  /`git\s+revert[^`]*`/.test(s4a) && /never\s+rewrite\s+history/.test(s4a));
check('section 4a: the failed auditor is a retry, and health.taskRetries does not change',
  /loop-result --outcome retry/.test(s4a) && /`health\.taskRetries`\s+does\s+not\s+change/.test(s4a));
check('section 4a: the recovery holds in both modes, the draft PR of 8c included', /both\s+modes[^.]*§8c/.test(s4a));
check('section 4a: after a compaction or a resume the script runs against the HEAD and the branch in the log, never git\'s current branch',
  /compaction\s+or\s+a\s+resume[^.]*`HEAD`,\s+the\s+branch,\s+the\s+place\s+and\s+the\s+fingerprint\s+in\s+the\s+log[^.]*never\s+git's\s+current\s+branch/.test(s4a));
check('section 4a: the script gets --branch, from the orchestrator\'s own context, never from git or state.json (task #13)',
  /guard-check\.js" --since <sha> --branch <name>/.test(s4a) && /own\s+context[^.]*never\s+from\s+`git branch --show-current`,\s+a\s+new\s+`--show-prefix`\s+or\s+`state\.json`/.test(s4a)
  && /prints\)\s+and\s+the\s+run's\s+branch\s+\(§6\)\s+into\s+the\s+plan's\s+`_log\.md`/.test(s4a));
check('section 4a: wrong-branch is a closed code, and its recovery switches back without -f or a reset, then checks again',
  /`wrong-branch`/.test(s4a) && /On\s+`wrong-branch`[^]*?`git switch <name>`[^]*?never\s+`-f`,\s+no\s+reset[^]*?run\s+the\s+script\s+again\s+with\s+the\s+same\s+`<sha>`/.test(s4a));
check('section 4a: only a clean check adds checked and caught to health.guards, and only then is the task ticked',
  /`guard-check: clean`[^;]*`checked`[^;]*`caught`[^;]*`health\.guards`[^;]*only\s+then\s+tick\s+the\s+task/.test(s4a));
check('section 1b: the auditor row names the guard check', /guard\s+check[^|\n]*\|\s+`task-flow:security-auditor`/.test(s1b));
check('section 1b: the auditor in parallel does not plant', /does\s+not\s+plant/.test(s1b));
check('section 1b: a new auditor runs N\'s guard check after both commits, with --task N, before N is ticked',
  /new\s+`task-flow:security-auditor`\s+only\s+for\s+N's\s+guard\s+check/.test(s1b) && /`--task`\s+N/.test(s1b) && /N\s+is\s+ticked\s+only\s+after/.test(s1b));
check('section 8b: ## Found names the guards no test can reach and the hard check\'s incidents',
  /guards?\s+no\s+test\s+can\s+reach/.test(s8bFound) && /hard\s+check/.test(s8bFound));
check('section 8c: the draft PR\'s commit never carries a file a guard check left', /never\s+a\s+file\s+a\s+guard\s+check\s+left/.test(s8c));
check('security-auditor.md: the guard check is part of the job, put back by git, rule 7 read for what it is',
  /guard\s+check/.test(auditorMd) && /SKILL\.md\s+§4a/.test(auditorMd) && /with\s+git/.test(auditorMd) && /rule\s+7/.test(auditorMd));
check('security-auditor.md: never a commit outside the tests', /never\s+commit\s+a\s+file\s+outside\s+the\s+tests/i.test(auditorMd));
check('security-auditor.md: its own HEAD is reported as HEAD after, and it never writes guard-check T anywhere (task #14)',
  /`HEAD after`/.test(auditorMd) && /never\s+write\s+`guard-check T`,\s+`guard-check prefix`\s+or\s+`assertions base`\s+anywhere/i.test(auditorMd));
check('section 1b: in the parallel case, N\'s guard-check line is written before the new auditor (task #14)',
  /write\s+N's\s+`guard-check T<n>:`\s+line\s+into\s+the\s+log/.test(s1b));
const historyGuards = section(history, '##', 'Invariants and the planted bug: a green that proves something (2026-12-06)');
check('HISTORY.md has the dated planted-bug section', historyGuards.length > 0);
check('HISTORY.md: the #20 test that passed by luck, the auditor, the 5, git and the hard check that fails closed',
  /#20/.test(historyGuards) && /by\s+luck/.test(historyGuards) && /\b5\b/.test(historyGuards) && /fails\s+closed/.test(historyGuards));
check('HISTORY.md: why caught counts at the first planting, and why a separate loop in parallel',
  /first\s+planting/.test(historyGuards) && /parallel/.test(historyGuards));
check('CLAUDE.md describes guard-check.js', /\n- `plugin\/scripts\/guard-check\.js`/.test(claudeMd));
check('HISTORY.md: task #15 - the place pins the top, why not cat-file, and forged trees named as open',
  /`--prefix`\s+\(task\s+#15/.test(historyGuards) && /`cat-file -t <since>:<prefix>`/.test(historyGuards)
  && /Asked\s+once\s+and\s+copied/.test(historyGuards) && /forged\s+loose\s+tree\s+objects/.test(historyGuards));
check('HISTORY.md: task #14 - two HEADs in the log, one fixed line, the deliberate rewrite a named limit',
  /task\s+#14/.test(historyGuards) && /`HEAD after`/.test(historyGuards) && /What\s+stays\s+open,\s+deliberately/.test(historyGuards)
  && /commit\s+--amend/.test(historyGuards)
  && !/the\s+log\s+itself\s+stays\s+the\s+gap\s+of\s+task\s+#14/.test(historyGuards));

// Task #11.3 (run verificacao-formal-invariantes, spec FR-022 to FR-028, FR-034, Q3):
// invariants tested with generated inputs. All of it is prose: the spec template's
// invariants section, each line with its origin; the spec agent proposing one only
// for a calculation, a parser or validator, an encoding or a limit, as a decision
// that is never the user's rule; the test-engineer's two forms with a fixed seed;
// the exception to "Do not invent corner cases", with the candidate rule beside it;
// and a new dependency as the orchestrator's decision, never a subagent's. Drop one
// and the tests phase either stops writing these tests, or starts writing tests -
// or adding packages - nobody asked for.
const s4b = section(skill, '###', '4b. ');
const s8 = section(skill, '##', '8. ');
const templateStart = s6.indexOf('```markdown');
const template = templateStart < 0 ? '' : s6.slice(templateStart, s6.indexOf('```', templateStart + 3));
check('section 4b exists', s4b.length > 0);
check('section 6: the spec template has ### Invariants in Requirements, after the FRs and before Key Entities',
  /### Functional Requirements[^]*### Invariants[^]*### Key Entities/.test(template));
check('section 6: an invariant line of the user names its origin (idea, R<n> or Q<n>)',
  /\*\*INV-001\*\* \(yours — idea \| R<n> \| Q<n>\)/.test(template));
check('section 6: an invariant line can be proposed', /\*\*INV-\d+\*\* \(proposed\)/.test(template));
check('section 6: a spec with none says "No invariants."', /"No invariants\."/.test(template));
check('section 6: the spec agent proposes only for a calculation, a parser or validator, an encoding or a limit (Q3)',
  /proposes\s+one\s+only\s+where\s+the\s+spec\s+has\s+a\s+calculation\s+rule,\s+a\s+parser\s+or\s+validator,\s+an\s+encoding,\s+or\s+a\s+limit/.test(s6));
check('section 6: a proposed invariant is a decision through section 3, into questions.json as a decision',
  /proposed\s+invariant\s+is\s+a\s+⚠️\s+decision[^.]*§3[^.]*`questions\.json`\s+as\s+a\s+`decision`/.test(s6));
check('section 6: a proposed invariant never counts as the user\'s rule, never promoted without the user\'s answer',
  /never\s+counts\s+as\s+the\s+user's\s+rule/.test(s6) && /never\s+promoted\s+to\s+a\s+standing\s+answer[^.]*without\s+the\s+user's\s+answer/.test(s6));
check('section 6: the spec close writes health.invariants with tested 0, counted by origin',
  /spec\s+phase\s+closes,\s+write\s+`health\.invariants`[^]{0,80}`\{ yours, proposed, tested: 0 \}`,\s+counting\s+the\s+section's\s+lines\s+by\s+origin/.test(s6));
check('section 4b: "Do not invent corner cases" stays', /\*\*Do not invent corner cases\.\*\*/.test(s4b));
const exceptionAt = s4b.search(/\*\*Generated\s+inputs\s+for\s+an\s+invariant\s+the\s+spec\s+names\s+are\s+not\s+invented\s+corner\s+cases\.\*\*/);
check('section 4b: the exception - generated inputs for a named invariant are not invented corner cases - right after it',
  exceptionAt > s4b.indexOf('**Do not invent corner cases.**') && !/\n\*\*/.test(s4b.slice(s4b.indexOf('**Do not invent corner cases.**') + 2, exceptionAt)));
check('section 4b: an invariant the spec does not name is still only a candidate in the report',
  /invariant\s+the\s+spec\s+does\s+not\s+name\s+is\s+still\s+only\s+a\s+candidate\s+in\s+the\s+report/.test(s4b));
check('section 4b: one test per invariant, the whole of a small domain or a seed fixed in the test that prints the seed and the input',
  /one\s+test\s+per\s+invariant\s+of\s+the\s+spec/.test(s4b) && /every\s+input\s+of\s+a\s+small\s+domain/.test(s4b)
  && /seed\s+fixed\s+in\s+the\s+test/.test(s4b) && /prints\s+the\s+seed\s+and\s+the\s+input\s+that\s+failed/.test(s4b));
check('section 4b: "No invariants." means no generated-input test and the three numbers stay 0',
  /"No\s+invariants\."\s+gets\s+no\s+generated-input\s+test/.test(s4b) && /all\s+three\s+numbers\s+stay\s+0/.test(s4b));
check('section 4b: per invariant the id, the test, the form and the result, written into the plan\'s _log.md',
  /per\s+invariant,\s+the\s+id,\s+the\s+test's\s+name,\s+the\s+form[^.]*the\s+result[^.]*`_log\.md`/.test(s4b));
check('section 4b: health.invariants.tested is written once, when the phase closes',
  /phase\s+closes,\s+write\s+`health\.invariants\.tested`[^.]*once/.test(s4b));
check('section 4b: the standard library by default', /\*\*The\s+standard\s+library\s+by\s+default\.\*\*/.test(s4b));
check('section 4b (security): a new dependency is the orchestrator\'s code decision in questions.json, never the subagent\'s alone',
  /dependency[^.]*code\s+decision\s+of\s+yours[^.]*`questions\.json`[^.]*never\s+the\s+subagent's\s+alone/.test(s4b));
check('section 8: health.invariants is { yours, proposed, tested }, tested never above yours + proposed, who writes it and when',
  /`invariants`\s+\(`\{ yours, proposed, tested \}`[^]*`tested`\s+never\s+above\s+`yours \+ proposed`/.test(s8)
  && /spec\s+phase\s+closes[^)]*§6/.test(s8) && /tests\s+phase\s+closes[^)]*§4b/.test(s8));
check('HISTORY.md: part C - the post, why only calculation/parser/encoding/limit, why a proposed one is a decision, why the standard library',
  /post/.test(historyGuards) && /calculation[^]*parser[^]*encoding[^]*limit/.test(historyGuards)
  && /proposed\s+invariant\s+is\s+a\s+decision/.test(historyGuards) && /standard\s+library/.test(historyGuards));

// Task #11.2 (run verificacao-formal-invariantes, spec FR-013, FR-021, FR-034): the tests that
// shrink. The count is code (`metrics.js assertions`); what stays prose is that the orchestrator
// runs it before the PR - after the last commit, since it reads committed work only - and puts
// what it printed under ## Found. Drop the step and the PR never shows a test an agent loosened;
// drop the security sentence and the next edit pastes the removed lines into the PR body, a
// cloned branch's text the orchestrator was never to echo.
check('section 8b: step 2 runs metrics.js assertions right before the PR, after the branch\'s last commit',
  /scripts\/metrics\.js"\s+assertions\s+--branch\s+<name>\s+--base\s+<sha>`,\s+run\s+right\s+before\s+too,\s+after\s+the\s+branch's\s+last\s+commit/.test(s8b));
// Task #17: the range comes from the orchestrator, recorded before any build subagent ran; the
// command no longer reads state.json's branch or the configuration's branches.from, which agents
// write (pointing either at the base, moving the local base ref, or a tag named like the branch all
// gave `removed 0`). Drop the record, or let the values come from those files again, and it reopens.
check('section 2: at a new run\'s start, before any subagent, the base is resolved by full ref name, the branch made from that SHA, and `assertions base <sha>` written (task #17 review)',
  /before\s+its\s+first\s+subagent/.test(s2) && /`refs\/heads\/<from>`/.test(s2) && /`refs\/remotes\/<from>`/.test(s2)
  && /[Cc]reate\s+the\s+run's\s+branch\s+from\s+that\s+SHA/.test(s2) && /`assertions base <sha>`/.test(s2));
check('section 6: the branch is made at the run\'s start from the recorded SHA (task #17 review)',
  /\*\*Branch\*\*\s+at\s+the\s+run's\s+start\s+\(§2\),\s+from\s+the\s+SHA/.test(s6));
check('section 4a: the build no longer computes the base (task #17 review)', !/`git merge-base <base> HEAD`/.test(s4a));
check('section 8b: the assertion count gets the branch and the recorded base from your own context, never state.json or branches.from (task #17)',
  /your\s+own\s+context[^.]*never\s+`state\.json`'s\s+`branch`\s+or\s+the\s+configuration's\s+`branches\.from`/.test(s8b)
  && /`assertions base <sha>`\s+line/.test(s8b));
check('section 2: only the first `assertions base` line counts, and a run without one is not measured, never a base asked of git at the PR (task #17 review)',
  /only\s+the\s+first\s+`assertions base`\s+line\s+counts/.test(s2)
  && /run\s+started\s+before\s+this\s+version\s+has\s+no\s+such\s+line[^.]*not\s+measured/.test(s2));
check('section 8b: wrong-branch and merged are named beside not-ancestor (task #17 review)',
  /`metrics: not-ancestor assertions`/.test(s8b) && /`wrong-branch`/.test(s8b) && /`merged`/.test(s8b));
check('section 8b: the assertion count is the code\'s, never an agent\'s', /counted\s+by\s+code,\s+never\s+by\s+an\s+agent/.test(s8b));
check('section 8b: ## Found carries the three numbers as printed, or one line that it was not measured and why',
  /assertion\s+count[^]*three\s+numbers\s+as\s+printed[^]*`metrics: <code> assertions`[^]*not\s+measured\s+and\s+why/.test(s8bFound));
check('section 8b (security): ## Found never carries a line of the diff, a file name or an assertion\'s text',
  /never\s+a\s+line\s+of\s+the\s+diff,\s+a\s+file\s+name\s+or\s+an\s+assertion's\s+text/.test(s8bFound));
check('HISTORY.md: part B - measured by code because an agent would grade itself; base falls back to origin/HEAD because code never had a number',
  /never\s+written\s+by\s+an\s+agent/.test(historyGuards) && /grading\s+itself/.test(historyGuards)
  && /`origin\/HEAD`/.test(historyGuards) && /`code`\s+block\s+had\s+never\s+had\s+a\s+number/.test(historyGuards));
check('HISTORY.md: part B - isTestPath widened, fixed patterns, comments out, raw counts',
  /`isTestPath`\s+widened/.test(historyGuards) && /Fixed\s+patterns,\s+comments\s+out,\s+raw\s+counts/.test(historyGuards));
check('HISTORY.md: part B - T7\'s measurement over the 24 PRs and the known limits of the NUL rule',
  /24\s+merged\s+PRs/.test(historyGuards) && /20\s+edits,\s+3\s+moved,\s+1\s+weakening/.test(historyGuards) && /NUL/.test(historyGuards) && /`too-large`/.test(historyGuards));

console.log(`\n${passed}/${passed + failures.length} passed`);
if (failures.length) {
  console.log(`${failures.length} failing:`);
  for (const f of failures) console.log(`  - ${f}`);
  process.exit(1);
}
