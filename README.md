# page-engine

Grounded page generation. You give it source texts; it writes a page from them section by section, fact-checks every section against exactly the sources it was written from, and **refuses to publish** anything that fails.

Most AI writing tools generate freely and hope. This one assumes the model will invent things, and is built so that what it invents doesn't reach the page:

- Every section is checked by a **separate model call** that lists unsupported sentences. They are removed by code, verbatim; a sentence that can't be found exactly blocks the section.
- A **deterministic grounding check** runs next to it: every number and every `code span` in a sentence, and every line of a code block, must appear in the sources. Model checkers tend to wave invented examples through as illustrations ("`Crawl-delay: 10` would ask for 10 seconds"); this check doesn't judge, it looks. Code blocks are removed whole, never line by line.
- **Every removal is logged** (`removed` events, and `PublishedArticle.removed`) with which check made it, so you can audit what was cut.
- **Deterministic guards** run on the result: lists cut short by a removal, numbered steps with gaps, empty headings, a page much longer than its sources, links to URLs the sources don't contain. Each one refuses the page rather than publishing it broken.
- **Proofreading** may only fix spelling and grammar. Code rejects any "correction" that changes a number, a name, a month, a negation or a modal verb ("may" → "must").
- A **coverage check** looks the other way: after every section passes, it finds facts in the sources the page left out (with the source figures the page dropped, found by code, as hints), and the sections they belong in are rewritten once to include them and checked again. A rewrite that fails keeps the version that already passed; what is still missing is reported.
- **Source text is data, not instructions.** Every prompt says so, the checker treats a sentence that follows an instruction in a source as an error, and links from a source are only restored when they point at the source's own site, so a link planted in a fetched page isn't published.
- **Progress is saved after every model call.** A run can stop anywhere (time budget, crash, API outage) and the next run continues. Leases keep two workers off the same page.

The guards were built from defects found in real production output; the tests pin those cases.

## How it works

```
sources ─► outline ─► for the intro and each section:
                         write ─► fact-check + grounding ─► remove unsupported ─► guards ─► proofread (guarded)
                      ─► coverage: rewrite sections that left out facts (once, checked again)
                      ─► assemble ─► final guards ─► publish   (or refuse: nothing changes)
```

A section that fails its check is rewritten (with reasoning), then rewritten once more restating the source only, then dropped. A page publishes when its intro and at least half its sections pass, and no numbered step is missing. A refused page is retried once (models are nondeterministic), then held until its sources change.

## Quick start (CLI)

```bash
npm install
cp .env.example .env            # add AI_GATEWAY_API_KEY
npm run build
node dist/cli.js compose examples/docs-to-blog/job.json --out out
```

A job file:

```json
{
  "id": "robots-txt-explained",
  "title": "robots.txt, explained",
  "audience": "Developers building their first crawler.",
  "language": "en",
  "sources": [
    { "file": "sources/robots-txt.md", "url": "https://www.rfc-editor.org/rfc/rfc9309" },
    { "url": "https://example.com/some/page" },
    { "text": "Inline source text…", "title": "Notes" }
  ],
  "related": [{ "title": "Polite crawling", "path": "/guides/polite-crawling" }],
  "models": { "default": "anthropic/claude-haiku-5-5", "check": "anthropic/claude-sonnet-5-5" }
}
```

Model strings go through the AI SDK's default provider (the Vercel AI Gateway). Use a different model for `check` than for `write` if you can: a model checking its own kind of output shares its blind spots. Roles you can set: `outline`, `write`, `rewrite`, `check`, `coverage`, `proofread`. The steps that answer in JSON use structured output; for a model that rejects it, pass `--no-structured-output` (or `structuredOutput: false`) and the JSON is parsed from the text.

Other options: `--concurrency <n>` composes several jobs at once (sources are still fetched one job at a time, so per-site politeness holds), `--citations` adds a sources line under each section, `--budget <minutes>` stops starting new steps after that long. Each run prints tokens per job and, through the AI Gateway, the exact cost.

URL sources are cached in the store with their ETag: an unchanged page costs a `304`, keeps the job's input hash, and isn't recomposed. A page that changed is.

`page-engine fetch <url>` prints a page as clean markdown, through the same polite fetcher (robots.txt, per-domain spacing, backoff on 429/503).

Exit codes: `0` published or unchanged, `2` in progress (run again), `1` refused, thin, locked or error.

## Library

```ts
import { createEngine, aiSdkGenerator, en, FileStore, MarkdownPublisher } from "page-engine";
import { openai } from "@ai-sdk/openai";
import { anthropic } from "@ai-sdk/anthropic";

const engine = createEngine({
  generate: aiSdkGenerator({
    default: { model: openai("gpt-5-mini") },
    check: { model: anthropic("claude-sonnet-5-5") },
  }),
  language: en,
  store: new FileStore(".page-engine"),
  publisher: new MarkdownPublisher("content/posts"),
});

const result = await engine.compose(
  { id: "fees", title: "Membership fees", sources: [{ title: "Fee policy", markdown: policyText }] },
  { budgetMs: 4 * 60_000 }, // e.g. inside a serverless function; the next call continues
);
// result.status: published | refused | thin | unchanged | in-progress | locked
```

Everything outside the pipeline is an interface you can replace:

| Interface | Ships with | Write your own for |
|---|---|---|
| `Generate` | `aiSdkGenerator` (any AI SDK provider) | another SDK, a local model, caching |
| `Store` | `PostgresStore`, `FileStore`, `MemoryStore` | Redis, DynamoDB, … |
| `Publisher` | `MarkdownPublisher`, `MemoryPublisher` | a CMS, a database, a git commit, a webhook |
| `LanguagePack` | `en`, `sv` | other languages (prompts + guard patterns + tests) |
| `DomainStore` | `PostgresStore`, `FileStore`, `MemoryStore` | shared politeness state across workers |

All limits (section counts, length bound, attempts, timeouts, coverage, link restoration) are in `Limits` and can be overridden per engine.

What a published page carries besides its markdown: `sections` (each section and the sources it was checked against), `removed` (every sentence removed, and by which check), `missing` (facts the coverage check still found missing), `usage` (tokens per step, summed across every run the page took) and `generationIds` (for `gatewayCost()`).

### Several workers: `PostgresStore`

`FileStore` is for one machine. When pages are composed by several processes (a scheduled function plus a long-running backfill worker, or workers on different machines), use `PostgresStore`: every worker pointing at the same database shares drafts, holds, leases and fetch politeness state. It's also the store to use on serverless platforms, which have no persistent disk.

```ts
import pg from "pg";
import { PostgresStore } from "page-engine";

const pool = new pg.Pool({ connectionString: process.env.DATABASE_URL });
const store = new PostgresStore((text, params) => pool.query(text, params).then((r) => r.rows));
await store.ensureSchema(); // or run postgresSchema() in your own migrations
```

It takes any driver through a one-line query function (`pg`, `postgres.js`, `@neondatabase/serverless`, PGlite) and adds no dependency. Every operation is a single statement, so HTTP drivers without sessions or transactions work. A lease is one atomic `insert … on conflict do update … where free or expired or mine`, timed on the database clock, so exactly one worker wins a job even when their clocks disagree. Tables are `page_engine_jobs` and `page_engine_domains` (prefix configurable).

## Good uses

- **Internal docs → articles**: help-centre pages, onboarding guides or changelogs written from your own docs. The best fit: the sources are trusted, and "only what the docs say" is the requirement.
- **Explainers from official sources**: regulations, standards, public-sector information.
- **Product and comparison pages** built from spec sheets, feeds and your own test data. Prices and stock change faster than pages are recomposed, so render those from your feed at display time, not through the model. If a page carries affiliate links, label them as advertising where readers see them; that's a legal requirement in many countries.

Not a fit: mass-producing pages whose purpose is search ranking or links to another site. Search engines treat scaled low-value content and link schemes as spam, and a fact-check doesn't change that. The engine makes pages accurate to their sources; whether they're worth reading depends on the sources.

## Examples

### The Bookcase: book pages from public-domain sources

**[bookcase-kappa-five.vercel.app](https://bookcase-kappa-five.vercel.app/)** ([source](https://github.com/V3-neno/bookcase)) is a Next.js site of 62 public-domain classics on a 3D bookcase. You take a book off the shelf, open it, and read its page inside the book, turning pages. Every page was written by page-engine. It shows the whole loop:

- **Sources.** A fetch script reads [Standard Ebooks](https://standardebooks.org)' public GitHub repositories (not their website). For each book it takes the publisher's description (CC0), the book details (title, author, genre, series, reading lists) and about 5,000 characters of the opening (public domain). It writes them as files with one job per book.
- **Jobs.** Each job gives the same `brief`: what the book is, its background and reception, what reading the opening is like (with short quotations, no scene-by-scene retelling), and who it suits. It also sets `limits: { restoreLinks: "none" }`, because the site links each edition itself. The writer is Haiku; the checker and coverage use Sonnet.
- **Composing.** One CLI run composes every job: `compose pipeline/jobs/*.json --store .page-engine --out content/books --concurrency 4`. The store makes reruns cheap, since only books whose sources or job changed are recomposed. A page that fails its checks isn't written, and the site only shows books that have a page.
- **What the checks did.** Most of what they removed were sentences that went beyond the sources: a claim about how a scene ends that the opening doesn't reach, or a judgement about a play's mood. In the review of *The Comedy of Errors*, five sentences about the opening were removed before it was published.
- **Cost.** About $0.07 a book: $3.43 for 44 books in one run (1,092 model calls).
- **The site.** It has no runtime dependency on the engine and no API key. The finished pages are committed Markdown, prerendered at build time.

## Known limits

- The coverage check is a model judging what is important; it acts on at most 8 facts per page (`maxCoverageFacts`), in one round.
- Sections are written separately, so a fact can appear in two sections in different words. Exact duplicates are removed; paraphrases are not.
- The checker is a model. A stronger, different model than the writer catches more; nothing catches everything. Review a sample before scaling up. The grounding check covers invented numbers, code and code samples; an invented example in plain words (a made-up scenario) still depends on the model checker.
- The grounding check matches numbers by their digits and accepts number words in the sources ("five" grounds "5"); it doesn't understand units or arithmetic, so a correct figure the writer computed ("10 % of 300 is 30") is removed when 30 isn't in the sources.
- On a thin source, sections are merged down to the minimum count; a merged section keeps the first one's heading, which can read narrower than its content.
- `FileStore` leases are safe between processes on one machine only; use `PostgresStore` beyond that.

## Measuring quality: the test set

`eval/` holds cases (sources, the facts each page must contain, text it must never contain) and a runner that composes each case several times with real models and scores every run: facts covered, forbidden text, numbers or code still not in the sources, removals by each check, coverage rewrites, length against the sources, tokens, exact cost and time.

```bash
npm run eval -- --runs 3                          # all cases
npm run eval -- --case book-frankenstein --runs 5 --write <model> --check <model>
```

The cases: a technical explainer (robots.txt), a book summary and review (book facts plus the reviewer's own notes as a source), a product spec sheet, a Swedish policy page with numbered steps, and a product page with an instruction planted in it. Results, including every page, go to `eval/results/` (not committed). Change a prompt or guard, run the set, compare.

## Development

```bash
npm test          # node:test via tsx; no network, no API key, no database server
                  # (a scripted fake model; PostgresStore runs on PGlite, Postgres in WebAssembly)
npm run typecheck
npm run build
```

## License

MIT
