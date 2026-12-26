import {
  pickDirectoryFallback,
  pickDirectoryWithNativeAPI,
  queryReadPermission,
  requestReadPermission,
  scanDirectoryHandle,
  supportsFileSystemAccess
} from './fileAccess.js';
import {
  clearStoredFolderHandles,
  loadStoredFolderHandles,
  removeFolderHandle,
  saveFolderHandle
} from './handleStore.js';
import {
  clearCachedFileIndex,
  loadCachedFileIndex,
  removeFolderFromIndexStorage,
  syncFolderIndexInStorage
} from './indexStore.js';
import { escapeHtml, highlightTerms, searchIndexedFiles } from './searchEngine.js';
import { embedText, ensureEmbeddingsForFiles, getSemanticStatus } from './semanticEngine.js';

/**
 * Application state:
 * - folders: Array of { id, name, handle, permission: 'granted'|'denied'|'prompt', files: [] }
 * - cachedIndexMap: Map<path, indexedFileRecord> reused across searches and rescans
 */
const state = {
  folders: [],
  cachedIndexMap: new Map()
};

const elements = {
  globalPermissionBadge: document.getElementById('global-permission-badge'),
  restoreView: document.getElementById('restore-view'),
  restoreFolderList: document.getElementById('restore-folder-list'),
  restoreError: document.getElementById('restore-error'),
  restoreAllBtn: document.getElementById('restore-all-btn'),
  clearSavedBtn: document.getElementById('clear-saved-btn'),
  consentView: document.getElementById('consent-view'),
  searchView: document.getElementById('search-view'),
  stepIndicator1: document.getElementById('step-indicator-1'),
  stepIndicator2: document.getElementById('step-indicator-2'),
  stage1: document.getElementById('consent-stage-1'),
  stage2: document.getElementById('consent-stage-2'),
  consentCheckbox1: document.getElementById('consent-checkbox-1'),
  consentCheckbox2: document.getElementById('consent-checkbox-2'),
  stage1NextBtn: document.getElementById('stage-1-next-btn'),
  stage2BackBtn: document.getElementById('stage-2-back-btn'),
  grantAccessBtn: document.getElementById('grant-access-btn'),
  consentError: document.getElementById('consent-error'),
  fallbackDirInput: document.getElementById('fallback-dir-input'),
  sourceStatusDot: document.getElementById('source-status-dot'),
  fileCountLabel: document.getElementById('file-count-label'),
  folderCountLabel: document.getElementById('folder-count-label'),
  authorizedFoldersList: document.getElementById('authorized-folders-list'),
  searchPermissionAlert: document.getElementById('search-permission-alert'),
  addFolderBtn: document.getElementById('add-folder-btn'),
  rescanBtn: document.getElementById('rescan-btn'),
  revokeAccessBtn: document.getElementById('revoke-access-btn'),
  searchForm: document.getElementById('search-form'),
  searchInput: document.getElementById('search-input'),
  searchMeta: document.getElementById('search-meta'),
  resultsContainer: document.getElementById('results-container')
};

function getAllIndexedFiles() {
  return state.folders
    .filter((folder) => folder.permission === 'granted')
    .flatMap((folder) => folder.files);
}

function updateCachedIndexMapForFolder(folderPrefix, files) {
  for (const key of Array.from(state.cachedIndexMap.keys())) {
    if (key.startsWith(folderPrefix)) {
      state.cachedIndexMap.delete(key);
    }
  }
  for (const record of files) {
    state.cachedIndexMap.set(record.path, record);
  }
}

function updateGlobalPermissionBadge(status) {
  const badge = elements.globalPermissionBadge;
  badge.classList.remove('badge-granted', 'badge-denied', 'badge-prompt', 'badge-neutral');

  if (status === 'granted') {
    badge.textContent = 'Folder Access: Granted';
    badge.classList.add('badge-granted');
  } else if (status === 'denied') {
    badge.textContent = 'Folder Access: Denied';
    badge.classList.add('badge-denied');
  } else if (status === 'prompt') {
    badge.textContent = 'Folder Access: Confirmation Needed';
    badge.classList.add('badge-prompt');
  } else {
    badge.textContent = 'Folder Access: Not Granted';
    badge.classList.add('badge-neutral');
  }
}

function showConsentStage(stageNumber) {
  hideConsentError();

  if (stageNumber === 1) {
    elements.stage1.classList.remove('hidden');
    elements.stage2.classList.add('hidden');
    elements.stepIndicator1.classList.add('active');
    elements.stepIndicator1.classList.remove('completed');
    elements.stepIndicator2.classList.remove('active');
  } else {
    elements.stage1.classList.add('hidden');
    elements.stage2.classList.remove('hidden');
    elements.stepIndicator1.classList.remove('active');
    elements.stepIndicator1.classList.add('completed');
    elements.stepIndicator2.classList.add('active');
  }
}

function showConsentError(message) {
  elements.consentError.textContent = message;
  elements.consentError.classList.remove('hidden');
}

function hideConsentError() {
  elements.consentError.textContent = '';
  elements.consentError.classList.add('hidden');
}

function renderAuthorizedFolders() {
  const grantedCount = state.folders.filter((f) => f.permission === 'granted').length;
  const totalFiles = getAllIndexedFiles().length;

  elements.fileCountLabel.textContent = `${totalFiles} indexed ${totalFiles === 1 ? 'file' : 'files'}`;
  elements.folderCountLabel.textContent = `${grantedCount} authorized ${grantedCount === 1 ? 'folder' : 'folders'}`;
  elements.sourceStatusDot.classList.toggle('denied', grantedCount === 0);

  elements.authorizedFoldersList.innerHTML = state.folders
    .map((folder, index) => {
      const statusLabel = folder.permission === 'granted' ? 'Granted' : 'Denied';
      const statusClass = folder.permission === 'granted' ? 'granted' : 'denied';
      return `
        <li class="folder-chip">
          <span>${escapeHtml(folder.name)}</span>
          <span class="folder-chip-status ${statusClass}">${statusLabel}</span>
          <button
            type="button"
            class="folder-chip-remove"
            data-folder-index="${index}"
            aria-label="Remove ${escapeHtml(folder.name)}"
            title="Remove folder"
          >&times;</button>
        </li>
      `;
    })
    .join('');

  if (grantedCount > 0) {
    updateGlobalPermissionBadge('granted');
    elements.searchPermissionAlert.classList.add('hidden');
  } else {
    updateGlobalPermissionBadge('denied');
    elements.searchPermissionAlert.textContent =
      'Folder access is currently denied or removed. Authorize a folder to search local files.';
    elements.searchPermissionAlert.classList.remove('hidden');
  }
}

let searchDebounceTimer = null;
let latestQueryToken = 0;

async function generateAndPersistEmbeddings() {
  const grantedFolders = state.folders.filter((f) => f.permission === 'granted');
  if (grantedFolders.length === 0) {
    return;
  }

  for (const folder of grantedFolders) {
    const changed = await ensureEmbeddingsForFiles(folder.files);
    if (changed) {
      const prefix = `${folder.name}/`;
      updateCachedIndexMapForFolder(prefix, folder.files);
      await syncFolderIndexInStorage(prefix, folder.files);
    }
  }

  if (elements.searchInput.value.trim()) {
    performHybridSearch(elements.searchInput.value);
  }
}

function enterSearchView() {
  elements.restoreView.classList.add('hidden');
  elements.consentView.classList.add('hidden');
  elements.searchView.classList.remove('hidden');
  renderAuthorizedFolders();
  elements.searchInput.focus();
  renderResults(elements.searchInput.value, null);
  generateAndPersistEmbeddings();
}

async function resetAllAccess() {
  state.folders = [];
  state.cachedIndexMap.clear();
  await Promise.all([clearStoredFolderHandles(), clearCachedFileIndex()]);
  elements.searchInput.value = '';
  elements.resultsContainer.innerHTML = '';
  elements.consentCheckbox1.checked = false;
  elements.consentCheckbox2.checked = false;
  elements.stage1NextBtn.disabled = true;
  elements.grantAccessBtn.disabled = true;
  elements.restoreView.classList.add('hidden');
  elements.searchView.classList.add('hidden');
  elements.consentView.classList.remove('hidden');
  updateGlobalPermissionBadge('neutral');
  showConsentStage(1);
}

/**
 * Adds or updates a folder in state, scanning and caching extracted entries if granted.
 */
async function addAuthorizedHandle(dirHandle, storedId = null) {
  const permission = await queryReadPermission(dirHandle);
  let files = [];

  if (permission === 'granted') {
    const scanResult = await scanDirectoryHandle(dirHandle, state.cachedIndexMap);
    files = scanResult.files;
    const prefix = `${dirHandle.name}/`;
    updateCachedIndexMapForFolder(prefix, files);
    await syncFolderIndexInStorage(prefix, files);
  }

  let existingIndex = -1;
  for (let i = 0; i < state.folders.length; i += 1) {
    const existing = state.folders[i];
    if (existing.handle && typeof existing.handle.isSameEntry === 'function') {
      try {
        if (await existing.handle.isSameEntry(dirHandle)) {
          existingIndex = i;
          break;
        }
      } catch {
        // Ignore stale handle comparison
      }
    }
  }

  const record = {
    id: storedId,
    name: dirHandle.name,
    handle: dirHandle,
    permission,
    files
  };

  if (existingIndex >= 0) {
    state.folders[existingIndex] = record;
  } else {
    state.folders.push(record);
  }
}

async function handleAuthorizeFolder({ fromConsentStage = true } = {}) {
  hideConsentError();
  const targetBtn = fromConsentStage ? elements.grantAccessBtn : elements.addFolderBtn;
  const originalLabel = targetBtn.textContent;
  targetBtn.disabled = true;
  targetBtn.textContent = 'Scanning & indexing...';

  try {
    if (supportsFileSystemAccess()) {
      const dirHandle = await pickDirectoryWithNativeAPI();
      const permission = await queryReadPermission(dirHandle);

      if (permission !== 'granted') {
        const requested = await requestReadPermission(dirHandle);
        if (requested !== 'granted') {
          updateGlobalPermissionBadge('denied');
          if (fromConsentStage) {
            showConsentError('Folder access was denied by the browser or user.');
          }
          return;
        }
      }

      const savedRecords = await saveFolderHandle(dirHandle);
      const matched = savedRecords.find((r) => r.name === dirHandle.name);
      await addAuthorizedHandle(dirHandle, matched ? matched.id : null);
      enterSearchView();
    } else {
      const fallbackResult = await pickDirectoryFallback(
        elements.fallbackDirInput,
        state.cachedIndexMap
      );
      const prefix = `${fallbackResult.folderName}/`;
      updateCachedIndexMapForFolder(prefix, fallbackResult.files);
      state.folders.push({
        id: null,
        name: fallbackResult.folderName,
        handle: null,
        permission: 'granted',
        files: fallbackResult.files
      });
      enterSearchView();
    }
  } catch (err) {
    if (err && (err.name === 'AbortError' || err.name === 'NotAllowedError')) {
      updateGlobalPermissionBadge('denied');
      const message =
        err.name === 'NotAllowedError'
          ? 'Folder access was denied. Please allow read-only access to search local files.'
          : 'Folder selection was cancelled. No folder access was granted.';
      if (fromConsentStage) {
        showConsentError(message);
      } else {
        elements.searchPermissionAlert.textContent = message;
        elements.searchPermissionAlert.classList.remove('hidden');
      }
    } else {
      const message = 'Unable to access the selected folder due to browser restrictions.';
      if (fromConsentStage) {
        showConsentError(message);
      }
    }
  } finally {
    targetBtn.disabled = fromConsentStage ? !elements.consentCheckbox2.checked : false;
    targetBtn.textContent = originalLabel;
  }
}

async function handleRescanFolders() {
  elements.rescanBtn.disabled = true;
  elements.rescanBtn.textContent = 'Rescanning...';

  try {
    let totalReused = 0;
    let totalParsed = 0;

    for (const folder of state.folders) {
      if (!folder.handle) {
        continue;
      }
      const perm = await queryReadPermission(folder.handle);
      folder.permission = perm;
      if (perm === 'granted') {
        const scanResult = await scanDirectoryHandle(folder.handle, state.cachedIndexMap);
        folder.files = scanResult.files;
        totalReused += scanResult.reusedCount;
        totalParsed += scanResult.parsedCount;
        const prefix = `${folder.handle.name}/`;
        updateCachedIndexMapForFolder(prefix, folder.files);
        await syncFolderIndexInStorage(prefix, folder.files);
      } else {
        folder.files = [];
      }
    }

    renderAuthorizedFolders();
    renderResults(elements.searchInput.value, null);
    if (!elements.searchInput.value.trim()) {
      elements.searchMeta.textContent = `Rescan complete (${totalParsed} updated, ${totalReused} reused from local index).`;
    }
    generateAndPersistEmbeddings();
  } finally {
    elements.rescanBtn.disabled = false;
    elements.rescanBtn.textContent = 'Rescan';
  }
}

function renderRestoreBanner(storedEntries) {
  elements.restoreView.classList.remove('hidden');
  elements.restoreError.classList.add('hidden');

  elements.restoreFolderList.innerHTML = storedEntries
    .map((entry) => {
      const statusText =
        entry.permission === 'denied' ? 'Access Denied' : 'Confirmation Needed';
      const statusClass = entry.permission === 'denied' ? 'denied' : 'prompt';
      return `
        <li class="folder-list-item">
          <span><strong>${escapeHtml(entry.name)}</strong></span>
          <span class="folder-status-tag ${statusClass}">${statusText}</span>
        </li>
      `;
    })
    .join('');

  const anyDenied = storedEntries.every((e) => e.permission === 'denied');
  updateGlobalPermissionBadge(anyDenied ? 'denied' : 'prompt');
}

async function initializeApp() {
  state.cachedIndexMap = await loadCachedFileIndex();

  if (!supportsFileSystemAccess()) {
    return;
  }

  const stored = await loadStoredFolderHandles();
  if (stored.length === 0) {
    return;
  }

  const evaluated = [];
  for (const entry of stored) {
    if (!entry.handle) {
      continue;
    }
    const permission = await queryReadPermission(entry.handle);
    evaluated.push({ ...entry, permission });
  }

  const alreadyGranted = evaluated.filter((e) => e.permission === 'granted');
  if (alreadyGranted.length > 0) {
    for (const entry of alreadyGranted) {
      await addAuthorizedHandle(entry.handle, entry.id);
    }
    enterSearchView();
    return;
  }

  if (evaluated.length > 0) {
    renderRestoreBanner(evaluated);
  }
}

async function handleRestoreSavedFoldersClick() {
  elements.restoreError.classList.add('hidden');
  elements.restoreAllBtn.disabled = true;
  elements.restoreAllBtn.textContent = 'Restoring...';

  try {
    const stored = await loadStoredFolderHandles();
    let grantedAny = false;

    for (const entry of stored) {
      if (!entry.handle) {
        continue;
      }
      const permission = await requestReadPermission(entry.handle);
      if (permission === 'granted') {
        await addAuthorizedHandle(entry.handle, entry.id);
        grantedAny = true;
      }
    }

    if (grantedAny) {
      enterSearchView();
    } else {
      updateGlobalPermissionBadge('denied');
      elements.restoreError.textContent =
        'Folder access was denied. You can authorize new folders below.';
      elements.restoreError.classList.remove('hidden');
      const updated = await Promise.all(
        stored.map(async (e) => ({
          ...e,
          permission: e.handle ? await queryReadPermission(e.handle) : 'denied'
        }))
      );
      renderRestoreBanner(updated);
    }
  } finally {
    elements.restoreAllBtn.disabled = false;
    elements.restoreAllBtn.textContent = 'Restore Folder Access';
  }
}

function renderMatchItem(item, terms) {
  const locationLabel = item.location || 'Document';
  const matchTag =
    item.matchType && item.matchType !== 'Exact'
      ? `<span class="match-type-tag">${escapeHtml(item.matchType)}</span>`
      : '';

  if (item.kind === 'row' && item.record && Array.isArray(item.headers)) {
    const headerCells = item.headers
      .map((header) => `<th>${highlightTerms(header, terms)}</th>`)
      .join('');
    const valueCells = item.headers
      .map((header) => {
        const raw = item.record[header];
        const cellHtml =
          raw !== undefined && raw !== '' ? highlightTerms(raw, terms) : '&mdash;';
        return `<td>${cellHtml}</td>`;
      })
      .join('');

    return `
      <li class="record-block">
        <div class="record-block-header">
          <span class="snippet-location">${escapeHtml(locationLabel)}</span>${matchTag}
        </div>
        <div class="record-table-wrap">
          <table class="record-table">
            <thead><tr>${headerCells}</tr></thead>
            <tbody><tr>${valueCells}</tr></tbody>
          </table>
        </div>
      </li>
    `;
  }

  return `
    <li class="record-block">
      <div class="record-table-wrap">
        <table class="record-table doc-table">
          <thead>
            <tr>
              <th>Location</th>
              <th>Relevant Text</th>
            </tr>
          </thead>
          <tbody>
            <tr>
              <td class="doc-location-cell">${escapeHtml(locationLabel)} ${matchTag}</td>
              <td class="doc-text-cell">${highlightTerms(item.text, terms)}</td>
            </tr>
          </tbody>
        </table>
      </div>
    </li>
  `;
}

function renderResults(query, queryEmbedding = null) {
  const trimmed = query.trim();
  const searchableFiles = getAllIndexedFiles();

  if (!trimmed) {
    elements.searchMeta.textContent =
      'Enter a faculty ID, student ID, name, department, academic year, or any keywords to search across all indexed files.';
    elements.resultsContainer.innerHTML = '';
    return;
  }

  const { results: matches, diagnostic } = searchIndexedFiles(
    searchableFiles,
    trimmed,
    queryEmbedding
  );
  const semanticNote =
    getSemanticStatus() === 'ready' ? ' (exact + semantic search active)' : '';
  elements.searchMeta.textContent = `Found ${matches.length} ${matches.length === 1 ? 'file' : 'files'} matching "${trimmed}"${semanticNote}.`;

  if (matches.length === 0) {
    const emptyMessage = diagnostic
      ? escapeHtml(diagnostic)
      : `No relevant records found for <strong>${escapeHtml(trimmed)}</strong> across your authorized files.`;
    elements.resultsContainer.innerHTML = `
      <div class="empty-state">
        ${emptyMessage}
      </div>
    `;
    return;
  }

  const html = matches
    .map((match) => {
      const highlightedName = highlightTerms(match.fileName, match.terms);
      const highlightedPath = highlightTerms(match.path, match.terms);
      const snippetsHtml = match.matches.length
        ? `<ul class="result-snippets">
            ${match.matches.map((item) => renderMatchItem(item, match.terms)).join('')}
          </ul>`
        : '';

      return `
        <article class="result-card">
          <div class="result-header">
            <div class="result-title-group">
              <span class="file-type-badge">${escapeHtml(match.fileType)}</span>
              <h3 class="result-name">${highlightedName}</h3>
            </div>
            <span class="result-path">${highlightedPath}</span>
          </div>
          ${snippetsHtml}
        </article>
      `;
    })
    .join('');

  elements.resultsContainer.innerHTML = html;
}

async function performHybridSearch(query) {
  const token = ++latestQueryToken;
  renderResults(query, null);

  if (!query.trim()) {
    return;
  }

  const embedding = await embedText(query);
  if (token !== latestQueryToken || !embedding) {
    return;
  }

  renderResults(query, embedding);
}

function bindEvents() {
  elements.consentCheckbox1.addEventListener('change', () => {
    elements.stage1NextBtn.disabled = !elements.consentCheckbox1.checked;
  });

  elements.stage1NextBtn.addEventListener('click', () => {
    if (elements.consentCheckbox1.checked) {
      showConsentStage(2);
    }
  });

  elements.stage2BackBtn.addEventListener('click', () => {
    showConsentStage(1);
  });

  elements.consentCheckbox2.addEventListener('change', () => {
    elements.grantAccessBtn.disabled = !elements.consentCheckbox2.checked;
  });

  elements.grantAccessBtn.addEventListener('click', () => {
    if (elements.consentCheckbox2.checked) {
      handleAuthorizeFolder({ fromConsentStage: true });
    }
  });

  elements.restoreAllBtn.addEventListener('click', handleRestoreSavedFoldersClick);

  elements.clearSavedBtn.addEventListener('click', async () => {
    await Promise.all([clearStoredFolderHandles(), clearCachedFileIndex()]);
    state.cachedIndexMap.clear();
    elements.restoreView.classList.add('hidden');
    updateGlobalPermissionBadge('neutral');
  });

  elements.addFolderBtn.addEventListener('click', () => {
    handleAuthorizeFolder({ fromConsentStage: false });
  });

  elements.rescanBtn.addEventListener('click', handleRescanFolders);

  elements.revokeAccessBtn.addEventListener('click', resetAllAccess);

  elements.authorizedFoldersList.addEventListener('click', async (event) => {
    const removeBtn = event.target.closest('.folder-chip-remove');
    if (!removeBtn) {
      return;
    }
    const index = Number(removeBtn.dataset.folderIndex);
    const removed = state.folders[index];
    if (!removed) {
      return;
    }

    const prefix = `${removed.name}/`;
    updateCachedIndexMapForFolder(prefix, []);
    await removeFolderFromIndexStorage(prefix);

    if (removed.id != null) {
      await removeFolderHandle(removed.id);
    }
    state.folders.splice(index, 1);

    if (state.folders.length === 0) {
      await resetAllAccess();
    } else {
      renderAuthorizedFolders();
      renderResults(elements.searchInput.value);
    }
  });

  elements.searchForm.addEventListener('submit', (event) => {
    event.preventDefault();
    clearTimeout(searchDebounceTimer);
    performHybridSearch(elements.searchInput.value);
  });

  elements.searchInput.addEventListener('input', () => {
    clearTimeout(searchDebounceTimer);
    const value = elements.searchInput.value;
    renderResults(value, null);
    searchDebounceTimer = setTimeout(() => {
      performHybridSearch(value);
    }, 180);
  });
}

bindEvents();
initializeApp();
