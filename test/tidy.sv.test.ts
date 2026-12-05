// Swedish cases from the production corpus these guards were built on.
import { test } from "node:test";
import assert from "node:assert/strict";
import { sv } from "../src/language/sv.js";
import {
  dedupeSentences,
  droppedNumberedSections,
  hasEmptyHeading,
  hasNumberedGap,
  lengthWithinSources,
  linksSection,
  listsIntact,
  missingSourceLinks,
  tidyAfterRemoval,
  withoutSiblingSections,
} from "../src/guards/tidy.js";

const afterHeading = (text: string) => tidyAfterRemoval(`### Rubrik\n\n${text}`, sv).split("\n\n")[1];

test("never cuts the opening of a sentence that takes a complement", () => {
  for (const text of [
    "Det är inte sant att lite alkohol är bra för hälsan.",
    "Det är en myt att alkohol värmer kroppen.",
    "Så är det inte alltid. Ibland måste du betala själv.",
    "Det stämmer inte alltid att du får ersättning.",
    "Nej, du behöver inte betala.",
  ]) {
    assert.equal(afterHeading(text), text);
  }
});

test("needs a word boundary", () => {
  assert.equal(afterHeading("Tvärtomkänslan är vanlig."), "Tvärtomkänslan är vanlig.");
});

test("drops a whole reply sentence that opens a section", () => {
  assert.equal(afterHeading("Så är det inte. De flesta som får skador är inte beroende."), "De flesta som får skador är inte beroende.");
  assert.equal(afterHeading("Det stämmer inte! Du får ersättning."), "Du får ersättning.");
  assert.equal(afterHeading("Tvärtom. Risken ökar."), "Risken ökar.");
});

test("keeps a reply with nothing after it, and a rebuttal that follows its claim", () => {
  assert.equal(afterHeading("Så är det inte."), "Så är det inte.");
  const text = "## Myter\n\nMånga tror att man måste vara beroende för att bli sjuk.\n\nSå är det inte. Även måttligt drickande ger risker.";
  assert.equal(tidyAfterRemoval(text, sv), text);
});

test("folds ### subsections that are empty or only repeat their heading", () => {
  const input = [
    "## Avsnitt",
    "",
    "### Det är lätt att dricka mer än kroppen klarar",
    "",
    "Det är lätt att dricka mer än kroppen klarar.",
    "",
    "### Tom rubrik",
    "",
    "### Riktig rubrik",
    "",
    "Riktig text.",
  ].join("\n");
  assert.equal(
    tidyAfterRemoval(input, sv),
    ["## Avsnitt", "", "Det är lätt att dricka mer än kroppen klarar.", "", "### Riktig rubrik", "", "Riktig text."].join("\n"),
  );
});

test("a list cut down to one item is not intact; a complete one is", () => {
  const lead = "Konsumentverket anger en ordning för vilka räkningar som är viktigast att betala först:";
  assert.equal(listsIntact(`${lead}\n\n### Prioriteringsordning\n\n- **Medicin och hemförsäkring** – också viktigt.`), false);
  assert.equal(listsIntact(`${lead}\n\n- Hyra, el och mat\n- Medicin och hemförsäkring\n- A-kasseavgift`), true);
  assert.equal(listsIntact("Så här gör du:\n\nSkriv upp alla utgifter."), true);
});

test("a list repeated across sections survives assembly intact", () => {
  const list = [
    "Konsumentverket anger en ordning för vilka räkningar som är viktigast att betala först:",
    "",
    "- Hyra, el och mat – viktigast att betala först.",
    "- Medicin och hemförsäkring – också viktigt.",
    "- A-kasseavgift och barnomsorg – andra viktiga räkningar att prioritera.",
  ].join("\n");
  const assembled = tidyAfterRemoval(dedupeSentences(`## Steg 3\n\n${list}\n\n## Om pengarna inte räcker\n\n${list}`, sv), sv);
  assert.equal(listsIntact(assembled), true);
  assert.equal(assembled.split("Hyra, el och mat").length - 1, 2);
});

test("a repeated long sentence is kept once; a short one is left alone", () => {
  const long = "Du kan få hjälp av kommunens budget- och skuldrådgivning utan kostnad.";
  assert.equal(dedupeSentences(`${long} Ring dem.\n\n${long} Ring dem.`, sv), `${long} Ring dem.\n\nRing dem.`);
});

test("dropped numbered sections are reported; plain ones and years are not", () => {
  const headings = ["Steg 1: Gör en lista", "Steg 2: Skriv upp dina utgifter", "Steg 3: Ändra din budget"];
  assert.deepEqual(droppedNumberedSections(headings, [false, true, false], sv), ["Steg 2: Skriv upp dina utgifter"]);
  assert.deepEqual(droppedNumberedSections(["1. Öppna kontot", "2. Skriv upp utgifter"], [false, true], sv), ["2. Skriv upp utgifter"]);
  assert.deepEqual(droppedNumberedSections(["Om pengarna inte räcker", "2026: nya regler för bidrag"], [true, true], sv), []);
});

const SOURCE_PAGE = [
  "Budgetkalkylen är ett digitalt verktyg. [Starta Budgetkalkylen](https://budgetkalkylen.example.se/berakna).",
  "Budgethäftet finns som pdf. [Budgethäftet med budgetmall](https://www.example.se/globalassets/budgethaftet.pdf).",
  "[Orolig för ekonomin – vad kan du göra?](https://www.example.se/ekonomi/orolig-for-ekonomin/)",
  "![Diagram](https://www.example.se/globalassets/diagram.png)",
  "[Så gör du en budget](https://www.example.se/ekonomi/budget#)",
].join("\n\n");
const OWN = "https://www.example.se/ekonomi/budget";

test("the links the article lost come back, but not the image, the own page or a kept link", () => {
  const kept = "Se [Orolig för ekonomin](https://www.example.se/ekonomi/orolig-for-ekonomin/).";
  const missing = missingSourceLinks(SOURCE_PAGE, OWN, kept);
  assert.deepEqual(missing.map((m) => m.text), ["Starta Budgetkalkylen", "Budgethäftet med budgetmall"]);
  assert.match(linksSection(missing, sv.linksHeading), /^## Länkar och verktyg\n\n- \[Starta Budgetkalkylen\]/);
  assert.equal(linksSection([], sv.linksHeading), "");
});

test("length bound: a page built from its siblings is refused, a thin page isn't refused for headroom", () => {
  assert.equal(lengthWithinSources(24_171, 24_558), true);
  assert.equal(lengthWithinSources(73_636, 31_487), false);
  assert.equal(lengthWithinSources(6_000, 1_300), true);
});

test("a numbered list that skips a number is a gap; split lists are not", () => {
  assert.equal(hasNumberedGap("1. Ett\n2. Två\n3. Tre\n4. Fyra\n5. Fem\n6. Sex\n8. Åtta"), true);
  assert.equal(hasNumberedGap("1. Ett\n2. Två\n\n### Nästa\n\n1. Ett igen"), false);
  assert.equal(hasNumberedGap("6. Sex\n\nEn text.\n\n8. Åtta"), false);
  assert.equal(hasNumberedGap("1. Ett\n\n2. Två\n\n4. Fyra"), true);
});

test("an outline section named after a sibling page is dropped unless too few would remain", () => {
  const sections = [{ heading: "Skydd mot graviditet" }, { heading: "Förvaring" }, { heading: "Kondom" }, { heading: "Femidom" }];
  assert.deepEqual(withoutSiblingSections(sections, ["Skydd mot graviditet"], 3).map((s) => s.heading), ["Förvaring", "Kondom", "Femidom"]);
  const three = [{ heading: "skydd mot graviditet!" }, { heading: "Kondom" }, { heading: "Femidom" }];
  assert.equal(withoutSiblingSections(three, ["Skydd mot graviditet"], 3).length, 3);
});

test("a heading with no text is empty", () => {
  assert.equal(hasEmptyHeading("## \n\nHär är vad de innebär."), true);
  assert.equal(hasEmptyHeading("## Skydd mot graviditet\n\nText."), false);
});
