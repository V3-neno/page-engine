import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FileStore } from "../src/stores/file.js";
import { MarkdownPublisher } from "../src/publishers/markdown.js";

async function withDir(fn: (dir: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "page-engine-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("leases: exclusive between owners, extendable by their owner, released only by it", () =>
  withDir(async (dir) => {
    const store = new FileStore(dir);
    assert.equal(await store.claim("a", 60_000, "one"), true);
    assert.equal(await store.claim("a", 60_000, "two"), false);
    assert.equal(await store.claim("a", 60_000, "one"), true, "own lease extends");
    await store.release("a", "two");
    assert.equal(await store.claim("a", 60_000, "two"), false, "someone else's release does nothing");
    await store.release("a", "one");
    assert.equal(await store.claim("a", 60_000, "two"), true);
  }));

test("an expired lease is taken over", () =>
  withDir(async (dir) => {
    const store = new FileStore(dir);
    await store.claim("a", 60_000, "one");
    await writeFile(join(dir, "locks", "a.lock"), JSON.stringify({ owner: "one", until: Date.now() - 1 }));
    assert.equal(await store.claim("a", 60_000, "two"), true);
  }));

test("drafts, holds and domain state round-trip", () =>
  withDir(async (dir) => {
    const store = new FileStore(dir);
    await store.saveDraft("a", { inputHash: "h", outline: [{ heading: "X", covers: "x", sources: [0] }] });
    assert.equal((await store.getDraft("a"))?.outline?.[0].heading, "X");
    await store.clearDraft("a");
    assert.equal(await store.getDraft("a"), null);
    await store.setHold("a", { kind: "failed", inputHash: "h", reason: "r" });
    assert.equal((await store.getHold("a"))?.kind, "failed");
    await store.updateDomain("example.com", { lastRequestAt: 5 });
    await store.updateDomain("example.com", { backoffUntil: 9 });
    assert.deepEqual(await store.getDomain("example.com"), { lastRequestAt: 5, backoffUntil: 9 });
  }));

test("the markdown publisher writes front matter and body", () =>
  withDir(async (dir) => {
    await new MarkdownPublisher(dir).publish({
      id: "fees",
      title: 'Fees: "the basics"',
      markdown: "Body.",
      inputHash: "h",
      sources: [{ title: "Fees", url: "https://org.example/fees" }],
      removed: [],
      sections: [],
      missing: [],
      usage: {},
      generationIds: [],
      stats: { sections: 3, droppedSections: 0, removedSentences: 1, corrections: 0, sourceChars: 2000 },
      publishedAt: new Date("2026-01-01T00:00:00Z"),
    });
    const text = await readFile(join(dir, "fees.md"), "utf8");
    assert.match(text, /^---\ntitle: "Fees: \\"the basics\\""\n/);
    assert.match(text, /  - title: "Fees"\n    url: "https:\/\/org\.example\/fees"/);
    assert.match(text, /---\n\nBody\.\n$/);
  }));
