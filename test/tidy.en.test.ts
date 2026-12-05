import { test } from "node:test";
import assert from "node:assert/strict";
import { en } from "../src/language/en.js";
import { dedupeSentences, droppedNumberedSections, tidyAfterRemoval } from "../src/guards/tidy.js";
import { postProcess, removeSentences } from "../src/guards/text.js";

const afterHeading = (text: string) => tidyAfterRemoval(`### Heading\n\n${text}`, en).split("\n\n")[1];

test("en: a complement phrase is never cut, a whole dangling reply is", () => {
  // Cutting any of these would invert or lose meaning: none is a whole reply sentence
  for (const text of ["That is not true for everyone. Some people pay.", "It is not true that you must pay.", "That is not the case when you rent."]) {
    assert.equal(afterHeading(text), text);
  }
  assert.equal(afterHeading("That is not true. Most people never pay."), "Most people never pay.");
  assert.equal(afterHeading("On the contrary! The risk grows."), "The risk grows.");
  assert.equal(afterHeading("That's not the case."), "That's not the case.");
});

test("en: numbered headings are steps, years are not", () => {
  assert.deepEqual(droppedNumberedSections(["Step 2: Apply", "2. Wait", "2026: new rules", "Steps to take"], [true, true, true, true], en), [
    "Step 2: Apply",
    "2. Wait",
  ]);
});

test("en: identical pointer lines are deduplicated however short", () => {
  const out = dedupeSentences("Read more in [Fees](/fees).\n\nText.\n\nRead more in [Fees](/fees).", en);
  assert.equal(out, "Read more in [Fees](/fees).\n\nText.");
});

test("postProcess keeps only source links, drops meta-talk, images and pointers left without a link", () => {
  const draft = [
    "```markdown",
    "# Title line",
    "In this article we explain fees. Fees are due monthly.",
    "![chart](https://x.example/c.png)",
    "See [the form](https://gov.example/form) or [a blog](https://spam.example/).",
    "Read more on the official site.",
    "Back to [this page](https://gov.example/fees#top) and [Related](/guides/related) and [Other](/guides/other).",
    "```",
  ].join("\n");
  const out = postProcess(
    draft,
    {
      primaryUrl: "https://gov.example/fees",
      allowedExternal: new Set(["https://gov.example/form", "https://gov.example/fees"]),
      allowedInternal: new Set(["/guides/related"]),
    },
    en,
  );
  assert.equal(
    out,
    [
      "Fees are due monthly.",
      "",
      "See [the form](https://gov.example/form) or a blog.",
      "Back to this page and [Related](/guides/related) and Other.",
    ].join("\n"),
  );
});

test("en: sentences about the page's own sections are meta-talk; real sentences about parts are not", () => {
  const links = { allowedExternal: new Set<string>(), allowedInternal: new Set<string>() };
  const meta = [
    "The sections that follow walk through each of these points.",
    "The following sections explain how it works.",
    "These sections cover the rules.",
    "The sections below go through the details.",
  ];
  for (const m of meta) assert.equal(postProcess(`Real fact. ${m}`, links, en), "Real fact.", m);
  const real = ["Parts take two weeks to arrive.", "Sections of the motorway close at night.", "The parts cover the engine."];
  for (const r of real) assert.equal(postProcess(r, links, en), r, r);
});

test("removing a paragraph's last sentence leaves no trailing space", () => {
  assert.equal(removeSentences("The format is in RFC 9309. It is widely used.\n\nNext.", ["It is widely used."]), "The format is in RFC 9309.\n\nNext.");
});

test("link restoration: same-site by default, so a link planted on a source page isn't published", async () => {
  const { missingSourceLinks, siteOf } = await import("../src/guards/tidy.js");
  const source = "[Fit guide](https://ridgeway.example/fit) [Shop](https://shop.ridgeway.example/x) [Offer](https://deals.example/x)";
  const own = "https://www.ridgeway.example/trailhead";
  assert.deepEqual(missingSourceLinks(source, own, "").map((l) => l.text), ["Fit guide", "Shop"]);
  assert.deepEqual(missingSourceLinks(source, own, "", "all").map((l) => l.text), ["Fit guide", "Shop", "Offer"]);
  assert.deepEqual(missingSourceLinks(source, own, "", "none"), []);
  assert.deepEqual(missingSourceLinks(source, undefined, ""), [], "no own URL: nothing counts as same-site");
  assert.equal(siteOf("shop.example.co.uk"), "example.co.uk");
  assert.equal(siteOf("www.budget.konsumentverket.se"), "konsumentverket.se");
});
