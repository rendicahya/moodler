// The Firebase app shared by the cloud folders (cloud.js), exam sessions (examcloud.js) and the students' exam page.
// The web config identifies the project and is public by design; firestore.rules is what protects the data.

export const CONFIG = {
  apiKey: 'AIzaSyCQv6athdL-GOcVyNEWLZk1VoxVxqoIPPY',
  authDomain: 'moodler-6ldqy.firebaseapp.com',
  projectId: 'moodler-6ldqy',
  appId: '1:992899252996:web:88b22ab2c49decdfca0651',
};

// Local emulators instead of the real project: set by Vite for the app, or in the environment for scripts.
export const EMULATOR = !!(import.meta.env?.VITE_FIREBASE_EMULATOR ?? globalThis.process?.env?.VITE_FIREBASE_EMULATOR);

let pending = null;

/** The Firebase app and its signed-in session: { firebase, auth, authSdk }. The SDK is loaded only when needed. */
export function firebaseApp() {
  pending ??= (async () => {
    const [{ initializeApp, getApps }, authSdk] = await Promise.all([import('firebase/app'), import('firebase/auth')]);
    const firebase = getApps()[0] ?? initializeApp(CONFIG);
    const auth = authSdk.getAuth(firebase);
    if (EMULATOR && !auth.emulatorConfig) authSdk.connectAuthEmulator(auth, 'http://127.0.0.1:9099', { disableWarnings: true });
    return { firebase, auth, authSdk };
  })().catch((e) => {
    pending = null;
    throw e;
  });
  return pending;
}
