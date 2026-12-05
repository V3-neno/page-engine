import { readFile } from "node:fs/promises";
import { basename, extname } from "node:path";
import type { Source } from "../types.js";
import { extractMarkdown } from "../fetch/extract.js";
import type { PoliteFetcher } from "../fetch/polite-fetch.js";

/** A local markdown or text file as a source. The title defaults to the first `# ` line, then the file name. */
export async function fileSource(path: string, meta: { title?: string; url?: string; internalPath?: string } = {}): Promise<Source> {
  const text = await readFile(path, "utf8");
  const heading = text.match(/^#\s+(.+)$/m)?.[1]?.trim();
  return {
    title: meta.title ?? heading ?? basename(path, extname(path)),
    url: meta.url,
    internalPath: meta.internalPath,
    markdown: text.replace(/^#\s+.*\n+/, "").trim(),
  };
}

/** A web page as a source, fetched through the polite fetcher. Throws when it can't be fetched. */
export async function urlSource(
  fetcher: PoliteFetcher,
  url: string,
  meta: { title?: string; contentSelector?: string; internalPath?: string } = {},
): Promise<Source> {
  const result = await fetcher.fetch(url);
  if (result.kind !== "ok") {
    const why =
      result.kind === "skipped"
        ? result.reason
        : result.kind === "error"
          ? result.message
          : result.kind === "gone"
            ? `HTTP ${result.status}`
            : result.kind === "redirected"
              ? `redirects to another site: ${result.location}`
              : result.kind;
    throw new Error(`could not fetch ${url}: ${why}`);
  }
  const { title, markdown } = extractMarkdown(result.html, { contentSelector: meta.contentSelector, pageUrl: result.url });
  return { title: meta.title ?? (title || url), url: result.url, internalPath: meta.internalPath, markdown };
}
