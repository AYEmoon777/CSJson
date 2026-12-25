const DB_NAME = 'cloudstream_forge_poster_cache_v1';
const DB_VERSION = 1;
const STORE_NAME = 'posters';

interface StoredPosterEntry {
  id: string;
  sourceUrl?: string;
  dataUrl: string;
  savedAt: number;
}

// L1 in-memory cache so already-loaded posters return synchronously with zero re-fetch
const memoryCache = new Map<string, string>();
let dbPromise: Promise<IDBDatabase | null> | null = null;

function openPosterDb(): Promise<IDBDatabase | null> {
  if (typeof window === 'undefined' || typeof indexedDB === 'undefined') {
    return Promise.resolve(null);
  }
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve) => {
    try {
      const req = indexedDB.open(DB_NAME, DB_VERSION);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_NAME)) {
          db.createObjectStore(STORE_NAME, { keyPath: 'id' });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
  return dbPromise;
}

export function getCachedPosterSync(id: string): string | undefined {
  return memoryCache.get(id);
}

export async function getCachedPoster(id: string): Promise<string | null> {
  const mem = memoryCache.get(id);
  if (mem) return mem;
  const db = await openPosterDb();
  if (!db) return null;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const req = tx.objectStore(STORE_NAME).get(id);
      req.onsuccess = () => {
        const entry = req.result as StoredPosterEntry | undefined;
        if (entry?.dataUrl && typeof entry.dataUrl === 'string') {
          memoryCache.set(id, entry.dataUrl);
          resolve(entry.dataUrl);
        } else {
          resolve(null);
        }
      };
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function setCachedPoster(
  id: string,
  dataUrl: string,
  sourceUrl?: string
): Promise<boolean> {
  if (!id || !dataUrl || !dataUrl.startsWith('data:image/')) return false;
  // Cap individual cached poster size to ~2.5 MB to keep storage healthy
  if (dataUrl.length > 3_500_000) return false;
  memoryCache.set(id, dataUrl);
  const db = await openPosterDb();
  if (!db) return false;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const entry: StoredPosterEntry = {
        id,
        sourceUrl,
        dataUrl,
        savedAt: Date.now(),
      };
      tx.objectStore(STORE_NAME).put(entry);
      tx.oncomplete = () => resolve(true);
      tx.onerror = () => resolve(false);
    } catch {
      resolve(false);
    }
  });
}

/**
 * Deletes only the cached poster image for a single video history item.
 * Never clears any site cookies or anti-bot sessions.
 */
export async function deleteCachedPoster(id: string): Promise<void> {
  memoryCache.delete(id);
  const db = await openPosterDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

/**
 * Clears all cached history poster images without touching any site cookies.
 */
export async function clearAllCachedPosters(): Promise<void> {
  memoryCache.clear();
  const db = await openPosterDb();
  if (!db) return;
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      tx.objectStore(STORE_NAME).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

/**
 * Best-effort converts a remote image Blob into a persistent base64 data URL.
 */
export function blobToDataUrl(blob: Blob): Promise<string | null> {
  return new Promise((resolve) => {
    try {
      if (!blob.type.startsWith('image/') && blob.type !== '') {
        resolve(null);
        return;
      }
      const reader = new FileReader();
      reader.onloadend = () => {
        const result = typeof reader.result === 'string' ? reader.result : '';
        if (result.startsWith('data:image/')) {
          resolve(result);
        } else if (result.startsWith('data:') && result.includes(';base64,')) {
          const b64 = result.split(';base64,')[1] || '';
          resolve(b64 ? `data:image/jpeg;base64,${b64}` : null);
        } else {
          resolve(null);
        }
      };
      reader.onerror = () => resolve(null);
      reader.readAsDataURL(blob);
    } catch {
      resolve(null);
    }
  });
}
