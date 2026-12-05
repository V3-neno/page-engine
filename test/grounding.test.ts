import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { ungroundedSentences } from "../src/guards/grounding.js";
import { en } from "../src/language/en.js";
import { sv } from "../src/language/sv.js";

const robots = [{ title: "How robots.txt works", markdown: readFileSync(new URL("../examples/docs-to-blog/sources/robots-txt.md", import.meta.url), "utf8") }];

test("the invented examples from the first real-model runs are caught", () => {
  const text = [
    "The comparison ignores case, so `Googlebot` and `googlebot` are treated the same.",
    "For example, a line such as `Crawl-delay: 10` would ask the crawler to pause 10 seconds between fetches.",
    "It asks for a number of seconds to wait between requests to the site.",
  ].join(" ");
  const found = ungroundedSentences(text, robots, en);
  assert.deepEqual(
    found.map((f) => f.tokens),
    [["`Googlebot`", "`googlebot`"], ["`Crawl-delay: 10`", "10"]],
  );
  assert.equal(found[1].sentence, "For example, a line such as `Crawl-delay: 10` would ask the crawler to pause 10 seconds between fetches.");
});

test("what the source does contain is grounded: numbers, ranges, code spans, URLs", () => {
  const text = [
    "A 400–499 status means the file is unavailable, and 500–599 means a complete disallow.",
    "A cached copy should not be used for more than 24 hours.",
    "The file is at `https://example.com/robots.txt` and rules use `User-agent`, `Disallow` and `*`.",
    "The standard is [RFC 9309](https://www.rfc-editor.org/rfc/rfc9309).",
    "See https://www.rfc-editor.org/rfc/rfc9309 for details.",
  ].join("\n\n");
  assert.deepEqual(ungroundedSentences(text, robots, en), []);
});

test("headings, list numbering and link targets are not checked", () => {
  const text = "## Step 3: Apply\n\n1. Read [the rules](https://x.example/v2/page-77).\n2. Wait.";
  assert.deepEqual(ungroundedSentences(text, [{ markdown: "Read the rules. Wait." }], en), []);
});

test("thousands separators and number words in the source ground the digits", () => {
  const sources = [{ markdown: "Fribeloppet är 15 000 kronor. Du har fem dagar på dig. The fee is 1,500 dollars." }];
  assert.deepEqual(ungroundedSentences("Du får tjäna 15000 kr och har 5 dagar.", sources, sv), []);
  assert.deepEqual(ungroundedSentences("The fee is 1500 dollars.", sources, en), []);
  assert.deepEqual(ungroundedSentences("The fee is $1,500.", sources, en), []);
});

test("a changed or invented figure is caught, including a year", () => {
  const sources = [{ markdown: "Fribeloppet är 15 000 kronor per år." }];
  assert.deepEqual(ungroundedSentences("Fribeloppet är 16 000 kronor. Det gäller sedan 2024.", sources, sv).map((f) => f.tokens), [["16 000"], ["2024"]]);
});

test("a sentence inside a list item is returned without its marker, so it can be removed verbatim", () => {
  const found = ungroundedSentences("- **Status 404:** the page is gone.", [{ markdown: "A missing page answers 410." }], en);
  assert.deepEqual(found, [{ sentence: "**Status 404:** the page is gone.", tokens: ["404"] }]);
});

test("a code block is checked whole, and anything flagged inside one removes the whole block", async () => {
  const { codeBlocks, expandToCodeBlocks } = await import("../src/guards/grounding.js");
  const { removeSentences } = await import("../src/guards/text.js");
  // The shape run 5 produced: the checker took the lead-in, grounding the "Crawl-delay: 10" line
  const text = "It asks for a number of seconds.\n\n```\nUser-agent: *\nCrawl-delay: 10\n```\n\nSupport varies.";
  const found = ungroundedSentences(text, robots, en);
  assert.equal(found.length, 1);
  assert.equal(found[0].sentence, codeBlocks(text)[0]);
  assert.deepEqual(found[0].tokens, ["`User-agent: *`", "`Crawl-delay: 10`"]);

  const flagged = expandToCodeBlocks(text, ["Crawl-delay: 10"]);
  assert.deepEqual(flagged, [codeBlocks(text)[0]]);
  assert.equal(removeSentences(text, flagged), "It asks for a number of seconds.\n\nSupport varies.");
  // both a line and the block flagged: removed once, not "not found" the second time
  assert.equal(expandToCodeBlocks(text, ["Crawl-delay: 10", codeBlocks(text)[0]]).length, 1);
});

test("a code block copied from the source is grounded", () => {
  const sources = [{ markdown: "Example:\n\n```\nUser-agent: *\nDisallow: /tmp/\n```" }];
  assert.deepEqual(ungroundedSentences("```\nUser-agent: *\nDisallow: /tmp/\n```", sources, en), []);
});

test("a range pattern like 4xx is grounded by a matching source number, not read as the number 4", () => {
  // Found by the test set: "**A 4xx response (status codes 400 to 499):**" was removed every run
  assert.deepEqual(ungroundedSentences("**A 4xx response (status codes 400 to 499):** no restrictions apply.", robots, en), []);
  assert.deepEqual(ungroundedSentences("A 5xx response means a complete disallow.", robots, en), []);
  assert.deepEqual(ungroundedSentences("A 3xx redirect is followed.", robots, en).map((u) => u.tokens), [["3xx"]], "no 3xx number in the source");
  assert.deepEqual(ungroundedSentences("It is 10x faster.", robots, en).map((u) => u.tokens), [["10x"]], "an invented multiplier is still caught");
  assert.deepEqual(ungroundedSentences("It weighs 940g.", [{ markdown: "Weight: 940 g" }], en), [], "a unit glued to a number is checked as the number");
  assert.deepEqual(ungroundedSentences("It weighs 950g.", [{ markdown: "Weight: 940 g" }], en).map((u) => u.tokens), [["950"]]);
});
