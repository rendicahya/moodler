// Import of the ZIP packages for Blackboard (6.0–9.x question pools and tests: imsmanifest.xml with a QTI .dat file)
// and ANGEL / WebCT (imsmanifest.xml with questionDB.xml), as ExamView and the LMSs themselves export them.
// Both are IMS QTI 1.x with their own extensions; pictures are files in the package and become data URIs.

import { unzipSync, strFromU8 } from 'fflate';
import { parseXml, child, childrenNamed } from './xmlparser.js';
import { uid } from '../model.js';

const MIME = { jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', gif: 'image/gif', webp: 'image/webp', svg: 'image/svg+xml', bmp: 'image/bmp' };

/** Every element named `name` under `node`, in document order. `stop` leaves out what is under elements it accepts. */
function findAll(node, name, stop = () => false, out = []) {
  for (const c of node?.children ?? []) {
    if (!c.name) continue;
    if (c.name === name) out.push(c);
    if (!stop(c)) findAll(c, name, stop, out);
  }
  return out;
}
const find = (node, name) => findAll(node, name)[0] ?? null;
const text = (node) => (node ? node.children.map((c) => ('text' in c ? c.text : text(c))).join('') : '');

function decode(bytes) {
  const head = strFromU8(bytes.subarray(0, 200), true);
  const enc = /encoding=["']([\w-]+)/i.exec(head)?.[1] ?? 'utf-8';
  try {
    return new TextDecoder(enc).decode(bytes);
  } catch {
    return strFromU8(bytes);
  }
}

/** Opens a Blackboard or ANGEL / WebCT package. Returns { quiz, questions, warnings, format }. */
export function importLmsZip(bytes) {
  let files;
  try {
    files = unzipSync(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes));
  } catch {
    throw new Error('This is not a ZIP file that Moodler can open.');
  }
  const paths = Object.keys(files);
  const manifestPath = paths.find((p) => /(^|\/)imsmanifest\.xml$/i.test(p));
  if (!manifestPath) throw new Error('This ZIP file has no imsmanifest.xml, so it is not a Blackboard or ANGEL package.');
  const base = manifestPath.replace(/imsmanifest\.xml$/i, '');
  const manifest = parseXml(decode(files[manifestPath]));
  const resources = findAll(manifest, 'resource');

  // Pictures: by their path in the package, or by their name when the path is one the LMS made up.
  const images = new Map();
  const imageFor = (src) => {
    const clean = decodeURIComponent(src.replace(/^.*@X@[^@]*@X@/, '').replace(/[?#].*$/, '')).replace(/^\.?\//, '');
    const path = paths.find((p) => p.endsWith('/' + clean) || p === clean) ?? paths.find((p) => p.split('/').pop() === clean.split('/').pop());
    const ext = path?.split('.').pop().toLowerCase();
    if (!path || !MIME[ext]) return null;
    if (!images.has(path)) {
      let s = '';
      const b = files[path];
      for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode.apply(null, b.subarray(i, i + 0x8000));
      images.set(path, `data:${MIME[ext]};base64,${btoa(s)}`);
    }
    return images.get(path);
  };
  const missing = new Set();
  const html = (s) =>
    tidy(s).replace(/(<img\b[^>]*?\bsrc\s*=\s*)(["'])([^"']*)\2/gi, (m, pre, q, src) => {
      if (/^(data:|https?:)/i.test(src)) return m;
      const data = imageFor(src);
      if (!data) missing.add(src.split('/').pop());
      return data ? `${pre}${q}${data}${q}` : m;
    });

  const bb = resources.filter((r) => /x-bb-qti-(pool|test)|assessment\/x-bb/i.test(r.attrs.type ?? ''));
  let result;
  if (bb.length) {
    result = { format: 'Blackboard', ...readQti(bb.map((r) => parseXml(decode(files[base + (r.attrs['bb:file'] ?? `${r.attrs.identifier}.dat`)] ?? new Uint8Array()))), html, blackboardPoints) };
  } else {
    const db = paths.find((p) => /questionDB\.xml$/i.test(p)) ?? paths.find((p) => p !== manifestPath && /\.xml$/i.test(p) && /<questestinterop/.test(decode(files[p]).slice(0, 2000)));
    if (!db) throw new Error('No questions were found in this package. Moodler opens Blackboard and ANGEL / WebCT question packages.');
    // ANGEL keeps the points in the quiz's properties, by the item's section.
    const scores = new Map();
    for (const p of paths.filter((x) => /properties_.*\.xml$/i.test(x)))
      for (const s of findAll(parseXml(decode(files[p])), 'score')) scores.set(s.attrs.linkrefid?.replace(/_SI$/, ''), Number(text(s)));
    result = { format: 'ANGEL / WebCT', ...readQti([parseXml(decode(files[db]))], html, (item) => scores.get(item.attrs.ident)) };
  }
  const title = text(find(manifest, 'title')).trim() || bb[0]?.attrs['bb:title'];
  if (title && !/^quiz$/i.test(title)) result.quiz.name = title;
  if (missing.size) result.warnings.push(`Some pictures are not in the package and were left out: ${[...missing].slice(0, 8).join(', ')}.`);
  return result;
}

const blackboardPoints = (item) => Number(text(find(child(item, 'itemmetadata'), 'qmd_absolutescore_max'))) || undefined;

/** Leaves out the font sizes and families that LMS editors put on every bit of text. */
function tidy(s) {
  const spans = [];
  let out = String(s ?? '')
    .trim()
    .replace(/<(\/?)span\b([^>]*)>/gi, (m, close, attrs) => {
      if (close) return spans.pop() ? '' : m;
      const style = /\bstyle\s*=\s*"([^"]*)"/i.exec(attrs)?.[1] ?? '';
      const kept = style
        .split(';')
        .filter((d) => d.trim() && !/^\s*font-(size|family)\s*:/i.test(d))
        .join(';');
      const rest = attrs.replace(/\bstyle\s*=\s*"[^"]*"/i, '').trim();
      const drop = !kept && !rest;
      spans.push(drop);
      return drop ? '' : `<span${rest ? ' ' + rest : ''}${kept ? ` style="${kept.trim()}"` : ''}>`;
    });
  out = out
    .replace(/<div\b[^>]*>\s*<\/div>/gi, '')
    .replace(/(<br\s*\/?>\s*)+$/i, '')
    .replace(/\s(align="bottom"|border="0")/gi, '')
    .trim();
  if (!out) return '';
  return /^<(p|div|table|pre|ul|ol|h\d)\b/i.test(out) ? out : `<p>${out}</p>`;
}

/** The HTML of a material, or of all the materials under a node. */
function matHtml(node, stop) {
  return findAll(node, 'material', stop)
    .map((m) => {
      const t = find(m, 'mat_formattedtext') ?? find(m, 'mattext');
      if (!t) return '';
      const raw = text(t);
      return t.attrs.texttype === 'text/plain' || t.attrs.type === 'PLAIN_TEXT' ? raw.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\n/g, '<br>') : raw;
    })
    .filter((s) => s.trim())
    .join('<br>');
}

const isResponse = (n) => /^response_(lid|str|num|xy|grp)$/.test(n.name);

function readQti(docs, html, pointsOf) {
  const warnings = [];
  const questions = [];
  const quiz = {};
  for (const doc of docs) {
    const assessment = find(doc, 'assessment') ?? find(doc, 'section');
    if (assessment?.attrs.title && !quiz.name) quiz.name = assessment.attrs.title;
    for (const item of findAll(doc, 'item')) {
      try {
        const q = readItem(item, html, warnings);
        if (!q) continue;
        const pts = pointsOf(item);
        if (pts > 0) q.defaultgrade = pts;
        questions.push(q);
      } catch (e) {
        warnings.push(`"${item.attrs.title || 'A question'}" could not be read and was skipped: ${e.message}`);
      }
    }
  }
  return { quiz, questions, warnings };
}

function readItem(item, html, warnings) {
  const pres = child(item, 'presentation');
  const proc = child(item, 'resprocessing');
  const bbType = text(find(child(item, 'itemmetadata'), 'bbmd_questiontype')).trim();
  const lids = findAll(pres, 'response_lid');
  const strs = [...findAll(pres, 'response_str'), ...findAll(pres, 'response_num')];
  const matching = lids.length > 1 || /matching/i.test(bbType);
  // The question text: what is not part of an answer (for matching, not the items either).
  const stop = (n) => isResponse(n) || n.attrs?.class === 'RIGHT_MATCH_BLOCK' || (matching && n.name === 'flow' && n.children.some((c) => c.name === 'response_lid'));
  const stem = html(matHtml(pres, stop));
  const conds = findAll(proc, 'respcondition');
  const setOf = (c) => {
    const s = child(c, 'setvar');
    const v = text(s).trim();
    return v === 'SCORE.max' ? Infinity : Number(v) || 0;
  };

  // Feedback: by ident, and which conditions show which.
  const fb = new Map(findAll(item, 'itemfeedback').map((f) => [f.attrs.ident, html(matHtml(f))]));
  const fbOf = (title) => fb.get(title) ?? '';
  const shown = (c) => findAll(c, 'displayfeedback').map((d) => fbOf(d.attrs.linkrefid)).filter(Boolean);
  const otherFb = conds.filter((c) => find(c, 'other')).flatMap(shown);
  let correctFb = fbOf('correct');
  let incorrectFb = fbOf('incorrect') || otherFb.join('');
  if (!correctFb && otherFb.length) correctFb = otherFb.join('');
  const same = !correctFb || !incorrectFb || correctFb === incorrectFb;
  const feedback = same ? { generalfeedback: correctFb || incorrectFb } : { generalfeedback: '', correctfeedback: correctFb, incorrectfeedback: incorrectFb };
  const title = item.attrs.title || stem.replace(/<[^>]+>/g, '').slice(0, 40);
  const base = { id: uid(), name: '', questiontext: stem, questiontextformat: 'html', tags: [] };

  if (matching) {
    const right = findAll(pres, 'flow').find((f) => f.attrs.class === 'RIGHT_MATCH_BLOCK');
    const rightTexts = right ? right.children.filter((c) => c.name).map((f) => html(matHtml(f)).replace(/<[^>]+>/g, '').trim()) : [];
    const flows = findAll(pres, 'flow').filter((f) => f.children.some((c) => c.name === 'response_lid'));
    const subquestions = lids.map((lid) => {
      const labels = findAll(lid, 'response_label');
      const cond = conds.find((c) => findAll(c, 'varequal').some((v) => v.attrs.respident === lid.attrs.ident && setOf(c) !== 0)) ?? conds.find((c) => findAll(c, 'varequal').some((v) => v.attrs.respident === lid.attrs.ident));
      const value = text(findAll(cond, 'varequal').find((v) => v.attrs.respident === lid.attrs.ident)).trim();
      const index = labels.findIndex((l) => l.attrs.ident === value);
      const own = html(matHtml(lid));
      const answer = rightTexts[index] ?? own.replace(/<[^>]+>/g, '').trim();
      const flow = flows.find((f) => f.children.includes(lid));
      return { id: uid(), text: html(matHtml(flow, isResponse)), answer };
    });
    return { ...base, type: 'matching', shuffleanswers: true, subquestions, ...(same ? feedback : { ...feedback }) };
  }

  if (lids.length) {
    const lid = lids[0];
    const labels = findAll(lid, 'response_label').map((l) => ({ ident: l.attrs.ident, html: html(matHtml(l)) }));
    const card = (lid.attrs.rcardinality ?? 'Single').toLowerCase();
    // Each answer's grade: from conditions that test it alone, or the one that gives full marks.
    const score = new Map();
    let max = 0;
    for (const c of conds) {
      if (find(c, 'other')) continue;
      const s = setOf(c);
      const yes = findAll(c, 'varequal', (n) => n.name === 'not').map((v) => text(v).trim() || v.attrs.respident);
      for (const v of yes) score.set(v, Math.max(score.get(v) ?? -Infinity, s));
      if (Number.isFinite(s)) max = Math.max(max, s);
    }
    const fraction = (ident) => {
      const s = score.get(ident);
      if (s === undefined || s <= 0) return s < 0 && max ? Math.max(-100, (s / max) * 100) : 0;
      return s === Infinity || !max ? 100 : (s / max) * 100;
    };
    const answerFb = (ident) => fbOf(ident) || conds.filter((c) => findAll(c, 'varequal').some((v) => (text(v).trim() || v.attrs.respident) === ident)).flatMap(shown).filter((f) => f !== correctFb && f !== incorrectFb).join('');

    if (card === 'ordered' || /ordering/i.test(bbType)) {
      const cond = conds.find((c) => setOf(c) > 0);
      const order = findAll(cond, 'varequal').map((v) => text(v).trim());
      const items = [...labels].sort((a, b) => order.indexOf(a.ident) - order.indexOf(b.ident));
      return { ...base, ...feedback, type: 'ordering', items: items.map((l) => ({ id: uid(), text: l.html })) };
    }
    const isTF = labels.length === 2 && labels.every((l) => /^\s*(true|false|benar|salah)\s*$/i.test(l.html.replace(/<[^>]+>/g, '') || l.ident));
    if (isTF || /true\/false|yes\/no/i.test(bbType)) {
      const right = labels.find((l) => fraction(l.ident) > 0) ?? labels.find((l) => score.has(l.ident));
      const word = ((right?.html.replace(/<[^>]+>/g, '') || right?.ident) ?? '').trim();
      return { ...base, ...{ generalfeedback: feedback.generalfeedback || [correctFb, incorrectFb].filter(Boolean).join('') }, type: 'truefalse', correct: /^(true|benar|yes|ya)$/i.test(word), feedbacktrue: '', feedbackfalse: '' };
    }
    const answers = labels.map((l) => ({ id: uid(), text: l.html.replace(/^<p>([\s\S]*)<\/p>$/, '$1'), fraction: +fraction(l.ident).toFixed(5), feedback: answerFb(l.ident) }));
    const right = answers.filter((a) => a.fraction > 0);
    if (!right.length) warnings.push(`"${title}" has no correct answer marked.`);
    const single = card !== 'multiple' && !/multiple answer/i.test(bbType);
    if (!single) {
      // Several right answers share the marks.
      const sum = right.reduce((s, a) => s + a.fraction, 0);
      if (sum > 100 || right.every((a) => a.fraction === 100)) for (const a of right) a.fraction = +(100 / right.length).toFixed(5);
    }
    return { ...base, ...feedback, type: 'multichoice', single, shuffleanswers: (find(lid, 'render_choice')?.attrs.shuffle ?? 'Yes') !== 'No', answernumbering: 'abc', answers };
  }

  if (strs.length) {
    const solution = findAll(item, 'solution').map((s) => html(matHtml(s))).find(Boolean) ?? '';
    const ranges = conds.filter((c) => find(c, 'vargte') || find(c, 'varlte'));
    if (ranges.length || strs[0].name === 'response_num' || /numeric|calculated/i.test(bbType)) {
      const c = ranges[0] ?? conds.find((x) => setOf(x) > 0);
      const lo = Number(text(find(c, 'vargte')));
      const hi = Number(text(find(c, 'varlte')));
      const exact = Number(text(find(c, 'varequal')));
      const value = Number.isFinite(exact) && text(find(c, 'varequal')).trim() ? exact : (lo + hi) / 2;
      if (/calculated/i.test(bbType)) warnings.push(`"${title}" is a calculated question; only one set of its numbers was kept.`);
      return { ...base, ...feedback, type: 'numerical', answers: [{ id: uid(), text: String(value), fraction: 100, feedback: '', tolerance: Number.isFinite(hi - lo) ? Math.abs(hi - lo) / 2 : 0 }], units: [] };
    }
    const accepted = conds
      .filter((c) => !find(c, 'other') && setOf(c) > 0)
      .flatMap((c) => findAll(c, 'varequal').map((v) => ({ text: text(v).trim(), fraction: setOf(c) })))
      .filter((a) => a.text);
    if (accepted.length && !/essay|short response|file/i.test(bbType)) {
      const max = Math.max(...accepted.map((a) => a.fraction));
      return { ...base, ...feedback, type: 'shortanswer', usecase: accepted.some((a) => /case="yes"/i.test(a.text)), answers: accepted.map((a) => ({ id: uid(), text: a.text, fraction: a.fraction === Infinity || !Number.isFinite(max) ? 100 : Math.round((a.fraction / max) * 100), feedback: '' })) };
    }
    return { ...base, ...feedback, type: 'essay', graderinfo: solution };
  }

  if (!stem) return null;
  return { ...base, ...feedback, type: 'description', defaultgrade: 0 };
}
