// The model steps. Each is one short call with its own timeout; the engine decides when to
// run them and saves the result after each.

import type { LanguagePack } from "../language/types.js";
import type { Limits } from "../limits.js";
import type { Generate, GenerateRequest, GenerateResult, JsonSchema, OutlineSection, Role, Source } from "../types.js";
import { capThinSections, sectionShare } from "../guards/outline.js";
import { applyCorrections, type Correction } from "../guards/proofread-guard.js";
import { extractJson } from "../util/misc.js";

export interface StepContext {
  generate: Generate;
  lang: LanguagePack;
  limits: Limits;
  audience: string;
  /** The job's brief: how this kind of page is organised */
  brief?: string;
  /** Called with every completed model call, to count usage */
  record?: (role: Role, result: GenerateResult) => void;
}

/** One model call, normalised: always a GenerateResult, usage recorded. */
async function call(ctx: StepContext, request: GenerateRequest): Promise<GenerateResult> {
  const raw = await ctx.generate(request);
  const result: GenerateResult = typeof raw === "string" ? { text: raw } : { ...raw, text: raw.text ?? "" };
  ctx.record?.(request.role, result);
  return result;
}

/** The job's brief, appended to an outline or writer prompt (never to the checker's: it judges against sources only) */
const withBrief = (ctx: StepContext, prompt: string) =>
  ctx.brief ? `${prompt}\n\n${ctx.lang.prompts.briefLabel}\n${ctx.brief}` : prompt;

/** The structured answer when the generator gave one, otherwise the JSON in the text. */
function answerObject(result: GenerateResult): Record<string, unknown> | null {
  const o = result.object;
  if (o && typeof o === "object" && !Array.isArray(o)) return o as Record<string, unknown>;
  return extractJson(result.text);
}

const strict = (properties: Record<string, unknown>, required = Object.keys(properties)): JsonSchema => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

export const SCHEMAS = {
  outline: strict({
    sections: {
      type: "array",
      items: strict({
        heading: { type: "string" },
        covers: { type: "string" },
        sources: { type: "array", items: { type: "integer" } },
      }),
    },
  }),
  check: strict({ unsupported: { type: "array", items: { type: "string" } } }),
  proofread: strict({ corrections: { type: "array", items: strict({ from: { type: "string" }, to: { type: "string" } }) } }),
  coverage: strict({ missing: { type: "array", items: strict({ fact: { type: "string" }, section: { type: "integer" } }) } }),
} satisfies Record<string, JsonSchema>;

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

/**
 * How many sections the sources can carry: one per `thinSectionChars` of the page's own text,
 * plus one per related page, within the min and max. Told to the outline up front, so it
 * plans that many instead of being merged afterwards (merging keeps a heading that is
 * narrower than the merged content).
 */
export function sectionBudget(sources: Source[], limits: Limits): number {
  const ownChars = sources.filter((s) => !s.internalPath).reduce((n, s) => n + s.markdown.length, 0);
  const related = sources.filter((s) => s.internalPath).length;
  const budget = Math.ceil(ownChars / limits.thinSectionChars) + related;
  return Math.min(limits.maxSections, Math.max(limits.minSections, budget));
}

/** Plans the page. Null if the answer is unusable; throws on timeouts and API errors. */
export async function outlineStep(
  ctx: StepContext,
  input: { title: string; topic?: string; sources: Source[]; abortSignal?: AbortSignal },
): Promise<OutlineSection[] | null> {
  const { lang, limits } = ctx;
  const maxSections = sectionBudget(input.sources, limits);
  const result = await call(ctx, {
    role: "outline",
    instructions: lang.prompts.outline({ audience: ctx.audience, minSections: limits.minSections, maxSections }),
    prompt: withBrief(
      ctx,
      lang.prompts.outlineUser({
        title: input.title,
        topic: input.topic,
        sourceBlock: sourceBlock(lang, input.sources, undefined, limits.outlineCharsPerSource, limits.outlineTotalChars),
      }),
    ),
    schema: SCHEMAS.outline,
    abortSignal: input.abortSignal,
  });

  const parsed = answerObject(result);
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
  // Safety net when the model plans more than the budget: merge thin primary-source
  // sections, down to the minimum and never past it
  const capped = capThinSections(
    sections,
    input.sources[0]?.markdown.length ?? 0,
    limits.thinSectionChars,
    (h) => lang.numberedHeading.test(h),
    limits.minSections,
  );
  return capped.slice(0, maxSections);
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
    /** Facts the coverage check found missing, which this section must include */
    mustInclude?: string[];
    abortSignal?: AbortSignal;
  },
): Promise<string> {
  const { lang, limits } = ctx;
  const block = sourceBlock(lang, input.sources, input.sourceIndexes, limits.sectionCharsPerSource, limits.sectionTotalChars);
  const share = sectionShare(input.sources, input.sourceIndexes, input.outlineSources);
  const note =
    sectionNote(lang, limits, { isSection: input.section !== null, shareChars: share, sourceOnly: input.sourceOnly }) +
    (input.mustInclude?.length ? lang.prompts.mustIncludeNote(input.mustInclude) : "");

  const result = await call(ctx, {
    role: input.careful ? "rewrite" : "write",
    instructions: input.section ? lang.prompts.section({ audience: ctx.audience }) : lang.prompts.intro({ audience: ctx.audience }),
    prompt: withBrief(ctx, input.section
      ? lang.prompts.sectionUser({
          title: input.title,
          topic: input.topic,
          headings: input.allHeadings,
          heading: input.section.heading,
          covers: input.section.covers,
          note,
          sourceBlock: block,
        })
      : lang.prompts.introUser({ title: input.title, topic: input.topic, headings: input.allHeadings, sourceBlock: block })),
    abortSignal: input.abortSignal,
  });
  return result.text.trim();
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
  const result = await call(ctx, {
    role: "check",
    instructions: lang.prompts.check(),
    prompt: lang.prompts.checkUser({
      sourceBlock: sourceBlock(lang, input.sources, undefined, limits.sectionCharsPerSource, limits.sectionTotalChars),
      text: input.text,
    }),
    schema: SCHEMAS.check,
    abortSignal: input.abortSignal,
  });
  const parsed = answerObject(result);
  if (!parsed || !Array.isArray(parsed.unsupported)) return null;
  return { unsupported: parsed.unsupported.filter((s): s is string => typeof s === "string" && s.trim().length > 0) };
}

/**
 * Finds facts in the sources the page leaves out, and the section each belongs in.
 * `sections` are numbered from 1; `hints` are figures and code from the sources that the
 * page doesn't contain (found by code). Null if unusable; throws on timeouts and API errors.
 */
export async function coverageStep(
  ctx: StepContext,
  input: {
    title: string;
    sources: Source[];
    sections: { number: number; heading: string; text: string }[];
    hints: string[];
    abortSignal?: AbortSignal;
  },
): Promise<{ fact: string; section: number }[] | null> {
  const { lang, limits } = ctx;
  const result = await call(ctx, {
    role: "coverage",
    instructions: lang.prompts.coverage({ audience: ctx.audience, maxFacts: limits.maxCoverageFacts }),
    prompt: lang.prompts.coverageUser({
      title: input.title,
      sourceBlock: sourceBlock(lang, input.sources, undefined, limits.outlineCharsPerSource, limits.outlineTotalChars),
      sections: input.sections,
      hints: input.hints,
    }),
    schema: SCHEMAS.coverage,
    abortSignal: input.abortSignal,
  });
  const parsed = answerObject(result);
  if (!parsed || !Array.isArray(parsed.missing)) return null;
  const numbers = new Set(input.sections.map((s) => s.number));
  return (parsed.missing as { fact?: unknown; section?: unknown }[])
    .filter((m): m is { fact: string; section: number } => !!m && typeof m.fact === "string" && m.fact.trim() !== "" && Number.isInteger(m.section))
    .filter((m) => numbers.has(m.section))
    .slice(0, limits.maxCoverageFacts)
    .map((m) => ({ fact: m.fact.trim(), section: m.section }));
}

/** Splits text at paragraph breaks into pieces of at most about `pieceChars`: short proofreading calls finish reliably. */
export function splitIntoPieces(markdown: string, pieceChars: number): string[] {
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

/**
 * Proofreads one piece and applies only the corrections the guard accepts. The engine
 * saves after each piece, so a long part is never redone from the start. Throws on API
 * errors, timeouts and unusable answers.
 */
export async function proofreadPiece(
  ctx: StepContext,
  piece: string,
  abortSignal?: AbortSignal,
): Promise<{ text: string; applied: number; suggested: string[] }> {
  const { lang } = ctx;
  if (!lang.prompts.proofread || !lang.protectedWords || !lang.negationPrefixes) return { text: piece, applied: 0, suggested: [] };
  const result = await call(ctx, {
    role: "proofread",
    instructions: lang.prompts.proofread,
    prompt: piece,
    schema: SCHEMAS.proofread,
    abortSignal,
  });
  const parsed = answerObject(result);
  if (!parsed || !Array.isArray(parsed.corrections)) throw new Error("unusable proofreading answer");
  const found = (parsed.corrections as { from?: unknown; to?: unknown }[]).filter(
    (c): c is Correction => !!c && typeof c.from === "string" && typeof c.to === "string" && c.from !== c.to,
  );
  const fixed = applyCorrections(piece, found, { protectedWords: lang.protectedWords, negationPrefixes: lang.negationPrefixes });
  return { ...fixed, suggested: found.map((c) => `${c.from} → ${c.to}`) };
}
