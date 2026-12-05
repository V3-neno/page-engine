// The whole pipeline against a scripted fake model: no network, no API key.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createEngine } from "../src/engine.js";
import { en } from "../src/language/en.js";
import { MemoryPublisher, MemoryStore } from "../src/stores/memory.js";
import { fakeModel, HEADINGS, INVENTED, job, type FakeOptions } from "./fake-model.js";
import type { Generate } from "../src/types.js";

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
  assert.match(md, /## Links and tools\n\n- \[fee calculator\]\(https:\/\/tools\.org\.example\/calc\)/);
  assert.ok(!md.includes("partner.example"), "a link to another site is not restored");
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
  assert.deepEqual(first.errors, ["write (What the fee is): API down"]);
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

test("an invented example the checker waves through is removed by the grounding check", async () => {
  const model = fakeModel();
  const EXAMPLE = "For example, a setting such as `fee-cap: 99` limits the fee.";
  const generate: Generate = async (req) => {
    const text = (await model.generate(req)) as string;
    return req.role === "write" && text.startsWith(`## ${HEADINGS[0]}`) ? `${text} ${EXAMPLE}` : text;
  };
  const store = new MemoryStore();
  const publisher = new MemoryPublisher();
  const result = await createEngine({ generate, language: en, store, publisher, owner: "test" }).compose(job());
  assert.equal(result.status, "published");
  assert.ok(!publisher.published[0].markdown.includes("fee-cap"), "the example is gone");
  assert.deepEqual(
    result.events.filter((e) => e.type === "ungrounded"),
    [{ type: "ungrounded", detail: `${HEADINGS[0]}: \`fee-cap: 99\`` }], // a number inside a code span is reported once, as the span
  );
  assert.equal(publisher.published[0].stats.removedSentences, 2, "the invented claim and the example");
});
