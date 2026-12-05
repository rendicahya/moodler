// Exam sessions in Firestore, for the teacher (Moodler) and the students (the exam page that Aegis opens).
//
//   users/{uid}/classes/{classId}        name, students: [{ nim, name, email }], updated
//   exams/{examId}                       owner, title, quiz, className, duration (seconds), count, parts,
//                                        shuffleQuestions, shuffleAnswers, maxViolations (Aegis stops the exam at
//                                        that many; 0 never), restricted, joining, ended, created, opened
//   exams/{examId}/parts/{n}             data: part of the items as JSON (see examsession.js); a document holds 1 MiB
//                                        keyHash (of the exam key, see qrcrypt.js)
//   exams/{examId}/private/key           key (the answer key), quit (the supervisor password), examKey (in the QR
//                                        code; Aegis hands it to the exam page): teacher only
//   exams/{examId}/proofs/{uid}          examKey, as the student's page got it from Aegis: written once, read by nobody
//   exams/{examId}/roster/{email}        nim, name: the class list, when only listed students may join
//   exams/{examId}/devices/{deviceId}    uid: the one student who took the exam on that phone
//   exams/{examId}/attempts/{uid}        email, name, device, platform, startedAt, saved, submitted, answers,
//                                        violations: [{ r: reason, t: time, stop?: true when Aegis stopped the exam }]
//
// firestore.rules keeps the key from the students, lets each student write only their own answers while their time
// lasts, and lets a phone be used by one student per exam. Starting needs the exam key, which only the QR code
// holds, so an exam can't be started outside Aegis. Marks are worked out in the teacher's browser.

import { firebaseApp, EMULATOR } from './firebaseapp.js';
import { newExamKey, examKeyHash } from './qrcrypt.js';

const PART_SIZE = 300_000;
const BATCH_SIZE = 400;

let services = null;

/** Firestore for exams. The students' page keeps a copy on the phone so answers survive a lost connection. */
function load(offline = false) {
  services ??= (async () => {
    const [{ firebase, auth, authSdk }, fs] = await Promise.all([firebaseApp(), import('firebase/firestore')]);
    const db = offline ? fs.initializeFirestore(firebase, { localCache: fs.persistentLocalCache() }) : fs.getFirestore(firebase);
    if (EMULATOR) fs.connectFirestoreEmulator(db, '127.0.0.1', 8080);
    return { auth, authSdk, fs, db };
  })().catch((e) => {
    services = null;
    throw e;
  });
  return services;
}

/** Firestore times as milliseconds. */
const ms = (t) => (t?.toMillis ? t.toMillis() : (t ?? null));

const fromAttempt = (d) => {
  const a = d.data({ serverTimestamps: 'estimate' });
  return { uid: d.id, ...a, startedAt: ms(a.startedAt), saved: ms(a.saved), submitted: ms(a.submitted) };
};

const fromExam = (d) => {
  const e = d.data({ serverTimestamps: 'estimate' });
  return { id: d.id, ...e, created: ms(e.created), opened: ms(e.opened) };
};

function splitParts(text) {
  const parts = [];
  for (let at = 0; at < text.length; ) {
    let end = Math.min(at + PART_SIZE, text.length);
    const unit = text.charCodeAt(end - 1);
    if (end < text.length && unit >= 0xd800 && unit <= 0xdbff) end--;
    parts.push(text.slice(at, end));
    at = end;
  }
  return parts;
}

// ---------------------------------------------------------------- the teacher's side

export async function listClasses(userId) {
  const { db, fs } = await load();
  const snap = await fs.getDocs(fs.collection(db, `users/${userId}/classes`));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() })).sort((a, b) => a.name.localeCompare(b.name, undefined, { numeric: true }));
}

/** Saves a class ({ id?, name, students }); returns its ID. */
export async function saveClass(userId, cls) {
  const { db, fs } = await load();
  const ref = cls.id ? fs.doc(db, `users/${userId}/classes/${cls.id}`) : fs.doc(fs.collection(db, `users/${userId}/classes`));
  await fs.setDoc(ref, { name: cls.name, students: cls.students, updated: Date.now() });
  return ref.id;
}

export async function deleteClass(userId, id) {
  const { db, fs } = await load();
  await fs.deleteDoc(fs.doc(db, `users/${userId}/classes/${id}`));
}

/** The teacher's exams, newest first. */
export async function listExams(userId) {
  const { db, fs } = await load();
  const snap = await fs.getDocs(fs.query(fs.collection(db, 'exams'), fs.where('owner', '==', userId)));
  return snap.docs.map(fromExam).sort((a, b) => b.created - a.created);
}

/**
 * Creates an exam, closed to students until it is opened.
 * @param {object} info { title, quiz, className, duration (seconds), shuffleQuestions, shuffleAnswers, quit }
 * @param {{ items: object[], key: object }} built from buildExam
 * @param {{ nim, name, email }[] | null} roster the students who may join, or null for anyone signed in
 */
export async function createExam(userId, info, built, roster) {
  const { db, fs } = await load();
  const ref = fs.doc(fs.collection(db, 'exams'));
  const parts = splitParts(JSON.stringify({ items: built.items }));
  const count = Object.keys(built.key).length;
  const { quit = null, ...shown } = info;
  const examKey = newExamKey();
  await fs.setDoc(ref, { ...shown, owner: userId, count, parts: parts.length, restricted: !!roster, joining: false, ended: false, created: fs.serverTimestamp(), opened: null, keyHash: await examKeyHash(examKey) });
  try {
    const writes = [
      ...parts.map((data, n) => [`parts/${n}`, { data }]),
      ['private/key', { key: built.key, quit, examKey }],
      ...(roster ?? []).map((s) => [`roster/${s.email}`, { nim: s.nim, name: s.name }]),
    ];
    for (let n = 0; n < writes.length; n += BATCH_SIZE) {
      const batch = fs.writeBatch(db);
      for (const [path, data] of writes.slice(n, n + BATCH_SIZE)) batch.set(fs.doc(db, `exams/${ref.id}/${path}`), data);
      await batch.commit();
    }
  } catch (e) {
    await deleteExam(ref.id).catch(() => {});
    throw e;
  }
  return ref.id;
}

/** Opens or closes joining, or ends the exam: `changes` has `joining` and/or `ended`. */
export async function updateExam(id, changes) {
  const { db, fs } = await load();
  const extra = changes.joining ? { opened: fs.serverTimestamp() } : {};
  await fs.updateDoc(fs.doc(db, `exams/${id}`), { ...changes, ...extra });
}

/** Deletes an exam with everything in it: questions, key, class list and the students' answers. */
export async function deleteExam(id) {
  const { db, fs } = await load();
  const paths = [];
  for (const sub of ['parts', 'private', 'roster', 'devices', 'proofs', 'attempts']) {
    const snap = await fs.getDocs(fs.collection(db, `exams/${id}/${sub}`));
    paths.push(...snap.docs.map((d) => d.ref.path));
  }
  for (let n = 0; n < paths.length; n += BATCH_SIZE) {
    const batch = fs.writeBatch(db);
    for (const path of paths.slice(n, n + BATCH_SIZE)) batch.delete(fs.doc(db, path));
    await batch.commit();
  }
  await fs.deleteDoc(fs.doc(db, `exams/${id}`));
}

/** The exam's answer key, supervisor password (as Aegis checks it) and exam key. */
export async function getExamPrivate(id) {
  const { db, fs } = await load();
  const snap = await fs.getDoc(fs.doc(db, `exams/${id}/private/key`));
  return snap.exists() ? snap.data() : { key: {}, quit: null, examKey: null };
}

/** Gives an exam made before there were exam keys its key; resolves to the key. Its old QR codes stop working. */
export async function addExamKey(id) {
  const { db, fs } = await load();
  const examKey = newExamKey();
  const batch = fs.writeBatch(db);
  batch.set(fs.doc(db, `exams/${id}/private/key`), { examKey }, { merge: true });
  batch.update(fs.doc(db, `exams/${id}`), { keyHash: await examKeyHash(examKey) });
  await batch.commit();
  return examKey;
}

export async function getExamRoster(id) {
  const { db, fs } = await load();
  const snap = await fs.getDocs(fs.collection(db, `exams/${id}/roster`));
  return snap.docs.map((d) => ({ email: d.id, ...d.data() }));
}

/** Calls `callback` with the exam whenever it changes. Resolves to a function that stops it. */
export async function watchExam(id, callback, onError = () => {}) {
  const { db, fs } = await load();
  return fs.onSnapshot(fs.doc(db, `exams/${id}`), (d) => d.exists() && callback(fromExam(d)), onError);
}

/** Calls `callback` with every student's attempt whenever one changes. Resolves to a function that stops it. */
export async function watchAttempts(id, callback, onError = () => {}) {
  const { db, fs } = await load();
  return fs.onSnapshot(fs.collection(db, `exams/${id}/attempts`), (snap) => callback(snap.docs.map(fromAttempt)), onError);
}

/** Lets a student take the exam again from the start, on any phone: their answers are deleted. */
export async function resetAttempt(id, attempt) {
  const { db, fs } = await load();
  const batch = fs.writeBatch(db);
  batch.delete(fs.doc(db, `exams/${id}/attempts/${attempt.uid}`));
  batch.delete(fs.doc(db, `exams/${id}/proofs/${attempt.uid}`));
  if (attempt.device) batch.delete(fs.doc(db, `exams/${id}/devices/${attempt.device}`));
  await batch.commit();
}

// ---------------------------------------------------------------- the students' side

/** Signs in on the exam page with the Google ID token Aegis got. Resolves to the user. */
export async function signInWithGoogleToken(idToken, email) {
  const { auth, authSdk } = await load(true);
  await auth.authStateReady();
  if (auth.currentUser && (!email || auth.currentUser.email?.toLowerCase() === email.toLowerCase())) return auth.currentUser;
  if (auth.currentUser) await authSdk.signOut(auth);
  const result = await authSdk.signInWithCredential(auth, authSdk.GoogleAuthProvider.credential(idToken));
  return result.user;
}

/** Who is signed in on the exam page from before (Aegis reopening an exam after it was closed), or null. */
export async function signedInStudent() {
  const { auth } = await load(true);
  await auth.authStateReady();
  return auth.currentUser;
}

export async function getExam(id) {
  const { db, fs } = await load(true);
  const snap = await fs.getDoc(fs.doc(db, `exams/${id}`));
  return snap.exists() ? fromExam(snap) : null;
}

export async function getMyAttempt(id, userId) {
  const { db, fs } = await load(true);
  const snap = await fs.getDoc(fs.doc(db, `exams/${id}/attempts/${userId}`));
  return snap.exists() ? fromAttempt(snap) : null;
}

/**
 * Starts the exam: claims the phone for this student, shows the exam key from the QR code and creates their
 * attempt, in one write so that none happens without the others. Fails with permission-denied when the phone was
 * used by someone else, joining is closed, the student isn't on the class list, or the key is wrong.
 */
export async function joinExam(id, user, device, platform, examKey) {
  const { db, fs } = await load(true);
  const batch = fs.writeBatch(db);
  batch.set(fs.doc(db, `exams/${id}/devices/${device}`), { uid: user.uid });
  batch.set(fs.doc(db, `exams/${id}/proofs/${user.uid}`), { examKey: String(examKey ?? '') });
  batch.set(fs.doc(db, `exams/${id}/attempts/${user.uid}`), {
    email: user.email,
    name: user.displayName || user.email,
    device,
    platform,
    startedAt: fs.serverTimestamp(),
    saved: fs.serverTimestamp(),
    submitted: null,
    answers: {},
    violations: [],
  });
  await batch.commit();
  const snap = await fs.getDocFromServer(fs.doc(db, `exams/${id}/attempts/${user.uid}`));
  return fromAttempt(snap);
}

/** Whether a user may look at an exam outside Aegis, without taking it: its teacher, or an account allowed exams. */
export async function canPreview(exam, userId) {
  if (exam.owner === userId) return true;
  const { db, fs } = await load(true);
  try {
    return (await fs.getDoc(fs.doc(db, `admins/${userId}`))).exists();
  } catch {
    return false;
  }
}

/** Whether an email address is on the exam's class list. */
export async function isListed(id, email) {
  const { db, fs } = await load(true);
  const snap = await fs.getDoc(fs.doc(db, `exams/${id}/roster/${email.toLowerCase()}`));
  return snap.exists();
}

/** The exam's items, once the student has joined. */
export async function loadItems(id, parts) {
  const { db, fs } = await load(true);
  let text = '';
  for (let n = 0; n < parts; n++) {
    const snap = await fs.getDoc(fs.doc(db, `exams/${id}/parts/${n}`));
    if (!snap.exists()) throw new Error('Soal ujian tidak lengkap. Muat ulang halaman.');
    text += snap.data().data;
  }
  return JSON.parse(text).items;
}

/**
 * Saves one answer. Without a connection it is kept on the phone and sent when the connection returns; the
 * returned promise settles when the server has it.
 */
export async function saveAnswer(id, userId, questionId, value) {
  const { db, fs } = await load(true);
  return fs.updateDoc(fs.doc(db, `exams/${id}/attempts/${userId}`), new fs.FieldPath('answers', questionId), value, 'saved', fs.serverTimestamp());
}

export async function finishAttempt(id, userId) {
  const { db, fs } = await load(true);
  return fs.updateDoc(fs.doc(db, `exams/${id}/attempts/${userId}`), { submitted: fs.serverTimestamp(), saved: fs.serverTimestamp() });
}

export async function reportViolation(id, userId, reason) {
  const { db, fs } = await load(true);
  return fs.updateDoc(fs.doc(db, `exams/${id}/attempts/${userId}`), { violations: fs.arrayUnion({ r: String(reason).slice(0, 200), t: Date.now() }) });
}

/**
 * Aegis stopped the exam at the teacher's violation limit: the attempt ends, like Finish, with an entry marked
 * `stop` in the violations (which isn't itself a violation).
 */
export async function stopAttempt(id, userId, reason) {
  const { db, fs } = await load(true);
  return fs.updateDoc(fs.doc(db, `exams/${id}/attempts/${userId}`), {
    submitted: fs.serverTimestamp(),
    saved: fs.serverTimestamp(),
    violations: fs.arrayUnion({ r: String(reason).slice(0, 200), t: Date.now(), stop: true }),
  });
}

/** Resolves when every answer saved so far has reached the server. */
export async function allSent() {
  const { db, fs } = await load(true);
  return fs.waitForPendingWrites(db);
}

/** Calls `callback` with the exam whenever it changes (to notice the teacher ending it). */
export async function watchExamForStudent(id, callback) {
  const { db, fs } = await load(true);
  return fs.onSnapshot(fs.doc(db, `exams/${id}`), (d) => d.exists() && callback(fromExam(d)), () => {});
}

