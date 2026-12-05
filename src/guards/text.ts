// Clean-up of one model answer before it's checked, and deterministic removal of the
// sentences the fact-check flags.

import type { LanguagePack } from "../language/types.js";
import type { Source } from "../types.js";
import { canonicalUrl } from "../util/misc.js";

export interface LinkPolicy {
  /** The primary source's URL: relative links resolve against it, and the page never links to it */
  primaryUrl?: string;
  /** Canonical external URLs the sources contain */
  allowedExternal: Set<string>;
  /** Site-relative paths of related pages */
  allowedInternal: Set<string>;
}

/** Every URL that appears in the sources, plus the sources' own URLs. */
export function allowedExternalUrls(sources: Source[]): Set<string> {
  const allowed = new Set<string>();
  const add = (url: string) => {
    try {
      allowed.add(canonicalUrl(new URL(url)));
    } catch {
      // not an absolute URL
    }
  };
  for (const s of sources) {
    if (s.url) add(s.url);
    for (const m of s.markdown.matchAll(/\((https?:\/\/[^)\s]+)/g)) add(m[1]);
  }
  return allowed;
}

/**
 * Strips what the writer must not produce: code fences, `#` title lines, images, links to
 * anything the sources don't contain, pointer lines whose link was just stripped, and
 * sentences about the page itself.
 */
export function postProcess(draft: string, links: LinkPolicy, lang: Pick<LanguagePack, "metaSentence" | "danglingPointer">): string {
  const self = links.primaryUrl ? safeCanonical(links.primaryUrl) : null;
  const body = draft
    .replace(/^```(?:markdown|md)?\s*\n?/i, "")
    .replace(/\n?```\s*$/, "")
    .split("\n")
    .filter((line) => !/^#\s/.test(line))
    .join("\n")
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "");

  return body
    .replace(/\[([^\]]+)\]\(([^)]+)\)/g, (_, text: string, target: string) => {
      // `url "title"` is valid markdown; anything else with spaces is not a URL
      const href = target.trim().replace(/\s+"[^"]*"$/, "");
      if (/\s/.test(href)) return text;
      if (href.startsWith("/")) return links.allowedInternal.has(href) ? `[${text}](${href})` : text;
      try {
        const abs = links.primaryUrl ? new URL(href, links.primaryUrl) : new URL(href);
        const canonical = canonicalUrl(abs);
        // Never a link to the page being rewritten, even with a #fragment
        return links.allowedExternal.has(canonical) && canonical !== self ? `[${text}](${abs.href})` : text;
      } catch {
        return text;
      }
    })
    .split("\n")
    .filter((line) => !lang.danglingPointer.test(line))
    .map((line) =>
      /^#{1,6}\s/.test(line)
        ? line
        : line
            .split(/(?<=[.!?])\s+/)
            .filter((sentence) => !lang.metaSentence.test(sentence))
            .join(" "),
    )
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

function safeCanonical(url: string): string | null {
  try {
    return canonicalUrl(new URL(url));
  } catch {
    return null;
  }
}

/** Removes flagged sentences verbatim. Null if one can't be found: then it can't be guaranteed gone. */
export function removeSentences(text: string, sentences: string[]): string | null {
  let out = text;
  for (const raw of sentences) {
    const sentence = raw.trim();
    const variants = [sentence, sentence.replace(/[.!?]$/, "")];
    const hit = variants.find((v) => v && out.includes(v));
    if (!hit) return null;
    out = out.replace(hit, "");
  }
  return out
    .split("\n")
    .map((line) =>
      line
        .replace(/ {2,}/g, " ")
        .replace(/\s+([.,])/g, "$1")
        .replace(/^(\s*(?:[-*]\s+|\d+\.\s+)?) +/, "$1")
        // a removed last sentence leaves a trailing space
        .replace(/[ \t]+$/, ""),
    )
    // list items and paragraphs left empty by a removal
    .filter((line) => !/^\s*(?:[-*]|\d+\.)\s*[.,]?\s*$/.test(line))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** An intro is a paragraph: not a heading, a list or a bare link. */
export function introIsValid(text: string): boolean {
  const first = text.split("\n").find((l) => l.trim());
  if (!first) return false;
  return !/^\s*(#|[-*]\s|\d+\.\s|\[[^\]]*\]\([^)]*\)\s*$)/.test(first) && !/^#/m.test(text);
}
