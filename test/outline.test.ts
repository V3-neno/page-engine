import { test } from "node:test";
import assert from "node:assert/strict";
import { capThinSections, sectionShare } from "../src/guards/outline.js";
import { sectionNote } from "../src/steps/steps.js";
import { DEFAULT_LIMITS } from "../src/limits.js";
import { sv } from "../src/language/sv.js";
import type { OutlineSection } from "../src/types.js";

// A real outline: 12 sections, 8 of them on a 7,162-character primary source.
const own = (heading: string, covers = heading): OutlineSection => ({ heading, covers, sources: [0] });
const folded = (heading: string): OutlineSection => ({ heading, covers: heading, sources: [1] });
const outline: OutlineSection[] = [
  own("Vad en budget är"),
  own("Steg 1: Förbered dig"),
  own("Steg 2: Skriv upp dina utgifter"),
  own("Steg 3: Ändra din budget"),
  own("Följ upp din budget", "Följ upp budgeten varje månad."),
  own("Tre sätt att göra budgeten", "Tre sätt: budgetkalkyl, app eller papper."),
  folded("Boende"),
  folded("Mat och kläder"),
  folded("El"),
  folded("Försäkringar"),
  own("När pengarna inte räcker", "Prioritera räkningarna."),
  own("Hjälp att göra budget", "Kommunens budget- och skuldrådgivning."),
];
const numbered = (h: string) => sv.numberedHeading.test(h);

test("caps primary-source sections at one per 1,500 chars, keeping every step", () => {
  const capped = capThinSections(outline, 7162, 1_500, numbered);
  assert.equal(capped.filter((s) => s.sources.length === 1 && s.sources[0] === 0).length, 6);
  for (const step of ["Steg 1", "Steg 2", "Steg 3"]) assert.ok(capped.some((s) => s.heading.startsWith(step)));
});

test("merges adjacent plain sections only, and loses no content", () => {
  const capped = capThinSections(outline, 7162, 1_500, numbered);
  assert.ok(!capped.find((s) => s.heading.startsWith("Steg 3"))!.covers.includes("Tre sätt"));
  assert.ok(capped.find((s) => s.heading.startsWith("Följ upp"))!.covers.includes("Tre sätt"));
  const all = capped.map((s) => s.covers).join(" ");
  for (const s of outline) assert.ok(all.includes(s.covers), `lost: ${s.covers}`);
});

test("a section's share of a source is split between the sections that use it", () => {
  const sources = [{ markdown: "x".repeat(7162) }, { markdown: "y".repeat(17396) }];
  const outlineSources = [...Array(8).fill([0]), ...Array(4).fill([1])];
  assert.ok(sectionShare(sources, [0], outlineSources) < 1_200);
  assert.ok(sectionShare(sources, [1], outlineSources) >= 1_200);
});

test("thin sections are written brief; the last attempt is source-only and wins", () => {
  assert.match(sectionNote(sv, DEFAULT_LIMITS, { isSection: true, shareChars: 800, sourceOnly: false }), /kort/);
  assert.equal(sectionNote(sv, DEFAULT_LIMITS, { isSection: true, shareChars: 5000, sourceOnly: false }), "");
  assert.equal(sectionNote(sv, DEFAULT_LIMITS, { isSection: false, shareChars: 800, sourceOnly: false }), "");
  assert.equal(sectionNote(sv, DEFAULT_LIMITS, { isSection: true, shareChars: 800, sourceOnly: true }), sv.prompts.sourceOnlyNote);
});

test("a thin source is merged down to the minimum section count, not left at its full outline", () => {
  const eight = ["A", "B", "C", "D", "E", "F", "G", "H"].map((h) => own(h));
  assert.equal(capThinSections(eight, 2_138, 1_500, numbered, 3).length, 3);
  assert.equal(capThinSections(eight, 2_138, 1_500, numbered).length, 1, "without a minimum it would merge to one");
});
