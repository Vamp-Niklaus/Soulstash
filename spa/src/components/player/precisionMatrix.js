// Server Precision Matrix & Language Normalization helper.
//
// Tracks real-world playback success/failure per (providerId:serverId) locally so:
//   - Working servers rank higher automatically in Unified UI & auto-fallback
//   - Broken servers (e.g. Rozgarlelo startup-timeout) sink below working ones
//   - Snapshot is included in every coredump so we can inspect server reliability across devices
//
// Also normalizes language names/scripts (e.g. "हिन्दी" / "hin" / "hi" -> { code: 'hi', name: 'Hindi' })
// so the Audio menu never shows duplicate "Hindi" + "हिन्दी" entries without quality tags.

const STORAGE_KEY = 'ss_precision_matrix_v2';
const TITLE_STORAGE_KEY = 'ss_precision_titles_v1';

function readMatrix() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeMatrix(matrix) {
  try {
    const entries = Object.entries(matrix || {})
      .filter(([k]) => !/:extractor$/i.test(k))
      .sort((a, b) => (Number(b[1]?.updatedAt || 0) - Number(a[1]?.updatedAt || 0)))
      .slice(0, 120);
    localStorage.setItem(STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch { /* ignore quota */ }
}

function readTitleOutcomes() {
  try {
    const raw = localStorage.getItem(TITLE_STORAGE_KEY);
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

function writeTitleOutcomes(map) {
  try {
    const entries = Object.entries(map || {})
      .sort((a, b) => (Number(b[1]?.updatedAt || 0) - Number(a[1]?.updatedAt || 0)))
      .slice(0, 200);
    localStorage.setItem(TITLE_STORAGE_KEY, JSON.stringify(Object.fromEntries(entries)));
  } catch { /* ignore quota */ }
}

export function matrixPairKey(providerId, serverLabelOrId) {
  const p = String(providerId || 'unknown').toLowerCase().replace(/[^a-z0-9]+/g, '');
  const s = String(serverLabelOrId || 'main').toLowerCase().replace(/[^a-z0-9]+/g, '');
  return `${p}:${s}`;
}

/**
 * Records a per-server outcome:
 *   - 'ok' (or true): increments ok
 *   - 'empty': recorded separately, NEVER penalizes fail count
 *   - 'blocked' | 'timeout' | 'error' (or false): increments fail and sets lastError
 * Never records fake ':extractor' entries.
 */
export function recordServerOutcome(providerId, serverLabelOrId, statusOrOk, error = '', titleKey = '') {
  if (!providerId) return;
  const sClean = String(serverLabelOrId || '').toLowerCase().replace(/[^a-z0-9]+/g, '');
  if (!sClean || sClean === 'extractor') return;

  const status = typeof statusOrOk === 'string'
    ? statusOrOk.toLowerCase()
    : (statusOrOk ? 'ok' : 'error');

  const key = matrixPairKey(providerId, serverLabelOrId);
  const matrix = readMatrix();
  const cur = matrix[key] || { ok: 0, empty: 0, fail: 0, lastError: '', updatedAt: 0 };

  if (status === 'ok') {
    cur.ok = (Number(cur.ok) || 0) + 1;
  } else if (status === 'empty') {
    cur.empty = (Number(cur.empty) || 0) + 1;
  } else {
    cur.fail = (Number(cur.fail) || 0) + 1;
    cur.lastError = String(error || status || 'error').slice(0, 80);
  }
  cur.updatedAt = Date.now();
  matrix[key] = cur;
  writeMatrix(matrix);

  if (titleKey) {
    const tMap = readTitleOutcomes();
    tMap[`${titleKey}|${key}`] = { status, error: String(error || '').slice(0, 60), updatedAt: Date.now() };
    writeTitleOutcomes(tMap);
  }
}

export function getServerReliability(providerId, serverLabelOrId) {
  const key = matrixPairKey(providerId, serverLabelOrId);
  const entry = readMatrix()[key];
  if (!entry) return 0.55; // slightly optimistic default for untried servers
  const total = (Number(entry.ok) || 0) + (Number(entry.fail) || 0);
  if (total <= 0) return 0.55;
  // Smoothed win-rate (Laplace smoothing)
  return ((Number(entry.ok) || 0) + 1) / (total + 2);
}

export function getPrecisionSnapshot() {
  return readMatrix();
}

const LANG_MAP = [
  [/^(hi|hin|hindi|हिन्दी|हिंदी)$/i, { code: 'hi', name: 'Hindi' }],
  [/^(en|eng|english|inglés)$/i, { code: 'en', name: 'English' }],
  [/^(ta|tam|tamil|தமிழ்)$/i, { code: 'ta', name: 'Tamil' }],
  [/^(te|tel|telugu|తెలుగు)$/i, { code: 'te', name: 'Telugu' }],
  [/^(ml|mal|malayalam|മലയാളം)$/i, { code: 'ml', name: 'Malayalam' }],
  [/^(kn|kan|kannada|ಕನ್ನಡ)$/i, { code: 'kn', name: 'Kannada' }],
  [/^(bn|ben|bengali|বাংলা)$/i, { code: 'bn', name: 'Bengali' }],
  [/^(mr|mar|marathi|मराठी)$/i, { code: 'mr', name: 'Marathi' }],
  [/^(pa|pan|punjabi)$/i, { code: 'pa', name: 'Punjabi' }],
  [/^(es|spa|spanish|español)/i, { code: 'es', name: 'Spanish' }],
  [/^(pt|por|portuguese|português)/i, { code: 'pt', name: 'Portuguese' }],
  [/^(fr|fre|fra|french|français)/i, { code: 'fr', name: 'French' }],
  [/^(de|ger|deu|german|deutsch)/i, { code: 'de', name: 'German' }],
  [/^(it|ita|italian)/i, { code: 'it', name: 'Italian' }],
  [/^(ru|rus|russian)/i, { code: 'ru', name: 'Russian' }],
  [/^(ja|jpn|japanese|日本語)/i, { code: 'ja', name: 'Japanese' }],
  [/^(ko|kor|korean|한국어)/i, { code: 'ko', name: 'Korean' }],
  [/^(zh|zho|chi|chinese|mandarin)/i, { code: 'zh', name: 'Chinese' }],
  [/^(ar|ara|arabic|العربية)/i, { code: 'ar', name: 'Arabic' }],
  [/^(th|tha|thai)/i, { code: 'th', name: 'Thai' }],
  [/^(id|ind|indonesian)/i, { code: 'id', name: 'Indonesian' }],
  [/^(tr|tur|turkish)/i, { code: 'tr', name: 'Turkish' }],
  [/^(pl|pol|polish)/i, { code: 'pl', name: 'Polish' }],
  [/^(hu|hun|hungarian)/i, { code: 'hu', name: 'Hungarian' }]
];

export function normalizeLanguage(rawCode, rawName) {
  const nameTrim = String(rawName || '').trim();
  const codeTrim = String(rawCode || '').trim();
  for (const candidate of [nameTrim, codeTrim]) {
    if (!candidate) continue;
    for (const [re, out] of LANG_MAP) {
      if (re.test(candidate)) return out;
    }
  }
  const cleanName = nameTrim || codeTrim.toUpperCase() || 'Audio';
  const cleanCode = (codeTrim || cleanName).toLowerCase().slice(0, 3);
  return { code: cleanCode, name: cleanName };
}

export function isLanguageLabel(text) {
  const s = String(text || '').trim();
  if (!s) return false;
  return /^(english|hindi|हिन्दी|हिंदी|tamil|telugu|malayalam|kannada|spanish|french|german|portuguese|italian|russian|japanese|korean|chinese|arabic|indonesian|thai|turkish|polish|hungarian|bengali|marathi|punjabi|gujarati|urdu|filipino|vietnamese|original|dubbed|subbed)/i.test(s);
}
