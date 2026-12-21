import { initializeApp, type FirebaseApp } from "firebase/app";
import { getMessaging, getToken, deleteToken, onMessage, type Messaging } from "firebase/messaging";
import { getDatabase, type Database } from "firebase/database";

// TODO: Replace with your Firebase project configuration
const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY,
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID,
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId: import.meta.env.VITE_FIREBASE_APP_ID,
  databaseURL: import.meta.env.VITE_FIREBASE_DATABASE_URL
};

const hasCoreFirebaseConfig = Boolean(
  firebaseConfig.apiKey && firebaseConfig.projectId && firebaseConfig.appId
);

let app: FirebaseApp | null = null;
let messaging: Messaging | null = null;
let rtdb: Database | null = null;

if (hasCoreFirebaseConfig) {
  try {
    app = initializeApp(firebaseConfig);
    if (typeof window !== "undefined" && 'serviceWorker' in navigator && firebaseConfig.messagingSenderId) {
      try {
        messaging = getMessaging(app);
      } catch (err) {
        console.warn("Firebase Messaging initialization skipped:", err);
      }
    }
    if (firebaseConfig.databaseURL) {
      try {
        rtdb = getDatabase(app);
      } catch (err) {
        console.warn("Firebase RTDB initialization skipped:", err);
      }
    }
  } catch (err) {
    console.warn("Firebase initialization skipped:", err);
  }
} else {
  console.warn("Firebase environment variables are missing; Realtime Database and Push Messaging are disabled.");
}

export { messaging, rtdb };

export const setupForegroundMessageListener = (callback: (payload: any) => void) => {
  if (!messaging) return null;
  return onMessage(messaging, callback);
};

let lastSwUpdateCheckAt = 0;

export const ensureServiceWorkerRegistration = async (): Promise<ServiceWorkerRegistration | undefined> => {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return undefined;
  try {
    const rootScope = `${window.location.origin}/`;
    const registrations = await navigator.serviceWorker.getRegistrations();
    const staleUnregisters: Promise<boolean>[] = [];
    for (const r of registrations) {
      const scriptUrl = r.active?.scriptURL || r.waiting?.scriptURL || r.installing?.scriptURL || '';
      const isRootFirebaseSw = scriptUrl.includes('firebase-messaging-sw.js') && r.scope === rootScope;
      if (!isRootFirebaseSw) {
        staleUnregisters.push(r.unregister().catch(() => false));
      }
    }
    if (staleUnregisters.length > 0) {
      await Promise.all(staleUnregisters);
    }

    let reg = registrations.find((r) => {
      const scriptUrl = r.active?.scriptURL || r.waiting?.scriptURL || r.installing?.scriptURL || '';
      return scriptUrl.includes('firebase-messaging-sw.js') && r.scope === rootScope;
    });

    if (!reg) {
      reg = await navigator.serviceWorker.register('/firebase-messaging-sw.js', { scope: '/' });
    }

    const now = Date.now();
    if (now - lastSwUpdateCheckAt > 60_000) {
      lastSwUpdateCheckAt = now;
      reg.update().catch(() => {});
    }
    return reg;
  } catch (err) {
    console.warn("Service worker registration failed:", err);
    return undefined;
  }
};

const getReadyMessagingRegistration = async (): Promise<ServiceWorkerRegistration | undefined> => {
  if (typeof window === 'undefined' || !('serviceWorker' in navigator)) return undefined;
  try {
    const reg = await ensureServiceWorkerRegistration();
    if (!reg) return undefined;
    if (reg.active) return reg;

    const readyReg = await Promise.race([
      navigator.serviceWorker.ready,
      new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 5000))
    ]);
    return readyReg || reg;
  } catch (err) {
    console.warn("Service worker registration lookup failed:", err);
    return undefined;
  }
};

export interface PushTokenOptions {
  requestPermission?: boolean;
  forceRefresh?: boolean;
}

export const requestFirebaseNotificationPermission = async (options: PushTokenOptions = {}) => {
  const { requestPermission = true, forceRefresh = false } = options;
  if (!messaging || typeof window === 'undefined' || !('Notification' in window)) return null;

  try {
    let permission = Notification.permission;
    if (permission !== 'granted') {
      if (!requestPermission) {
        return null;
      }
      permission = await Notification.requestPermission();
    }

    if (permission === 'granted') {
      if (navigator.storage?.persist) {
        navigator.storage.persist().catch(() => {});
      }

      const serviceWorkerRegistration = await getReadyMessagingRegistration();

      if (forceRefresh) {
        await deleteToken(messaging).catch(() => {});
      }

      const token = await getToken(messaging, {
        vapidKey: import.meta.env.VITE_FIREBASE_VAPID_KEY, // FCM Web Push certificate key pair
        ...(serviceWorkerRegistration ? { serviceWorkerRegistration } : {})
      });
      return token || null;
    }
  } catch (error) {
    console.error("Firebase FCM Token Error:", error);
  }
  return null;
};
