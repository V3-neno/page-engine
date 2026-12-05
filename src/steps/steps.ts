// The four model steps. Each is one short call with its own timeout; the engine decides
// when to run them and saves the result after each.

import type { LanguagePack } from "../language/types.js";
import type { Limits } from "../limits.js";
import type { Generate, OutlineSection, Source } from "../types.js";
import { capThinSections, sectionShare } from "../guards/outline.js";
import { applyCorrections, type Correction } from "../guards/proofread-guard.js";
import { extractJson } from "../util/misc.js";

export interface StepContext {
  generate: Generate;
  lang: LanguagePack;
  limits: Limits;
  audience: string;
}

/** Sources as one prompt block, each cut to `perSource` and all to `total` characters. */
export function sourceBlock(lang: LanguagePack, sources: Source[], indexes: number[] | undefined, perSource: number, total: number): string {
  let budget = total;
  const blocks: string[] = [];
  for (const i of indexes ?? sources.map((_, n) => n)) {
    const s = sources[i];
    if (!s) continue;
    const text = s.markdown.slice(0, Math.min(perSource, budget));
    if (!text) break;
    budget -= text.length;
    blocks.push(`${lang.prompts.sourceHeader(i, s)}\n\n${text}`);
  }
  return blocks.join("\n\n---\n\n");
}

/** Plans the page. Null if the answer is unusable; throws on timeouts and API errors. */
export async function outlineStep(
  ctx: StepContext,
  input: { title: string; topic?: string; sources: Source[]; abortSignal?: AbortSignal },
): Promise<OutlineSection[] | null> {
  const { lang, limits } = ctx;
  const text = await ctx.generate({
    role: "outline",
    instructions: lang.prompts.outline({ audience: ctx.audience, minSections: limits.minSections, maxSections: limits.maxSections }),
    prompt: lang.prompts.outlineUser({
      title: input.title,
      topic: input.topic,
      sourceBlock: sourceBlock(lang, input.sources, undefined, limits.outlineCharsPerSource, limits.outlineTotalChars),
    }),
    abortSignal: input.abortSignal,
  });

  const parsed = extractJson(text);
  if (!parsed || !Array.isArray(parsed.sections)) return null;
  const sections: OutlineSection[] = [];
  for (const raw of parsed.sections as { heading?: unknown; covers?: unknown; sources?: unknown }[]) {
    if (!raw || typeof raw.heading !== "string" || !raw.heading.trim()) continue;
    const idx = Array.isArray(raw.sources)
      ? raw.sources.filter((n): n is number => Number.isInteger(n) && n >= 0 && n < input.sources.length)
      : [];
    if (idx.length === 0) continue;
    sections.push({
      heading: raw.heading.replace(/^#+\s*/, "").trim(),
      covers: typeof raw.covers === "string" ? raw.covers.trim() : "",
      sources: [...new Set(idx)],
    });
  }
  if (sections.length < limits.minSections) return null;
  // The cap applies only if it leaves enough sections; a short page keeps its outline
  const capped = capThinSections(sections, input.sources[0]?.markdown.length ?? 0, limits.thinSectionChars, (h) =>
    lang.numberedHeading.test(h),
  );
  return (capped.length >= limits.minSections ? capped : sections).slice(0, limits.maxSections);
}

/** The extra instruction for a section prompt: source-only on the last attempt, brief for a thin source. */
export function sectionNote(lang: LanguagePack, limits: Limits, o: { isSection: boolean; shareChars: number; sourceOnly: boolean }): string {
  if (!o.isSection) return "";
  if (o.sourceOnly) return lang.prompts.sourceOnlyNote;
  if (o.shareChars < limits.briefSectionChars) return lang.prompts.briefNote(Math.round(o.shareChars));
  return "";
}

/** Writes one section, or the intro when `section` is null. Throws on timeouts and API errors. */
export async function writeStep(
  ctx: StepContext,
  input: {
    title: string;
    topic?: string;
    section: OutlineSection | null;
    allHeadings: string[];
    sources: Source[];
    sourceIndexes: number[];
    outlineSources: number[][];
    /** A rewrite after a failed fact-check */
    careful: boolean;
    sourceOnly: boolean;
    abortSignal?: AbortSignal;
  },
): Promise<string> {
  const { lang, limits } = ctx;
  const block = sourceBlock(lang, input.sources, input.sourceIndexes, limits.sectionCharsPerSource, limits.sectionTotalChars);
  const share = sectionShare(input.sources, input.sourceIndexes, input.outlineSources);
  const note = sectionNote(lang, limits, { isSection: input.section !== null, shareChars: share, sourceOnly: input.sourceOnly });

  const text = await ctx.generate({
    role: input.careful ? "rewrite" : "write",
    instructions: input.section ? lang.prompts.section({ audience: ctx.audience }) : lang.prompts.intro({ audience: ctx.audience }),
    prompt: input.section
      ? lang.prompts.sectionUser({
          title: input.title,
          topic: input.topic,
          headings: input.allHeadings,
          heading: input.section.heading,
          covers: input.section.covers,
          note,
          sourceBlock: block,
        })
      : lang.prompts.introUser({ title: input.title, topic: input.topic, headings: input.allHeadings, sourceBlock: block }),
    abortSignal: input.abortSignal,
  });
  return text.trim();
}

/**
 * Fact-checks a text against exactly its own sources, in a separate call from the writer.
 * Null if the answer is unusable (treat as "not verified"); throws on timeouts and API errors.
 */
export async function checkStep(
  ctx: StepContext,
  input: { text: string; sources: Source[]; abortSignal?: AbortSignal },
): Promise<{ unsupported: string[] } | null> {
  const { lang, limits } = ctx;
  const answer = await ctx.generate({
    role: "check",
    instructions: lang.prompts.check(),
    prompt: lang.prompts.checkUser({
      sourceBlock: sourceBlock(lang, input.sources, undefined, limits.sectionCharsPerSource, limits.sectionTotalChars),
      text: input.text,
    }),
    abortSignal: input.abortSignal,
  });
  const parsed = extractJson(answer);
  if (!parsed || !Array.isArray(parsed.unsupported)) return null;
  return { unsupported: parsed.unsupported.filter((s): s is string => typeof s === "string" && s.trim().length > 0) };
}

function splitIntoPieces(markdown: string, pieceChars: number): string[] {
  const pieces: string[] = [];
  let current = "";
  for (const para of markdown.split(/\n\n/)) {
    if (current && current.length + para.length + 2 > pieceChars) {
      pieces.push(current);
      current = para;
    } else {
      current = current ? `${current}\n\n${para}` : para;
    }
  }
  if (current) pieces.push(current);
  return pieces;
}

export class OutOfTimeError extends Error {
  constructor() {
    super("out of time");
  }
}

/**
 * Proofreads piece by piece and applies only the corrections the guard accepts. Throws
 * `OutOfTimeError` when the deadline leaves no room for the next piece, and an Error on
 * API errors or an unusable answer.
 */
export async function proofreadStep(
  ctx: StepContext,
  markdown: string,
  deadline: number,
): Promise<{ text: string; applied: number; suggested: string[] }> {
  const { lang, limits } = ctx;
  if (!lang.prompts.proofread || !lang.protectedWords || !lang.negationPrefixes) {
    return { text: markdown, applied: 0, suggested: [] };
  }
  const guard = { protectedWords: lang.protectedWords, negationPrefixes: lang.negationPrefixes };
  const pieces = splitIntoPieces(markdown, limits.proofreadPieceChars);
  const suggested: string[] = [];
  let applied = 0;
  for (let i = 0; i < pieces.length; i++) {
    const remaining = deadline - Date.now() - 5_000;
    if (remaining < 20_000) throw new OutOfTimeError();
    const answer = await ctx.generate({
      role: "proofread",
      instructions: lang.prompts.proofread,
      prompt: pieces[i],
      abortSignal: AbortSignal.timeout(Math.min(limits.timeouts.proofreadPiece, remaining)),
    });
    const parsed = extractJson(answer);
    if (!parsed || !Array.isArray(parsed.corrections)) throw new Error("unusable proofreading answer");
    const found = (parsed.corrections as { from?: unknown; to?: unknown }[]).filter(
      (c): c is Correction => !!c && typeof c.from === "string" && typeof c.to === "string" && c.from !== c.to,
    );
    const result = applyCorrections(pieces[i], found, guard);
    pieces[i] = result.text;
    applied += result.applied;
    suggested.push(...found.map((c) => `${c.from} → ${c.to}`));
  }
  return { text: pieces.join("\n\n"), applied, suggested };
}
