const DB_NAME = 'yemen_power_station_idb';
const STORE_NAME = 'station_states';
const DB_VERSION = 1;
const IDB_OP_TIMEOUT_MS = 2500;

let dbPromise: Promise<IDBDatabase> | null = null;

function withIdbTimeout<T>(promise: Promise<T>, fallback: T, ms = IDB_OP_TIMEOUT_MS): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | null = null;
  return Promise.race([
    promise,
    new Promise<T>((resolve) => {
      timer = setTimeout(() => resolve(fallback), ms);
    }),
  ]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

function openDb(): Promise<IDBDatabase> {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise<IDBDatabase>((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      dbPromise = null;
      reject(new Error('IndexedDB not supported'));
      return;
    }
    const timer = setTimeout(() => {
      dbPromise = null;
      reject(new Error('IDB open timeout'));
    }, IDB_OP_TIMEOUT_MS);

    try {
      const request = indexedDB.open(DB_NAME, DB_VERSION);
      request.onupgradeneeded = () => {
        const db = request.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME);
        }
      };
      request.onsuccess = () => {
        clearTimeout(timer);
        const db = request.result;
        db.onversionchange = () => {
          dbPromise = null;
          try {
            db.close();
          } catch {
            // ignore
          }
        };
        db.onclose = () => {
          dbPromise = null;
        };
        resolve(db);
      };
      request.onerror = () => {
        clearTimeout(timer);
        dbPromise = null;
        reject(request.error ?? new Error('IDB open error'));
      };
      request.onblocked = () => {
        clearTimeout(timer);
        dbPromise = null;
        reject(new Error('IDB open blocked'));
      };
    } catch (err) {
      clearTimeout(timer);
      dbPromise = null;
      reject(err);
    }
  });
  return dbPromise;
}

export async function idbGet<T>(key: string): Promise<T | null> {
  try {
    const db = await openDb();
    return await withIdbTimeout(
      new Promise<T | null>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readonly');
        const store = tx.objectStore(STORE_NAME);
        const req = store.get(key);
        req.onsuccess = () => resolve((req.result as T | undefined) ?? null);
        req.onerror = () => reject(req.error);
      }),
      null,
    );
  } catch {
    return null;
  }
}

export async function idbSet<T>(key: string, value: T): Promise<void> {
  try {
    const db = await openDb();
    await withIdbTimeout(
      new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        const req = store.put(value, key);
        req.onsuccess = () => resolve();
        tx.oncomplete = () => resolve();
        req.onerror = () => reject(req.error);
        tx.onerror = () => reject(tx.error);
      }),
      undefined,
    );
  } catch {
    // Ignore storage quota / private mode edge failures gracefully
  }
}

export async function idbDel(key: string): Promise<void> {
  try {
    const db = await openDb();
    await withIdbTimeout(
      new Promise<void>((resolve, reject) => {
        const tx = db.transaction(STORE_NAME, 'readwrite');
        const store = tx.objectStore(STORE_NAME);
        const req = store.delete(key);
        req.onsuccess = () => resolve();
        tx.oncomplete = () => resolve();
        req.onerror = () => reject(req.error);
        tx.onerror = () => reject(tx.error);
      }),
      undefined,
    );
  } catch {
    // Ignore storage edge failures gracefully
  }
}
