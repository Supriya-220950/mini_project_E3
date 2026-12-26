const STOP_WORDS = new Set([
  'a', 'an', 'the', 'in', 'of', 'on', 'at', 'to', 'for', 'from', 'by', 'with',
  'show', 'find', 'get', 'list', 'give', 'me', 'tell', 'who', 'what', 'which',
  'is', 'are', 'was', 'were', 'details', 'detail', 'info', 'information', 'about',
  'record', 'records', 'row', 'rows', 'data', 'department', 'dept', 'all'
]);

const DEPARTMENT_GROUPS = [
  ['cse', 'cs', 'computer science', 'computer science and engineering', 'comp sci'],
  ['ece', 'electronics and communication', 'electronics and communication engineering', 'electronics'],
  ['eee', 'electrical and electronics', 'electrical engineering', 'electrical'],
  ['me', 'mech', 'mechanical', 'mechanical engineering'],
  ['ce', 'civil', 'civil engineering'],
  ['it', 'information technology'],
  ['math', 'mathematics'],
  ['geology']
];

const SALARY_KEYWORDS = [
  'paid', 'pay', 'salary', 'salaries', 'earn', 'earns', 'earning', 'earnings',
  'income', 'wage', 'wages', 'compensation', 'ctc', 'stipend'
];

const MAX_WORDS = ['highest', 'maximum', 'max', 'most', 'top', 'largest', 'biggest', 'best paid'];
const MIN_WORDS = ['lowest', 'minimum', 'min', 'least', 'smallest'];

/**
 * Parses a numeric cell string such as "$108,000" or "60000.5" into a finite number,
 * or returns null if the value is not purely numeric.
 */
export function parseNumericValue(raw) {
  if (typeof raw === 'number') {
    return Number.isFinite(raw) ? raw : null;
  }
  const str = String(raw ?? '').trim();
  if (!str) {
    return null;
  }
  // Reject values that look like IDs or ranges (e.g. "F102", "2025-2026")
  if (/[a-z]/i.test(str) || /^\d{4}-\d{4}$/.test(str)) {
    return null;
  }
  const cleaned = str.replace(/[$,\s₹€£]/g, '');
  if (!/^-?\d+(\.\d+)?$/.test(cleaned)) {
    return null;
  }
  const num = Number(cleaned);
  return Number.isFinite(num) ? num : null;
}

/**
 * Expands a department phrase or abbreviation into all equivalent aliases.
 */
export function expandDepartmentAliases(deptText) {
  const norm = deptText.trim().toLowerCase();
  if (!norm) {
    return [];
  }
  for (const group of DEPARTMENT_GROUPS) {
    if (group.includes(norm)) {
      return group;
    }
  }
  return [norm];
}

/**
 * Parses a natural-language or keyword query into structured intent and clean search terms.
 */
export function parseNaturalLanguageQuery(rawQuery) {
  const original = String(rawQuery ?? '').trim();
  const normalized = original
    .toLowerCase()
    .replace(/[?!.,;]+$/g, '')
    .replace(/\s+/g, ' ')
    .trim();

  let aggregation = null;
  if (MAX_WORDS.some((w) => new RegExp(`\\b${w}\\b`, 'i').test(normalized))) {
    aggregation = 'MAX';
  } else if (MIN_WORDS.some((w) => new RegExp(`\\b${w}\\b`, 'i').test(normalized))) {
    aggregation = 'MIN';
  }

  // Detect numeric comparison filters
  let numericFilter = null;
  const filterPatterns = [
    { op: '>=', regex: /\b(?:at least|greater than or equal to|>=)\s*[$₹€£]?\s*([\d,]+(?:\.\d+)?)/i },
    { op: '<=', regex: /\b(?:at most|less than or equal to|<=)\s*[$₹€£]?\s*([\d,]+(?:\.\d+)?)/i },
    { op: '>', regex: /(?:more than|greater than|above|over|exceeding|>)\s*[$₹€£]?\s*([\d,]+(?:\.\d+)?)/i },
    { op: '<', regex: /(?:less than|below|under|fewer than|<)\s*[$₹€£]?\s*([\d,]+(?:\.\d+)?)/i },
    { op: '=', regex: /(?:equal to|equals|=)\s*[$₹€£]?\s*([\d,]+(?:\.\d+)?)/i }
  ];

  for (const { op, regex } of filterPatterns) {
    const match = normalized.match(regex);
    if (match) {
      const value = parseNumericValue(match[1]);
      if (value !== null) {
        numericFilter = { op, value };
        break;
      }
    }
  }

  // Detect target numeric column hint
  let numericColumnHint = null;
  if (SALARY_KEYWORDS.some((w) => new RegExp(`\\b${w}\\b`, 'i').test(normalized))) {
    numericColumnHint = 'salary';
  } else {
    for (const colHint of ['age', 'gpa', 'cgpa', 'marks', 'score', 'experience', 'salary', 'pay']) {
      if (new RegExp(`\\b${colHint}\\b`, 'i').test(normalized)) {
        numericColumnHint = colHint;
        break;
      }
    }
  }

  // Detect department filter (check longer multi-word names first, then abbreviations)
  let departmentVariants = [];
  const allDeptTerms = DEPARTMENT_GROUPS.flat().sort((a, b) => b.length - a.length);
  for (const deptTerm of allDeptTerms) {
    const re = new RegExp(`\\b${deptTerm.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i');
    if (re.test(normalized)) {
      departmentVariants = expandDepartmentAliases(deptTerm);
      break;
    }
  }

  // Detect role/entity hint (faculty, student, employee)
  let entityHint = null;
  for (const role of ['faculty', 'student', 'employee', 'staff']) {
    if (new RegExp(`\\b${role}\\b`, 'i').test(normalized)) {
      entityHint = role;
      break;
    }
  }

  // Extract clean keywords (removing stop words & natural-language operators)
  const operatorWords = new Set([
    ...MAX_WORDS,
    ...MIN_WORDS,
    ...SALARY_KEYWORDS,
    'more', 'than', 'less', 'greater', 'above', 'over', 'below', 'under',
    'at', 'least', 'most', 'equal', 'equals', 'exceeding'
  ]);

  const rawTokens = normalized.split(/\s+/).filter(Boolean);
  const keywords = rawTokens.filter(
    (token) => !STOP_WORDS.has(token) && !operatorWords.has(token)
  );

  // Detect explicit alphanumeric IDs like F102, STU-408, EMP-1042
  const idMatch = original.match(/\b([A-Za-z]{1,6}[-_]?\d{2,6})\b/);
  const explicitId = idMatch ? idMatch[1] : null;

  const hasStructuredIntent = Boolean(aggregation || numericFilter || departmentVariants.length > 0);

  return {
    original,
    normalized,
    aggregation,
    numericFilter,
    numericColumnHint,
    departmentVariants,
    entityHint,
    keywords,
    explicitId,
    hasStructuredIntent
  };
}
