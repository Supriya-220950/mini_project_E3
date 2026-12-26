import { HANDLES_STORE, openAppDatabase } from './db.js';

/**
 * Loads all stored folder handle records from IndexedDB.
 * Returns an array of { id, name, handle }.
 */
export async function loadStoredFolderHandles() {
  try {
    const db = await openAppDatabase();
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(HANDLES_STORE, 'readonly');
      const store = tx.objectStore(HANDLES_STORE);
      const req = store.getAll();
      req.onsuccess = () => resolve(req.result || []);
      req.onerror = () => reject(req.error);
    });
  } catch {
    return [];
  }
}

/**
 * Saves a FileSystemDirectoryHandle to IndexedDB if not already stored.
 * Returns the updated list of stored records.
 */
export async function saveFolderHandle(dirHandle) {
  const existing = await loadStoredFolderHandles();

  for (const entry of existing) {
    if (entry.handle && typeof entry.handle.isSameEntry === 'function') {
      try {
        if (await entry.handle.isSameEntry(dirHandle)) {
          return existing;
        }
      } catch {
        // Ignore stale entry comparison errors
      }
    }
  }

  const db = await openAppDatabase();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(HANDLES_STORE, 'readwrite');
    const store = tx.objectStore(HANDLES_STORE);
    const req = store.add({
      name: dirHandle.name,
      handle: dirHandle
    });
    req.onsuccess = () => resolve();
    req.onerror = () => reject(req.error);
  });

  return loadStoredFolderHandles();
}

/**
 * Removes a single stored folder handle by its IndexedDB id.
 */
export async function removeFolderHandle(id) {
  try {
    const db = await openAppDatabase();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(HANDLES_STORE, 'readwrite');
      const store = tx.objectStore(HANDLES_STORE);
      const req = store.delete(id);
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  } catch {
    // Ignore cleanup errors
  }
}

/**
 * Clears all stored folder handles from IndexedDB.
 */
export async function clearStoredFolderHandles() {
  try {
    const db = await openAppDatabase();
    await new Promise((resolve, reject) => {
      const tx = db.transaction(HANDLES_STORE, 'readwrite');
      const store = tx.objectStore(HANDLES_STORE);
      const req = store.clear();
      req.onsuccess = () => resolve();
      req.onerror = () => reject(req.error);
    });
  } catch {
    // Ignore cleanup errors
  }
}
