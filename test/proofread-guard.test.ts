// Proofreading runs after the fact-check and nothing re-checks it, so this guard is the
// only thing keeping a "typo fix" from changing meaning.
import { test } from "node:test";
import assert from "node:assert/strict";
import { applyCorrections, isSafeCorrection, type GuardLanguage } from "../src/guards/proofread-guard.js";
import { en } from "../src/language/en.js";
import { sv } from "../src/language/sv.js";

const SV = sv as GuardLanguage;
const EN = en as GuardLanguage;

test("sv: blocks one-letter fixes that change meaning", () => {
  for (const [from, to] of [
    ["juni", "juli"], ["Juni", "Juli"], ["maj", "mars"], ["tre månader", "två månader"], ["sex veckor", "sju veckor"],
    ["sjutton", "sjuttio"], ["lagligt", "olagligt"], ["tillåtet", "otillåtet"], ["möjligt", "omöjligt"], ["max", "min"],
    ["CSN", "CSV"], ["hos CSN", "hos CSV"], ["kan du", "ska du"], ["18 år", "19 år"],
  ]) {
    assert.equal(isSafeCorrection({ from, to }, SV), false, `${from} → ${to}`);
  }
});

test("sv: allows genuine spelling and agreement fixes", () => {
  for (const [from, to] of [
    ["ställan dig", "ställa dig"], ["Ställan dig", "Ställa dig"], ["ett stor problem", "ett stort problem"],
    ["att att", "att"], ["hyreskontrak", "hyreskontrakt"], ["Försäkringskasan", "Försäkringskassan"],
  ]) {
    assert.equal(isSafeCorrection({ from, to }, SV), true, `${from} → ${to}`);
  }
});

test("en: blocks one-letter fixes that change meaning", () => {
  for (const [from, to] of [
    ["June", "July"], ["legal", "illegal"], ["valid", "invalid"], ["able", "unable"], ["can apply", "can't apply"],
    ["you may", "you must"], ["six weeks", "seven weeks"], ["max", "min"], ["IRS", "IRA"], ["18 years", "19 years"],
    ["at least", "at most"], ["before", "after"],
  ]) {
    assert.equal(isSafeCorrection({ from, to }, EN), false, `${from} → ${to}`);
  }
});

test("en: allows genuine spelling and agreement fixes", () => {
  for (const [from, to] of [
    ["recieve", "receive"], ["the rules says", "the rules say"], ["the the", "the"], ["seperate", "separate"],
    ["Goverment", "Government"], ["it's own", "its own"],
  ]) {
    assert.equal(isSafeCorrection({ from, to }, EN), true, `${from} → ${to}`);
  }
});

test("never touches links, markdown or digits", () => {
  for (const [from, to] of [["[form](x)", "[forms](x)"], ["**fee**", "**fees**"], ["2 days", "3 days"], ["https://a", "https://b"]]) {
    assert.equal(isSafeCorrection({ from, to }, EN), false, `${from} → ${to}`);
  }
});

test("applies a correction only when its span occurs exactly once", () => {
  const text = "Ställan dig i kö. Ställan dig igen.";
  assert.deepEqual(applyCorrections(text, [{ from: "Ställan dig", to: "Ställa dig" }], SV), { text, applied: 0 });
  assert.deepEqual(applyCorrections("Du ska ställan dig i kö.", [{ from: "ställan dig", to: "ställa dig" }], SV), {
    text: "Du ska ställa dig i kö.",
    applied: 1,
  });
});
