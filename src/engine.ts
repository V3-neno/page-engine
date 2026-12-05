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
import {
  checkStep,
  OutOfTimeError,
  outlineStep,
  proofreadStep,
  writeStep,
  type StepContext,
} from "./steps/steps.js";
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
  Hold,
  Job,
  PublishedArticle,
  Publisher,
  Source,
  Store,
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
    const result: ComposeResult = { status: "in-progress", inputHash, steps: 0, events: [], errors: [] };
    const event = (type: string, detail?: string) => {
      result.events.push(detail === undefined ? { type } : { type, detail });
      this.options.onEvent?.(job.id, type, detail);
    };

    const hold = await store.getHold(job.id);
    const finished = hold?.inputHash === inputHash && hold.kind !== "failed";
    if (finished && !run.force) {
      result.status = "unchanged";
      result.reason = `${hold.kind}${hold.reason ? `: ${hold.reason}` : ""}`;
      return result;
    }

    const deadline = run.budgetMs ? Date.now() + run.budgetMs : Number.POSITIVE_INFINITY;
    const leaseMs = Number.isFinite(deadline) ? run.budgetMs! + LEASE_MARGIN_MS : OPEN_LEASE_MS;
    if (!(await store.claim(job.id, leaseMs, this.owner))) {
      result.status = "locked";
      event("locked");
      return result;
    }

    try {
      let draft = await store.getDraft(job.id);
      // A draft for these inputs is continued (also a forced run that was interrupted)
      if (!draft || draft.inputHash !== inputHash) draft = { inputHash };
      const ctx = {
        job,
        own,
        draft,
        hold,
        deadline,
        leaseMs,
        result,
        event,
        step: { generate: this.options.generate, lang: this.options.language, limits: L, audience: job.audience ?? this.options.language.defaultAudience } satisfies StepContext,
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
    // Renew the lease BEFORE writing: if it expired and another worker took the job, this
    // run stops without overwriting that worker's draft
    const save = async () => {
      if (!(await store.claim(job.id, ctx.leaseMs, this.owner))) throw new LeaseLostError();
      await store.saveDraft(job.id, draft);
    };
    const fail = async (reason: string) => {
      // One retry per input (the model is nondeterministic), then hold until the inputs change
      const kind = ctx.hold?.kind === "failed" && ctx.hold.inputHash === draft.inputHash ? "failed2" : "failed";
      await store.setHold(job.id, { kind, inputHash: draft.inputHash, reason });
      await store.clearDraft(job.id);
      result.status = "refused";
      result.reason = reason;
      event("refused", reason);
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
        result.errors.push(`outline: ${(err as Error).message}`);
        return; // retried next run
      }
      if (!outline) return fail("no usable outline");
      const sections = withoutSiblingSections(outline, related.map((r) => r.title), L.minSections);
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
          part.dropped = true;
          event("section-dropped", `${label}: ${why}`);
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
            abortSignal: signal(L.timeouts.write),
          });
        } catch (err) {
          result.errors.push(`write: ${(err as Error).message}`);
          return; // API trouble: retried next run, not counted against the section
        }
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
        const sentenceCount = part.markdown!.split(/(?<=[.!?])\s+/).length;
        const allowed = Math.max(L.maxUnsupportedPerPart, Math.ceil(sentenceCount * L.maxUnsupportedShare));
        if (check.unsupported.length > allowed) {
          await failedAttempt(`${check.unsupported.length} unsupported claims`);
          continue;
        }
        const verified = removeSentences(part.markdown!, check.unsupported);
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
        part.removed = check.unsupported.length;
        result.steps++;
        await save();
        event("checked", `${label}: ${check.unsupported.length} removed`);
      }

      // ── proofread: spelling and grammar only, applied by code under a guard ──
      if (!L.proofread || !lang.prompts.proofread) {
        part.proofread = true;
        await save();
        continue;
      }
      if (!hasTimeFor(L.timeouts.proofreadPiece + HEADROOM_MS)) return;
      try {
        const { text, applied } = await proofreadStep(step, part.markdown!, ctx.deadline);
        part.markdown = text;
        part.corrections = applied;
        part.proofread = true;
        result.steps++;
      } catch (err) {
        if (err instanceof OutOfTimeError) return; // not a failure: continue next run
        result.errors.push(`proofread: ${(err as Error).message}`);
        part.proofAttempts = (part.proofAttempts ?? 0) + 1;
        // Its facts are checked; a missed typo is minor
        if (part.proofAttempts >= L.maxProofAttempts) part.proofread = true;
      }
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
    // Links the primary source has and the page lost (a tool, a PDF, a help page) go back in
    const linkBlock = linksSection(missingSourceLinks(primary.markdown, primary.url, `${body}\n\n${readMore}`), lang.linksHeading);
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
      stats: {
        sections: done.length,
        droppedSections: parts.filter((p) => p.dropped).length,
        removedSentences: parts.reduce((n, p) => n + (p.removed ?? 0), 0),
        corrections: parts.reduce((n, p) => n + (p.corrections ?? 0), 0),
        sourceChars: ownChars,
      },
      publishedAt: new Date(),
    };
    await publisher.publish(published);
    await store.setHold(job.id, { kind: "done", inputHash: draft.inputHash });
    await store.clearDraft(job.id);
    result.status = "published";
    result.article = published;
    event("published", `${published.stats.sections} sections, ${article.length} characters`);
  }
}
