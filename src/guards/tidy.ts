// Deterministic checks and clean-up on composed text. No model calls, no I/O: these run
// after the fact-check and nothing re-checks their output, so every behaviour that could
// change meaning is pinned by tests (test/tidy.*.test.ts).

import type { LanguagePack } from "../language/types.js";

/** Compares text by its letters and digits only, in any script. */
export const textKey = (s: string) => s.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();

const HEADING = /^#{1,6}\s/;
const LIST_ITEM = /^\s*([-*]|\d+\.)\s+\S/;

/**
 * Sentence removal (fact-check, dedupe, meta-talk) can leave text that only made sense
 * next to what was removed:
 *  - a reply opening a section ("That is not true.") whose claim was removed. Only dropped
 *    right after a heading or at the very start; after a paragraph the claim may still be
 *    there and the reply is a real rebuttal. See `LanguagePack.danglingReply`.
 *  - a `###`+ subsection whose body is just its heading again (or nothing): the heading is
 *    dropped and any body stays as a plain paragraph.
 */
export function tidyAfterRemoval(article: string, lang: Pick<LanguagePack, "danglingReply">): string {
  const lines = article.split("\n");
  const prevContent = (i: number) => {
    for (let j = i - 1; j >= 0; j--) if (lines[j].trim()) return lines[j];
    return null;
  };

  const replied = lines.map((line, i) => {
    if (!line.trim() || HEADING.test(line) || /^\s*([-*]|\d+\.)\s/.test(line)) return line;
    const prev = prevContent(i);
    if (prev !== null && !HEADING.test(prev)) return line;
    return line.replace(lang.danglingReply, "");
  });

  const out: string[] = [];
  for (let i = 0; i < replied.length; i++) {
    const heading = replied[i].match(/^#{3,6}\s+(.*)$/);
    if (!heading) {
      out.push(replied[i]);
      continue;
    }
    let end = i + 1;
    while (end < replied.length && !HEADING.test(replied[end])) end++;
    const bodyKey = textKey(replied.slice(i + 1, end).join(" "));
    if (!bodyKey || bodyKey === textKey(heading[1])) continue; // drop the heading, keep the body lines
    out.push(replied[i]);
  }
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Removing a flagged sentence can cut a list down to one item, which then reads as a
 * complete (wrong) answer. A lead-in ending in ":" must be followed by at least two list
 * items, or by no list at all. Headings between the lead-in and the list are allowed.
 */
export function listsIntact(markdown: string): boolean {
  const lines = markdown.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (!/:\s*$/.test(lines[i]) || /^\s*(#|[-*]|\d+\.)/.test(lines[i])) continue;
    let j = i + 1;
    while (j < lines.length && (!lines[j].trim() || HEADING.test(lines[j]))) j++;
    if (j >= lines.length || !LIST_ITEM.test(lines[j])) continue;
    let items = 0;
    for (; j < lines.length && (LIST_ITEM.test(lines[j]) || !lines[j].trim()); j++) {
      if (LIST_ITEM.test(lines[j])) items++;
    }
    if (items < 2) return false;
  }
  return true;
}

/**
 * Sections are written separately, so the same source sentence (a page's lead, say) can
 * end up in several of them. Keep each long sentence, and each identical pointer line
 * ("Read more in …"), only where it first appears. List items are never removed: dropping
 * one from a list leaves the rest looking complete.
 */
export function dedupeSentences(article: string, lang: Pick<LanguagePack, "pointerKey">): string {
  const seen = new Set<string>();
  return article
    .split("\n")
    .map((line) => {
      if (HEADING.test(line) || LIST_ITEM.test(line)) return line;
      const sentences = line.split(/(?<=[.!?])\s+(?=[\p{Lu}\p{N}"*[])/u);
      const kept = sentences.filter((sentence) => {
        const k = textKey(sentence);
        if (k.length < 40 && !lang.pointerKey.test(k)) return true;
        if (seen.has(k)) return false;
        seen.add(k);
        return true;
      });
      return kept.length === 0 ? null : kept.join(" ");
    })
    .filter((line): line is string => line !== null)
    .filter((line) => !/^\s*(?:[-*]|\d+\.)\s*$/.test(line))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/**
 * Outline headings of sections that were dropped and are numbered ("Step 2 …", "2. …"). A
 * dropped numbered section leaves a hole readers see. Taken from the outline, because the
 * writer adds the step labels itself.
 */
export function droppedNumberedSections(
  headings: string[],
  dropped: boolean[],
  lang: Pick<LanguagePack, "numberedHeading">,
): string[] {
  return headings.filter((h, i) => dropped[i] && lang.numberedHeading.test(h));
}

const SOURCE_LINK = /(?<!!)\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g;

/** Canonical form for comparing links: no fragment, no trailing slash. */
function linkKey(url: string): string {
  try {
    const u = new URL(url);
    u.hash = "";
    return u.href.replace(/\/$/, "");
  } catch {
    return url;
  }
}

/**
 * The site a host belongs to, approximately: its last two labels, or three under a
 * two-part public suffix ("shop.example.co.uk" → "example.co.uk"). "www." is ignored.
 */
export function siteOf(hostname: string): string {
  const labels = hostname.toLowerCase().replace(/^www\./, "").split(".");
  const twoPart = labels.length >= 3 && labels.at(-1)!.length === 2 && /^(co|com|org|net|ac|gov|edu|or|ne)$/.test(labels.at(-2)!);
  return labels.slice(twoPart ? -3 : -2).join(".");
}

export type LinkRestore = "same-site" | "all" | "none";

/**
 * External links on the primary source that the article doesn't carry: the tool, the PDF
 * and the help page are how a reader acts on the text. The page's own URL and images are
 * left out, and each link appears once.
 *
 * `same-site` (the default) restores only links on the primary source's own site. This runs
 * without any model, so with `all` a link planted in a source page ("[exclusive offer](…)")
 * would be published as-is; `same-site` limits that to links the source's site itself made.
 */
export function missingSourceLinks(
  sourceMarkdown: string,
  ownUrl: string | undefined,
  article: string,
  scope: LinkRestore = "same-site",
): { text: string; url: string }[] {
  if (scope === "none") return [];
  const have = new Set([...article.matchAll(/\]\((https?:\/\/[^)\s]+)/g)].map((m) => linkKey(m[1])));
  const own = ownUrl ? linkKey(ownUrl) : null;
  let ownSite: string | null = null;
  try {
    ownSite = ownUrl ? siteOf(new URL(ownUrl).hostname) : null;
  } catch {
    ownSite = null;
  }
  if (scope === "same-site" && !ownSite) return [];
  const missing: { text: string; url: string }[] = [];
  for (const m of sourceMarkdown.matchAll(SOURCE_LINK)) {
    const key = linkKey(m[2]);
    if (key === own || have.has(key)) continue;
    if (scope === "same-site") {
      try {
        if (siteOf(new URL(m[2]).hostname) !== ownSite) continue;
      } catch {
        continue;
      }
    }
    have.add(key);
    missing.push({ text: m[1].trim(), url: m[2] });
  }
  return missing;
}

/** The section that carries links the article lost. Empty when there are none. */
export function linksSection(links: { text: string; url: string }[], heading: string): string {
  if (links.length === 0) return "";
  return `## ${heading}\n\n${links.map((l) => `- [${l.text}](${l.url})`).join("\n")}`;
}

/**
 * An article may be at most `factor` times its own source text plus `headroom` characters
 * (the headroom keeps a thin page from being refused for explaining itself). Related pages
 * don't count as source here: they are what makes an overview page balloon.
 */
export function lengthWithinSources(articleChars: number, ownSourceChars: number, factor = 2, headroom = 5_000): boolean {
  return articleChars <= factor * ownSourceChars + headroom;
}

const NUMBERED_ITEM = /^\s*(\d+)\.\s+\S/;

/**
 * True when a numbered list skips a number ("6." then "8."). A list is a run of numbered
 * lines; blank lines don't end it, a heading or a paragraph does.
 */
export function hasNumberedGap(markdown: string): boolean {
  let previous: number | null = null;
  for (const line of markdown.split("\n")) {
    const m = line.match(NUMBERED_ITEM);
    if (m) {
      const n = Number(m[1]);
      if (previous !== null && n !== previous + 1) return true;
      previous = n;
    } else if (line.trim() !== "") {
      previous = null;
    }
  }
  return false;
}

/**
 * Outline sections whose heading is the title of a related page are dropped: that page
 * covers it, and the read-more section links to it. Kept as they are if dropping them
 * would leave fewer than `minKept`. Exact titles only: the writer can still cover the same
 * subject under another heading, which is why related pages only become sources for pages
 * with enough text of their own (see `Limits.relatedSourcesMinOwnChars`).
 */
export function withoutSiblingSections<T extends { heading: string }>(
  sections: T[],
  siblingTitles: string[],
  minKept: number,
): T[] {
  const siblings = new Set(siblingTitles.map(textKey));
  const kept = sections.filter((s) => !siblings.has(textKey(s.heading)));
  return kept.length >= minKept ? kept : sections;
}

/** A heading line with no text ("## "): what's left when removal takes a heading's whole title. */
export function hasEmptyHeading(markdown: string): boolean {
  return markdown.split("\n").some((line) => /^#{1,6}[ \t]*$/.test(line));
}
