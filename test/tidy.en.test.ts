import { test } from "node:test";
import assert from "node:assert/strict";
import { en } from "../src/language/en.js";
import { dedupeSentences, droppedNumberedSections, tidyAfterRemoval } from "../src/guards/tidy.js";
import { postProcess } from "../src/guards/text.js";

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
