import { INDEX_STORE, openAppDatabase } from './db.js';

/**
 * Loads all cached indexed file records from IndexedDB into a Map keyed by path.
 */
export async function loadCachedFileIndex() {
  const map = new Map();
  try {
    const db = await openAppDatabase();
    const records = await new Promise((resolve, reject) => {
      const tx = db.transaction(INDEX_STORE, 'readonly');
      const store = tx.objectStore(INDEX_STORE);
      const req = store.getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });

    for (const record of records) {
      if (record && record.path) {
        map.set(record.path, record);
      }
    }
  } catch {
    // Fallback to empty in-memory index
  }
  return map;
}

/**
 * Persists updated file records for a folder and removes deleted files under that folder prefix.
 */
export async function syncFolderIndexInStorage(folderPrefix, currentRecords) {
  try {
    const db = await openAppDatabase();
    const existingAll = await new Promise((resolve, reject) => {
      const tx = db.transaction(INDEX_STORE, 'readonly');
      const req = tx.objectStore(INDEX_STORE).getAllKeys();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });

    const currentPaths = new Set(currentRecords.map((r) => r.path));

    await new Promise((resolve, reject) => {
      const tx = db.transaction(INDEX_STORE, 'readwrite');
      const store = tx.objectStore(INDEX_STORE);

      for (const key of existingAll) {
        if (typeof key === 'string' && key.startsWith(folderPrefix) && !currentPaths.has(key)) {
          store.delete(key);
        }
      }

      for (const record of currentRecords) {
        store.put(record);
      }

      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Ignore IndexedDB write errors; in-memory index remains active
  }
}

/**
 * Removes all indexed entries belonging to a folder prefix.
 */
export async function removeFolderFromIndexStorage(folderPrefix) {
  try {
    const db = await openAppDatabase();
    const existingAll = await new Promise((resolve, reject) => {
      const tx = db.transaction(INDEX_STORE, 'readonly');
      const req = tx.objectStore(INDEX_STORE).getAllKeys();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });

    await new Promise((resolve, reject) => {
      const tx = db.transaction(INDEX_STORE, 'readwrite');
      const store = tx.objectStore(INDEX_STORE);
      for (const key of existingAll) {
        if (typeof key === 'string' && key.startsWith(folderPrefix)) {
          store.delete(key);
        }
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
  } catch {
    // Ignore cleanup errors
  }
}

/**
 * Clears the entire local file index from IndexedDB.
 */
export async function clearCachedFileIndex() {
  try {
    const db = await openAppDatabase();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(INDEX_STORE, 'readwrite');
      const req = tx.objectStore(INDEX_STORE).clear();
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  } catch {
    // Ignore cleanup errors
  }
}
