// Deterministic grounding: concrete tokens a reader would take as facts must appear in the
// sources. The model checker tends to accept an invented example ("`Crawl-delay: 10` would
// ask for 10 seconds", "`Googlebot` and `googlebot`") as a harmless illustration. This check
// doesn't judge: every number and every `code span` in a sentence must be found in the
// sources, or the sentence goes the same way as one the checker flagged.

import type { LanguagePack } from "../language/types.js";

/** A number, keeping digit groups together: "15 000", "1,500", "2.5". */
const NUMBER = /\d+(?:[   .,]\d+)*/g;
const CODE_SPAN = /`([^`\n]+)`/g;
/** Digits followed by x's as placeholders: "4xx" (HTTP status class), "20xx" (a decade) */
const RANGE_PATTERN = /(?<![\p{L}\p{N}])(\d+)([xX]+)(?![\p{L}\p{N}])/gu;
const LINK_TARGET = /\]\([^)]*\)/g;
const BARE_URL = /\bhttps?:\/\/\S+/g;

/** Digits only, without leading zeros: "15 000" → "15000", "05" → "5" */
const digits = (token: string) => token.replace(/\D/g, "").replace(/^0+(?=\d)/, "");

export interface UngroundedSentence {
  sentence: string;
  /** The numbers and code spans that weren't found in the sources */
  tokens: string[];
}

export type GroundingLanguage = Pick<LanguagePack, "numberWords">;

function sourceIndex(sources: { markdown: string; title?: string }[], lang: GroundingLanguage) {
  const text = sources.map((s) => `${s.title ?? ""}\n${s.markdown}`).join("\n");
  const lower = text.toLowerCase();
  const numbers = new Set<string>();
  for (const m of text.matchAll(NUMBER)) {
    numbers.add(digits(m[0]));
    // each group on its own too, so "15 000" in a source also grounds "15" and "000"-less forms
    for (const part of m[0].split(/[   .,]/)) if (part) numbers.add(digits(part));
  }
  // Numbers the sources write as words ("five days" grounds "5 days")
  const words = new Set(lower.split(/[^\p{L}]+/u));
  for (const [word, value] of Object.entries(lang.numberWords ?? {})) {
    if (words.has(word)) numbers.add(String(value));
  }
  return { numbers, plain: lower.replace(/`/g, "") };
}

/** Fenced code blocks, ``` to ```, exactly as they appear in the text. */
const FENCED_BLOCK = /^```[^\n]*\n[\s\S]*?^```[ \t]*$/gm;

export function codeBlocks(text: string): string[] {
  return [...text.matchAll(FENCED_BLOCK)].map((m) => m[0]);
}

/**
 * A flagged sentence that lies inside a code block stands for the whole block: removing one
 * line of a code sample leaves half a sample (a `User-agent: *` line with nothing under it).
 */
export function expandToCodeBlocks(text: string, flagged: string[]): string[] {
  const blocks = codeBlocks(text);
  const out = new Set<string>();
  for (const f of flagged) out.add(blocks.find((b) => b.includes(f.trim())) ?? f);
  // a block that covers another flagged entry makes that entry redundant
  return [...out].filter((f) => ![...out].some((o) => o !== f && o.startsWith("```") && o.includes(f)));
}

/**
 * Sentences of `text` (headings excluded) that contain a number or code span the sources
 * don't, and whole code blocks with a line the sources don't contain.
 */
export function ungroundedSentences(
  text: string,
  sources: { markdown: string; title?: string }[],
  lang: GroundingLanguage,
): UngroundedSentence[] {
  const index = sourceIndex(sources, lang);
  const out: UngroundedSentence[] = [];

  // A code block is a unit: every line of it must be in the sources
  for (const block of codeBlocks(text)) {
    const lines = block.split("\n").slice(1, -1).map((l) => l.trim()).filter(Boolean);
    const missing = lines.filter((l) => !index.plain.includes(l.toLowerCase()));
    if (missing.length) out.push({ sentence: block, tokens: missing.map((l) => `\`${l}\``) });
  }

  for (const line of text.replace(FENCED_BLOCK, "").split("\n")) {
    if (!line.trim() || /^#{1,6}\s/.test(line)) continue;
    // The list marker isn't part of the sentence (and "1." is the writer's own numbering)
    const body = line.replace(/^\s*(?:[-*]|\d+\.)\s+/, "");
    for (const sentence of body.split(/(?<=[.!?])\s+/)) {
      const tokens: string[] = [];
      for (const m of sentence.matchAll(CODE_SPAN)) {
        if (!index.plain.includes(m[1].trim().toLowerCase())) tokens.push(m[0]);
      }
      let prose = sentence.replace(CODE_SPAN, " ").replace(LINK_TARGET, "]").replace(BARE_URL, " ");
      // "4xx", "20xx": a range, not the number 4. Grounded when a source number fits it
      // (the source's "400–499" grounds "4xx"); otherwise reported as written.
      prose = prose.replace(RANGE_PATTERN, (whole, lead: string, xs: string) => {
        const fits = new RegExp(`^${lead}\\d{${xs.length}}$`);
        if (![...index.numbers].some((n) => fits.test(n))) tokens.push(whole);
        return " ";
      });
      for (const m of prose.matchAll(NUMBER)) {
        if (!index.numbers.has(digits(m[0]))) tokens.push(m[0]);
      }
      if (tokens.length) out.push({ sentence: sentence.trim(), tokens });
    }
  }
  return out;
}

/**
 * Numbers and code spans in the sources that appear nowhere in `text`: a cheap, exact hint
 * for the coverage check (a figure the page dropped). Link targets and URLs are ignored.
 */
export function missingSourceTokens(sources: { markdown: string }[], text: string, lang: GroundingLanguage): string[] {
  const page = sourceIndex([{ markdown: text }], lang);
  const out = new Set<string>();
  for (const s of sources) {
    const md = s.markdown.replace(FENCED_BLOCK, " ").replace(LINK_TARGET, "]").replace(BARE_URL, " ");
    for (const m of md.matchAll(CODE_SPAN)) if (!page.plain.includes(m[1].trim().toLowerCase())) out.add(m[0]);
    for (const m of md.replace(CODE_SPAN, " ").matchAll(NUMBER)) if (!page.numbers.has(digits(m[0]))) out.add(m[0].trim());
  }
  return [...out];
}
