// Blackboard 7.1–9.0 question pool export: a ZIP package (imsmanifest.xml and res00001.dat, Blackboard's own QTI),
// for Course Tools → Pool Manager → Import in Blackboard Learn. ANGEL 7.4 imports this package too.

import { zipSync, strToU8 } from 'fflate';
import { escapeHtml, questionTitle, stripHtml, scramble } from '../model.js';
import { substitute, itemValues, tryEvaluate, formatAnswer } from '../calc.js';

const esc = (s) =>
  String(s ?? '')
    .replace(/[^\t\n\r -퟿-�\u{10000}-\u{10ffff}]/gu, '')
    .replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]);

const isFilled = (text) => stripHtml(text) !== '' || /<img/i.test(text || '');

const html = (s) => `<material><mat_extension><mat_formattedtext type="HTML">${esc(s)}</mat_formattedtext></mat_extension></material>`;
const block = (s) => `<flow class="FORMATTED_TEXT_BLOCK">${html(s)}</flow>`;
const label = (id, s) => `<response_label ident="${id}" shuffle="Yes" rarea="Ellipse" rrange="Exact"><flow_mat class="FORMATTED_TEXT_BLOCK">${html(s)}</flow_mat></response_label>`;
const feedback = (id, s) => `<itemfeedback ident="${id}" view="All"><flow_mat class="Block"><flow_mat class="FORMATTED_TEXT_BLOCK">${html(s)}</flow_mat></flow_mat></itemfeedback>`;
const solution = (s) =>
  `<itemfeedback ident="solution" view="All"><solution view="All" feedbackstyle="Complete"><solutionmaterial><flow_mat class="Block">${html(s)}</flow_mat></solutionmaterial></solution></itemfeedback>`;
const score = (max) => `<outcomes><decvar varname="SCORE" vartype="Decimal" defaultval="0" minvalue="0" maxvalue="${max}"/></outcomes>`;
const condition = (title, cond, set, fb = title) =>
  `<respcondition title="${title}"><conditionvar>${cond}</conditionvar><setvar variablename="SCORE" action="Set">${set}</setvar><displayfeedback linkrefid="${fb}" feedbacktype="Response"/></respcondition>`;
const other = '<other/>';
const eq = (v, ident = 'response') => `<varequal respident="${ident}" case="No">${esc(v)}</varequal>`;

function metadata(type, points, extra = '') {
  return [
    '<itemmetadata>',
    `<bbmd_asi_object_id>_${Math.random().toString(36).slice(2, 10)}_1</bbmd_asi_object_id>`,
    '<bbmd_asitype>Item</bbmd_asitype><bbmd_assessmenttype>Pool</bbmd_assessmenttype><bbmd_sectiontype>Subsection</bbmd_sectiontype>',
    `<bbmd_questiontype>${type}</bbmd_questiontype>`,
    '<bbmd_is_from_cartridge>false</bbmd_is_from_cartridge><bbmd_is_disabled>false</bbmd_is_disabled>',
    '<bbmd_negative_points_ind>N</bbmd_negative_points_ind><bbmd_canvas_fullcrdt_ind>false</bbmd_canvas_fullcrdt_ind>',
    '<bbmd_all_fullcredit_ind>false</bbmd_all_fullcredit_ind><bbmd_numbertype>letter_lower</bbmd_numbertype>',
    `<bbmd_partialcredit>${extra.includes('partial') ? 'true' : 'false'}</bbmd_partialcredit>`,
    '<bbmd_orientationtype>vertical</bbmd_orientationtype><bbmd_is_extracredit>false</bbmd_is_extracredit>',
    `<qmd_absolutescore_max>${points}</qmd_absolutescore_max><qmd_weighting>0</qmd_weighting><qmd_instructornotes></qmd_instructornotes>`,
    '</itemmetadata>',
  ].join('');
}

const fib = (fibtype, rows = 0, columns = 0) =>
  `<render_fib charset="us-ascii" encoding="UTF_8" rows="${rows}" columns="${columns}" maxchars="0" prompt="Box" fibtype="${fibtype}" minnumber="0" maxnumber="0"/>`;

export function exportBlackboard(quiz, questions = quiz.questions) {
  const warnings = [];
  const items = [];
  let n = 0;
  const id = () => `a${(++n).toString(36)}`;

  for (const q of questions) {
    const title = questionTitle(q);
    const skip = (why) => warnings.push(`"${title}" was skipped: ${why}`);
    const lost = new Set();
    const points = Math.max(0, Number(q.defaultgrade) || 0);
    const text = q.questiontextformat && q.questiontextformat !== 'html' ? escapeHtml(q.questiontext ?? '').replace(/\n/g, '<br>') : q.questiontext ?? '';
    let stem = text;
    const general =(isFilled(q.correctfeedback) ? q.correctfeedback : '') || (isFilled(q.generalfeedback) ? q.generalfeedback : '');
    const wrong = (isFilled(q.incorrectfeedback) ? q.incorrectfeedback : '') || (isFilled(q.generalfeedback) ? q.generalfeedback : '');
    const fbs = [feedback('correct', general), feedback('incorrect', wrong)];
    const item = (type, response, processing, extra = [], meta = '') =>
      items.push(
        `<item title="${esc(title)}" maxattempts="0">${metadata(type, points, meta)}<presentation><flow class="Block"><flow class="QUESTION_BLOCK">${block(stem)}</flow><flow class="RESPONSE_BLOCK">${response}</flow></flow></presentation><resprocessing scoremodel="SumOfScores">${score(points)}${processing}</resprocessing>${[...fbs, ...extra].join('')}</item>`
      );

    switch (q.type) {
      case 'multichoice': {
        const rows = q.answers.filter((a) => isFilled(a.text)).map((a) => ({ ...a, ident: id() }));
        const right = rows.filter((a) => Number(a.fraction) > 0);
        if (rows.length < 2 || !right.length) {
          skip('it needs at least two answers, one of them correct.');
          continue;
        }
        const choices = `<render_choice shuffle="${q.shuffleanswers === false ? 'No' : 'Yes'}" minnumber="0" maxnumber="0">${rows.map((a) => `<flow_label class="Block">${label(a.ident, a.text)}</flow_label>`).join('')}</render_choice>`;
        const answerFb = rows.filter((a) => isFilled(a.feedback)).map((a) => feedback(a.ident, a.feedback));
        if (q.single !== false) {
          const best = [...right].sort((a, b) => b.fraction - a.fraction)[0];
          if (rows.some((a) => a !== best && Number(a.fraction) > 0)) lost.add('partial credit');
          const own = rows.filter((a) => a !== best && isFilled(a.feedback)).map((a) => condition(a.ident, eq(a.ident), '0'));
          item(
            'Multiple Choice',
            `<response_lid ident="response" rcardinality="Single" rtiming="No">${choices}</response_lid>`,
            condition('correct', eq(best.ident), 'SCORE.max') + own.join('') + condition('incorrect', other, '0'),
            answerFb
          );
        } else {
          if (rows.some((a) => Number(a.fraction) < 0) || right.length > 1) lost.add('the exact grade of each answer (Blackboard gives the marks for all correct answers ticked)');
          const all = `<and>${rows.map((a) => (Number(a.fraction) > 0 ? eq(a.ident) : `<not>${eq(a.ident)}</not>`)).join('')}</and>`;
          if (answerFb.length) lost.add('feedback of the answers');
          item('Multiple Answer', `<response_lid ident="response" rcardinality="Multiple" rtiming="No">${choices}</response_lid>`, condition('correct', all, 'SCORE.max') + condition('incorrect', other, '0'), [], 'partial');
        }
        break;
      }
      case 'truefalse': {
        const tf = (v) => `<flow_label class="Block"><response_label ident="${v}" shuffle="Yes" rarea="Ellipse" rrange="Exact"><flow_mat class="Block"><material><mattext charset="us-ascii" texttype="text/plain" xml:space="default">${v}</mattext></material></flow_mat></response_label></flow_label>`;
        const right = q.correct ? 'true' : 'false';
        const fbRight = q.correct ? q.feedbacktrue : q.feedbackfalse;
        const fbWrong = q.correct ? q.feedbackfalse : q.feedbacktrue;
        fbs[0] = feedback('correct', isFilled(fbRight) ? fbRight : general);
        fbs[1] = feedback('incorrect', isFilled(fbWrong) ? fbWrong : wrong);
        item(
          'True/False',
          `<response_lid ident="response" rcardinality="Single" rtiming="No"><render_choice shuffle="No" minnumber="0" maxnumber="0">${tf('true')}${tf('false')}</render_choice></response_lid>`,
          condition('correct', eq(right), 'SCORE.max') + condition('incorrect', other, '0')
        );
        break;
      }
      case 'shortanswer': {
        const rows = q.answers.filter((a) => Number(a.fraction) > 0 && a.text.trim() && a.text.trim() !== '*');
        if (!rows.length) {
          skip('it has no correct answer.');
          continue;
        }
        if (rows.some((a) => Number(a.fraction) < 100)) lost.add('partial credit');
        if (rows.some((a) => /(^|[^\\])\*/.test(a.text))) lost.add('the meaning of * in answers');
        if (q.usecase) lost.add('case-sensitive matching');
        item(
          'Fill in the Blank',
          `<response_str ident="response" rcardinality="Single" rtiming="No">${fib('String')}</response_str>`,
          rows.map((a) => condition('correct', eq(a.text.trim().replace(/\\\*/g, '*')), 'SCORE.max')).join('') + condition('incorrect', other, '0')
        );
        break;
      }
      case 'numerical':
      case 'calculated': {
        let rows = q.answers.filter((a) => Number(a.fraction) > 0 && String(a.text).trim() && a.text !== '*');
        let body = text;
        if (q.type === 'calculated') {
          warnings.push(`"${title}" has random values; only the first set was written.`);
          const values = itemValues(q, 0);
          body = substitute(text, q, 0);
          rows = rows.flatMap((a) => {
            const r = tryEvaluate(a.text, values);
            if (r.error) return [];
            const tol = Number(a.tolerance) || 0;
            // Moodle's nominal tolerance (2) is in units of the answer; relative (1) and geometric (3) are a fraction of it.
            const abs = Number(a.tolerancetype) === 2 ? tol : Math.abs(r.value * tol);
            return [{ ...a, text: formatAnswer(r.value, a.correctanswerformat, a.correctanswerlength), tolerance: abs }];
          });
        }
        const best = rows.sort((a, b) => b.fraction - a.fraction)[0];
        const value = Number(best?.text);
        if (!best || !Number.isFinite(value)) {
          skip('it has no correct number.');
          continue;
        }
        if (rows.length > 1) lost.add('other accepted answers');
        if (q.units?.length) lost.add('units');
        const tol = Math.abs(Number(best.tolerance) || 0);
        const range = `<vargte respident="response">${value - tol}</vargte><varlte respident="response">${value + tol}</varlte>${eq(best.text)}`;
        stem = body;
        item(
          'Numeric',
          `<response_num ident="response" rcardinality="Single" rtiming="No">${fib('Decimal')}</response_num>`,
          condition('correct', range, 'SCORE.max') + condition('incorrect', other, '0')
        );
        break;
      }
      case 'essay':
        item(
          'Essay',
          `<response_str ident="response" rcardinality="Single" rtiming="No">${fib('String', 8, 127)}</response_str>`,
          condition('correct', other, '0'),
          isFilled(q.graderinfo) ? [solution(q.graderinfo)] : []
        );
        break;
      case 'matching': {
        const subs = q.subquestions.filter((s) => isFilled(s.text) && String(s.answer ?? '').trim()).map((s) => ({ ...s, ident: id() }));
        if (!subs.length) {
          skip('it has nothing to match.');
          continue;
        }
        const options = [...new Set(q.subquestions.map((s) => String(s.answer ?? '').trim()).filter(Boolean))].map((t) => ({ text: t, ident: id() }));
        const left = subs
          .map(
            (s) =>
              `<flow class="Block">${block(s.text)}<response_lid ident="${s.ident}" rcardinality="Single" rtiming="No"><render_choice shuffle="Yes" minnumber="0" maxnumber="0"><flow_label class="Block">${options.map((o) => `<response_label ident="${o.ident}" shuffle="Yes" rarea="Ellipse" rrange="Exact"/>`).join('')}</flow_label></render_choice></response_lid></flow>`
          )
          .join('');
        const right = `<flow class="RIGHT_MATCH_BLOCK">${options.map((o) => `<flow class="Block">${block(escapeHtml(o.text))}</flow>`).join('')}</flow>`;
        const share = +(100 / subs.length).toFixed(4);
        const conds = subs
          .map(
            (s) =>
              `<respcondition><conditionvar>${eq(options.find((o) => o.text === s.answer.trim()).ident, s.ident)}</conditionvar><setvar variablename="SCORE" action="Add">${+((points * share) / 100).toFixed(4)}</setvar><displayfeedback linkrefid="correct" feedbacktype="Response"/></respcondition>`
          )
          .join('');
        item('Matching', `<flow class="Block">${left}</flow>${right}`, conds + condition('incorrect', other, '0'), [], 'partial');
        break;
      }
      case 'ordering': {
        const list = q.items.filter((it) => isFilled(it.text)).map((it) => ({ ...it, ident: id() }));
        if (list.length < 2) {
          skip('it needs at least two items to put in order.');
          continue;
        }
        const mixed = scramble(list);
        item(
          'Ordering',
          `<response_lid ident="response" rcardinality="Ordered" rtiming="No"><render_choice shuffle="Yes" minnumber="0" maxnumber="0">${mixed.map((it) => `<flow_label class="Block">${label(it.ident, it.text)}</flow_label>`).join('')}</render_choice></response_lid>`,
          condition('correct', list.map((it) => eq(it.ident)).join(''), 'SCORE.max') + condition('incorrect', other, '0')
        );
        break;
      }
      case 'description':
        skip('Blackboard pools have no text without a question.');
        continue;
      default:
        skip('Blackboard has no question type like it.');
        continue;
    }
    if (lost.size) warnings.push(`"${title}": left out ${[...lost].join(', ')}.`);
  }

  if (questions.some((q) => /<img[^>]+src\s*=\s*["']?data:/i.test(JSON.stringify(q)))) warnings.push('Pictures are written inside the text, which Blackboard 9 shows; older versions may leave them out.');
  if (!items.length) return { text: '', warnings };

  const name = esc(quiz.name || 'Pool');
  const pool = [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<questestinterop>',
    `<assessment title="${name}">`,
    '<assessmentmetadata><bbmd_asi_object_id>_1_1</bbmd_asi_object_id><bbmd_asitype>Assessment</bbmd_asitype><bbmd_assessmenttype>Pool</bbmd_assessmenttype><bbmd_sectiontype>Subsection</bbmd_sectiontype><bbmd_questiontype>Multiple Choice</bbmd_questiontype><bbmd_is_from_cartridge>false</bbmd_is_from_cartridge><bbmd_is_disabled>false</bbmd_is_disabled><bbmd_negative_points_ind>N</bbmd_negative_points_ind><bbmd_canvas_fullcrdt_ind>false</bbmd_canvas_fullcrdt_ind><bbmd_all_fullcredit_ind>false</bbmd_all_fullcredit_ind><bbmd_numbertype>none</bbmd_numbertype><bbmd_partialcredit></bbmd_partialcredit><bbmd_orientationtype>vertical</bbmd_orientationtype><bbmd_is_extracredit>false</bbmd_is_extracredit><qmd_absolutescore_max>0</qmd_absolutescore_max><qmd_weighting>0</qmd_weighting><qmd_instructornotes></qmd_instructornotes></assessmentmetadata>',
    `<rubric view="All"><flow_mat class="Block">${html('')}</flow_mat></rubric>`,
    `<presentation_material><flow_mat class="Block">${html(quiz.info || '')}</flow_mat></presentation_material>`,
    '<section><sectionmetadata><bbmd_asi_object_id>_2_1</bbmd_asi_object_id><bbmd_asitype>Section</bbmd_asitype><bbmd_assessmenttype>Pool</bbmd_assessmenttype><bbmd_sectiontype>Subsection</bbmd_sectiontype><bbmd_questiontype>Multiple Choice</bbmd_questiontype><bbmd_is_from_cartridge>false</bbmd_is_from_cartridge><bbmd_is_disabled>false</bbmd_is_disabled><bbmd_negative_points_ind>N</bbmd_negative_points_ind><bbmd_canvas_fullcrdt_ind>false</bbmd_canvas_fullcrdt_ind><bbmd_all_fullcredit_ind>false</bbmd_all_fullcredit_ind><bbmd_numbertype>none</bbmd_numbertype><bbmd_partialcredit></bbmd_partialcredit><bbmd_orientationtype>vertical</bbmd_orientationtype><bbmd_is_extracredit>false</bbmd_is_extracredit><qmd_absolutescore_max>0</qmd_absolutescore_max><qmd_weighting>0</qmd_weighting><qmd_instructornotes></qmd_instructornotes></sectionmetadata>',
    ...items,
    '</section>',
    '</assessment>',
    '</questestinterop>',
    '',
  ].join('\n');
  return { text: pool, warnings, files: { 'imsmanifest.xml': manifest(name), 'res00001.dat': pool } };
}

function manifest(name) {
  return `<?xml version="1.0" encoding="UTF-8"?>
<manifest identifier="man00001" xmlns:bb="http://www.blackboard.com/content-packaging/">
  <organizations/>
  <resources>
    <resource bb:file="res00001.dat" bb:title="${name}" identifier="res00001" type="assessment/x-bb-qti-pool" xml:base="res00001"/>
  </resources>
</manifest>
`;
}

/** The package as ZIP bytes. */
export function blackboardZip(files) {
  return zipSync(Object.fromEntries(Object.entries(files).map(([k, v]) => [k, strToU8(v)])));
}
