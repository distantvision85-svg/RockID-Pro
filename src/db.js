/**
 * IndexedDB storage layer for RockID Pro v2.
 * Replaces 5 MB localStorage limits with scalable local storage for photos,
 * offline field-test results, GPS context, and deferred AI sync queues.
 */

const DB_NAME = 'RockIDProDB';
const DB_VERSION = 1;
const STORE_SCANS = 'scans';
const STORE_SETTINGS = 'settings';

let dbPromise = null;

export function openDB() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = (event) => {
      const db = event.target.result;
      if (!db.objectStoreNames.contains(STORE_SCANS)) {
        const store = db.createObjectStore(STORE_SCANS, { keyPath: 'id' });
        store.createIndex('timestamp', 'timestamp', { unique: false });
        store.createIndex('syncStatus', 'syncStatus', { unique: false });
      }
      if (!db.objectStoreNames.contains(STORE_SETTINGS)) {
        db.createObjectStore(STORE_SETTINGS, { keyPath: 'key' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
  return dbPromise;
}

export async function getSetting(key, defaultValue = null) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_SETTINGS, 'readonly');
    const req = tx.objectStore(STORE_SETTINGS).get(key);
    req.onsuccess = () => resolve(req.result ? req.result.value : defaultValue);
    req.onerror = () => reject(req.error);
  });
}

export async function setSetting(key, value) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_SETTINGS, 'readwrite');
    tx.objectStore(STORE_SETTINGS).put({ key, value });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function saveScan(scan) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_SCANS, 'readwrite');
    tx.objectStore(STORE_SCANS).put(scan);
    tx.oncomplete = () => resolve(scan);
    tx.onerror = () => reject(tx.error);
  });
}

export async function getScan(id) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_SCANS, 'readonly');
    const req = tx.objectStore(STORE_SCANS).get(id);
    req.onsuccess = () => resolve(req.result || null);
    req.onerror = () => reject(req.error);
  });
}

export async function deleteScan(id) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_SCANS, 'readwrite');
    tx.objectStore(STORE_SCANS).delete(id);
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

export async function listScans(limit = 100) {
  const db = await openDB();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(STORE_SCANS, 'readonly');
    const req = tx.objectStore(STORE_SCANS).getAll();
    req.onsuccess = () => {
      const items = (req.result || []).sort((a, b) => (b.id || 0) - (a.id || 0));
      resolve(items.slice(0, limit));
    };
    req.onerror = () => reject(req.error);
  });
}

export async function listQueuedScans() {
  const scans = await listScans(200);
  return scans.filter((s) => s.syncStatus === 'queued_for_ai');
}

export async function clearAllData() {
  const db = await openDB();
  await new Promise((resolve, reject) => {
    const tx = db.transaction([STORE_SCANS, STORE_SETTINGS], 'readwrite');
    tx.objectStore(STORE_SCANS).clear();
    tx.objectStore(STORE_SETTINGS).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
  // Clean up any legacy localStorage keys as well
  ['rockid_history', 'rockid_offline_queue', 'rockid_apikey', 'rockid_backend_user', 'rockid_backend_pass', 'rockid_useMindat'].forEach((k) => {
    try { localStorage.removeItem(k); } catch (_) {}
  });
}

/**
 * One-time safe migration from legacy v1 localStorage into IndexedDB.
 */
export async function migrateLegacyLocalStorage() {
  const migrated = await getSetting('v1_migrated', false);
  if (migrated) return;

  try {
    const rawHist = localStorage.getItem('rockid_history');
    if (rawHist) {
      const parsed = JSON.parse(rawHist);
      if (Array.isArray(parsed)) {
        for (const item of parsed) {
          if (!item || !item.id) continue;
          await saveScan({
            id: item.id,
            timestamp: item.timestamp || new Date(item.id).toISOString(),
            imageBase64: item.imageBase64 || '',
            fieldTests: {},
            gpsContext: null,
            visualFeatures: null,
            offlineResult: null,
            aiResult: item.geminiResponse || null,
            syncStatus: item.geminiResponse ? 'ai_verified' : 'offline_only',
          });
        }
      }
    }

    const rawQueue = localStorage.getItem('rockid_offline_queue');
    if (rawQueue) {
      const queued = JSON.parse(rawQueue);
      if (Array.isArray(queued)) {
        for (const q of queued) {
          if (!q || !q.image) continue;
          const id = q.date || Date.now() + Math.floor(Math.random() * 1000);
          await saveScan({
            id,
            timestamp: new Date(id).toISOString(),
            imageBase64: q.image,
            fieldTests: {},
            gpsContext: null,
            visualFeatures: null,
            offlineResult: null,
            aiResult: null,
            syncStatus: 'queued_for_ai',
          });
        }
      }
      localStorage.removeItem('rockid_offline_queue');
    }

    const legacyUser = localStorage.getItem('rockid_backend_user');
    const legacyPass = localStorage.getItem('rockid_backend_pass');
    if (legacyUser) await setSetting('backendUser', legacyUser);
    if (legacyPass) await setSetting('backendPass', legacyPass);
  } catch (err) {
    console.warn('Legacy migration skipped:', err);
  }

  await setSetting('v1_migrated', true);
}

/**
 * UTF-8 safe Basic Auth encoder (prevents btoa() crash on Unicode passwords).
 */
export function encodeBasicAuth(user, pass) {
  const bytes = new TextEncoder().encode(`${user}:${pass}`);
  let binary = '';
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]);
  }
  return 'Basic ' + btoa(binary);
}
