// The engine's data model. Everything the engine needs from the outside world
// (where text comes from, where drafts are kept, where pages go, which model
// writes) is one of the interfaces below, so the pipeline itself has no
// opinion about databases, CMSes or AI providers.

/** One piece of source text. The article may only say what its sources say. */
export interface Source {
  title: string;
  /** Where the text came from. Links in the article may only point at URLs that appear in the sources. */
  url?: string;
  /** The source text as markdown. */
  markdown: string;
  /**
   * Set when the source is another page of your own site (a related article). Its text
   * can inform the writer, it is linked by path, and it never counts toward the length
   * bound: related pages are what make an overview page balloon.
   */
  internalPath?: string;
}

/** A page of your own site, listed under the "read more" heading. */
export interface RelatedLink {
  title: string;
  /** A site-relative path, e.g. /guides/robots-txt */
  path: string;
  description?: string | null;
}

/** One page to compose. */
export interface Job {
  /** Stable id: letters, digits, `.`, `_` and `-`. Drafts and holds are stored under it. */
  id: string;
  title: string;
  /** Broader topic or category, given to the writer as context. */
  topic?: string;
  /** Who the page is for. Falls back to the language pack's default. */
  audience?: string;
  /** The first source without an `internalPath` is the primary page. */
  sources: Source[];
  related?: RelatedLink[];
}

export interface OutlineSection {
  heading: string;
  /** What the section must teach, in one sentence */
  covers: string;
  /** Indexes into the job's source list */
  sources: number[];
}

/** Progress on one part. Part 0 is the intro; part i is outline section i-1. */
export interface DraftPart {
  markdown?: string;
  attempts: number;
  timeouts?: number;
  checked?: boolean;
  proofread?: boolean;
  proofAttempts?: number;
  dropped?: boolean;
  /** Sentences the fact-check removed */
  removed?: number;
  /** What was removed, and by which check */
  removedLog?: RemovedSentence[];
  /** Proofreading corrections applied */
  corrections?: number;
  /** Consecutive failed model calls while writing (API errors, timeouts) */
  apiErrors?: number;
  /** Proofreading in progress: the part split into pieces, and the next piece to do */
  proofPieces?: string[];
  proofNext?: number;
}

/** Saved after every step, so a composition can stop at any point and continue later. */
export interface Draft {
  inputHash: string;
  /** Consecutive failed outline calls (API errors, timeouts) */
  apiErrors?: number;
  outline?: OutlineSection[];
  parts?: DraftPart[];
}

/**
 * What the engine remembers about a job's inputs once it has finished with them:
 *  - `done`: published for these inputs
 *  - `failed`: refused once; the next run tries again (the model is nondeterministic)
 *  - `failed2`: refused twice; held until the inputs change
 *  - `thin`: too little source text to write from; held until the inputs change
 */
export interface Hold {
  kind: "done" | "failed" | "failed2" | "thin";
  inputHash: string;
  reason?: string;
}

/** Where drafts, holds and per-job leases live. See stores/ for file and memory versions. */
export interface Store {
  getDraft(id: string): Promise<Draft | null>;
  saveDraft(id: string, draft: Draft): Promise<void>;
  clearDraft(id: string): Promise<void>;
  getHold(id: string): Promise<Hold | null>;
  setHold(id: string, hold: Hold | null): Promise<void>;
  /**
   * Claims the job for `ms`, or extends a claim `owner` already holds. False when another
   * owner holds a live claim. Two runs must never work on the same job at once: double
   * cost, and each overwrites the other's draft.
   */
  claim(id: string, ms: number, owner: string): Promise<boolean>;
  /** Frees a claim this owner holds. A claim that is never released simply expires. */
  release(id: string, owner: string): Promise<void>;
}

/** A sentence the fact-check removed: by the model checker, or by the deterministic grounding check. */
export interface RemovedSentence {
  sentence: string;
  by: "checker" | "grounding";
}

export interface PublishedArticle {
  id: string;
  title: string;
  markdown: string;
  inputHash: string;
  sources: { title: string; url?: string; internalPath?: string }[];
  /** Every sentence the checks removed, per section, for auditing */
  removed: { section: string; sentence: string; by: RemovedSentence["by"] }[];
  stats: {
    sections: number;
    droppedSections: number;
    removedSentences: number;
    corrections: number;
    sourceChars: number;
  };
  publishedAt: Date;
}

/** Where a finished page goes: files, a CMS, a database, a webhook. */
export interface Publisher {
  publish(article: PublishedArticle): Promise<void>;
}

/** Which step a model call is for, so each can use its own model and settings. */
export type Role = "outline" | "write" | "rewrite" | "check" | "proofread";

export interface GenerateRequest {
  role: Role;
  instructions: string;
  prompt: string;
  abortSignal?: AbortSignal;
}

/**
 * One model call: returns the model's text. Throw on API errors and timeouts (the step is
 * retried on a later run). See `aiSdkGenerator` for the AI SDK version.
 */
export type Generate = (request: GenerateRequest) => Promise<string>;

export interface ComposeEvent {
  type: string;
  detail?: string;
}

export type ComposeStatus =
  /** Passed every check and went to the publisher */
  | "published"
  /** Failed a check; nothing was published (the previous version, if any, stays) */
  | "refused"
  /** Too little source text; nothing was written */
  | "thin"
  /** Already finished for these exact inputs (pass `force` to compose anyway) */
  | "unchanged"
  /** Stopped before finishing (time budget or an API error); the draft is saved, run again to continue */
  | "in-progress"
  /** Another run holds this job */
  | "locked";

export interface ComposeResult {
  status: ComposeStatus;
  reason?: string;
  inputHash: string;
  article?: PublishedArticle;
  /** Model calls that completed a step in this run */
  steps: number;
  events: ComposeEvent[];
  errors: string[];
}
