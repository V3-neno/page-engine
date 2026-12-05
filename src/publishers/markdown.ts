import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PublishedArticle, Publisher } from "../types.js";

export interface MarkdownPublisherOptions {
  /**
   * Add a line under each section naming the sources it was written and checked against,
   * linked where they have a URL. Off by default.
   */
  citations?: boolean;
  /** Label for that line. Default "Sources" */
  citationLabel?: string;
}

/** The article with a sources line at the end of each published section. */
export function withCitations(article: PublishedArticle, label = "Sources"): string {
  const name = (i: number) => {
    const s = article.sources[i];
    if (!s) return null;
    const href = s.internalPath ?? s.url;
    return href ? `[${s.title}](${href})` : s.title;
  };
  const byHeading = new Map(article.sections.map((s) => [s.heading, s.sources]));
  const lines = article.markdown.split("\n");
  const out: string[] = [];
  let open: number[] | null = null;
  const close = () => {
    if (!open) return;
    const names = open.map(name).filter((n): n is string => n !== null);
    if (names.length) {
      while (out.length && out[out.length - 1].trim() === "") out.pop();
      out.push("", `*${label}: ${names.join(", ")}*`, "");
    }
    open = null;
  };
  for (const line of lines) {
    const h2 = line.match(/^##\s+(.*)$/);
    if (h2) {
      close();
      open = byHeading.get(h2[1].trim()) ?? null;
    }
    out.push(line);
  }
  close();
  return out.join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

/**
 * Writes each page to `<dir>/<id>.md` with YAML front matter (title, date, sources, stats),
 * ready for a static site generator. Values are JSON-encoded, which is valid YAML.
 */
export class MarkdownPublisher implements Publisher {
  constructor(
    readonly dir: string,
    readonly options: MarkdownPublisherOptions = {},
  ) {}

  async publish(article: PublishedArticle): Promise<void> {
    const sources = article.sources
      .map((s) => `  - title: ${JSON.stringify(s.title)}${s.url ? `\n    url: ${JSON.stringify(s.url)}` : ""}${s.internalPath ? `\n    path: ${JSON.stringify(s.internalPath)}` : ""}`)
      .join("\n");
    const front = [
      "---",
      `title: ${JSON.stringify(article.title)}`,
      `date: ${JSON.stringify(article.publishedAt.toISOString())}`,
      `input_hash: ${JSON.stringify(article.inputHash)}`,
      "sources:",
      sources,
      "stats:",
      ...Object.entries(article.stats).map(([k, v]) => `  ${k}: ${v}`),
      ...(article.missing.length ? ["missing:", ...article.missing.map((m) => `  - ${JSON.stringify(m)}`)] : []),
      "---",
    ].join("\n");
    const body = this.options.citations ? withCitations(article, this.options.citationLabel) : article.markdown;

    await mkdir(this.dir, { recursive: true });
    const path = join(this.dir, `${article.id}.md`);
    const tmp = `${path}.${process.pid}.tmp`;
    await writeFile(tmp, `${front}\n\n${body}\n`);
    await rename(tmp, path);
  }
}
