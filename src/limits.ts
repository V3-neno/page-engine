/** Every tunable number in the pipeline. Defaults were measured on a production corpus. */
export interface Limits {
  minSections: number;
  maxSections: number;
  /** Primary-source characters per outline section (thinner and the writer pads) */
  thinSectionChars: number;
  /** Below this share of source text, a section is written brief: restated, not expanded */
  briefSectionChars: number;

  outlineCharsPerSource: number;
  outlineTotalChars: number;
  sectionCharsPerSource: number;
  sectionTotalChars: number;

  /** Write + check attempts per section before it's dropped. The last attempt restates the source only. */
  maxPartAttempts: number;
  /** A section is rewritten when more than max(this, share × sentences) of its sentences are unsupported */
  maxUnsupportedPerPart: number;
  maxUnsupportedShare: number;
  minSectionChars: number;
  minArticleChars: number;
  /** Less source text than this in total and the writer can only pad: nothing is written */
  minSourceChars: number;
  /** Failed proofreading attempts per part before it's published unproofread (its facts are already checked) */
  maxProofAttempts: number;
  /**
   * Consecutive failed model calls (API errors, timeouts) on one outline or write step before
   * the job is refused. Without a cap, an error that always repeats (context too long, a
   * refusal raised as an error) leaves the job in progress forever. `force` retries it.
   */
  maxApiErrors: number;
  /** Related pages are given to the writer as sources only when the page's own sources are at least this long */
  relatedSourcesMinOwnChars: number;
  maxRelatedAsSources: number;
  /** Published length ≤ lengthFactor × own source chars + lengthHeadroom */
  lengthFactor: number;
  lengthHeadroom: number;

  proofread: boolean;
  /**
   * Links on the primary source that the page lost are added back under a links heading:
   * "same-site" (only links to the source's own site), "all", or "none". No model judges this
   * step, so "all" would also publish a link planted in a source page.
   */
  restoreLinks: "same-site" | "all" | "none";
  /**
   * After every section is checked, one call looks for facts in the sources the page left
   * out; the sections they belong to are rewritten once to include them (and checked again).
   */
  coverage: boolean;
  /** Most missing facts acted on per page */
  maxCoverageFacts: number;
  proofreadPieceChars: number;

  timeouts: { outline: number; write: number; check: number; proofreadPiece: number; coverage: number };
}

export const DEFAULT_LIMITS: Limits = {
  minSections: 3,
  maxSections: 12,
  thinSectionChars: 1_500,
  briefSectionChars: 1_200,
  outlineCharsPerSource: 7_000,
  outlineTotalChars: 60_000,
  sectionCharsPerSource: 16_000,
  sectionTotalChars: 36_000,
  maxPartAttempts: 3,
  maxUnsupportedPerPart: 3,
  maxUnsupportedShare: 0.25,
  minSectionChars: 200,
  minArticleChars: 400,
  minSourceChars: 1_200,
  maxProofAttempts: 2,
  maxApiErrors: 5,
  relatedSourcesMinOwnChars: 15_000,
  maxRelatedAsSources: 4,
  lengthFactor: 2,
  lengthHeadroom: 5_000,
  proofread: true,
  restoreLinks: "same-site",
  coverage: true,
  maxCoverageFacts: 8,
  proofreadPieceChars: 2_500,
  timeouts: { outline: 90_000, write: 90_000, check: 75_000, proofreadPiece: 90_000, coverage: 90_000 },
};

export function resolveLimits(overrides: Partial<Limits> = {}): Limits {
  return { ...DEFAULT_LIMITS, ...overrides, timeouts: { ...DEFAULT_LIMITS.timeouts, ...overrides.timeouts } };
}
