#!/usr/bin/env node
import { existsSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { aiSdkGenerator, gatewayCost, type ModelSetting, type ModelSettings } from "./ai-sdk.js";
import { createEngine } from "./engine.js";
import { extractMarkdown } from "./fetch/extract.js";
import { PoliteFetcher } from "./fetch/polite-fetch.js";
import { en } from "./language/en.js";
import { sv } from "./language/sv.js";
import type { LanguagePack } from "./language/types.js";
import type { Limits } from "./limits.js";
import { MarkdownPublisher } from "./publishers/markdown.js";
import { fileSource, urlSource, type SourceCache } from "./sources/sources.js";
import { FileStore } from "./stores/file.js";
import type { ComposeResult, Job, RelatedLink, Role, Source } from "./types.js";

const LANGUAGES: Record<string, LanguagePack> = { en, sv };
const DEFAULT_USER_AGENT = "PageEngine/0.1 (open-source page generator)";

const HELP = `page-engine: grounded page generation

Usage:
  page-engine compose <job.json>... [--store .page-engine] [--out out] [--budget <minutes>] [--force]
                       [--concurrency <n>] [--citations] [--no-structured-output]
  page-engine fetch <url> [--selector "main, article"]

Options:
  --store <dir>        drafts, holds, leases and fetch state (default: .page-engine)
  --out <dir>          where published markdown goes (default: out)
  --budget <minutes>   stop starting new steps after this long; run again to continue
  --force              compose even if these inputs were already published or held
  --concurrency <n>    compose up to n jobs at once (default 1); sources are still fetched one job at a time
  --citations          add a line under each section naming the sources it was checked against
  --no-structured-output  parse JSON answers from text, for models that reject structured output
  --user-agent <ua>    for fetching URL sources (or PAGE_ENGINE_USER_AGENT)
  --selector <css>     content region for fetch (default: main, #content, article)

Exit codes: 0 published or unchanged, 2 in progress (run again), 1 refused, thin, locked or error.
Models are AI SDK model ids; strings like "provider/model" go through the AI Gateway
(AI_GATEWAY_API_KEY). A .env file in the working directory is loaded.`;

type SourceSpec =
  | { file: string; title?: string; url?: string; internalPath?: string }
  | { url: string; title?: string; contentSelector?: string; internalPath?: string }
  | { text: string; title: string; url?: string; internalPath?: string };

interface JobFile {
  id: string;
  title: string;
  topic?: string;
  audience?: string;
  brief?: string;
  language?: string;
  sources: SourceSpec[];
  related?: RelatedLink[];
  models: { default: string | ModelSettingSpec } & Partial<Record<Role, string | ModelSettingSpec>>;
  limits?: Partial<Limits>;
}
type ModelSettingSpec = { model: string; providerOptions?: ModelSetting["providerOptions"] };

function toSetting(spec: string | ModelSettingSpec): ModelSetting {
  return typeof spec === "string" ? { model: spec } : { model: spec.model, providerOptions: spec.providerOptions };
}

async function loadJob(path: string, fetcher: () => PoliteFetcher, cache: SourceCache): Promise<{ job: Job; file: JobFile }> {
  const file = JSON.parse(await readFile(path, "utf8")) as JobFile;
  if (!file.id || !file.title || !Array.isArray(file.sources)) throw new Error(`${path}: needs id, title and sources`);
  if (!file.models?.default) throw new Error(`${path}: needs models.default`);
  const base = dirname(path);
  const sources: Source[] = [];
  for (const spec of file.sources) {
    if ("file" in spec) sources.push(await fileSource(resolve(base, spec.file), spec));
    else if ("text" in spec) sources.push({ title: spec.title, url: spec.url, internalPath: spec.internalPath, markdown: spec.text });
    else sources.push(await urlSource(fetcher(), spec.url, spec, cache));
  }
  return {
    file,
    job: { id: file.id, title: file.title, topic: file.topic, audience: file.audience, brief: file.brief, sources, related: file.related },
  };
}

async function main() {
  const { values, positionals } = parseArgs({
    allowPositionals: true,
    options: {
      store: { type: "string", default: ".page-engine" },
      out: { type: "string", default: "out" },
      budget: { type: "string" },
      force: { type: "boolean", default: false },
      "user-agent": { type: "string" },
      selector: { type: "string" },
      concurrency: { type: "string", default: "1" },
      citations: { type: "boolean", default: false },
      "no-structured-output": { type: "boolean", default: false },
      help: { type: "boolean", short: "h", default: false },
    },
  });
  const [command, ...args] = positionals;
  if (values.help || !command) {
    console.log(HELP);
    return 0;
  }
  if (existsSync(".env")) process.loadEnvFile(".env");

  const store = new FileStore(values.store!);
  let fetcher: PoliteFetcher | null = null;
  const getFetcher = () =>
    (fetcher ??= new PoliteFetcher({
      userAgent: values["user-agent"] ?? process.env.PAGE_ENGINE_USER_AGENT ?? DEFAULT_USER_AGENT,
      robotsToken: "PageEngine",
      domainStore: store,
    }));

  if (command === "fetch") {
    if (!args[0]) throw new Error("fetch needs a URL");
    const result = await getFetcher().fetch(args[0]);
    if (result.kind !== "ok") {
      console.error(`not fetched: ${JSON.stringify(result)}`);
      return 1;
    }
    const { title, markdown } = extractMarkdown(result.html, { contentSelector: values.selector, pageUrl: result.url });
    console.log(`# ${title}\n\n${markdown}`);
    return 0;
  }

  if (command !== "compose") throw new Error(`unknown command "${command}" (try --help)`);
  if (args.length === 0) throw new Error("compose needs at least one job file");
  const budgetMs = values.budget ? Number(values.budget) * 60_000 : undefined;
  if (budgetMs !== undefined && !(budgetMs > 0)) throw new Error("--budget must be a positive number of minutes");

  const concurrency = Number(values.concurrency);
  if (!Number.isInteger(concurrency) || concurrency < 1) throw new Error("--concurrency must be a whole number ≥ 1");

  // Load (and fetch) every job first, one at a time, so per-site politeness holds; then compose in parallel
  const loaded: { path: string; job: Job; file: JobFile }[] = [];
  for (const path of args) loaded.push({ path, ...(await loadJob(resolve(path), getFetcher, store)) });

  const publisher = new MarkdownPublisher(values.out!, { citations: values.citations });
  const results: { job: Job; result: ComposeResult }[] = [];
  const queue = [...loaded];
  await Promise.all(
    Array.from({ length: Math.min(concurrency, queue.length) }, async () => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const { path, job, file } = next;
        const language = LANGUAGES[file.language ?? "en"];
        if (!language) throw new Error(`${path}: unknown language "${file.language}" (have: ${Object.keys(LANGUAGES).join(", ")})`);
        const models = Object.fromEntries(
          Object.entries(file.models).map(([role, spec]) => [role, toSetting(spec as string | ModelSettingSpec)]),
        ) as ModelSettings;
        const engine = createEngine({
          generate: aiSdkGenerator(models, { structuredOutput: !values["no-structured-output"] }),
          language,
          store,
          publisher,
          limits: file.limits,
          onEvent: (id, type, detail) => console.log(`  ${id}: ${type}${detail ? ` (${detail})` : ""}`),
        });
        console.log(`${job.id}: composing "${job.title}" from ${job.sources.length} source(s)`);
        const result = await engine.compose(job, { budgetMs, force: values.force });
        for (const e of result.errors) console.log(`  ${job.id}: error: ${e}`);
        const tokens = Object.values(result.usage).reduce((n, u) => n + u!.inputTokens + u!.outputTokens, 0);
        console.log(`${job.id}: ${result.status}${result.reason ? ` (${result.reason})` : ""}, ${result.steps} steps, ${tokens} tokens`);
        if (result.status === "published") console.log(`  → ${resolve(values.out!, `${job.id}.md`)}`);
        results.push({ job, result });
      }
    }),
  );

  // Exact cost of this run's calls, when they went through the AI Gateway
  const ids = results.flatMap((r) => r.result.generationIds);
  if (ids.length && process.env.AI_GATEWAY_API_KEY) {
    const cost = await gatewayCost(ids);
    console.log(`cost: $${cost.usd.toFixed(4)} for ${cost.known} call(s)${cost.unknown ? ` (${cost.unknown} not yet available)` : ""}`);
  }

  let exit = 0;
  for (const { result } of results) {
    exit = Math.max(exit, result.status === "published" || result.status === "unchanged" ? 0 : result.status === "in-progress" ? 2 : 1);
  }
  return exit;
}

main().then(
  (code) => process.exit(code),
  (err: Error) => {
    console.error(`page-engine: ${err.message}`);
    process.exit(1);
  },
);
