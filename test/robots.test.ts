import { test } from "node:test";
import assert from "node:assert/strict";
import { isPathAllowed, parseRobots } from "../src/fetch/robots.js";

const ROBOTS = `
User-agent: *
Disallow: /private/
Disallow: /*?state=*
Allow: /private/public-page
Crawl-delay: 10

User-agent: PageEngine
User-agent: OtherBot
Disallow: /drafts$
`;

test("the generic group applies when no group names the bot", () => {
  const rules = parseRobots(ROBOTS, "SomeBot");
  assert.equal(rules.crawlDelaySec, 10);
  assert.equal(isPathAllowed(rules, "/private/x"), false);
  assert.equal(isPathAllowed(rules, "/private/public-page"), true, "longest match wins, Allow wins ties");
  assert.equal(isPathAllowed(rules, "/guide?state=1"), false, "* wildcard");
  assert.equal(isPathAllowed(rules, "/guide"), true);
});

test("a named group replaces the generic one; $ anchors the end", () => {
  const rules = parseRobots(ROBOTS, "pageengine");
  assert.equal(rules.crawlDelaySec, null);
  assert.equal(isPathAllowed(rules, "/private/x"), true);
  assert.equal(isPathAllowed(rules, "/drafts"), false);
  assert.equal(isPathAllowed(rules, "/drafts/1"), true);
});
