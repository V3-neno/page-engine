import type { Source } from "../types.js";

/**
 * Everything language-specific: the prompts, and the patterns the deterministic guards
 * use on the model's output. Adding a language means writing one of these (see en.ts and
 * sv.ts) and pinning its patterns with tests, because the guards run after the fact-check
 * and nothing re-checks what they do.
 */
export interface LanguagePack {
  /** BCP 47 code, e.g. "en", "sv" */
  code: string;
  defaultAudience: string;

  prompts: {
    outline(o: { audience: string; minSections: number; maxSections: number }): string;
    outlineUser(o: { title: string; topic?: string; sourceBlock: string }): string;
    section(o: { audience: string }): string;
    sectionUser(o: {
      title: string;
      topic?: string;
      headings: string[];
      heading: string;
      covers: string;
      note: string;
      sourceBlock: string;
    }): string;
    intro(o: { audience: string }): string;
    introUser(o: { title: string; topic?: string; headings: string[]; sourceBlock: string }): string;
    check(): string;
    checkUser(o: { sourceBlock: string; text: string }): string;
    /** Header above one source in a prompt */
    sourceHeader(index: number, source: Source): string;
    /** Added to a section prompt when its share of the sources is short */
    briefNote(chars: number): string;
    /** Added to a section prompt on its last attempt, after two failed fact-checks */
    sourceOnlyNote: string;
    /** Heading above a job's brief in the outline and writer prompts */
    briefLabel: string;
    /** Finds facts in the sources the page leaves out. JSON: {"missing": [{"fact", "section"}]} */
    coverage(o: { audience: string; maxFacts: number }): string;
    coverageUser(o: {
      title: string;
      sourceBlock: string;
      sections: { number: number; heading: string; text: string }[];
      hints: string[];
    }): string;
    /** Added to a section prompt when the coverage check found facts this section must include */
    mustIncludeNote(facts: string[]): string;
    /** Proofreading prompt. Leave out to skip proofreading for this language. */
    proofread?: string;
  };

  /** Heading of the related-pages section */
  readMoreHeading: string;
  /** Heading of the section that restores links the primary source had and the article lost */
  linksHeading: string;

  /** A sentence about the article itself instead of the topic ("In this article we…"). Removed. */
  metaSentence: RegExp;
  /** A whole line that only pointed at a link the writer was not allowed to keep ("Read more on X."). Removed. */
  danglingPointer: RegExp;
  /** Lowercased start of a pointer line, so identical pointers are deduplicated however short */
  pointerKey: RegExp;
  /**
   * A whole reply sentence opening a section ("That is not true.") whose claim was removed.
   * Must only match a complete sentence followed by more text: phrases that take a complement
   * ("It is not true that X") must never match, or cutting them inverts the meaning.
   */
  danglingReply: RegExp;
  /** A heading that is a numbered step: "Step 2 …", "2. …". Keep the number to 1–2 digits so years don't match. */
  numberedHeading: RegExp;

  /**
   * Words a "typo fix" may never add, remove or swap, because a one-letter change flips the
   * meaning: modals, negation, limits, months, weekdays, number words. Required for proofreading.
   */
  protectedWords?: string[];
  /** Prefixes that negate a word ("legal" → "illegal"). A correction may not add or remove one. */
  negationPrefixes?: string[];
  /**
   * Number words and their values, lowercase ("five" → 5). The grounding check accepts a
   * digit in the text when the sources write that number as a word.
   */
  numberWords?: Record<string, number>;
}
