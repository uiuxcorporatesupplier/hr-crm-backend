const MAX_PREFIX = 24;
const MAX_TOKENS = 300;

export const normalizeSearch = (value: string) => value.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim().slice(0, MAX_PREFIX).trimEnd();

/**
 * Firestore has no text search, so each record stores prefixes starting at every word.
 * "Asha Rao" matches "ash", "rao" and "asha r" with one indexed array-contains filter.
 */
export function searchTokens(...values: (string | null | undefined)[]): string[] {
  const tokens = new Set<string>();
  const add = (text: string) => { for (let i = 1; i <= Math.min(text.length, MAX_PREFIX); i++) if (tokens.size < MAX_TOKENS) tokens.add(text.slice(0, i).trimEnd()); };
  for (const value of values) {
    if (!value) continue;
    const text = value.toLowerCase().normalize('NFKD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim();
    const words = text.split(' ').slice(0, 6);
    words.forEach((_, i) => add(words.slice(i).join(' ')));
    const digits = text.replace(/\D/g, '');
    if (digits.length >= 6 && digits !== text) add(digits);
  }
  return [...tokens];
}
