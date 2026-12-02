/**
 * On-device text matching for Contacts and Search. Pure functions only: nothing here stores, logs or sends text.
 * Matching ignores case and Latin accents ("José" matches "jose"); Bangla and emoji are compared as written.
 */

/** Combining accents that are dropped for matching. Bangla vowel signs and the nukta are outside these blocks and are kept. */
const ACCENTS = /[\u0300-\u036F\u1AB0-\u1AFF\u1DC0-\u1DFF\u20D0-\u20FF\uFE20-\uFE2F]/g;
/** Bidi overrides and isolates, marks, line separators, other invisible format characters. ZWJ and ZWNJ stay (emoji, Bangla). */
const INVISIBLE = /(?![\u200C\u200D])[\p{Cf}]/gu;
const CONTROL = /[\p{Cc}\u2028\u2029]+/gu;

/** One display line: no control, bidi or other invisible format characters; whitespace collapsed. */
export const cleanLine = (value: string): string => value.replace(CONTROL, ' ').replace(INVISIBLE, '').replace(/\s+/g, ' ').trim();

export interface FoldedText {
  /** Lower case, accents removed. */
  text: string;
  /** For each UTF-16 unit of `text`, the index in the source string of the character it came from. */
  map: ArrayLike<number>;
}

/** Folds one character at a time so every match maps back to the original string for highlighting. */
export const foldWithMap = (value: string): FoldedText => {
  let text = '';
  const map: number[] = [];
  let at = 0;
  for (const char of value) {
    const folded = char.normalize('NFD').replace(ACCENTS, '').toLowerCase();
    text += folded;
    for (let unit = 0; unit < folded.length; unit += 1) map.push(at);
    at += char.length;
  }
  return { text, map };
};

/** The folded form used to compare a query with text. */
export const foldText = (value: string): string => foldWithMap(cleanLine(value)).text;

export type Range = readonly [start: number, end: number];

/** Every non-overlapping match of an already folded needle, as ranges in the source string. */
export const matchRanges = (source: string, folded: FoldedText, needle: string, limit = 50): Range[] => {
  if (!needle) return [];
  const ranges: Range[] = [];
  let from = 0;
  while (ranges.length < limit) {
    const hit = folded.text.indexOf(needle, from);
    if (hit < 0) break;
    const last = hit + needle.length - 1;
    const start = folded.map[hit];
    const lastSource = folded.map[last];
    const end = lastSource + (source.codePointAt(lastSource)! > 0xffff ? 2 : 1);
    ranges.push([start, end]);
    from = hit + needle.length;
  }
  return ranges;
};

/** True for characters that must stay attached to the one before (combining marks, ZWJ/ZWNJ, variation selectors, low surrogates). */
const clings = (char: string | undefined): boolean => !!char && /[\p{M}\u200C\u200D\uFE0E\uFE0F\udc00-\udfff]/u.test(char);
const joins = (char: string | undefined): boolean => char === '\u200D' || char === '\u200C';

export interface Snippet { text: string; ranges: Range[] }

/**
 * About `width` characters around the first match, cut on word edges where it can and never inside a character,
 * an emoji sequence or a Bangla syllable sign. Every match inside the cut is returned for highlighting.
 */
export const snippetAround = (source: string, ranges: readonly Range[], width = 40): Snippet => {
  if (!ranges.length || source.length <= width) return { text: source, ranges: ranges.filter(([, end]) => end <= source.length) };
  const [first, firstEnd] = ranges[0];
  const room = Math.max(0, width - (firstEnd - first));
  let start = Math.max(0, first - Math.floor(room / 2));
  let end = Math.min(source.length, start + Math.max(width, firstEnd - first));
  start = Math.max(0, Math.min(start, end - width));
  // Prefer to begin and end at a space when one is close by.
  if (start > 0) { const space = source.indexOf(' ', start); if (space >= 0 && space < first && space - start <= 8) start = space + 1; }
  if (end < source.length) { const space = source.lastIndexOf(' ', end); if (space > firstEnd && end - space <= 8) end = space; }
  while (start > 0 && (clings(source[start]) || joins(source[start - 1]))) start -= 1;
  while (end < source.length && (clings(source[end]) || joins(source[end - 1]))) end += 1;
  const lead = start > 0 ? '…' : '';
  const text = `${lead}${source.slice(start, end).trim()}${end < source.length ? '…' : ''}`;
  const trimmedLead = source.slice(start, end).length - source.slice(start, end).trimStart().length;
  const shift = lead.length - start - trimmedLead;
  return { text, ranges: ranges.filter(([from, to]) => from >= start + trimmedLead && to <= end).map(([from, to]) => [from + shift, to + shift] as const) };
};
