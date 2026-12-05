// The composition loop: one page, as many steps as the time budget allows.
//
//   outline → intro (write, check, proofread) → each section (write, check, proofread) → publish
//
// The draft is saved after every step, so a page can span several runs and a crash loses
// at most one model call. Every check fails safe: a page that doesn't pass is never
// published, and whatever was live before stays live.

import { randomUUID } from "node:crypto";
import { hostname } from "node:os";
import type { LanguagePack } from "./language/types.js";
import { resolveLimits, type Limits } from "./limits.js";
import { checkStep, coverageStep, outlineStep, proofreadPiece, splitIntoPieces, writeStep, type StepContext } from "./steps/steps.js";
import { expandToCodeBlocks, missingSourceTokens, ungroundedSentences } from "./guards/grounding.js";
import { allowedExternalUrls, introIsValid, postProcess, removeSentences } from "./guards/text.js";
import {
  dedupeSentences,
  droppedNumberedSections,
  hasEmptyHeading,
  hasNumberedGap,
  lengthWithinSources,
  linksSection,
  listsIntact,
  missingSourceLinks,
  tidyAfterRemoval,
  withoutSiblingSections,
} from "./guards/tidy.js";
import type {
  ComposeResult,
  Draft,
  DraftPart,
  Generate,
  GenerateResult,
  Hold,
  Job,
  PublishedArticle,
  Publisher,
  Role,
  Source,
  Store,
  UsageByRole,
} from "./types.js";
import { hash } from "./util/misc.js";

/** Bump when a change to the pipeline should recompose every page. */
export const ENGINE_VERSION = 1;

const JOB_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
/** How long past a step a lease stays, so saving after the deadline is still covered */
const LEASE_MARGIN_MS = 2 * 60_000;
/** Lease length for a run without a time budget; renewed after every step */
const OPEN_LEASE_MS = 30 * 60_000;
const HEADROOM_MS = 10_000;

export interface EngineOptions {
  generate: Generate;
  language: LanguagePack;
  store: Store;
  publisher: Publisher;
  limits?: Partial<Limits>;
  /** Identifies this process in leases. Defaults to host:pid:random. */
  owner?: string;
  /** Called for every event as it happens (the same events end up in the result) */
  onEvent?: (jobId: string, type: string, detail?: string) => void;
}

export interface ComposeOptions {
  /** Stop starting new steps after this long. The draft is saved; run again to continue. Default: no limit. */
  budgetMs?: number;
  /** Compose even when these exact inputs were already published, refused twice or held as thin */
  force?: boolean;
}

class LeaseLostError extends Error {}

function addUsage(into: UsageByRole, role: Role, r: GenerateResult) {
  const u = (into[role] ??= { inputTokens: 0, outputTokens: 0, calls: 0 });
  u.calls++;
  u.inputTokens += r.usage?.inputTokens ?? 0;
  u.outputTokens += r.usage?.outputTokens ?? 0;
}

export function createEngine(options: EngineOptions): Engine {
  return new Engine(options);
}

export class Engine {
  readonly limits: Limits;
  readonly owner: string;

  constructor(private readonly options: EngineOptions) {
    this.limits = resolveLimits(options.limits);
    this.owner = options.owner ?? `${hostname().slice(0, 40)}:${process.pid}:${randomUUID().slice(0, 8)}`;
  }

  /** The hash a job's inputs are remembered by. Changing any source, the related links or the language recomposes. */
  inputHash(job: Job): string {
    const lang = this.options.language;
    return hash(
      JSON.stringify({
        v: ENGINE_VERSION,
        lang: lang.code,
        title: job.title,
        topic: job.topic ?? null,
        audience: job.audience ?? null,
        brief: job.brief ?? null,
        sources: job.sources.map((s) => [s.title, s.url ?? null, s.internalPath ?? null, s.markdown]),
        related: (job.related ?? []).map((r) => [r.title, r.path, r.description ?? null]),
      }),
    );
  }

  async compose(job: Job, run: ComposeOptions = {}): Promise<ComposeResult> {
    if (!JOB_ID.test(job.id)) throw new Error(`invalid job id "${job.id}": use letters, digits, ".", "_" and "-"`);
    const own = job.sources.filter((s) => !s.internalPath);
    if (own.length === 0) throw new Error("a job needs at least one source without internalPath");

    const { store } = this.options;
    const L = this.limits;
    const inputHash = this.inputHash(job);
    const result: ComposeResult = { status: "in-progress", inputHash, steps: 0, usage: {}, generationIds: [], events: [], errors: [] };
    const event = (type: string, detail?: string) => {
      result.events.push(detail === undefined ? { type } : { type, detail });
      this.options.onEvent?.(job.id, type, detail);
    };

    // A budget no step fits into would return "in progress" forever without doing anything
    if (run.budgetMs !== undefined) {
      // The longest step plus its headroom must fit with time to spare, or no step ever starts
      const longest = Math.max(...Object.values(L.timeouts)) + 2 * HEADROOM_MS;
      if (!(run.budgetMs >= longest)) {
        throw new Error(`budgetMs must be at least ${longest} (the longest step's timeout plus headroom, with time to spare), got ${run.budgetMs}`);
      }
    }

    const isFinished = (h: Hold | null) => h?.inputHash === inputHash && h.kind !== "failed";
    const unchanged = (h: Hold) => {
      result.status = "unchanged";
      result.reason = `${h.kind}${h.reason ? `: ${h.reason}` : ""}`;
      return result;
    };
    // Cheap check before claiming, so finished jobs cost one read...
    const before = await store.getHold(job.id);
    if (isFinished(before) && !run.force) return unchanged(before!);

    const deadline = run.budgetMs !== undefined ? Date.now() + run.budgetMs : Number.POSITIVE_INFINITY;
    const leaseMs = run.budgetMs !== undefined ? run.budgetMs + LEASE_MARGIN_MS : OPEN_LEASE_MS;
    if (!(await store.claim(job.id, leaseMs, this.owner))) {
      result.status = "locked";
      event("locked");
      return result;
    }

    try {
      // ...and again after: another worker may have finished it in between
      const hold = await store.getHold(job.id);
      if (isFinished(hold) && !run.force) return unchanged(hold!);
      let draft = await store.getDraft(job.id);
      // A draft for these inputs is continued (also a forced run that was interrupted)
      if (!draft || draft.inputHash !== inputHash) draft = { inputHash };
      const saved = draft;
      // Usage is counted for this run, and in the draft so it adds up across runs
      const record = (role: Role, r: GenerateResult) => {
        addUsage(result.usage, role, r);
        addUsage((saved.usage ??= {}), role, r);
        if (r.generationId) {
          result.generationIds.push(r.generationId);
          (saved.generationIds ??= []).push(r.generationId);
        }
      };
      const ctx = {
        job,
        own,
        draft,
        hold,
        deadline,
        leaseMs,
        result,
        event,
        step: { generate: this.options.generate, lang: this.options.language, limits: L, audience: job.audience ?? this.options.language.defaultAudience, brief: job.brief, record } satisfies StepContext,
      };
      await this.run(ctx);
    } catch (err) {
      if (err instanceof LeaseLostError) {
        result.status = "locked";
        event("lease-lost");
      } else {
        throw err;
      }
    } finally {
      await store.release(job.id, this.owner).catch(() => {});
    }
    return result;
  }

  private async run(ctx: {
    job: Job;
    own: Source[];
    draft: Draft;
    hold: Hold | null;
    deadline: number;
    leaseMs: number;
    result: ComposeResult;
    event: (type: string, detail?: string) => void;
    step: StepContext;
  }): Promise<void> {
    const { job, own, draft, result, event, step } = ctx;
    const { store, publisher, language: lang } = this.options;
    const L = this.limits;

    const hasTimeFor = (ms: number) => Date.now() + ms < ctx.deadline;
    const signal = (capMs: number) => AbortSignal.timeout(Math.max(5_000, Math.min(capMs, ctx.deadline - Date.now() - 5_000)));
    // Renew the lease BEFORE every write: if it expired and another worker took the job,
    // this run stops without touching that worker's draft or hold
    const renew = async () => {
      if (!(await store.claim(job.id, ctx.leaseMs, this.owner))) throw new LeaseLostError();
    };
    const save = async () => {
      await renew();
      await store.saveDraft(job.id, draft);
    };
    const fail = async (reason: string) => {
      await renew();
      const prior = ctx.hold?.inputHash === draft.inputHash ? ctx.hold : null;
      // A forced run never downgrades a final hold for these inputs: a live page stays
      // "done", a twice-refused one stays "failed2"
      if (!prior || prior.kind === "failed") {
        // One retry per input (the model is nondeterministic), then hold until the inputs change
        await store.setHold(job.id, { kind: prior?.kind === "failed" ? "failed2" : "failed", inputHash: draft.inputHash, reason });
      }
      await store.clearDraft(job.id);
      result.status = "refused";
      result.reason = reason;
      event("refused", reason);
    };
    /** A failed model call. True when it was one too many and the job was refused. */
    const apiError = async (where: string, err: unknown, holder: { apiErrors?: number }): Promise<boolean> => {
      const message = (err as Error).message;
      result.errors.push(`${where}: ${message}`);
      holder.apiErrors = (holder.apiErrors ?? 0) + 1;
      if (holder.apiErrors >= L.maxApiErrors) {
        await fail(`${where} failed ${holder.apiErrors} times in a row: ${message}`);
        return true;
      }
      await save();
      return false;
    };

    // Related pages as sources only when the page has enough text of its own: on a small
    // page they are what makes the result too long, and it gets refused after it's paid for
    const ownChars = own.reduce((n, s) => n + s.markdown.length, 0);
    const relatedSources =
      ownChars >= L.relatedSourcesMinOwnChars
        ? job.sources.filter((s) => s.internalPath).slice(0, L.maxRelatedAsSources)
        : [];
    const sources = [...own, ...relatedSources];
    const primary = own[0];
    const related = job.related ?? [];

    // ── outline ──
    if (!draft.outline) {
      if (ownChars < L.minSourceChars) {
        await renew();
        await store.setHold(job.id, { kind: "thin", inputHash: draft.inputHash, reason: `${ownChars} characters of source text` });
        await store.clearDraft(job.id);
        result.status = "thin";
        result.reason = `only ${ownChars} characters of source text (minimum ${L.minSourceChars})`;
        event("thin", result.reason);
        return;
      }
      if (!hasTimeFor(L.timeouts.outline + HEADROOM_MS)) return;
      let outline;
      try {
        outline = await outlineStep(step, { title: job.title, topic: job.topic, sources, abortSignal: signal(L.timeouts.outline) });
      } catch (err) {
        await apiError("outline", err, draft);
        return; // retried next run, until maxApiErrors in a row
      }
      if (!outline) return fail("no usable outline");
      const sections = withoutSiblingSections(outline, related.map((r) => r.title), L.minSections);
      draft.apiErrors = undefined;
      draft.outline = sections;
      draft.parts = [{ attempts: 0 }, ...sections.map((): DraftPart => ({ attempts: 0 }))];
      result.steps++;
      await save();
      event("outlined", `${sections.length} sections`);
    }

    const outline = draft.outline;
    const parts = draft.parts!;
    const links = {
      primaryUrl: primary.url,
      allowedExternal: allowedExternalUrls(sources),
      allowedInternal: new Set(related.map((r) => r.path)),
    };
    const headings = outline.map((s) => `${s.heading} (${s.covers})`);
    const outlineSources = outline.map((s) => s.sources);

    const settled = () => parts.every((p) => p.dropped || (p.checked && p.proofread));
    // A failed attempt moves on to the next part; later passes retry it. Each part has at
    // most maxPartAttempts attempts, so this many passes settle every part (time permitting).
    for (let round = 0; round < 2; round++) {
    for (let pass = 0; pass <= L.maxPartAttempts && !settled(); pass++)
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (part.dropped || (part.checked && part.proofread)) continue;
      const section = i === 0 ? null : outline[i - 1];
      const label = section?.heading ?? "intro";
      const sourceIndexes = section ? section.sources : [...new Set([0, ...(outline[0]?.sources ?? [])])];
      const failedAttempt = async (why: string) => {
        part.attempts++;
        part.markdown = undefined;
        part.timeouts = 0;
        event("attempt-failed", `${label}: ${why}`);
        if (part.attempts >= L.maxPartAttempts) {
          if (part.fallback) {
            // A coverage rewrite that keeps failing: keep the version that already passed
            const fb = part.fallback;
            Object.assign(part, {
              markdown: fb.markdown,
              removed: fb.removed,
              removedLog: fb.removedLog,
              corrections: fb.corrections,
              checked: true,
              proofread: true,
              fallback: undefined,
              coverageFailed: true,
            });
            event("coverage-rewrite-failed", `${label}: kept the previous version`);
          } else {
            part.dropped = true;
            event("section-dropped", `${label}: ${why}`);
          }
        }
        await save();
      };

      // ── write ──
      if (!part.markdown) {
        if (!hasTimeFor(L.timeouts.write + HEADROOM_MS)) return;
        let text: string;
        try {
          text = await writeStep(step, {
            title: job.title,
            topic: job.topic,
            section,
            allHeadings: headings,
            sources,
            sourceIndexes,
            outlineSources,
            careful: part.attempts > 0,
            sourceOnly: section !== null && part.attempts === L.maxPartAttempts - 1,
            mustInclude: part.mustInclude,
            abortSignal: signal(L.timeouts.write),
          });
        } catch (err) {
          // API trouble: not counted against the section's attempts, but capped in a row
          await apiError(`write (${label})`, err, part);
          return;
        }
        part.apiErrors = undefined;
        let markdown = postProcess(text, links, lang);
        if (section) {
          if (!/^##\s/.test(markdown)) markdown = `## ${section.heading}\n\n${markdown.replace(/^#{2,6}\s.*\n+/, "")}`;
          if (markdown.length < L.minSectionChars) {
            await failedAttempt("too short");
            continue;
          }
        } else if (!introIsValid(markdown)) {
          await failedAttempt("invalid intro");
          continue;
        }
        part.markdown = markdown;
        result.steps++;
        await save();
        event("written", label);
      }

      // ── fact-check against exactly this part's sources ──
      if (!part.checked) {
        if (!hasTimeFor(L.timeouts.check + HEADROOM_MS)) return;
        const partSources = sourceIndexes.map((n) => sources[n]).filter(Boolean);
        let check: Awaited<ReturnType<typeof checkStep>>;
        try {
          check = await checkStep(step, { text: part.markdown!, sources: partSources, abortSignal: signal(L.timeouts.check) });
        } catch (err) {
          result.errors.push(`check: ${(err as Error).message}`);
          part.timeouts = (part.timeouts ?? 0) + 1;
          if (part.timeouts >= L.maxPartAttempts) await failedAttempt("the fact-check timed out repeatedly");
          else await save();
          return;
        }
        if (!check) {
          await failedAttempt("the fact-check gave no usable answer");
          continue;
        }
        // Numbers and code spans the sources don't contain: the model checker tends to wave
        // invented examples through as illustrations, so this part needs no judgement
        const strip = (s: string) => s.trim().replace(/[.!?]$/, "");
        const ungrounded = ungroundedSentences(part.markdown!, partSources, lang).filter(
          (g) => !check.unsupported.some((u) => strip(u).includes(strip(g.sentence)) || strip(g.sentence).includes(strip(u))),
        );
        for (const g of ungrounded) event("ungrounded", `${label}: ${g.tokens.join(", ")}`);
        const flagged = expandToCodeBlocks(part.markdown!, [...check.unsupported, ...ungrounded.map((g) => g.sentence)]);

        const sentenceCount = part.markdown!.split(/(?<=[.!?])\s+/).length;
        const allowed = Math.max(L.maxUnsupportedPerPart, Math.ceil(sentenceCount * L.maxUnsupportedShare));
        if (flagged.length > allowed) {
          await failedAttempt(`${flagged.length} unsupported claims`);
          continue;
        }
        const verified = removeSentences(part.markdown!, flagged);
        if (verified !== null && (!listsIntact(verified) || hasNumberedGap(verified))) {
          // A removal cut a list: rewrite rather than publish half a list
          await failedAttempt("a list lost items in the fact-check");
          continue;
        }
        if (verified === null || hasEmptyHeading(verified) || (section ? verified.length < L.minSectionChars : !introIsValid(verified))) {
          await failedAttempt("incomplete after the fact-check");
          continue;
        }
        part.markdown = verified;
        part.checked = true;
        part.removed = flagged.length;
        // Every removal is kept, so what was cut can be audited (a checker can remove true facts)
        part.removedLog = [
          ...check.unsupported.map((sentence) => ({ sentence, by: "checker" as const })),
          ...ungrounded.map((g) => ({ sentence: g.sentence, by: "grounding" as const })),
        ];
        for (const r of part.removedLog) event("removed", `${label} [${r.by}]: ${r.sentence}`);
        result.steps++;
        await save();
        event("checked", `${label}: ${flagged.length} removed${ungrounded.length ? ` (${ungrounded.length} ungrounded)` : ""}`);
      }

      // ── proofread: spelling and grammar only, applied by code under a guard ──
      // Piece by piece, saved after each, so a long part is never paid for twice
      if (!L.proofread || !lang.prompts.proofread || !lang.protectedWords || !lang.negationPrefixes) {
        part.proofread = true;
        await save();
        continue;
      }
      part.proofPieces ??= splitIntoPieces(part.markdown!, L.proofreadPieceChars);
      part.proofNext ??= 0;
      let gaveUp = false;
      while (part.proofNext < part.proofPieces.length) {
        if (!hasTimeFor(L.timeouts.proofreadPiece + HEADROOM_MS)) return;
        try {
          const { text, applied } = await proofreadPiece(step, part.proofPieces[part.proofNext], signal(L.timeouts.proofreadPiece));
          part.proofPieces[part.proofNext] = text;
          part.corrections = (part.corrections ?? 0) + applied;
          part.proofNext++;
          result.steps++;
          await save();
        } catch (err) {
          result.errors.push(`proofread (${label}): ${(err as Error).message}`);
          part.proofAttempts = (part.proofAttempts ?? 0) + 1;
          // Its facts are checked; after repeated failures a missed typo is the smaller risk
          gaveUp = part.proofAttempts >= L.maxProofAttempts;
          if (!gaveUp) await save();
          break; // a later pass (or run) continues from this piece
        }
      }
      if (gaveUp || part.proofNext >= part.proofPieces.length) {
        part.markdown = part.proofPieces.join("\n\n");
        part.proofPieces = undefined;
        part.proofNext = undefined;
        part.proofread = true;
        await save();
        if (gaveUp) event("proofread-skipped", label);
      }
    }

      if (!settled()) return;
      if (round > 0 || !L.coverage || draft.coverage?.done) break;

      // ── coverage: facts in the sources that the page leaves out ──
      if (!hasTimeFor(L.timeouts.coverage + HEADROOM_MS)) return;
      const live = parts.map((p, i) => ({ p, i })).filter(({ p, i }) => i > 0 && !p.dropped && p.markdown);
      const pageText = [parts[0].markdown ?? "", ...live.map(({ p }) => p.markdown!)].join("\n\n");
      let missing: { fact: string; section: number }[] | null;
      try {
        missing = await coverageStep(step, {
          title: job.title,
          sources: own,
          sections: live.map(({ p, i }, n) => ({ number: n + 1, heading: outline[i - 1].heading, text: p.markdown! })),
          // Figures and code from the sources that appear nowhere on the page, found by code
          hints: missingSourceTokens(own, pageText, lang).slice(0, 20),
          abortSignal: signal(L.timeouts.coverage),
        });
      } catch (err) {
        result.errors.push(`coverage: ${(err as Error).message}`);
        draft.coverageErrors = (draft.coverageErrors ?? 0) + 1;
        if (draft.coverageErrors < L.maxApiErrors) {
          await save();
          return;
        }
        missing = null; // give up on coverage; what is checked still publishes
      }
      if (!missing || missing.length === 0) {
        draft.coverage = { done: true, missing: [] };
        event("coverage", missing ? "nothing important missing" : "skipped: no usable answer");
        await save();
        break;
      }
      draft.coverage = { done: true, missing: missing.map((m) => ({ fact: m.fact, section: live[m.section - 1].i })) };
      const byPart = new Map<number, string[]>();
      for (const m of draft.coverage.missing) byPart.set(m.section, [...(byPart.get(m.section) ?? []), m.fact]);
      for (const [i, facts] of byPart) {
        const part = parts[i];
        part.fallback = { markdown: part.markdown!, removed: part.removed, removedLog: part.removedLog, corrections: part.corrections };
        Object.assign(part, {
          mustInclude: facts,
          markdown: undefined,
          checked: false,
          proofread: false,
          attempts: 0,
          timeouts: 0,
          proofAttempts: 0,
          proofPieces: undefined,
          proofNext: undefined,
          corrections: 0,
        });
      }
      for (const m of draft.coverage.missing) event("missing", `${outline[m.section - 1].heading}: ${m.fact}`);
      event("coverage", `${missing.length} missing fact(s); rewriting ${byPart.size} section(s)`);
      await save();
    }

    // ── publish: only once every part has passed or been dropped ──
    if (parts.some((p) => !p.dropped && !(p.checked && p.proofread))) return;
    const intro = parts[0];
    const done = parts.slice(1).filter((p) => p.checked && p.markdown);
    if (!intro.checked) return fail("the intro did not pass the fact-check");
    if (done.length < Math.max(2, Math.ceil(outline.length / 2))) {
      return fail(`only ${done.length} of ${outline.length} sections passed the fact-check`);
    }
    const dropped = droppedNumberedSections(
      outline.map((s) => s.heading),
      parts.slice(1).map((p) => Boolean(p.dropped)),
      lang,
    );
    if (dropped.length) return fail(`numbered sections missing: ${dropped.join(", ")}`);

    const readMore =
      related.length > 0
        ? `## ${lang.readMoreHeading}\n\n${related.map((r) => `- [${r.title}](${r.path})${r.description ? ` – ${r.description}` : ""}`).join("\n")}`
        : "";
    const body = [intro.markdown, ...done.map((s) => s.markdown)].join("\n\n");
    // Links the primary source has and the page lost (a tool, a PDF, a help page) go back in,
    // by default only those on the source's own site (no model judges this step)
    const linkBlock = linksSection(
      missingSourceLinks(primary.markdown, primary.url, `${body}\n\n${readMore}`, L.restoreLinks),
      lang.linksHeading,
    );
    const article = tidyAfterRemoval(dedupeSentences([body, linkBlock, readMore].filter(Boolean).join("\n\n"), lang), lang);

    if (article.length < L.minArticleChars) return fail(`too short (${article.length} characters)`);
    if (!lengthWithinSources(article.length, ownChars, L.lengthFactor, L.lengthHeadroom)) {
      return fail(`too long for its sources (${article.length} characters from ${ownChars})`);
    }
    // Safety net on the final text: dedupe and tidy run after the per-section checks
    if (!listsIntact(article)) return fail("a list lost items during assembly");
    if (hasNumberedGap(article)) return fail("a numbered list skips a number");
    if (hasEmptyHeading(article)) return fail("a heading has no text");

    const published: PublishedArticle = {
      id: job.id,
      title: job.title,
      markdown: article,
      inputHash: draft.inputHash,
      sources: sources.map((s) => ({ title: s.title, url: s.url, internalPath: s.internalPath })),
      removed: parts.flatMap((p, i) =>
        (p.dropped ? [] : (p.removedLog ?? [])).map((r) => ({ section: i === 0 ? "intro" : outline[i - 1].heading, ...r })),
      ),
      sections: parts
        .slice(1)
        .map((p, n) => ({ p, s: outline[n] }))
        .filter(({ p }) => p.checked && p.markdown)
        .map(({ s }) => ({ heading: s.heading, sources: s.sources })),
      missing: (draft.coverage?.missing ?? [])
        .filter((m) => parts[m.section].coverageFailed || parts[m.section].dropped)
        .map((m) => m.fact),
      usage: draft.usage ?? {},
      generationIds: draft.generationIds ?? [],
      stats: {
        sections: done.length,
        droppedSections: parts.filter((p) => p.dropped).length,
        removedSentences: parts.reduce((n, p) => n + (p.removed ?? 0), 0),
        corrections: parts.reduce((n, p) => n + (p.corrections ?? 0), 0),
        sourceChars: ownChars,
      },
      publishedAt: new Date(),
    };
    // Still ours? Another worker may have taken over while this one was assembling
    await renew();
    await publisher.publish(published);
    await store.setHold(job.id, { kind: "done", inputHash: draft.inputHash });
    await store.clearDraft(job.id);
    result.status = "published";
    result.article = published;
    event("published", `${published.stats.sections} sections, ${article.length} characters`);
  }
}
