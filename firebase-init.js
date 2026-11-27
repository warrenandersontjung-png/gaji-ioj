import { initializeApp } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-app.js";
import { getFirestore, doc, getDoc } from "https://www.gstatic.com/firebasejs/10.8.0/firebase-firestore.js";
import {
  getAuth, setPersistence, browserSessionPersistence,
  onAuthStateChanged, signOut
} from "https://www.gstatic.com/firebasejs/10.8.0/firebase-auth.js";

export const firebaseConfig = {
  apiKey:            "AIzaSyCID8HBa-82SOKDrJ5-7FfBpHanUyPgISs",
  authDomain:        "payroll-tracker-55409.firebaseapp.com",
  projectId:         "payroll-tracker-55409",
  storageBucket:     "payroll-tracker-55409.firebasestorage.app",
  messagingSenderId: "336268687896",
  appId:             "1:336268687896:web:666719cdb5ce72db27616d"
};

export const app = initializeApp(firebaseConfig);
export const db = getFirestore(app);
export const auth = getAuth(app);

try {
  await setPersistence(auth, browserSessionPersistence);
} catch (error) {
  console.error('Could not set Firebase session persistence.', error);
}

export async function getRole(user) {
  if (!user) return null;
  const roleSnapshot = await getDoc(doc(db, 'roles', user.uid));
  if (!roleSnapshot.exists()) return null;
  const { role, displayName, allowedCategories = [] } = roleSnapshot.data();
  return { role, displayName, allowedCategories: Array.isArray(allowedCategories) ? allowedCategories : [] };
}

function clearSelectedWorker() {
  sessionStorage.removeItem('selectedWorker');
  localStorage.removeItem('selectedWorker');
}

function redirectToLogin() {
  window.location.href = 'index.html';
}

export function requireRole(allowedRoles) {
  return new Promise((resolve) => {
    const unsubscribe = onAuthStateChanged(auth, async (user) => {
      unsubscribe();
      if (!user) {
        redirectToLogin();
        return;
      }

      try {
        const roleData = await getRole(user);
        if (!roleData || !allowedRoles.includes(roleData.role)) {
          try {
            await signOut(auth);
          } finally {
            clearSelectedWorker();
            redirectToLogin();
          }
          return;
        }
        resolve({ user, role: roleData.role, displayName: roleData.displayName, allowedCategories: roleData.allowedCategories });
      } catch (error) {
        console.error('Could not verify the signed-in user role.', error);
        try {
          await signOut(auth);
        } finally {
          clearSelectedWorker();
          redirectToLogin();
        }
      }
    });
  });
}

export async function logout() {
  await signOut(auth);
  localStorage.removeItem('selectedWorker');
  sessionStorage.clear();
  redirectToLogin();
}
