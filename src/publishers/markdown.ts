import { mkdir, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PublishedArticle, Publisher } from "../types.js";

/**
 * Writes each page to `<dir>/<id>.md` with YAML front matter (title, date, sources, stats),
 * ready for a static site generator. Values are JSON-encoded, which is valid YAML.
 */
export class MarkdownPublisher implements Publisher {
  constructor(readonly dir: string) {}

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
      "---",
    ].join("\n");

    await mkdir(this.dir, { recursive: true });
    const path = join(this.dir, `${article.id}.md`);
    const tmp = `${path}.${process.pid}.tmp`;
    await writeFile(tmp, `${front}\n\n${article.markdown}\n`);
    await rename(tmp, path);
  }
}
