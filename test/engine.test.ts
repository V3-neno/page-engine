// The whole pipeline against a scripted fake model: no network, no API key.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createEngine } from "../src/engine.js";
import { en } from "../src/language/en.js";
import { MemoryPublisher, MemoryStore } from "../src/stores/memory.js";
import type { Generate, GenerateRequest, Job, Role } from "../src/types.js";

const INVENTED = "Fees were abolished in 1990.";
const HEADINGS = ["What the fee is", "How payment works", "Where to get help"];

const SOURCE = [
  "The service fee is 25 dollars per month. You pay the fee on the first day of each month.",
  "Students under 26 pay half the fee. If you miss a payment, a reminder is sent after 14 days.",
  "Use the [fee calculator](https://tool.example/calc) to see what you will pay.",
  ...Array.from({ length: 30 }, (_, n) => `Detail ${n + 1} of the fee rules applies to all members.`),
].join("\n\n");

const job = (over: Partial<Job> = {}): Job => ({
  id: "fees",
  title: "Membership fees",
  sources: [{ title: "Fees", url: "https://org.example/fees", markdown: SOURCE }],
  related: [{ title: "Cancelling", path: "/guides/cancelling", description: "How to leave" }],
  ...over,
});

interface FakeOptions {
  /** Sections whose check flags this many sentences (forces rewrites) */
  rejectSections?: string[];
  /** Throw on the nth write call (1-based), once */
  failWriteAt?: number;
}

function fakeModel(o: FakeOptions = {}) {
  const calls: GenerateRequest[] = [];
  let writes = 0;
  const generate: Generate = async (req) => {
    calls.push(req);
    const role: Role = req.role;
    if (role === "outline") {
      return JSON.stringify({ sections: HEADINGS.map((heading) => ({ heading, covers: heading, sources: [0] })) });
    }
    if (role === "write" || role === "rewrite") {
      writes++;
      if (writes === o.failWriteAt) throw new Error("API down");
      const heading = req.prompt.match(/Start with the line "## (.+)"/)?.[1];
      if (!heading) return "The service fee is 25 dollars per month. Students under 26 pay half the fee. Payments are due monthly.";
      const body = Array.from({ length: 5 }, (_, n) => `${heading} rule ${n + 1} applies to every member of the plan.`).join(" ");
      const extra = heading === HEADINGS[1] ? ` ${INVENTED} See [a blog](https://spam.example/tips) for tips.` : "";
      return `## ${heading}\n\n${body}${extra}`;
    }
    if (role === "check") {
      const checked = req.prompt.split("Text to check:")[1] ?? "";
      const heading = checked.match(/^## (.+)$/m)?.[1] ?? "";
      if (o.rejectSections?.includes(heading)) {
        return JSON.stringify({ unsupported: Array.from({ length: 5 }, (_, n) => `${heading} rule ${n + 1} applies to every member of the plan.`) });
      }
      return JSON.stringify({ unsupported: req.prompt.includes(INVENTED) ? [INVENTED] : [] });
    }
    return JSON.stringify({ corrections: [] });
  };
  return { generate, calls };
}

function setup(o: FakeOptions = {}) {
  const model = fakeModel(o);
  const store = new MemoryStore();
  const publisher = new MemoryPublisher();
  const engine = createEngine({ generate: model.generate, language: en, store, publisher, owner: "test" });
  return { engine, store, publisher, calls: model.calls };
}

test("publishes a checked page: invented claims and unknown links removed, lost source links restored", async () => {
  const { engine, publisher, store } = setup();
  const result = await engine.compose(job());
  assert.equal(result.status, "published", JSON.stringify(result.events));
  const md = publisher.published[0].markdown;

  assert.ok(!md.includes(INVENTED), "the unsupported sentence is gone");
  assert.ok(!md.includes("spam.example"), "a link the sources don't contain is unlinked");
  assert.ok(md.includes("See a blog for tips."));
  assert.match(md, /## Links and tools\n\n- \[fee calculator\]\(https:\/\/tool\.example\/calc\)/);
  assert.match(md, /## Read more\n\n- \[Cancelling\]\(\/guides\/cancelling\) – How to leave/);
  for (const h of HEADINGS) assert.ok(md.includes(`## ${h}`));
  assert.equal(publisher.published[0].stats.removedSentences, 1);

  assert.equal(await store.getDraft("fees"), null, "the draft is cleared");
  assert.equal((await store.getHold("fees"))?.kind, "done");
  assert.equal(store.leases.size, 0, "the lease is released");
});

test("the same inputs are not composed twice; changed inputs or force are", async () => {
  const { engine, calls } = setup();
  await engine.compose(job());
  const before = calls.length;
  assert.equal((await engine.compose(job())).status, "unchanged");
  assert.equal(calls.length, before, "no model calls");
  assert.equal((await engine.compose(job(), { force: true })).status, "published");
  assert.equal((await engine.compose(job({ title: "Fees, explained" }))).status, "published");
});

test("a section that keeps failing its check is dropped; the page still publishes with the rest", async () => {
  const { engine, publisher, calls } = setup({ rejectSections: [HEADINGS[2]] });
  const result = await engine.compose(job());
  assert.equal(result.status, "published");
  assert.ok(!publisher.published[0].markdown.includes(`## ${HEADINGS[2]}`));
  assert.equal(publisher.published[0].stats.droppedSections, 1);
  assert.equal(calls.filter((c) => c.role === "rewrite").length, 2, "two rewrites, then dropped");
  assert.ok(result.events.some((e) => e.type === "section-dropped"));
});

test("too few sections passing is refused, retried once, then held until the inputs change", async () => {
  const { engine, store, publisher } = setup({ rejectSections: HEADINGS.slice(1) });
  const first = await engine.compose(job());
  assert.equal(first.status, "refused");
  assert.match(first.reason!, /only 1 of 3 sections/);
  assert.equal((await store.getHold("fees"))?.kind, "failed");
  assert.equal((await engine.compose(job())).status, "refused");
  assert.equal((await store.getHold("fees"))?.kind, "failed2");
  assert.equal((await engine.compose(job())).status, "unchanged");
  assert.equal(publisher.published.length, 0);
});

test("too little source text is held as thin without calling the model", async () => {
  const { engine, calls } = setup();
  const result = await engine.compose(job({ sources: [{ title: "Short", markdown: "The fee is 25 dollars." }] }));
  assert.equal(result.status, "thin");
  assert.equal(calls.length, 0);
});

test("an API error stops the run with the draft saved; the next run continues from it", async () => {
  const { engine, calls } = setup({ failWriteAt: 2 });
  const first = await engine.compose(job());
  assert.equal(first.status, "in-progress");
  assert.deepEqual(first.errors, ["write: API down"]);
  const second = await engine.compose(job());
  assert.equal(second.status, "published");
  assert.equal(calls.filter((c) => c.role === "outline").length, 1, "the outline was not redone");
});

test("a job another owner holds is not touched", async () => {
  const { engine, store, calls } = setup();
  await store.claim("fees", 60_000, "someone-else");
  assert.equal((await engine.compose(job())).status, "locked");
  assert.equal(calls.length, 0);
});

test("related pages are sources only for a page with enough text of its own", async () => {
  const related = { title: "Cancelling", url: "https://org.example/cancel", markdown: "Cancelling takes 30 days.", internalPath: "/guides/cancelling" };
  const { engine, calls } = setup();
  await engine.compose(job({ sources: [job().sources[0], related] }));
  const outline = calls.find((c) => c.role === "outline")!;
  assert.ok(!outline.prompt.includes("Cancelling takes 30 days."), "a small page doesn't get its sibling as a source");
});
