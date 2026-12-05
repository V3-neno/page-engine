import { test } from "node:test";
import assert from "node:assert/strict";
import { createEngine } from "../src/engine.js";
import { en } from "../src/language/en.js";
import { MemoryPublisher, MemoryStore } from "../src/stores/memory.js";
import { sectionBudget } from "../src/steps/steps.js";
import { DEFAULT_LIMITS } from "../src/limits.js";
import { missingSourceTokens } from "../src/guards/grounding.js";
import type { Generate, GenerateRequest } from "../src/types.js";
import { fakeModel, HEADINGS, job, SOURCE } from "./fake-model.js";

const run = (generate: Generate, store = new MemoryStore(), limits = {}) => {
  const publisher = new MemoryPublisher();
  const engine = createEngine({ generate, language: en, store, publisher, owner: "t", limits });
  return { engine, publisher, store };
};

test("coverage: a missing fact sends its section back for one rewrite that must include it", async () => {
  const model = fakeModel({ coverageMissing: [["Students under 26 pay half the fee.", 2]] });
  const calls: GenerateRequest[] = [];
  const { engine, publisher } = run(async (req) => {
    calls.push(req);
    return model.generate(req);
  });
  const result = await engine.compose(job());
  assert.equal(result.status, "published");
  assert.equal(calls.filter((c) => c.role === "coverage").length, 1, "one coverage round");
  const rewrites = calls.filter((c) => c.prompt.includes("A review found that the page leaves out"));
  assert.equal(rewrites.length, 1);
  assert.ok(rewrites[0].prompt.includes(`Write the section "${HEADINGS[1]}"`), "the section the fact belongs to");
  assert.ok(rewrites[0].prompt.includes("- Students under 26 pay half the fee."));
  assert.ok(result.events.some((e) => e.type === "missing" && e.detail === `${HEADINGS[1]}: Students under 26 pay half the fee.`));
  assert.deepEqual(publisher.published[0].missing, []);
});

test("coverage: a rewrite that keeps failing its check keeps the previous checked version", async () => {
  const model = fakeModel({ coverageMissing: [["Students under 26 pay half the fee.", 1]] });
  let rewriting = false;
  const { engine, publisher } = run(async (req) => {
    if ((req.role === "write" || req.role === "rewrite") && req.prompt.includes("A review found")) rewriting = true;
    if (req.role === "check" && rewriting && req.prompt.includes(`## ${HEADINGS[0]}`)) {
      return JSON.stringify({ unsupported: Array.from({ length: 5 }, (_, n) => `${HEADINGS[0]} rule ${n + 1} applies to every member of the plan.`) });
    }
    return model.generate(req);
  });
  const result = await engine.compose(job());
  assert.equal(result.status, "published");
  const page = publisher.published[0];
  assert.ok(page.markdown.includes(`## ${HEADINGS[0]}`), "the section is still there");
  assert.ok(page.markdown.includes(`${HEADINGS[0]} rule 1 applies`), "with its earlier text");
  assert.deepEqual(page.missing, ["Students under 26 pay half the fee."], "reported as still missing");
  assert.ok(result.events.some((e) => e.type === "coverage-rewrite-failed"));
});

test("coverage off: no coverage call", async () => {
  const model = fakeModel();
  const roles: string[] = [];
  const { engine } = run(async (req) => (roles.push(req.role), model.generate(req)), new MemoryStore(), { coverage: false });
  assert.equal((await engine.compose(job())).status, "published");
  assert.ok(!roles.includes("coverage"));
});

test("usage is counted per role, and adds up across runs in the published article", async () => {
  const model = fakeModel({ failWriteAt: 2 });
  let n = 0;
  const generate: Generate = async (req) => ({
    text: (await model.generate(req)) as string,
    usage: { inputTokens: 100, outputTokens: 10 },
    generationId: `gen-${++n}`,
  });
  const store = new MemoryStore();
  const first = await run(generate, store).engine.compose(job());
  assert.equal(first.status, "in-progress");
  const firstCalls = Object.values(first.usage).reduce((s, u) => s + u!.calls, 0);
  const second = run(generate, store);
  const done = await second.engine.compose(job());
  assert.equal(done.status, "published");
  const page = second.publisher.published[0];
  const total = Object.values(page.usage).reduce((s, u) => s + u!.calls, 0);
  assert.equal(total, firstCalls + Object.values(done.usage).reduce((s, u) => s + u!.calls, 0), "both runs");
  assert.equal(page.usage.outline?.calls, 1);
  assert.equal(page.usage.outline?.inputTokens, 100);
  assert.equal(page.generationIds.length, total);
});

test("structured output is used when the generator returns an object", async () => {
  const model = fakeModel();
  const { engine, publisher } = run(async (req) => {
    if (req.role === "check" && req.schema) return { text: "not json at all", object: { unsupported: [] } };
    return model.generate(req);
  });
  // With the text alone ("not json at all") every check would be unusable and the page refused
  assert.equal((await engine.compose(job())).status, "published");
  // The checker (the object) flagged nothing; the invented year was caught by the grounding check
  assert.deepEqual(
    publisher.published[0].removed.map((r) => r.by),
    ["grounding"],
  );
});

test("the outline is told a section budget that fits the sources", () => {
  const src = (n: number, internalPath?: string) => ({ title: "s", markdown: "x".repeat(n), internalPath });
  assert.equal(sectionBudget([src(2_138)], DEFAULT_LIMITS), 3, "thin: the minimum");
  assert.equal(sectionBudget([src(7_162)], DEFAULT_LIMITS), 5);
  assert.equal(sectionBudget([src(7_162), src(5_000, "/x")], DEFAULT_LIMITS), 6, "+1 per related page");
  assert.equal(sectionBudget([src(90_000)], DEFAULT_LIMITS), 12, "the maximum");
});

test("figures and code from the sources that the page dropped are found by code", () => {
  const page = "The service fee is 25 dollars per month.";
  const missing = missingSourceTokens([{ markdown: SOURCE }], page, en);
  assert.ok(missing.includes("26") && missing.includes("14"), JSON.stringify(missing.slice(0, 5)));
  assert.ok(!missing.includes("25"));
});

test("citations: a sources line under each published section", async () => {
  const { withCitations } = await import("../src/publishers/markdown.js");
  const md = withCitations({
    id: "x", title: "X", inputHash: "h", publishedAt: new Date(), removed: [], missing: [], usage: {}, generationIds: [],
    stats: { sections: 2, droppedSections: 0, removedSentences: 0, corrections: 0, sourceChars: 1 },
    sources: [{ title: "Spec", url: "https://a.example/spec" }, { title: "Notes" }],
    sections: [{ heading: "One", sources: [0] }, { heading: "Two", sources: [0, 1] }],
    markdown: "Intro.\n\n## One\n\nText one.\n\n## Two\n\nText two.\n\n## Read more\n\n- [Y](/y)",
  });
  assert.equal(
    md,
    "Intro.\n\n## One\n\nText one.\n\n*Sources: [Spec](https://a.example/spec)*\n\n## Two\n\nText two.\n\n*Sources: [Spec](https://a.example/spec), Notes*\n\n## Read more\n\n- [Y](/y)",
  );
});

test("source cache: an unchanged page is served from the cache after a 304", async () => {
  const { createServer } = await import("node:http");
  const { PoliteFetcher } = await import("../src/fetch/polite-fetch.js");
  const { urlSource } = await import("../src/sources/sources.js");
  let full = 0;
  const server = createServer((req, res) => {
    if (req.url === "/page") {
      if (req.headers["if-none-match"] === '"v1"') return res.writeHead(304).end();
      full++;
      return res.writeHead(200, { "content-type": "text/html", etag: '"v1"' }).end("<main><h1>Fees</h1><p>The fee is 25.</p></main>");
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const url = `http://127.0.0.1:${(server.address() as import("node:net").AddressInfo).port}/page`;
  try {
    const store = new MemoryStore();
    const fetcher = () => new PoliteFetcher({ userAgent: "T", robotsToken: "T", domainStore: store, minDomainIntervalMs: 0 });
    const first = await urlSource(fetcher(), url, {}, store);
    const second = await urlSource(fetcher(), url, {}, store);
    assert.equal(full, 1, "downloaded once");
    assert.deepEqual(second, first);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});

test("a job's brief reaches the outline and every writer, and changes the input hash", async () => {
  const model = fakeModel();
  const calls: GenerateRequest[] = [];
  const { engine } = run(async (req) => (calls.push(req), model.generate(req)));
  const brief = "What it is; its background; who it suits.";
  assert.equal((await engine.compose({ ...job(), brief })).status, "published");
  for (const c of calls.filter((c) => ["outline", "write", "rewrite"].includes(c.role))) {
    assert.ok(c.prompt.endsWith(`${en.prompts.briefLabel}\n${brief}`), c.role);
  }
  assert.ok(!calls.filter((c) => c.role === "check").some((c) => c.prompt.includes(brief)), "the checker judges against sources only");
  assert.notEqual(engine.inputHash({ ...job(), brief }), engine.inputHash(job()));
});
