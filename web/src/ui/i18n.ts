export type Locale = 'zh' | 'en';

export const STORAGE_LOCALE_KEY = 'sendany_locale';

function detectInitialLocale(): Locale {
  try {
    if (typeof window !== 'undefined' && typeof window.location?.search === 'string') {
      const langParam = new URLSearchParams(window.location.search).get('lang')?.trim().toLowerCase();
      if (langParam === 'en' || langParam === 'zh') {
        try {
          window.localStorage?.setItem(STORAGE_LOCALE_KEY, langParam);
        } catch {
          // ignore storage write failures
        }
        return langParam;
      }
    }
    if (typeof window !== 'undefined' && window.localStorage) {
      const saved = window.localStorage.getItem(STORAGE_LOCALE_KEY);
      if (saved === 'en' || saved === 'zh') {
        return saved;
      }
    }
    if (typeof navigator !== 'undefined' && typeof navigator.language === 'string' && navigator.language) {
      return navigator.language.toLowerCase().startsWith('zh') ? 'zh' : 'en';
    }
  } catch {
    // ignore detection errors in non-DOM runtimes
  }
  return 'zh';
}

let currentLocale: Locale = detectInitialLocale();
const listeners = new Set<(locale: Locale) => void>();

function syncDocumentLang(locale: Locale): void {
  if (typeof document !== 'undefined' && document.documentElement) {
    document.documentElement.lang = locale === 'en' ? 'en' : 'zh-CN';
  }
}

syncDocumentLang(currentLocale);

export function getLocale(): Locale {
  return currentLocale;
}

export function isEn(): boolean {
  return currentLocale === 'en';
}

export function setLocale(next: Locale): void {
  currentLocale = next;
  syncDocumentLang(next);
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(STORAGE_LOCALE_KEY, next);
    }
  } catch {
    // ignore storage errors
  }
  for (const fn of listeners) {
    fn(next);
  }
}

export function toggleLocale(): Locale {
  const next: Locale = currentLocale === 'zh' ? 'en' : 'zh';
  setLocale(next);
  return next;
}

export function onLocaleChange(fn: (locale: Locale) => void): () => void {
  listeners.add(fn);
  return () => listeners.delete(fn);
}

export function t(zh: string, en: string): string {
  return currentLocale === 'en' ? en : zh;
}

export function getTimeLocale(): string {
  return currentLocale === 'en' ? 'en-US' : 'zh-CN';
}

export function formatTransferTitle(
  isFolder: boolean,
  rootName: string | undefined,
  files: Array<{ name: string }>,
): string {
  const firstName = files[0]?.name ?? 'File';
  if (currentLocale === 'en') {
    if (isFolder && rootName) {
      return `${rootName} (${files.length} ${files.length === 1 ? 'file' : 'files'})`;
    }
    return files.length === 1 ? firstName : `${firstName} + ${files.length - 1} more`;
  }
  if (isFolder && rootName) {
    return `${rootName}（${files.length} 个文件）`;
  }
  return files.length === 1 ? firstName : `${firstName} 等 ${files.length} 个文件`;
}
