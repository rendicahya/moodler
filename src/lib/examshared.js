// What the teacher's side and the students' exam page share: a seeded random order, so each student gets their own
// order of questions and answers, and the same one again when the page is reloaded. Also the violation limit.

/** Only accounts on this domain may take exams (firestore.rules says the same). Aegis gets it in the QR code ("d"). */
export const STUDENT_DOMAIN = 'student.ub.ac.id';
export const isStudentEmail = (email) => String(email ?? '').toLowerCase().endsWith(`@${STUDENT_DOMAIN}`);

/** Aegis stops the exam at this many violations when the QR code doesn't say; 0 means no limit. */
export const DEFAULT_MAX_VIOLATIONS = 3;
/** The largest limit Aegis accepts in the QR code. */
export const MAX_VIOLATIONS_LIMIT = 99;

/** The entry Aegis left in an attempt's violations when it stopped the exam at the limit, if it did. */
export const stopEntry = (attempt) => (attempt?.violations ?? []).find((v) => v?.stop) ?? null;

export function hashString(s) {
  let h = 0x811c9dc5;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 0x01000193);
  return h >>> 0;
}

export function random(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function shuffle(arr, rand) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

/**
 * One student's order of an exam's items (see examsession.js, buildExam). Questions move only between descriptions,
 * so a description stays in front of the questions it introduces. Choices marked `pin` ("All of the above") keep
 * their place, and a question marked `fixed` keeps its choices as they are.
 */
export function studentOrder(items, seed, { shuffleQuestions = true, shuffleAnswers = true } = {}) {
  const rand = random(hashString(seed));
  const out = [];
  let section = [];
  const flush = () => {
    out.push(...(shuffleQuestions ? shuffle(section, rand) : section));
    section = [];
  };
  for (const item of items) {
    if (item.kind === 'desc') {
      flush();
      out.push(item);
    } else section.push(item);
  }
  flush();
  if (!shuffleAnswers) return out;
  return out.map((item) => {
    if (item.kind !== 'mc' || item.fixed) return item;
    const free = item.choices.filter((c) => !c.pin);
    const moved = shuffle(free, rand);
    let n = 0;
    return { ...item, choices: item.choices.map((c) => (c.pin ? c : moved[n++])) };
  });
}
