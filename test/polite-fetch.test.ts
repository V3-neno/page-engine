// The polite fetcher against a local server: robots.txt, disallow, backoff, conditional GET.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { PoliteFetcher } from "../src/fetch/polite-fetch.js";
import { extractMarkdown } from "../src/fetch/extract.js";
import { MemoryStore } from "../src/stores/memory.js";

async function serve(routes: Record<string, (res: import("node:http").ServerResponse, req: import("node:http").IncomingMessage) => void>) {
  const hits: string[] = [];
  const server: Server = createServer((req, res) => {
    hits.push(req.url ?? "");
    const route = routes[req.url ?? ""];
    if (route) route(res, req);
    else res.writeHead(404).end();
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return { base, hits, close: () => new Promise<void>((r) => server.close(() => r())) };
}

const html = (body: string) => (res: import("node:http").ServerResponse) =>
  res.writeHead(200, { "content-type": "text/html; charset=utf-8", etag: '"v1"' }).end(body);

const fetcher = (store = new MemoryStore()) =>
  new PoliteFetcher({ userAgent: "TestBot/1.0", robotsToken: "TestBot", domainStore: store, minDomainIntervalMs: 0 });

test("respects robots.txt, sends the user agent, and extracts the main content", async () => {
  let agent = "";
  const s = await serve({
    "/robots.txt": (res) => res.writeHead(200, { "content-type": "text/plain" }).end("User-agent: *\nDisallow: /private\n"),
    "/page": (res, req) => {
      agent = req.headers["user-agent"] ?? "";
      html(`<html><head><title>Fees - Example</title></head><body><nav>Menu</nav><main><h1>Fees</h1><div class="share-box"><h2>Share</h2></div><h3>Monthly</h3><p>The fee is <a href="/calc">25 dollars</a>.</p><img src="x.png" alt="chart"></main><footer>Footer</footer></body></html>`)(res);
    },
    "/private": html("secret"),
  });
  try {
    const f = fetcher();
    const ok = await f.fetch(`${s.base}/page`);
    assert.equal(ok.kind, "ok");
    assert.equal(agent, "TestBot/1.0");
    const { title, markdown } = extractMarkdown(ok.kind === "ok" ? ok.html : "", { pageUrl: `${s.base}/page` });
    assert.equal(title, "Fees");
    assert.equal(markdown, `## Monthly\n\nThe fee is [25 dollars](${s.base}/calc).`);

    assert.deepEqual(await f.fetch(`${s.base}/private`), { kind: "disallowed" });
    assert.ok(!s.hits.includes("/private"), "a disallowed page is never requested");
    assert.equal(s.hits.filter((h) => h === "/robots.txt").length, 1, "robots.txt is fetched once per run");
  } finally {
    await s.close();
  }
});

test("a 4xx robots.txt allows everything; a 5xx one blocks the domain", async () => {
  const allow = await serve({ "/page": html("<main><p>Hello there.</p></main>") });
  const block = await serve({ "/robots.txt": (res) => res.writeHead(500).end(), "/page": html("x") });
  try {
    assert.equal((await fetcher().fetch(`${allow.base}/page`)).kind, "ok");
    const blocked = await fetcher().fetch(`${block.base}/page`);
    assert.deepEqual(blocked, { kind: "skipped", reason: "robots.txt unreachable" });
    assert.ok(!block.hits.includes("/page"));
  } finally {
    await allow.close();
    await block.close();
  }
});

test("a 429 puts the domain on backoff, remembered across runs", async () => {
  const s = await serve({ "/page": (res) => res.writeHead(429, { "retry-after": "60" }).end() });
  try {
    const store = new MemoryStore();
    assert.equal((await fetcher(store).fetch(`${s.base}/page`)).kind, "skipped");
    const before = s.hits.length;
    const again = await fetcher(store).fetch(`${s.base}/page`);
    assert.deepEqual(again, { kind: "skipped", reason: "domain is backing off after 429/503" });
    assert.equal(s.hits.length, before, "no request during backoff");
  } finally {
    await s.close();
  }
});

test("conditional GET: an unchanged page costs a 304", async () => {
  const s = await serve({
    "/page": (res, req) => (req.headers["if-none-match"] === '"v1"' ? res.writeHead(304).end() : html("<main><p>v1</p></main>")(res)),
  });
  try {
    const f = fetcher();
    const first = await f.fetch(`${s.base}/page`);
    assert.equal(first.kind, "ok");
    assert.deepEqual(await f.fetch(`${s.base}/page`, { etag: first.kind === "ok" ? first.etag : null }), { kind: "not-modified" });
  } finally {
    await s.close();
  }
});

test("per-run caps stop fetching", async () => {
  const s = await serve({ "/a": html("<main>a</main>"), "/b": html("<main>b</main>") });
  try {
    const f = new PoliteFetcher({ userAgent: "T", robotsToken: "T", domainStore: new MemoryStore(), minDomainIntervalMs: 0, maxPerDomain: 2 });
    assert.equal((await f.fetch(`${s.base}/a`)).kind, "ok"); // robots.txt (404) + /a = 2 requests
    assert.deepEqual(await f.fetch(`${s.base}/b`), { kind: "skipped", reason: "fetch budget used up for this run" });
  } finally {
    await s.close();
  }
});
