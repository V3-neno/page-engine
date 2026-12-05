// PostgresStore against PGlite: real Postgres (compiled to WebAssembly), no server needed.
import { test } from "node:test";
import assert from "node:assert/strict";
import { PGlite } from "@electric-sql/pglite";
import { createEngine } from "../src/engine.js";
import { en } from "../src/language/en.js";
import { MemoryPublisher } from "../src/stores/memory.js";
import { PostgresStore, type SqlQuery } from "../src/stores/postgres.js";
import type { Generate } from "../src/types.js";
import { fakeModel, job } from "./fake-model.js";

async function setup() {
  const db = new PGlite();
  const query: SqlQuery = (text, params) => db.query<Record<string, unknown>>(text, params).then((r) => r.rows);
  const store = new PostgresStore(query);
  await store.ensureSchema();
  await store.ensureSchema(); // idempotent
  return { db, query, store };
}

test("leases: exclusive, extendable by their owner, released only by it", async () => {
  const { store } = await setup();
  assert.equal(await store.claim("a", 60_000, "one"), true);
  assert.equal(await store.claim("a", 60_000, "two"), false);
  assert.equal(await store.claim("a", 60_000, "one"), true);
  await store.release("a", "two");
  assert.equal(await store.claim("a", 60_000, "two"), false, "someone else's release does nothing");
  await store.release("a", "one");
  assert.equal(await store.claim("a", 60_000, "two"), true);
});

test("concurrent claims: exactly one wins", async () => {
  const { store } = await setup();
  const results = await Promise.all(Array.from({ length: 8 }, (_, i) => store.claim("a", 60_000, `worker-${i}`)));
  assert.equal(results.filter(Boolean).length, 1);
});

test("an expired lease is taken over, judged by the database clock", async () => {
  const { store, query } = await setup();
  await store.claim("a", 60_000, "one");
  await query(`update page_engine_jobs set lease_until = now() - interval '1 second' where id = $1`, ["a"]);
  assert.equal(await store.claim("a", 60_000, "two"), true);
  const [row] = await query(`select lease_owner, lease_until > now() + interval '50 seconds' as fresh from page_engine_jobs where id = $1`, ["a"]);
  assert.deepEqual(row, { lease_owner: "two", fresh: true });
});

test("drafts and holds round-trip and keep the lease untouched", async () => {
  const { store } = await setup();
  await store.claim("a", 60_000, "one");
  await store.saveDraft("a", { inputHash: "h", outline: [{ heading: "X", covers: "x", sources: [0] }] });
  assert.equal((await store.getDraft("a"))?.outline?.[0].heading, "X");
  await store.setHold("a", { kind: "failed", inputHash: "h", reason: "r" });
  assert.deepEqual(await store.getHold("a"), { kind: "failed", inputHash: "h", reason: "r" });
  await store.clearDraft("a");
  assert.equal(await store.getDraft("a"), null);
  await store.setHold("a", null);
  assert.equal(await store.getHold("a"), null);
  assert.equal(await store.claim("a", 60_000, "two"), false, "the lease survived the writes");
  assert.equal(await store.getDraft("missing"), null);
});

test("domain state: partial updates merge, bigints come back as numbers", async () => {
  const { store } = await setup();
  assert.equal(await store.getDomain("example.com"), null);
  await store.updateDomain("example.com", { lastRequestAt: 1_796_478_099_333 });
  await store.updateDomain("example.com", { robotsTxt: "User-agent: *", robotsFetchedAt: 5 });
  assert.deepEqual(await store.getDomain("example.com"), {
    lastRequestAt: 1_796_478_099_333,
    robotsTxt: "User-agent: *",
    robotsFetchedAt: 5,
  });
});

test("a bad table prefix is refused before it reaches SQL", () => {
  assert.throws(() => new PostgresStore(async () => [], { tablePrefix: "x; drop table users" }), /invalid table prefix/);
});

test("the engine publishes on Postgres; a second worker on the same job is locked out", async () => {
  const { store } = await setup();
  const model = fakeModel();
  const publisher = new MemoryPublisher();
  const engine = (owner: string, generate: Generate = model.generate) =>
    createEngine({ generate, language: en, store, publisher, owner });

  // Worker two tries while worker one is mid-run (its first model call)
  let second: Awaited<ReturnType<ReturnType<typeof engine>["compose"]>> | undefined;
  const one = engine("one", async (req) => {
    second ??= await engine("two").compose(job());
    return model.generate(req);
  });
  const result = await one.compose(job());
  assert.equal(second?.status, "locked");
  assert.equal(result.status, "published");
  assert.equal(publisher.published.length, 1);
  assert.equal((await store.getHold("fees"))?.kind, "done");
});

test("a worker whose lease was taken stops without overwriting the new owner's draft", async () => {
  const { store, query } = await setup();
  const model = fakeModel();
  let calls = 0;
  const generate: Generate = async (req) => {
    if (++calls === 3) {
      // The lease expires mid-run and another worker takes the job and saves its own draft
      await query(`update page_engine_jobs set lease_until = now() - interval '1 second' where id = 'fees'`, []);
      await store.claim("fees", 60_000, "thief");
      await store.saveDraft("fees", { inputHash: "the-thief's" });
    }
    return model.generate(req);
  };
  const result = await createEngine({ generate, language: en, store, publisher: new MemoryPublisher(), owner: "one" }).compose(job());
  assert.equal(result.status, "locked");
  assert.deepEqual(await store.getDraft("fees"), { inputHash: "the-thief's" }, "the new owner's draft is intact");
  assert.equal(await store.claim("fees", 60_000, "one"), false, "the new owner still holds the job");
});
