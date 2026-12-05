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

/** A fetched page, kept so an unchanged page costs a 304 instead of a download. */
export interface CachedSource {
  url: string;
  title: string;
  markdown: string;
  etag: string | null;
  lastModified: string | null;
  fetchedAt: number;
}

/** Where fetched pages are kept between runs. FileStore and MemoryStore implement it. */
export interface SourceCache {
  getSource(url: string): Promise<CachedSource | null>;
  setSource(url: string, entry: CachedSource): Promise<void>;
}

/**
 * A web page as a source, fetched through the polite fetcher. With a cache, the request is
 * conditional: "not modified" uses the cached text, so an unchanged page also keeps the
 * job's input hash and isn't recomposed. When the fetch is skipped (budget, backoff) or
 * fails, the cached copy is used; a page that is gone (404/410) is an error, never a stale
 * copy. Throws when there is nothing to use.
 */
export async function urlSource(
  fetcher: PoliteFetcher,
  url: string,
  meta: { title?: string; contentSelector?: string; internalPath?: string } = {},
  cache?: SourceCache,
): Promise<Source> {
  const cached = cache ? await cache.getSource(url) : null;
  const result = await fetcher.fetch(url, cached ? { etag: cached.etag, lastModified: cached.lastModified } : undefined);
  const fromCache = (c: CachedSource): Source => ({ title: meta.title ?? c.title, url: c.url, internalPath: meta.internalPath, markdown: c.markdown });
  if (cached && (result.kind === "not-modified" || result.kind === "skipped" || result.kind === "error")) return fromCache(cached);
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
  await cache?.setSource(url, {
    url: result.url,
    title: title || url,
    markdown,
    etag: result.etag,
    lastModified: result.lastModified,
    fetchedAt: Date.now(),
  });
  return { title: meta.title ?? (title || url), url: result.url, internalPath: meta.internalPath, markdown };
}
