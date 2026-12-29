// Smart local audio language preference + TMDB original_language fallback.
// Rule: ONLY persist a user's language choice when 2+ distinct languages were offered,
// so picking Japanese on a sub-only anime episode (dub delayed) never overwrites a real preference.

const AUDIO_PREF_KEY = 'ss_preferred_audio_lang_v1';

const LANG_NAME_MAP = {
  hi: 'hi', hin: 'hi', hindi: 'hi',
  en: 'en', eng: 'en', english: 'en',
  ja: 'ja', jpn: 'ja', jap: 'ja', japanese: 'ja',
  ta: 'ta', tam: 'ta', tamil: 'ta',
  te: 'te', tel: 'te', telugu: 'te',
  ml: 'ml', mal: 'ml', malayalam: 'ml',
  kn: 'kn', kan: 'kn', kannada: 'kn',
  ko: 'ko', kor: 'ko', korean: 'ko',
  es: 'es', spa: 'es', spanish: 'es',
  fr: 'fr', fre: 'fr', fra: 'fr', french: 'fr',
  de: 'de', ger: 'de', deu: 'de', german: 'de',
  ru: 'ru', rus: 'ru', russian: 'ru',
  zh: 'zh', chi: 'zh', zho: 'zh', chinese: 'zh',
  bn: 'bn', ben: 'bn', bengali: 'bn',
  pa: 'pa', pan: 'pa', punjabi: 'pa',
  mr: 'mr', mar: 'mr', marathi: 'mr'
};

export function normalizeAudioCode(raw) {
  const s = String(raw || '').trim().toLowerCase();
  if (!s || s === 'default' || s === 'und' || s === 'unknown') return '';
  if (LANG_NAME_MAP[s]) return LANG_NAME_MAP[s];
  for (const [k, v] of Object.entries(LANG_NAME_MAP)) {
    if (k.length >= 3 && s.includes(k)) return v;
  }
  if (/^[a-z]{2}$/.test(s)) return s;
  return s.slice(0, 2);
}

export function getSavedAudioPref() {
  try {
    return normalizeAudioCode(localStorage.getItem(AUDIO_PREF_KEY) || '');
  } catch {
    return '';
  }
}

/**
 * Persist user's preferred audio language locally ONLY when multiple distinct languages
 * were available in the menu (avoids overwriting preference on dub-delayed anime episodes).
 */
export function recordUserAudioChoice(langCode, availableDistinctLangCount = 0) {
  const code = normalizeAudioCode(langCode);
  if (!code) return false;
  if (Number(availableDistinctLangCount || 0) < 2) return false;
  try {
    localStorage.setItem(AUDIO_PREF_KEY, code);
    return true;
  } catch {
    return false;
  }
}

/**
 * Resolve default audio language for a title:
 *  1. User's saved preferred language (when set from a multi-language choice)
 *  2. Title's TMDB original_language
 *  3. 'hi' fallback (Indian catalog default)
 */
export function resolveDefaultAudioLang(originalLanguage = '') {
  const saved = getSavedAudioPref();
  if (saved) return saved;
  const orig = normalizeAudioCode(originalLanguage);
  if (orig) return orig;
  return 'hi';
}
