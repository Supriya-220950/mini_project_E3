import { parseNaturalLanguageQuery, parseNumericValue } from './queryParser.js';
import { cosineSimilarity } from './semanticEngine.js';

const MAX_MATCHES_PER_FILE = 15;
const MAX_SNIPPET_LENGTH = 260;
const SEMANTIC_THRESHOLD = 0.15;

const COLUMN_SYNONYMS = {
  salary: ['salary', 'pay', 'compensation', 'ctc', 'income', 'wage', 'stipend'],
  age: ['age'],
  gpa: ['gpa', 'cgpa'],
  cgpa: ['cgpa', 'gpa'],
  marks: ['marks', 'score', 'grade'],
  score: ['score', 'marks'],
  experience: ['experience', 'exp', 'years']
};

/**
 * Escapes HTML special characters to prevent injection when rendering snippets.
 */
export function escapeHtml(value) {
  return String(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Highlights all query terms inside a plain-text string, returning safe HTML.
 */
export function highlightTerms(text, terms) {
  if (!terms || !terms.length) {
    return escapeHtml(text);
  }

  const pattern = new RegExp(`(${terms.map(escapeRegExp).join('|')})`, 'gi');
  const parts = String(text).split(pattern);

  return parts
    .map((part) => {
      const isMatch = terms.some((term) => part.toLowerCase() === term.toLowerCase());
      const safe = escapeHtml(part);
      return isMatch ? `<mark>${safe}</mark>` : safe;
    })
    .join('');
}

function trimSnippetAroundMatch(text, terms) {
  const clean = text.trim();
  if (clean.length <= MAX_SNIPPET_LENGTH) {
    return clean;
  }

  const lower = clean.toLowerCase();
  let firstIdx = -1;
  for (const term of terms) {
    const idx = lower.indexOf(term);
    if (idx !== -1 && (firstIdx === -1 || idx < firstIdx)) {
      firstIdx = idx;
    }
  }

  if (firstIdx === -1) {
    return `${clean.slice(0, MAX_SNIPPET_LENGTH)}...`;
  }

  const start = Math.max(0, firstIdx - 80);
  const end = Math.min(clean.length, start + MAX_SNIPPET_LENGTH);
  const prefix = start > 0 ? '...' : '';
  const suffix = end < clean.length ? '...' : '';
  return `${prefix}${clean.slice(start, end)}${suffix}`;
}

function formatEntryLocation(entry) {
  const parts = [];
  if (entry.sheetName) {
    parts.push(`Sheet: ${entry.sheetName}`);
  }
  if (entry.pageNumber != null) {
    parts.push(`Page ${entry.pageNumber}`);
  }
  if (entry.rowNumber != null) {
    parts.push(entry.kind === 'line' ? `Line ${entry.rowNumber}` : `Row ${entry.rowNumber}`);
  }
  return parts.join(' • ');
}

function resolveNumericColumn(headers, record, columnHint) {
  if (!headers || !record) {
    return null;
  }

  if (columnHint) {
    const synonyms = COLUMN_SYNONYMS[columnHint] || [columnHint];
    for (const header of headers) {
      const hLower = header.toLowerCase().replace(/_/g, ' ');
      if (synonyms.some((syn) => hLower.includes(syn))) {
        const val = parseNumericValue(record[header]);
        if (val !== null) {
          return { header, value: val };
        }
      }
    }
    return null;
  }

  for (const header of headers) {
    const hLower = header.toLowerCase();
    if (hLower.includes('id') || hLower.includes('year')) {
      continue;
    }
    const val = parseNumericValue(record[header]);
    if (val !== null) {
      return { header, value: val };
    }
  }
  return null;
}

function matchesDepartment(file, entry, departmentVariants) {
  if (!departmentVariants || departmentVariants.length === 0) {
    return true;
  }

  // Prefer checking a dedicated Department/Dept column if present
  if (entry.headers && entry.record) {
    const deptHeader = entry.headers.find((h) => /dept|department/i.test(h));
    if (deptHeader) {
      const deptVal = String(entry.record[deptHeader] ?? '').trim().toLowerCase();
      return departmentVariants.some(
        (alias) => deptVal === alias || new RegExp(`\\b${escapeRegExp(alias)}\\b`, 'i').test(deptVal)
      );
    }
  }

  const haystack = `${file.fileName} ${entry.sheetName || ''} ${entry.text || ''}`
    .replace(/_/g, ' ')
    .toLowerCase();
  return departmentVariants.some((alias) =>
    new RegExp(`\\b${escapeRegExp(alias)}\\b`, 'i').test(haystack)
  );
}

function matchesEntityHint(file, entry, entityHint) {
  if (!entityHint) {
    return true;
  }
  const haystack = `${file.path} ${entry.sheetName || ''} ${entry.text || ''}`
    .replace(/_/g, ' ')
    .toLowerCase();
  return haystack.includes(entityHint);
}

function compareNumericFilter(value, filter) {
  if (!filter) {
    return true;
  }
  if (filter.op === '>') return value > filter.value;
  if (filter.op === '>=') return value >= filter.value;
  if (filter.op === '<') return value < filter.value;
  if (filter.op === '<=') return value <= filter.value;
  if (filter.op === '=') return value === filter.value;
  return true;
}

function matchesRemainingKeywords(file, entry, parsed) {
  const remaining = (parsed.keywords || []).filter((kw) => {
    if (parsed.entityHint && kw === parsed.entityHint) return false;
    if (parsed.numericColumnHint && kw === parsed.numericColumnHint) return false;
    if (parsed.departmentVariants && parsed.departmentVariants.includes(kw)) return false;
    return true;
  });

  if (remaining.length === 0) {
    return true;
  }

  const haystack = `${file.path} ${entry.sheetName || ''} ${entry.text || ''}`
    .replace(/_/g, ' ')
    .toLowerCase();
  return remaining.every((kw) => haystack.includes(kw));
}

/**
 * Executes structured filtering and aggregation (MAX/MIN/comparisons/department)
 * across all indexed spreadsheet and CSV rows.
 */
function executeStructuredQuery(indexedFiles, parsed) {
  const candidates = [];
  let sawAnyTableRow = false;
  let sawDepartmentMatch = false;
  let sawNumericColumn = false;

  for (const file of indexedFiles) {
    for (const entry of file.entries || []) {
      if (entry.kind !== 'row' || !entry.record || !entry.headers) {
        continue;
      }
      sawAnyTableRow = true;

      if (!matchesEntityHint(file, entry, parsed.entityHint)) {
        continue;
      }

      if (!matchesDepartment(file, entry, parsed.departmentVariants)) {
        continue;
      }

      if (!matchesRemainingKeywords(file, entry, parsed)) {
        continue;
      }
      sawDepartmentMatch = true;

      let numericInfo = null;
      if (parsed.aggregation || parsed.numericFilter) {
        numericInfo = resolveNumericColumn(entry.headers, entry.record, parsed.numericColumnHint);
        if (!numericInfo) {
          continue;
        }
        sawNumericColumn = true;

        if (!compareNumericFilter(numericInfo.value, parsed.numericFilter)) {
          continue;
        }
      }

      candidates.push({
        file,
        entry,
        numericValue: numericInfo ? numericInfo.value : null,
        numericHeader: numericInfo ? numericInfo.header : null
      });
    }
  }

  if (candidates.length === 0) {
    let diagnostic = 'No matching structured records were found.';
    if (!sawAnyTableRow) {
      diagnostic = 'No spreadsheet or CSV rows are currently indexed.';
    } else if (parsed.departmentVariants.length > 0 && !sawDepartmentMatch) {
      diagnostic = `No records matched the requested department (${parsed.departmentVariants[0].toUpperCase()}).`;
    } else if ((parsed.aggregation || parsed.numericFilter) && !sawNumericColumn) {
      const colName = parsed.numericColumnHint || 'numeric';
      diagnostic = `Could not find a valid ${colName} column in the matching spreadsheet records.`;
    } else if (parsed.numericFilter) {
      diagnostic = `No records matched the condition (${parsed.numericColumnHint || 'value'} ${parsed.numericFilter.op} ${parsed.numericFilter.value}).`;
    }
    console.info(`[SearchEngine] Structured query returned 0 rows: ${diagnostic}`);
    return { results: [], diagnostic };
  }

  let selected = candidates;
  let matchLabel = 'Structured Filter';

  if (parsed.aggregation === 'MAX') {
    const maxVal = Math.max(...candidates.map((c) => c.numericValue));
    selected = candidates.filter((c) => c.numericValue === maxVal);
    matchLabel = `Highest (${selected[0].numericHeader}: ${maxVal})`;
  } else if (parsed.aggregation === 'MIN') {
    const minVal = Math.min(...candidates.map((c) => c.numericValue));
    selected = candidates.filter((c) => c.numericValue === minVal);
    matchLabel = `Lowest (${selected[0].numericHeader}: ${minVal})`;
  } else if (parsed.numericFilter) {
    selected.sort((a, b) => b.numericValue - a.numericValue);
    matchLabel = `Filter (${selected[0].numericHeader} ${parsed.numericFilter.op} ${parsed.numericFilter.value})`;
  }

  const grouped = new Map();
  const highlightList = [
    ...parsed.keywords,
    ...parsed.departmentVariants
  ].filter(Boolean);

  for (const item of selected) {
    const { file, entry } = item;
    if (!grouped.has(file.path)) {
      grouped.set(file.path, {
        fileName: file.fileName,
        folderPath: file.folderPath || file.path,
        path: file.path,
        fileType: file.fileType,
        score: 1000,
        matches: [],
        terms: highlightList
      });
    }
    grouped.get(file.path).matches.push({
      score: 1000,
      similarity: 1,
      matchType: matchLabel,
      kind: entry.kind,
      location: formatEntryLocation(entry),
      text: entry.text,
      headers: entry.headers,
      record: entry.record
    });
  }

  console.info(
    `[SearchEngine] Structured query matched ${selected.length} row(s) across ${grouped.size} file(s) [${matchLabel}].`
  );
  return { results: Array.from(grouped.values()), diagnostic: null };
}

function scoreExactEntry(entry, normalizedQuery, terms, wordBoundaryRegexes) {
  const rawText = entry.text || '';
  const normalizedText = rawText.replace(/_/g, ' ').toLowerCase();

  let score = entry.kind === 'header' ? 1 : 5;

  if (normalizedText.includes(normalizedQuery)) {
    score += 30;
  }

  if (entry.record) {
    const cellValues = Object.values(entry.record).map((v) => String(v ?? '').trim().toLowerCase());
    for (const val of cellValues) {
      if (!val) continue;
      if (val === normalizedQuery) {
        score += 100;
      } else if (terms.some((term) => val === term)) {
        score += 70;
      }
    }
  }

  for (let i = 0; i < terms.length; i += 1) {
    const term = terms[i];
    if (wordBoundaryRegexes[i].test(normalizedText)) {
      score += 20;
    } else if (normalizedText.includes(term)) {
      score += 8;
    }
  }

  return score;
}

/**
 * Hybrid search across the local index:
 * 1. Structured filtering & calculations (MAX/MIN/numeric comparisons/department)
 * 2. Exact ID and keyword search (with stop-word stripping)
 * 3. Semantic embedding-based cosine similarity
 */
export function searchIndexedFiles(indexedFiles, rawQuery, queryEmbedding = null) {
  const query = String(rawQuery ?? '').trim();
  if (!query) {
    return { results: [], diagnostic: null, parsed: null };
  }

  const parsed = parseNaturalLanguageQuery(query);

  // 1. Run structured operations when natural-language aggregation/filters are detected
  if (parsed.hasStructuredIntent) {
    const structured = executeStructuredQuery(indexedFiles, parsed);
    if (structured.results.length > 0 || parsed.aggregation || parsed.numericFilter) {
      return {
        results: structured.results,
        diagnostic: structured.diagnostic,
        parsed
      };
    }
  }

  // 2. Hybrid Exact/Keyword + Semantic Search
  const terms = parsed.keywords.length > 0
    ? Array.from(new Set(parsed.keywords))
    : Array.from(new Set(parsed.normalized.split(/\s+/).filter(Boolean)));

  const wordBoundaryRegexes = terms.map(
    (term) => new RegExp(`\\b${escapeRegExp(term)}\\b`, 'i')
  );

  const results = [];
  let highestSimilarity = 0;
  let semanticMatchCount = 0;

  for (const file of indexedFiles) {
    const fileNameLower = file.fileName.toLowerCase();
    const pathNormalized = file.path.replace(/_/g, ' ').toLowerCase();
    const fileMatchesAll = terms.length > 0 && terms.every((t) => pathNormalized.includes(t));

    const scoredMatches = [];

    for (const entry of file.entries || []) {
      const entryHaystack = [
        file.path,
        entry.sheetName || '',
        entry.text || ''
      ]
        .join(' ')
        .replace(/_/g, ' ')
        .toLowerCase();

      const exactMatch = terms.length > 0 && terms.every((term) => entryHaystack.includes(term));
      const similarity =
        queryEmbedding && entry.kind !== 'header' && Array.isArray(entry.embedding)
          ? cosineSimilarity(queryEmbedding, entry.embedding)
          : 0;

      if (similarity > highestSimilarity) {
        highestSimilarity = similarity;
      }

      const semanticMatch = similarity >= SEMANTIC_THRESHOLD;
      if (semanticMatch) {
        semanticMatchCount += 1;
      }

      if (!exactMatch && !semanticMatch) {
        continue;
      }

      const exactScore = exactMatch
        ? scoreExactEntry(entry, parsed.normalized, terms, wordBoundaryRegexes) + 50
        : 0;
      const semanticScore = Math.round(Math.max(0, similarity) * 100);
      const combinedScore = exactScore + semanticScore;

      let matchType = 'Exact';
      if (exactMatch && semanticMatch) {
        matchType = 'Exact + Semantic';
      } else if (!exactMatch && semanticMatch) {
        matchType = `Semantic (${Math.round(similarity * 100)}%)`;
      }

      scoredMatches.push({
        score: combinedScore,
        similarity,
        matchType,
        kind: entry.kind,
        location: formatEntryLocation(entry),
        text: entry.kind === 'row' ? entry.text : trimSnippetAroundMatch(entry.text, terms),
        headers: entry.headers || null,
        record: entry.record || null
      });
    }

    if (!fileMatchesAll && scoredMatches.length === 0) {
      continue;
    }

    scoredMatches.sort((a, b) => b.score - a.score);
    const topMatches = scoredMatches.slice(0, MAX_MATCHES_PER_FILE);

    let fileScore = topMatches.length > 0 ? topMatches[0].score : 0;
    fileScore += Math.min(topMatches.length * 4, 24);

    if (fileNameLower.includes(parsed.normalized)) {
      fileScore += 40;
    }
    for (const term of terms) {
      if (fileNameLower.includes(term)) {
        fileScore += 12;
      } else if (pathNormalized.includes(term)) {
        fileScore += 4;
      }
    }

    results.push({
      fileName: file.fileName,
      folderPath: file.folderPath || file.path,
      path: file.path,
      fileType: file.fileType,
      score: fileScore,
      matches: topMatches,
      terms
    });
  }

  results.sort((a, b) => b.score - a.score || a.path.localeCompare(b.path));

  if (queryEmbedding) {
    console.info(
      `[SearchEngine] Hybrid search complete: ${results.length} file(s), ${semanticMatchCount} semantic entry hit(s), max similarity=${highestSimilarity.toFixed(3)}.`
    );
  }

  return {
    results,
    diagnostic: results.length === 0
      ? `No relevant records found for "${query}" across your authorized files.`
      : null,
    parsed
  };
}
