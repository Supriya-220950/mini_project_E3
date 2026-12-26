import { extractFileContent, isSupportedFile } from './extractors.js';

const SKIP_DIRECTORIES = new Set(['.git', 'node_modules', '.DS_Store']);
const MAX_FILE_SIZE_BYTES = 25 * 1024 * 1024; // 25 MB per file

/**
 * Returns true if the browser supports the File System Access API directory picker.
 */
export function supportsFileSystemAccess() {
  return typeof window.showDirectoryPicker === 'function';
}

/**
 * Queries current read-only permission state ('granted', 'denied', or 'prompt')
 * for a stored FileSystemDirectoryHandle without triggering a prompt.
 */
export async function queryReadPermission(dirHandle) {
  if (!dirHandle || typeof dirHandle.queryPermission !== 'function') {
    return 'prompt';
  }
  try {
    return await dirHandle.queryPermission({ mode: 'read' });
  } catch {
    return 'denied';
  }
}

/**
 * Requests read-only permission for a FileSystemDirectoryHandle inside a user gesture.
 */
export async function requestReadPermission(dirHandle) {
  if (!dirHandle || typeof dirHandle.requestPermission !== 'function') {
    return 'denied';
  }
  try {
    return await dirHandle.requestPermission({ mode: 'read' });
  } catch {
    return 'denied';
  }
}

/**
 * Reuses a cached index entry if path, size, and lastModified match;
 * otherwise extracts content from the file.
 */
async function indexOrReuseFile(file, relativePath, cachedIndexMap) {
  if (file.size > MAX_FILE_SIZE_BYTES || !isSupportedFile(file.name)) {
    return { record: null, reused: false };
  }

  const cached = cachedIndexMap ? cachedIndexMap.get(relativePath) : null;
  if (
    cached &&
    cached.size === file.size &&
    cached.lastModified === (file.lastModified || 0) &&
    Array.isArray(cached.entries)
  ) {
    return { record: cached, reused: true };
  }

  try {
    const record = await extractFileContent(file, relativePath);
    return { record, reused: false };
  } catch {
    return { record: null, reused: false };
  }
}

/**
 * Recursively collects and indexes supported files from a FileSystemDirectoryHandle.
 */
async function collectFromDirectoryHandle(dirHandle, prefix, cachedIndexMap, stats) {
  const collected = [];

  try {
    for await (const [name, handle] of dirHandle.entries()) {
      if (handle.kind === 'directory') {
        if (SKIP_DIRECTORIES.has(name)) {
          continue;
        }
        const nested = await collectFromDirectoryHandle(
          handle,
          `${prefix}${name}/`,
          cachedIndexMap,
          stats
        );
        collected.push(...nested);
      } else if (handle.kind === 'file') {
        try {
          const file = await handle.getFile();
          const { record, reused } = await indexOrReuseFile(
            file,
            `${prefix}${name}`,
            cachedIndexMap
          );
          if (record) {
            collected.push(record);
            if (reused) {
              stats.reusedCount += 1;
            } else {
              stats.parsedCount += 1;
            }
          } else {
            stats.skippedCount += 1;
          }
        } catch {
          stats.skippedCount += 1;
        }
      }
    }
  } catch {
    stats.skippedCount += 1;
  }

  return collected;
}

/**
 * Scans an authorized FileSystemDirectoryHandle and all of its subfolders,
 * reusing unchanged cached index entries.
 */
export async function scanDirectoryHandle(dirHandle, cachedIndexMap = new Map()) {
  const stats = { reusedCount: 0, parsedCount: 0, skippedCount: 0 };
  const files = await collectFromDirectoryHandle(
    dirHandle,
    `${dirHandle.name}/`,
    cachedIndexMap,
    stats
  );

  return {
    folderName: dirHandle.name,
    files,
    ...stats
  };
}

/**
 * Opens the browser's native folder picker with read-only mode.
 */
export async function pickDirectoryWithNativeAPI() {
  return window.showDirectoryPicker({ mode: 'read' });
}

/**
 * Fallback directory selection for browsers without File System Access API support.
 */
export function pickDirectoryFallback(fallbackInput, cachedIndexMap = new Map()) {
  return new Promise((resolve, reject) => {
    const handleChange = async () => {
      cleanup();
      const fileList = Array.from(fallbackInput.files || []);
      if (fileList.length === 0) {
        const cancelErr = new Error('No folder selected.');
        cancelErr.name = 'AbortError';
        reject(cancelErr);
        return;
      }

      const firstPath = fileList[0].webkitRelativePath || fileList[0].name;
      const folderName = firstPath.includes('/') ? firstPath.split('/')[0] : 'Selected Folder';

      const files = [];
      let reusedCount = 0;
      let parsedCount = 0;

      for (const file of fileList) {
        const relPath = file.webkitRelativePath || file.name;
        const segments = relPath.split('/');
        if (segments.some((seg) => SKIP_DIRECTORIES.has(seg))) {
          continue;
        }
        const { record, reused } = await indexOrReuseFile(file, relPath, cachedIndexMap);
        if (record) {
          files.push(record);
          if (reused) {
            reusedCount += 1;
          } else {
            parsedCount += 1;
          }
        }
      }

      resolve({ folderName, files, reusedCount, parsedCount });
    };

    const cleanup = () => {
      fallbackInput.removeEventListener('change', handleChange);
      fallbackInput.value = '';
    };

    fallbackInput.addEventListener('change', handleChange, { once: true });
    fallbackInput.click();
  });
}
