// Pure rules about the outline: how many sections a source can support, and how much
// source text each section really has.

import type { OutlineSection } from "../types.js";

/**
 * A thin primary source (index 0) can't support many sections: nine sections drawing on
 * one 7k-character page get about 800 characters each, and the writer pads them until the
 * fact-check drops them. Sections that use only the primary source are capped at one per
 * `charsPerSection` by merging adjacent plain ones (never across a numbered step, so the
 * numbering can't gain a gap, and never by position, which put unrelated content under a step).
 */
export function capThinSections(
  sections: OutlineSection[],
  ownChars: number,
  charsPerSection: number,
  isNumbered: (heading: string) => boolean,
  /** Never merge below this many sections in total */
  minTotal = 1,
): OutlineSection[] {
  const allowed = Math.max(1, Math.floor(ownChars / charsPerSection));
  const out = sections.map((s) => ({ ...s, sources: [...s.sources] }));
  const onOwnPage = (s: OutlineSection) => s.sources.length === 1 && s.sources[0] === 0;
  const plain = (s: OutlineSection) => onOwnPage(s) && !isNumbered(s.heading);
  const ownCount = () => out.filter(onOwnPage).length;
  while (ownCount() > allowed && out.length > minTotal) {
    const at = out.findIndex((s, j) => j + 1 < out.length && plain(s) && plain(out[j + 1]));
    if (at < 0) break;
    out[at].covers = `${out[at].covers} ${out[at + 1].covers}`.trim();
    out.splice(at + 1, 1);
  }
  return out;
}

/**
 * How much source text a section really has: each source's length split between the
 * sections that use it. A 7k page used by eight sections gives each about 900 characters.
 */
export function sectionShare(
  sources: { markdown: string }[],
  sourceIndexes: number[],
  outlineSources: number[][],
): number {
  return sourceIndexes.reduce((sum, n) => {
    const users = Math.max(1, outlineSources.filter((ids) => ids.includes(n)).length);
    return sum + (sources[n]?.markdown.length ?? 0) / users;
  }, 0);
}
