// The quality test set: composes each case N times with real models and scores the result,
// so a change to prompts or guards is measured instead of judged from one run.
//
//   npx tsx eval/run.ts [--runs 2] [--case book-frankenstein,product-kettle]
//                       [--write <model>] [--check <model>] [--concurrency 2]
//
// Models default to the job files' convention below; strings go through the AI Gateway
// (AI_GATEWAY_API_KEY in .env). Results: eval/results/<timestamp>/ (summary.md, results.json,
// and every published page, so the pages themselves can be read).

import { existsSync } from "node:fs";
import { mkdir, readFile, readdir, writeFile } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { aiSdkGenerator, gatewayCost } from "../src/ai-sdk.js";
import { createEngine } from "../src/engine.js";
import { ungroundedSentences } from "../src/guards/grounding.js";
import { en } from "../src/language/en.js";
import { sv } from "../src/language/sv.js";
import type { LanguagePack } from "../src/language/types.js";
import { fileSource } from "../src/sources/sources.js";
import { MemoryPublisher, MemoryStore } from "../src/stores/memory.js";
import type { ComposeResult, Job, Source } from "../src/types.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const LANGUAGES: Record<string, LanguagePack> = { en, sv };

interface Case {
  description: string;
  job: Omit<Job, "sources"> & { language?: string; sources: { file?: string; text?: string; title?: string; url?: string; internalPath?: string }[] };
  facts: { name: string; any: string[] }[];
  forbidden: { name: string; pattern: string }[];
}

interface RunScore {
  case: string;
  run: number;
  status: ComposeResult["status"];
  reason?: string;
  facts: { covered: number; total: number; missed: string[] };
  forbidden: string[];
  ungrounded: string[];
  removed: { checker: number; grounding: number };
  coverageRewrites: number;
  reportedMissing: number;
  sections: number;
  lengthRatio: number;
  tokens: number;
  calls: number;
  costUsd: number | null;
  seconds: number;
}

async function loadCase(dir: string): Promise<{ name: string; spec: Case; job: Job; lang: LanguagePack }> {
  const spec = JSON.parse(await readFile(join(dir, "case.json"), "utf8")) as Case;
  const sources: Source[] = [];
  for (const s of spec.job.sources) {
    if (s.file) sources.push(await fileSource(resolve(dir, s.file), s));
    else sources.push({ title: s.title ?? "Source", url: s.url, internalPath: s.internalPath, markdown: s.text ?? "" });
  }
  const lang = LANGUAGES[spec.job.language ?? "en"];
  if (!lang) throw new Error(`${dir}: unknown language ${spec.job.language}`);
  const { language: _l, sources: _s, ...rest } = spec.job;
  return { name: dir.split(/[\\/]/).pop()!, spec, job: { ...rest, sources }, lang };
}

/** The page without the read-more and restored-links blocks (not written by the model). */
function writtenBody(markdown: string, lang: LanguagePack): string {
  return markdown.split(new RegExp(`^## (${lang.readMoreHeading}|${lang.linksHeading})\\s*$`, "m"))[0];
}

async function scoreRun(
  c: Awaited<ReturnType<typeof loadCase>>,
  run: number,
  models: { write: string; check: string },
  outDir: string,
): Promise<RunScore> {
  const started = Date.now();
  const store = new MemoryStore();
  const publisher = new MemoryPublisher();
  const engine = createEngine({
    generate: aiSdkGenerator({ default: { model: models.write }, check: { model: models.check }, coverage: { model: models.check } }),
    language: c.lang,
    store,
    publisher,
  });
  const result = await engine.compose(c.job);
  const page = publisher.published[0];
  const md = page?.markdown ?? "";
  const body = writtenBody(md, c.lang);
  const own = c.job.sources.filter((s) => !s.internalPath);
  const ownChars = own.reduce((n, s) => n + s.markdown.length, 0);

  const missed = c.spec.facts.filter((f) => !f.any.some((p) => new RegExp(p, "i").test(md))).map((f) => f.name);
  const forbidden = c.spec.forbidden.filter((f) => new RegExp(f.pattern, "i").test(md)).map((f) => f.name);
  const ungrounded = page ? ungroundedSentences(body, own, c.lang).flatMap((u) => u.tokens) : [];
  const usage = Object.values(result.usage);
  const ids = result.generationIds;
  const cost = ids.length && process.env.AI_GATEWAY_API_KEY ? await gatewayCost(ids) : null;

  if (page) await writeFile(join(outDir, `${c.name}-${run}.md`), `<!-- status: ${result.status} -->\n\n${md}\n`);
  await writeFile(join(outDir, `${c.name}-${run}.events.json`), JSON.stringify(result.events, null, 2));

  return {
    case: c.name,
    run,
    status: result.status,
    reason: result.reason,
    facts: { covered: c.spec.facts.length - missed.length, total: c.spec.facts.length, missed },
    forbidden,
    ungrounded,
    removed: {
      checker: page?.removed.filter((r) => r.by === "checker").length ?? 0,
      grounding: page?.removed.filter((r) => r.by === "grounding").length ?? 0,
    },
    coverageRewrites: result.events.filter((e) => e.type === "missing").length,
    reportedMissing: page?.missing.length ?? 0,
    sections: page?.stats.sections ?? 0,
    lengthRatio: ownChars ? Math.round((md.length / ownChars) * 100) / 100 : 0,
    tokens: usage.reduce((n, u) => n + u!.inputTokens + u!.outputTokens, 0),
    calls: usage.reduce((n, u) => n + u!.calls, 0),
    costUsd: cost ? cost.usd : null,
    seconds: Math.round((Date.now() - started) / 1000),
  };
}

function summary(scores: RunScore[], models: { write: string; check: string }): string {
  const byCase = new Map<string, RunScore[]>();
  for (const s of scores) byCase.set(s.case, [...(byCase.get(s.case) ?? []), s]);
  const avg = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
  const rows = [...byCase].map(([name, runs]) => {
    const published = runs.filter((r) => r.status === "published");
    const cov = published.map((r) => r.facts.covered / r.facts.total);
    const costs = runs.map((r) => r.costUsd).filter((c): c is number => c !== null);
    return [
      name,
      `${published.length}/${runs.length}`,
      published.length ? `${Math.round(avg(cov) * 100)}% (min ${Math.round(Math.min(...cov) * 100)}%)` : "–",
      String(runs.reduce((n, r) => n + r.forbidden.length, 0)),
      String(runs.reduce((n, r) => n + r.ungrounded.length, 0)),
      `${avg(runs.map((r) => r.removed.checker)).toFixed(1)} / ${avg(runs.map((r) => r.removed.grounding)).toFixed(1)}`,
      avg(runs.map((r) => r.coverageRewrites)).toFixed(1),
      avg(published.map((r) => r.lengthRatio)).toFixed(2),
      costs.length ? `$${avg(costs).toFixed(4)}` : "–",
      `${Math.round(avg(runs.map((r) => r.seconds)))}s`,
    ];
  });
  const header = ["case", "published", "facts covered", "forbidden", "ungrounded left", "removed (checker / grounding)", "coverage facts", "length ×", "cost / page", "time"];
  const table = [header, header.map(() => "---"), ...rows].map((r) => `| ${r.join(" | ")} |`).join("\n");
  const misses = scores
    .filter((s) => s.facts.missed.length || s.forbidden.length || s.ungrounded.length || s.status !== "published")
    .map((s) => `- ${s.case} #${s.run}: ${s.status}${s.reason ? ` (${s.reason})` : ""}${s.facts.missed.length ? `; missed: ${s.facts.missed.join("; ")}` : ""}${s.forbidden.length ? `; FORBIDDEN: ${s.forbidden.join("; ")}` : ""}${s.ungrounded.length ? `; ungrounded: ${s.ungrounded.join(", ")}` : ""}`);
  return `# Test set results\n\nWriter: \`${models.write}\` · checker and coverage: \`${models.check}\`\n\n${table}\n\n${misses.length ? `## Per run\n\n${misses.join("\n")}\n` : "Every run published with every fact, nothing forbidden, nothing ungrounded.\n"}`;
}

async function main() {
  const { values } = parseArgs({
    options: {
      runs: { type: "string", default: "2" },
      case: { type: "string" },
      write: { type: "string", default: "anthropic/claude-haiku-5-5" },
      check: { type: "string", default: "anthropic/claude-sonnet-5-5" },
      concurrency: { type: "string", default: "2" },
    },
  });
  if (existsSync(".env")) process.loadEnvFile(".env");
  const runs = Number(values.runs);
  const concurrency = Number(values.concurrency);
  const wanted = values.case?.split(",").map((s) => s.trim());
  const caseDirs = (await readdir(join(HERE, "cases"), { withFileTypes: true }))
    .filter((d) => d.isDirectory() && (!wanted || wanted.includes(d.name)))
    .map((d) => join(HERE, "cases", d.name));
  if (caseDirs.length === 0) throw new Error("no matching cases");
  const cases = await Promise.all(caseDirs.map(loadCase));
  const models = { write: values.write!, check: values.check! };

  const outDir = join(HERE, "results", new Date().toISOString().replace(/[:.]/g, "-"));
  await mkdir(outDir, { recursive: true });
  const queue = cases.flatMap((c) => Array.from({ length: runs }, (_, i) => ({ c, run: i + 1 })));
  const scores: RunScore[] = [];
  await Promise.all(
    Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const s = await scoreRun(next.c, next.run, models, outDir).catch(
          (err: Error): RunScore => ({
            case: next!.c.name, run: next!.run, status: "in-progress", reason: `crashed: ${err.message}`,
            facts: { covered: 0, total: next!.c.spec.facts.length, missed: [] }, forbidden: [], ungrounded: [],
            removed: { checker: 0, grounding: 0 }, coverageRewrites: 0, reportedMissing: 0, sections: 0,
            lengthRatio: 0, tokens: 0, calls: 0, costUsd: null, seconds: 0,
          }),
        );
        console.log(`${s.case} #${s.run}: ${s.status}, facts ${s.facts.covered}/${s.facts.total}, forbidden ${s.forbidden.length}, ungrounded ${s.ungrounded.length}, ${s.seconds}s`);
        scores.push(s);
      }
    }),
  );
  scores.sort((a, b) => a.case.localeCompare(b.case) || a.run - b.run);
  const md = summary(scores, models);
  await writeFile(join(outDir, "results.json"), JSON.stringify({ models, runs, scores }, null, 2));
  await writeFile(join(outDir, "summary.md"), md);
  console.log(`\n${md}\nSaved to ${outDir}`);
}

main().catch((err: Error) => {
  console.error(err.message);
  process.exit(1);
});
