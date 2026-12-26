const SUPPORTED_EXTENSIONS = new Set(['pdf', 'xlsx', 'xls', 'csv', 'txt']);

let pdfjsPromise = null;

/**
 * Loads pdf.js lazily and configures its local worker.
 */
async function getPdfJs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import('../vendor/pdf.mjs').then((mod) => {
      mod.GlobalWorkerOptions.workerSrc = new URL('../vendor/pdf.worker.mjs', import.meta.url).href;
      return mod;
    });
  }
  return pdfjsPromise;
}

/**
 * Returns the lowercase file extension without leading dot.
 */
export function getExtension(fileName) {
  const dotIndex = fileName.lastIndexOf('.');
  return dotIndex === -1 ? '' : fileName.slice(dotIndex + 1).toLowerCase();
}

/**
 * Returns true for supported document formats (PDF, Excel, CSV, TXT).
 */
export function isSupportedFile(fileName) {
  return SUPPORTED_EXTENSIONS.has(getExtension(fileName));
}

/**
 * Returns a human-readable format label for a supported file.
 */
export function getFileTypeLabel(fileName) {
  const ext = getExtension(fileName);
  if (ext === 'pdf') return 'PDF';
  if (ext === 'xlsx' || ext === 'xls') return 'Excel';
  if (ext === 'csv') return 'CSV';
  return 'TXT';
}

/**
 * Parses CSV text into a 2D array of string cells, handling quoted fields and escaped quotes.
 */
export function parseCsvRows(text) {
  const rows = [];
  let row = [];
  let field = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    const next = text[i + 1];

    if (inQuotes) {
      if (ch === '"' && next === '"') {
        field += '"';
        i += 1;
      } else if (ch === '"') {
        inQuotes = false;
      } else {
        field += ch;
      }
      continue;
    }

    if (ch === '"') {
      inQuotes = true;
    } else if (ch === ',') {
      row.push(field.trim());
      field = '';
    } else if (ch === '\r' && next === '\n') {
      row.push(field.trim());
      rows.push(row);
      row = [];
      field = '';
      i += 1;
    } else if (ch === '\n' || ch === '\r') {
      row.push(field.trim());
      rows.push(row);
      row = [];
      field = '';
    } else {
      field += ch;
    }
  }

  if (field.length > 0 || row.length > 0) {
    row.push(field.trim());
    rows.push(row);
  }

  return rows;
}

/**
 * Converts a 2D table (header row + data rows) into structured index entries.
 */
function buildTableEntries(rows, sheetName = null) {
  const entries = [];
  if (!rows || rows.length === 0) {
    return entries;
  }

  let headerRowIdx = -1;
  for (let i = 0; i < rows.length; i += 1) {
    if (rows[i].some((cell) => String(cell ?? '').trim() !== '')) {
      headerRowIdx = i;
      break;
    }
  }

  if (headerRowIdx === -1) {
    return entries;
  }

  const rawHeaders = rows[headerRowIdx];
  const headers = rawHeaders.map((h, idx) => {
    const clean = String(h ?? '').trim();
    return clean || `Column ${idx + 1}`;
  });

  // Index the header row itself so column-name-only searches also match
  const headerText = headers.join(' | ');
  entries.push({
    kind: 'header',
    sheetName,
    rowNumber: headerRowIdx + 1,
    headers,
    record: null,
    text: `Headers: ${headerText}`
  });

  for (let r = headerRowIdx + 1; r < rows.length; r += 1) {
    const cells = rows[r];
    const hasValue = cells.some((cell) => String(cell ?? '').trim() !== '');
    if (!hasValue) {
      continue;
    }

    const record = {};
    const pairs = [];
    const colCount = Math.max(headers.length, cells.length);

    for (let c = 0; c < colCount; c += 1) {
      const header = headers[c] || `Column ${c + 1}`;
      const value = String(cells[c] ?? '').trim();
      record[header] = value;
      if (value !== '') {
        pairs.push(`${header}: ${value}`);
      }
    }

    if (pairs.length > 0) {
      entries.push({
        kind: 'row',
        sheetName,
        rowNumber: r + 1,
        headers,
        record,
        text: pairs.join(' | ')
      });
    }
  }

  return entries;
}

async function extractPdfEntries(file) {
  const pdfjsLib = await getPdfJs();
  const buffer = await file.arrayBuffer();
  const pdfDoc = await pdfjsLib.getDocument({ data: buffer }).promise;
  const entries = [];

  for (let pageNum = 1; pageNum <= pdfDoc.numPages; pageNum += 1) {
    const page = await pdfDoc.getPage(pageNum);
    const textContent = await page.getTextContent();
    const text = textContent.items
      .map((item) => ('str' in item ? item.str : ''))
      .join(' ')
      .replace(/\s+/g, ' ')
      .trim();

    if (text) {
      entries.push({
        kind: 'page',
        pageNumber: pageNum,
        text
      });
    }
  }

  return entries;
}

async function extractExcelEntries(file) {
  if (!window.XLSX) {
    throw new Error('Excel parser is not loaded.');
  }

  const buffer = await file.arrayBuffer();
  const workbook = window.XLSX.read(buffer, { type: 'array' });
  const entries = [];

  for (const sheetName of workbook.SheetNames) {
    const sheet = workbook.Sheets[sheetName];
    const rows = window.XLSX.utils.sheet_to_json(sheet, { header: 1, defval: '' });
    entries.push(...buildTableEntries(rows, sheetName));
  }

  return entries;
}

async function extractCsvEntries(file) {
  const text = await file.text();
  const rows = parseCsvRows(text);
  return buildTableEntries(rows, null);
}

async function extractTxtEntries(file) {
  const text = await file.text();
  const lines = text.split(/\r?\n/);
  const entries = [];

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (line) {
      entries.push({
        kind: 'line',
        rowNumber: i + 1,
        text: line
      });
    }
  }

  return entries;
}

/**
 * Extracts structured searchable entries from a supported local File object.
 */
export async function extractFileContent(file, relativePath) {
  const ext = getExtension(file.name);
  const lastSlash = relativePath.lastIndexOf('/');
  const folderPath = lastSlash === -1 ? '' : relativePath.slice(0, lastSlash);

  let entries = [];
  if (ext === 'pdf') {
    entries = await extractPdfEntries(file);
  } else if (ext === 'xlsx' || ext === 'xls') {
    entries = await extractExcelEntries(file);
  } else if (ext === 'csv') {
    entries = await extractCsvEntries(file);
  } else if (ext === 'txt') {
    entries = await extractTxtEntries(file);
  }

  return {
    path: relativePath,
    fileName: file.name,
    folderPath,
    fileType: getFileTypeLabel(file.name),
    size: file.size,
    lastModified: file.lastModified || 0,
    entries
  };
}
