import { test } from 'node:test';
import assert from 'node:assert/strict';
import { unzipSync, strFromU8 } from 'fflate';
import { exportBlackboard, blackboardZip } from '../src/lib/formats/blackboard.js';
import { createQuiz, createQuestion } from '../src/lib/model.js';

test('Blackboard pool: types, answers and package', () => {
  const quiz = createQuiz();
  quiz.name = 'Cells & more';
  const mc = createQuestion('multichoice');
  mc.questiontext = '<p>Which <b>one</b>?</p>';
  mc.answers.forEach((a, i) => (a.text = `<p>Option ${i}</p>`));
  const ma = createQuestion('multichoice');
  ma.single = false;
  ma.answers.forEach((a, i) => ((a.text = `M${i}`), (a.fraction = i < 2 ? 50 : 0)));
  const tf = createQuestion('truefalse');
  tf.correct = false;
  const sa = createQuestion('shortanswer');
  sa.answers[0].text = 'mitochondria';
  const num = createQuestion('numerical');
  num.answers[0].text = '42';
  num.answers[0].tolerance = 0.5;
  const mat = createQuestion('matching');
  mat.subquestions.forEach((s, i) => ((s.text = `L${i}`), (s.answer = `R${i}`)));
  const desc = createQuestion('description');
  const { text, warnings, files } = exportBlackboard(quiz, [mc, ma, tf, sa, num, mat, desc, createQuestion('essay')]);

  for (const t of ['Multiple Choice', 'Multiple Answer', 'True/False', 'Fill in the Blank', 'Numeric', 'Matching', 'Essay']) assert.match(text, new RegExp(`<bbmd_questiontype>${t}</bbmd_questiontype>`));
  assert.match(text, /&lt;b&gt;one&lt;\/b&gt;/);
  assert.match(text, /<varequal respident="response" case="No">false<\/varequal>/);
  assert.match(text, /<vargte respident="response">41.5<\/vargte><varlte respident="response">42.5<\/varlte>/);
  assert.match(text, /<not><varequal/);
  assert.equal((text.match(/<item /g) || []).length, 7);
  assert.ok(warnings.some((w) => w.includes('skipped')));

  const zip = unzipSync(blackboardZip(files));
  assert.deepEqual(Object.keys(zip).sort(), ['imsmanifest.xml', 'res00001.dat']);
  assert.match(strFromU8(zip['imsmanifest.xml']), /assessment\/x-bb-qti-pool/);
  assert.match(strFromU8(zip['imsmanifest.xml']), /bb:title="Cells &amp; more"/);
});
