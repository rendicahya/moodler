import { importMoodleXml, exportMoodleXml } from './moodlexml.js';
import { importGift, exportGift } from './gift.js';
import { importAiken, exportAiken } from './aiken.js';
import { importClozeText } from './cloze.js';
import { exportExamview } from './examview.js';
import { importRtf } from './rtf.js';
import { importLmsZip } from './lms.js';

export const FORMATS = [
  {
    id: 'xml',
    label: 'Moodle XML',
    ext: 'xml',
    mime: 'application/xml',
    description: 'Full fidelity. Supports every question type, images, hints, tags and categories.',
    import: importMoodleXml,
    export: exportMoodleXml,
  },
  {
    id: 'examview',
    label: 'ExamView XML',
    suffix: '-examview',
    ext: 'xml',
    mime: 'application/xml',
    description: 'For ExamView Test Generator: File → Import → ExamView XML. Keeps the text, answers, general feedback, bold, italic, sub- and superscript, but not pictures.',
    import: null,
    export: exportExamview,
  },
  {
    id: 'gift',
    label: 'GIFT',
    suffix: '-gift',
    ext: 'txt',
    mime: 'text/plain',
    description: 'Text format for multiple choice, true/false, short answer, numerical, matching, essay and description.',
    import: importGift,
    export: exportGift,
  },
  {
    id: 'aiken',
    label: 'Aiken',
    suffix: '-aiken',
    ext: 'txt',
    mime: 'text/plain',
    description: 'Simple text format for single-answer multiple choice questions only.',
    import: importAiken,
    export: exportAiken,
  },
  {
    id: 'cloze',
    label: 'Embedded answers (Cloze)',
    ext: 'txt',
    mime: 'text/plain',
    description: 'Imports the whole text as one Cloze question.',
    import: importClozeText,
    export: null,
  },
  {
    id: 'rtf',
    label: 'ExamView RTF',
    ext: 'rtf',
    mime: 'application/rtf',
    description: 'A test exported from ExamView as Rich Text Format, with numbered questions and "ANS:" lines. Pictures are kept.',
    import: importRtf,
    export: null,
  },
  {
    id: 'lms',
    label: 'Blackboard / ANGEL (ZIP)',
    ext: 'zip',
    binary: true,
    description: 'A question pool or test package exported for Blackboard (6.0–9.x) or ANGEL / WebCT, as a ZIP file. Pictures are kept.',
    import: importLmsZip,
    export: null,
  },
  {
    id: 'json',
    label: 'Project (JSON)',
    ext: 'json',
    mime: 'application/json',
    description: 'This editor’s own format. Saves the whole quiz exactly as it is. Full backups of all quizzes use it too.',
    import: (src) => {
      const data = JSON.parse(src);
      // A full backup holds several quizzes; each is restored as its own quiz.
      if (Array.isArray(data?.quizzes)) {
        const quizzes = data.quizzes.filter((q) => Array.isArray(q?.questions));
        return { quiz: {}, quizzes, questions: quizzes.flatMap((q) => q.questions), warnings: [] };
      }
      if (!data || !Array.isArray(data.questions)) throw new Error('Not a quiz project file.');
      const { questions, ...quiz } = data;
      return { quiz, questions, warnings: [] };
    },
    export: (quiz, questions = quiz.questions) => ({ text: JSON.stringify({ app: 'moodler', version: 1, ...quiz, questions }, null, 2), warnings: [] }),
  },
];

export const FORMAT_MAP = Object.fromEntries(FORMATS.map((f) => [f.id, f]));

/**
 * Decides whether clipboard text is worth offering as an import: it must parse into at least one real question.
 * Any plain text parses as a GIFT description, so descriptions alone don't count.
 */
export function looksLikeQuestions(text) {
  if (!text || !text.trim()) return false;
  try {
    const { questions } = FORMAT_MAP[detectFormat(text)].import(text);
    return questions.some((q) => q.type !== 'description');
  } catch {
    return false;
  }
}

/** Best-effort guess of the format of pasted or uploaded text. */
export function detectFormat(text, filename = '') {
  const t = text.replace(/^﻿/, '').trimStart();
  const ext = filename.split('.').pop().toLowerCase();
  if (ext === 'rtf' || t.startsWith('{\\rtf')) return 'rtf';
  if (ext === 'xml' || t.startsWith('<?xml') || /^<quiz[\s>]/.test(t)) return 'xml';
  // Moodle XML pasted from an AI chat, inside a code block or after a sentence.
  if (/<quiz[\s>][\s\S]*<\/quiz>/.test(t)) return 'xml';
  if (ext === 'json' || t.startsWith('{"') || /^\{\s*"/.test(t)) return 'json';
  if (/^\s*ANSWER\s*:\s*[A-Z]\s*$/im.test(t) && /^\s*[A-Z][.)]\s+/m.test(t)) return 'aiken';
  if (/\{\d*:(SHORTANSWER|SA|MW|NUMERICAL|NM|MULTICHOICE|MC|MULTIRESPONSE|MR)[A-Z_]*:/.test(t) && !/^::/m.test(t)) return 'cloze';
  return 'gift';
}
