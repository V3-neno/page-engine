// Regression tests for the findings of the first full review.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtemp, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createEngine } from "../src/engine.js";
import { en } from "../src/language/en.js";
import { MemoryPublisher, MemoryStore } from "../src/stores/memory.js";
import { FileStore } from "../src/stores/file.js";
import { PoliteFetcher } from "../src/fetch/polite-fetch.js";
import type { Generate } from "../src/types.js";
import { fakeModel, job } from "./fake-model.js";

const engineWith = (generate: Generate, store = new MemoryStore(), publisher = new MemoryPublisher(), owner = "one") =>
  createEngine({ generate, language: en, store, publisher, owner });

test("a job finished by another worker while this one waited for the lease is not composed again", async () => {
  const store = new MemoryStore();
  const publisher = new MemoryPublisher();
  const model = fakeModel();
  // Worker A holds the job; worker B checks the hold (none yet), then A finishes before B claims
  const realClaim = store.claim.bind(store);
  let raced = false;
  store.claim = async (id, ms, owner) => {
    if (owner === "B" && !raced) {
      raced = true;
      await engineWith(model.generate, store, publisher, "A").compose(job());
    }
    return realClaim(id, ms, owner);
  };
  const b = await engineWith(model.generate, store, publisher, "B").compose(job());
  assert.equal(b.status, "unchanged");
  assert.equal(publisher.published.length, 1, "published once");
});

test("a time budget no step fits into is refused up front", async () => {
  const engine = engineWith(fakeModel().generate);
  await assert.rejects(engine.compose(job(), { budgetMs: 60_000 }), /budgetMs must be at least 110000/);
  await assert.rejects(engine.compose(job(), { budgetMs: 0 }), /budgetMs must be at least/);
  assert.equal((await engine.compose(job(), { budgetMs: 110_000 })).status, "published");
});

test("an error that always repeats refuses the job after maxApiErrors, instead of 'in progress' forever", async () => {
  const store = new MemoryStore();
  const generate: Generate = async () => {
    throw new Error("context length exceeded");
  };
  const engine = engineWith(generate, store);
  for (let run = 1; run < 5; run++) assert.equal((await engine.compose(job())).status, "in-progress");
  const last = await engine.compose(job());
  assert.equal(last.status, "refused");
  assert.match(last.reason!, /outline failed 5 times in a row: context length exceeded/);
});

test("proofreading resumes at the next piece; finished pieces are not paid for again", async () => {
  const model = fakeModel();
  const proofreadPrompts: string[] = [];
  let failOnce = true;
  const generate: Generate = async (req) => {
    if (req.role === "proofread") {
      proofreadPrompts.push(req.prompt);
      if (proofreadPrompts.length === 2 && failOnce) {
        failOnce = false;
        throw new Error("timeout");
      }
    }
    return model.generate(req);
  };
  const store = new MemoryStore();
  const engine = createEngine({ generate, language: en, store, publisher: new MemoryPublisher(), owner: "one", limits: { proofreadPieceChars: 120 } });
  const result = await engine.compose(job());
  assert.equal(result.status, "published");
  const repeats = proofreadPrompts.filter((p, i) => proofreadPrompts.indexOf(p) !== i);
  assert.equal(repeats.length, 1, "only the failed piece is sent again");
});

test("a forced recompose that fails keeps the live page's 'done' hold", async () => {
  const store = new MemoryStore();
  const ok = fakeModel();
  await engineWith(ok.generate, store).compose(job());
  const failing = fakeModel({ rejectSections: ["How payment works", "Where to get help"] });
  const forced = await engineWith(failing.generate, store).compose(job(), { force: true });
  assert.equal(forced.status, "refused");
  assert.equal((await store.getHold("fees"))?.kind, "done");
  assert.equal((await engineWith(ok.generate, store).compose(job())).status, "unchanged");
});

test("a lock file that exists but is still being written counts as held", async () => {
  const dir = await mkdtemp(join(tmpdir(), "page-engine-"));
  try {
    await mkdir(join(dir, "locks"), { recursive: true });
    await writeFile(join(dir, "locks", "a.lock"), ""); // created, contents not written yet
    assert.equal(await new FileStore(dir).claim("a", 60_000, "two"), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("FileStore: concurrent writes in one process don't collide; domain updates don't lose each other", async () => {
  const dir = await mkdtemp(join(tmpdir(), "page-engine-"));
  try {
    const store = new FileStore(dir);
    await Promise.all(Array.from({ length: 10 }, (_, i) => store.saveDraft("a", { inputHash: `h${i}` })));
    assert.match((await store.getDraft("a"))!.inputHash, /^h\d$/);
    await Promise.all([
      store.updateDomain("x.example", { lastRequestAt: 1 }),
      store.updateDomain("x.example", { backoffUntil: 2 }),
      store.updateDomain("x.example", { robotsFetchedAt: 3 }),
    ]);
    assert.deepEqual(await store.getDomain("x.example"), { lastRequestAt: 1, backoffUntil: 2, robotsFetchedAt: 3 });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("redirects: same-site hops are followed and checked against robots.txt; off-site ones are never requested", async () => {
  const hits: string[] = [];
  const server = createServer((req, res) => {
    hits.push(req.url ?? "");
    const routes: Record<string, () => void> = {
      "/robots.txt": () => res.writeHead(200, { "content-type": "text/plain" }).end("User-agent: *\nDisallow: /private\n"),
      "/old": () => res.writeHead(301, { location: "/new" }).end(),
      "/new": () => res.writeHead(200, { "content-type": "text/html" }).end("<main><p>New page.</p></main>"),
      "/to-private": () => res.writeHead(302, { location: "/private/x" }).end(),
      "/away": () => res.writeHead(302, { location: "http://localhost:1/elsewhere" }).end(),
    };
    (routes[req.url ?? ""] ?? (() => res.writeHead(404).end()))();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const f = new PoliteFetcher({ userAgent: "T", robotsToken: "T", domainStore: new MemoryStore(), minDomainIntervalMs: 0 });
    const moved = await f.fetch(`${base}/old`);
    assert.equal(moved.kind, "ok");
    assert.equal(moved.kind === "ok" && moved.url, `${base}/new`);
    assert.deepEqual(await f.fetch(`${base}/to-private`), { kind: "disallowed" });
    assert.ok(!hits.some((h) => h.startsWith("/private")), "the disallowed target was never requested");
    assert.deepEqual(await f.fetch(`${base}/away`), { kind: "redirected", location: "http://localhost:1/elsewhere" });
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
});
