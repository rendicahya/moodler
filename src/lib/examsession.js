// Exam sessions taken in Aegis: what of a quiz goes to the students, the answer key that stays with the teacher,
// marking, class lists, and the results table. Firestore storage is in examcloud.js.
//
// Students get "items" without any answer key:
//   { id, kind: 'desc', text }
//   { id, kind: 'mc', text, multi, fixed, choices: [{ i, text, pin }] }   i: the answer's place in the quiz
//   { id, kind: 'sa', text }
// The key, read only by the teacher, has per question { kind, number, grade, multi, fractions, answers, usecase }.
// A student's answers are { [question id]: [i, ...] } for multiple choice and { [question id]: 'text' } for short answer.

import { escapeHtml, stripHtml, round } from './model.js';
import { isPinned } from './quality.js';
import { shownAnswers, NAMES_LETTERS } from './exam.js';
import { stopEntry } from './examshared.js';

export { stopEntry, DEFAULT_MAX_VIOLATIONS, MAX_VIOLATIONS_LIMIT } from './examshared.js';

/** The question types an exam in Aegis has for now. Descriptions are shown, without a mark. */
export const EXAM_TYPES = ['multichoice', 'shortanswer', 'description'];

/** Minutes after a student's time is up during which answers saved offline can still arrive (see firestore.rules). */
export const GRACE_MINUTES = 10;

const html = (text, format = 'html') => (format === 'html' ? text || '' : escapeHtml(text || '').replace(/\n/g, '<br>'));

/**
 * What of `questions` goes into an exam: { items, key, skipped: [{ q, reason }] }. Hidden questions and types an
 * exam doesn't have yet are skipped.
 */
export function buildExam(questions) {
  const items = [];
  const key = {};
  const skipped = [];
  let number = 0;
  for (const q of questions) {
    if (q.hidden) {
      skipped.push({ q, reason: 'hidden' });
      continue;
    }
    if (!EXAM_TYPES.includes(q.type)) {
      skipped.push({ q, reason: 'type' });
      continue;
    }
    const text = html(q.questiontext, q.questiontextformat);
    if (q.type === 'description') {
      items.push({ id: q.id, kind: 'desc', text });
      continue;
    }
    const grade = Number(q.defaultgrade) || 0;
    number++;
    if (q.type === 'multichoice') {
      const shown = shownAnswers(q);
      const choices = shown.map((a) => ({ i: q.answers.indexOf(a), text: html(a.text, a.format), pin: isPinned(a) }));
      const fixed = q.shuffleanswers === false || shown.some((a) => NAMES_LETTERS.test(stripHtml(a.text)));
      items.push({ id: q.id, kind: 'mc', text, multi: !q.single, fixed, choices });
      key[q.id] = { kind: 'mc', number, grade, multi: !q.single, fractions: q.answers.map((a) => Number(a.fraction) || 0) };
    } else {
      items.push({ id: q.id, kind: 'sa', text });
      key[q.id] = {
        kind: 'sa',
        number,
        grade,
        usecase: !!q.usecase,
        answers: q.answers.filter((a) => stripHtml(a.text).trim()).map((a) => ({ text: stripHtml(a.text).trim(), fraction: Number(a.fraction) || 0 })),
      };
    }
  }
  return { items, key, skipped };
}

/**
 * The exam package other exam software imports: { format: 'aegis-exam', version: 1, exportedAt, title, items, key,
 * skipped }. Questions it would refuse (fewer than 2 choices, no usable id) are left out and counted in `skipped`.
 */
export function examPackage(title, questions, now = new Date()) {
  const built = buildExam(questions);
  const okId = (id) => typeof id === 'string' && id && id.length <= 100 && !id.includes('/') && !/^__.*__$/.test(id);
  const bad = new Set(built.items.filter((i) => !okId(i.id) || (i.kind === 'mc' && i.choices.length < 2)).map((i) => i.id));
  const items = built.items.filter((i) => !bad.has(i.id));
  const key = {};
  let number = 0;
  for (const i of items) {
    if (i.kind === 'desc') continue;
    const { multi, ...k } = built.key[i.id];
    key[i.id] = { ...k, number: ++number, ...(i.kind === 'mc' ? { multi } : {}) };
  }
  return {
    format: 'aegis-exam',
    version: 1,
    exportedAt: now.toISOString(),
    title: String(title ?? '').trim().slice(0, 200),
    items,
    key,
    skipped: built.skipped.length + bad.size,
  };
}

const squash = (s) => String(s ?? '').trim().replace(/\s+/g, ' ');

/** Whether a short answer matches an accepted answer as Moodle compares them: `*` matches anything. */
export function matchesShortAnswer(pattern, response, usecase = false) {
  const parts = squash(pattern).split('*').map((p) => p.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
  return new RegExp(`^${parts.join('.*')}$`, usecase ? 'u' : 'iu').test(squash(response));
}

/** Whether a response counts as answered. */
export const isAnswered = (response) => (Array.isArray(response) ? response.length > 0 : squash(response) !== '');

/** The share of a question's mark a response earns, from 0 to 1. */
export function responseFraction(k, response) {
  if (!isAnswered(response)) return 0;
  let f = 0;
  if (k.kind === 'mc') {
    const picked = Array.isArray(response) ? response : [];
    f = k.multi ? picked.reduce((s, i) => s + (k.fractions[i] ?? 0), 0) : (k.fractions[picked[0]] ?? 0);
  } else {
    f = k.answers.find((a) => matchesShortAnswer(a.text, response, k.usecase))?.fraction ?? 0;
  }
  return Math.min(1, Math.max(0, f / 100));
}

/** Marks a student's answers: { score, max, answered, marks: { [id]: points } }. */
export function markAttempt(key, answers = {}) {
  let score = 0;
  let max = 0;
  let answered = 0;
  const marks = {};
  for (const [id, k] of Object.entries(key)) {
    const response = answers[id];
    if (isAnswered(response)) answered++;
    marks[id] = round(responseFraction(k, response) * k.grade, 2);
    score += marks[id];
    max += k.grade;
  }
  return { score: round(score, 2), max: round(max, 2), answered, marks };
}

/** A response as the teacher reads it: the letters of the chosen answers in the quiz's own order, or the text. */
export function responseText(k, response) {
  if (!isAnswered(response)) return '';
  if (k.kind === 'mc') return [...response].sort((a, b) => a - b).map((i) => String.fromCharCode(65 + i)).join(', ');
  return squash(response);
}

// ---------------------------------------------------------------- class lists

const EMAIL = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * Reads a class list pasted from a spreadsheet or read from a file: rows of cells, or text with a row per line and
 * tabs, commas or semicolons between cells. Each row needs an email address (students sign in with Google); the
 * student number is the cell of digits, and the name the longest other cell.
 * Returns { students: [{ nim, name, email }], skipped } where `skipped` counts rows without an email address.
 */
export function parseRoster(input) {
  const rows = Array.isArray(input)
    ? input
    : String(input)
        .split(/\r?\n/)
        .map((line) => line.split(line.includes('\t') ? '\t' : /[;,]/));
  const students = [];
  const seen = new Set();
  let skipped = 0;
  for (const row of rows) {
    const cells = row.map((c) => String(c ?? '').trim()).filter(Boolean);
    if (!cells.length) continue;
    const email = cells.find((c) => EMAIL.test(c))?.toLowerCase();
    if (!email) {
      // A header row ("No, NIM, Nama, Email") isn't a student without an address.
      if (!cells.some((c) => /^(e-?mail|surel)$/i.test(c))) skipped++;
      continue;
    }
    if (seen.has(email)) continue;
    seen.add(email);
    const rest = cells.filter((c) => c.toLowerCase() !== email);
    const nim = rest.find((c) => /^\d[\d.\-/ ]{3,}$/.test(c) && /\d{4}/.test(c)) ?? '';
    const name = rest.filter((c) => c !== nim && !/^\d{1,3}\.?$/.test(c)).sort((a, b) => b.length - a.length)[0] ?? '';
    students.push({ nim, name, email });
  }
  return { students, skipped };
}

// ---------------------------------------------------------------- results

/**
 * Where a student is: 'not-started', 'working', 'submitted' (pressed Finish), 'stopped' (Aegis stopped the exam
 * at the violation limit) or 'time-up' (time ran out or the teacher ended the exam before they finished).
 */
export function attemptStatus(attempt, exam, now = Date.now()) {
  if (!attempt) return 'not-started';
  if (attempt.submitted) return stopEntry(attempt) ? 'stopped' : 'submitted';
  if (exam.ended || (attempt.startedAt && now > attempt.startedAt + exam.duration * 1000)) return 'time-up';
  return 'working';
}

export const STATUS_TEXT = { 'not-started': 'Not started', working: 'Working', submitted: 'Finished', 'time-up': 'Time up', stopped: 'Stopped' };
/**
 * The results, a row per student: everyone on the class list (in its order), then those who took the exam without
 * being on it. Each row is { nim, name, email, status, attempt, startedAt, submitted, answered, score, max, percent,
 * violations, stopped (the stop entry, see stopEntry), late, marks, responses }.
 */
export function resultRows(exam, key, attempts, roster = [], now = Date.now()) {
  const byEmail = new Map(attempts.map((a) => [String(a.email ?? '').toLowerCase(), a]));
  const listed = new Set(roster.map((s) => s.email));
  const rows = roster.map((s) => ({ ...s, attempt: byEmail.get(s.email) ?? null }));
  const others = attempts.filter((a) => !listed.has(String(a.email ?? '').toLowerCase()));
  others.sort((a, b) => String(a.name).localeCompare(String(b.name)));
  rows.push(...others.map((a) => ({ nim: '', name: a.name || '', email: a.email || '', attempt: a })));
  const total = Object.values(key).reduce((s, k) => s + k.grade, 0);
  return rows.map((row) => {
    const a = row.attempt;
    const status = attemptStatus(a, exam, now);
    const mark = a ? markAttempt(key, a.answers) : { score: 0, max: round(total, 2), answered: 0, marks: {} };
    const responses = {};
    if (a) for (const [id, k] of Object.entries(key)) responses[id] = responseText(k, a.answers?.[id]);
    const due = a?.startedAt ? a.startedAt + exam.duration * 1000 + 60_000 : Infinity;
    return {
      nim: row.nim,
      name: row.name || a?.name || '',
      email: row.email,
      status,
      attempt: a,
      startedAt: a?.startedAt ?? null,
      submitted: a?.submitted ?? null,
      answered: mark.answered,
      score: mark.score,
      max: mark.max,
      percent: mark.max ? round((mark.score / mark.max) * 100, 2) : 0,
      violations: (a?.violations ?? []).filter((v) => !v?.stop),
      stopped: stopEntry(a),
      late: !!a && (a.saved ?? 0) > due,
      marks: mark.marks,
      responses,
    };
  });
}

const time = (ms) => (ms ? new Date(ms) : '');

/** The results as spreadsheet sheets: marks per question, and the answers given. */
export function resultSheets(rows, key) {
  const questions = Object.entries(key).sort((a, b) => a[1].number - b[1].number);
  const head = ['No', 'NIM', 'Name', 'Email', 'Status', 'Started', 'Finished', 'Answered', 'Score', 'Max', 'Score (0-100)', 'Violations', 'Violation details'];
  const scores = [[...head, ...questions.map(([, k]) => `Q${k.number}`)]];
  const answers = [['No', 'NIM', 'Name', 'Email', ...questions.map(([, k]) => `Q${k.number}`)]];
  rows.forEach((r, n) => {
    const details = r.violations.map((v) => `${new Date(v.t).toLocaleTimeString()} ${v.r}`).join('\n');
    const status = STATUS_TEXT[r.status] + (r.status === 'stopped' ? ' (violation limit)' : '') + (r.late ? ' (late)' : '');
    scores.push([n + 1, r.nim, r.name, r.email, status, time(r.startedAt), time(r.submitted), r.answered, r.score, r.max, r.percent, r.violations.length, details, ...questions.map(([id]) => (r.attempt ? r.marks[id] : ''))]);
    answers.push([n + 1, r.nim, r.name, r.email, ...questions.map(([id]) => r.responses[id] ?? '')]);
  });
  const key2 = [['Question', 'Points', 'Correct answer']];
  for (const [, k] of questions) {
    const correct = k.kind === 'mc' ? k.fractions.map((f, i) => (f > 0 ? String.fromCharCode(65 + i) + (f < 100 ? ` (${f}%)` : '') : '')).filter(Boolean).join(', ') : k.answers.filter((a) => a.fraction > 0).map((a) => a.text + (a.fraction < 100 ? ` (${a.fraction}%)` : '')).join(' | ');
    key2.push([`Q${k.number}`, k.grade, correct]);
  }
  return [
    { name: 'Scores', rows: scores, widths: [5, 14, 28, 28, 12, 18, 18, 10, 8, 8, 13, 10, 40] },
    { name: 'Answers', rows: answers, widths: [5, 14, 28, 28] },
    { name: 'Key', rows: key2, widths: [10, 8, 40] },
  ];
}
