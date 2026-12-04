// Exams are a private feature: only accounts with an entry in admins/{uid} (made by hand in the Firebase console,
// see firestore.rules) can see or use them. Everyone else never sees the Exams button.
// The answer is remembered in this browser so that the button shows without loading the cloud first; the server
// rules are what actually protect exams.

const KEY = 'moodler.staff';

function remembered() {
  try {
    return localStorage.getItem(KEY) === '1';
  } catch {
    return false;
  }
}

export const examAccess = $state({ allowed: remembered() });

function set(on) {
  examAccess.allowed = on;
  try {
    if (on) localStorage.setItem(KEY, '1');
    else localStorage.removeItem(KEY);
  } catch {
    // Only remembering is lost.
  }
}

/** Checks whether `user` (or nobody, when null) may use exams. Errors such as being offline leave things as they are. */
export async function checkExamAccess(user) {
  if (!user) return set(false);
  try {
    const { hasExamAccess } = await import('./cloud.js');
    set(await hasExamAccess(user.uid));
  } catch {
    // Keep what was known.
  }
}

/** On start, confirms a remembered answer with the cloud. Browsers that never had access load nothing. */
export async function confirmExamAccess() {
  if (!examAccess.allowed) return;
  try {
    const { currentUser } = await import('./cloud.js');
    await checkExamAccess(await currentUser());
  } catch {
    // Offline: keep the remembered answer.
  }
}
