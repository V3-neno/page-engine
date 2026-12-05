// The proofreader may only fix spelling and grammar, never meaning. Proofreading runs
// after the fact-check and nothing re-checks its output, so this guard is the only
// protection. A small edit distance alone is NOT enough: "June" → "July" or "CSN" → "CSV"
// is one letter.

import type { LanguagePack } from "../language/types.js";

export interface Correction {
  from: string;
  to: string;
}

export type GuardLanguage = Required<Pick<LanguagePack, "protectedWords" | "negationPrefixes">>;

function editDistance(a: string, b: string): number {
  const prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    let diag = prev[0];
    prev[0] = i;
    for (let j = 1; j <= b.length; j++) {
      const up = prev[j];
      prev[j] = Math.min(prev[j] + 1, prev[j - 1] + 1, diag + (a[i - 1] === b[j - 1] ? 0 : 1));
      diag = up;
    }
  }
  return prev[b.length];
}

const lettersOnly = (s: string) => s.toLowerCase().replace(/[^\p{L}]/gu, "");

/**
 * Short spans only; digits and link/markdown syntax untouched; protected words never
 * added, removed or swapped; no negation prefix added or removed; names and acronyms
 * untouched; word count ±1 and a small edit distance.
 */
export function isSafeCorrection(c: Correction, lang: GuardLanguage): boolean {
  const from = c.from.trim();
  const to = c.to.trim();
  if (!from || !to || from.length > 60 || to.length > 60) return false;
  if (/[[\]()#*_`|<>]|https?:/.test(from + to)) return false;
  const digits = (s: string) => (s.match(/\d+/g) ?? []).join(",");
  if (digits(from) !== digits(to)) return false;
  const tokens = (s: string) => s.toLowerCase().split(/\s+/);
  const fromTokens = tokens(from);
  const toTokens = tokens(to);

  // Meaning-carrying words: "can you" → "must you" is a small edit that turns a right into an obligation
  const protectedWords = [...new Set(lang.protectedWords.map(lettersOnly))].filter(Boolean);
  const count = (list: string[], w: string) => list.filter((t) => lettersOnly(t) === w).length;
  if (protectedWords.some((w) => count(fromTokens, w) !== count(toTokens, w))) return false;

  // "legal" → "illegal": a one- or two-letter negation
  const bare = (t: string) => t.replace(/[^\p{L}-]/gu, "");
  const negates = (a: string, b: string) => lang.negationPrefixes.some((p) => b === p + a);
  for (const f of fromTokens.map(bare)) {
    for (const t of toTokens.map(bare)) {
      if (f && t && (negates(f, t) || negates(t, f))) return false;
    }
  }

  // Names and acronyms are never typos to fix. A capital on the span's first word is
  // allowed (it may be a sentence start) unless the word is all caps.
  const caseTokens = (s: string) => s.split(/\s+/).map((t) => t.replace(/[^\p{L}\p{N}-]/gu, ""));
  const isName = (t: string, i: number) => /\p{Lu}.*\p{Lu}/u.test(t) || (i > 0 && /\p{Lu}/u.test(t));
  const names = (s: string) => caseTokens(s).filter(isName).sort().join(" ");
  if (names(from) !== names(to)) return false;

  // A doubled word ("the the" → "the") is always a safe fix
  const dedoubled = fromTokens.filter((t, i) => t !== fromTokens[i - 1]);
  if (dedoubled.join(" ") === toTokens.join(" ")) return true;

  if (Math.abs(fromTokens.length - toTokens.length) > 1) return false;
  return editDistance(from.toLowerCase(), to.toLowerCase()) <= Math.max(2, Math.ceil(from.length * 0.25));
}

/**
 * Applies safe corrections at word boundaries, each only when its `from` occurs exactly
 * once: the proofreader saw one spot, and a global replace would also rewrite the correct
 * occurrences.
 */
export function applyCorrections(
  markdown: string,
  corrections: Correction[],
  lang: GuardLanguage,
): { text: string; applied: number } {
  let text = markdown;
  let applied = 0;
  for (const c of corrections) {
    if (!isSafeCorrection(c, lang)) continue;
    const escaped = c.from.trim().replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    const pattern = new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, "gu");
    if ((text.match(pattern) ?? []).length !== 1) continue;
    text = text.replace(pattern, c.to.trim());
    applied++;
  }
  return { text, applied };
}
