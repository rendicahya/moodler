import { test } from 'node:test';
import assert from 'node:assert/strict';
import { zipSync, strToU8 } from 'fflate';
import { importRtf } from '../src/lib/formats/rtf.js';
import { importLmsZip } from '../src/lib/formats/lms.js';
import { detectFormat } from '../src/lib/formats/index.js';

test('ExamView RTF: sections, choice tables, key, explanation, narrative', () => {
  const rtf = String.raw`{\rtf1\ansi{\fonttbl{\f0 Times New Roman;}{\f4 Courier New;}}
\pard{\b Quiz One}\par
\pard{\b MULTIPLE CHOICE}\par
\pard{\tab}{1.}{\tab}{Which is \i right\i0 ?}\par
\pard\intbl{a.}{\cell}{Red}{\cell}{c.}{\cell}{Blue}{\cell}\row
\pard\intbl{b.}{\cell}{Green}{\cell}\row
\pard\par
\pard{ANS:\tab}{B\par}
\pard{Because green.}\par
\pard{PTS:\tab 2\tab TOP:\tab Colours}\par
\pard{Read this first.}\par
\pard{\tab}{2.}{\tab}{Pick two}\par
\pard{a.\tab One}\par
\pard{b.\tab Two}\par
\pard{c.\tab Three}\par
\pard{ANS:\tab A, C\tab PTS:\tab 1}\par
\pard{\b TRUE/FALSE}\par
\pard{\tab}{3.}{\tab}{The sky is blue ${String.fromCharCode(92)}u8594?.}\par
\pard{ANS:\tab T\tab PTS:\tab 1}\par
\pard{\b ESSAY}\par
\pard{\tab}{4.}{\tab}{Explain.}\par
\pard{\f4 int x = 1;}\par
\pard{ANS:\tab}\par
\pard{A good answer.}\par
\pard{PTS:\tab 5}\par
}`;
  assert.equal(detectFormat(rtf, 'x.rtf'), 'rtf');
  const { quiz, questions, warnings } = importRtf(rtf);
  assert.deepEqual(warnings, []);
  assert.equal(quiz.name, 'Quiz One');
  assert.deepEqual(questions.map((q) => q.type), ['multichoice', 'description', 'multichoice', 'truefalse', 'essay']);
  const [mc, desc, multi, tf, essay] = questions;
  assert.deepEqual(mc.answers.map((a) => [a.text, a.fraction]), [['Red', 0], ['Green', 100], ['Blue', 0]]);
  assert.match(mc.questiontext, /<em>right<\/em>/);
  assert.equal(mc.defaultgrade, 2);
  assert.deepEqual(mc.tags, ['Colours']);
  assert.match(mc.generalfeedback, /Because green/);
  assert.match(desc.questiontext, /Read this first/);
  assert.equal(multi.single, false);
  assert.deepEqual(multi.answers.map((a) => a.fraction), [50, 0, 50]);
  assert.equal(tf.correct, true);
  assert.match(tf.questiontext, /blue →\./);
  assert.match(essay.questiontext, /<pre>int x = 1;<\/pre>/);
  assert.match(essay.graderinfo, /A good answer/);
});

const GIF = Uint8Array.from(atob('R0lGODlhAQABAAAAACw='), (c) => c.charCodeAt(0));
const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const mat = (h) => `<material><mat_extension><mat_formattedtext type="SMART_TEXT">${esc(h)}</mat_formattedtext></mat_extension></material>`;

test('Blackboard pool package', () => {
  const label = (id, h) => `<flow_label class="Block"><response_label ident="${id}"><flow_mat class="FORMATTED_TEXT_BLOCK">${mat(h)}</flow_mat></response_label></flow_label>`;
  const item = (type, pts, stem, response, proc, fb = '') =>
    `<item><itemmetadata><bbmd_questiontype>${type}</bbmd_questiontype><qmd_absolutescore_max>${pts}</qmd_absolutescore_max></itemmetadata><presentation><flow class="Block"><flow class="QUESTION_BLOCK"><flow class="FORMATTED_TEXT_BLOCK">${mat(stem)}</flow></flow><flow class="RESPONSE_BLOCK">${response}</flow></flow></presentation><resprocessing>${proc}</resprocessing>${fb}</item>`;
  const cond = (v, s) => `<respcondition><conditionvar><varequal respident="response">${v}</varequal></conditionvar><setvar action="Set" variablename="SCORE">${s}</setvar></respcondition>`;
  const dat = `<?xml version="1.0" encoding="UTF-8"?><questestinterop><assessment title="Pool A"><section>
${item('Multiple Choice', '2.0', '<span style="font-size:12pt"><b>Pick</b> <span style="color:#f00">one</span></span>', `<response_lid ident="response" rcardinality="Single"><render_choice>${label('a1', 'Cat')}${label('a2', '<img src="ppg/x/res/pic.gif" alt="pic.gif">')}</render_choice></response_lid>`, cond('a2', 'SCORE.max') + '<respcondition><conditionvar><other/></conditionvar><setvar>0</setvar></respcondition>', `<itemfeedback ident="correct"><flow_mat>${mat('Nice')}</flow_mat></itemfeedback>`)}
${item('True/False', '1.0', 'Water is wet', `<response_lid ident="response" rcardinality="Single"><render_choice>${label('true', 'True')}${label('false', 'False')}</render_choice></response_lid>`, cond('true', 'SCORE.max'))}
${item('Fill in the Blank', '1.0', 'Capital of France?', '<response_str ident="response"/>', cond('Paris', 'SCORE.max'))}
${item('Numeric', '1.0', '2+2?', '<response_num ident="response"/>', '<respcondition><conditionvar><vargte respident="response">3.5</vargte><varlte respident="response">4.5</varlte><varequal respident="response">4</varequal></conditionvar><setvar>SCORE.max</setvar></respcondition>')}
${item('Essay', '3.0', 'Discuss.', '<response_str ident="response"/>', '', `<itemfeedback ident="solution"><solution><solutionmaterial><flow_mat>${mat('Model answer')}</flow_mat></solutionmaterial></solution></itemfeedback>`)}
</section></assessment></questestinterop>`;
  const manifest = `<manifest xmlns:bb="http://www.blackboard.com/content-packaging/"><resources><resource bb:file="res1.dat" bb:title="Pool A" identifier="res1" type="assessment/x-bb-qti-pool"/></resources></manifest>`;
  const zip = zipSync({ 'imsmanifest.xml': strToU8(manifest), 'res1.dat': strToU8(dat), 'ppg/x/res/pic.gif': GIF });
  const { quiz, questions, warnings, format } = importLmsZip(zip);
  assert.equal(format, 'Blackboard');
  assert.deepEqual(warnings, []);
  assert.equal(quiz.name, 'Pool A');
  assert.deepEqual(questions.map((q) => q.type), ['multichoice', 'truefalse', 'shortanswer', 'numerical', 'essay']);
  const [mc, tf, sa, num, essay] = questions;
  assert.equal(mc.questiontext, '<p><b>Pick</b> <span style="color:#f00">one</span></p>');
  assert.equal(mc.defaultgrade, 2);
  assert.deepEqual(mc.answers.map((a) => a.fraction), [0, 100]);
  assert.match(mc.answers[1].text, /src="data:image\/gif;base64,/);
  assert.match(mc.generalfeedback, /Nice/);
  assert.equal(tf.correct, true);
  assert.equal(sa.answers[0].text, 'Paris');
  assert.equal(num.answers[0].text, '4');
  assert.equal(num.answers[0].tolerance, 0.5);
  assert.match(essay.graderinfo, /Model answer/);
  assert.equal(essay.defaultgrade, 3);
});

test('ANGEL / WebCT package', () => {
  const lbl = (id, t) => `<response_label ident="${id}"><material><mattext texttype="text/html">${esc(t)}</mattext></material></response_label>`;
  const db = `<?xml version="1.0" encoding="ISO-8859-1"?><questestinterop><section ident="S" title="Bank"><item title="Q1" ident="Q1"><presentation><flow><material><mattext texttype="text/html">${esc('Café <img src="org0/images/a.gif">')}</mattext></material><response_lid ident="Q1_RL" rcardinality="Single"><render_choice><flow_label>${lbl('Q1_A0', 'No')}${lbl('Q1_A1', 'Yes')}</flow_label></render_choice></response_lid></flow></presentation><resprocessing><respcondition><conditionvar><varequal respident="Q1_RL">Q1_A0</varequal></conditionvar><setvar action="Add">0</setvar></respcondition><respcondition><conditionvar><varequal respident="Q1_RL">Q1_A1</varequal></conditionvar><setvar action="Add">100</setvar></respcondition><respcondition><conditionvar><other/></conditionvar><displayfeedback linkrefid="Q1_ALL"/></respcondition></resprocessing><itemfeedback ident="Q1_ALL"><material><mattext texttype="text/html">Why</mattext></material></itemfeedback></item></section></questestinterop>`;
  const props = '<scores><score linkrefid="Q1_SI">4</score></scores>';
  const zip = zipSync({
    'imsmanifest.xml': strToU8('<manifest><organizations><organization><item><title>My Quiz</title></item></organization></organizations></manifest>'),
    'Q/data/questionDB.xml': new Uint8Array([...db].map((c) => c.charCodeAt(0))),
    'Q/data/properties_A.xml': strToU8(props),
    'Q/my_files/org0/images/a.gif': GIF,
  });
  const { quiz, questions, format } = importLmsZip(zip);
  assert.equal(format, 'ANGEL / WebCT');
  assert.equal(quiz.name, 'My Quiz');
  const [q] = questions;
  assert.match(q.questiontext, /Café <img src="data:image\/gif/);
  assert.deepEqual(q.answers.map((a) => a.fraction), [0, 100]);
  assert.equal(q.defaultgrade, 4);
  assert.equal(q.generalfeedback, '<p>Why</p>');
});
