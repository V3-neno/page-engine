// Minimal robots.txt support (RFC 9309): user-agent groups, Allow/Disallow
// with `*` and `$` wildcards (longest match wins, Allow wins ties), and the
// non-standard but widely used Crawl-delay. Real CMSes use exactly
// these features (e.g. `Disallow: /*?sv.state=*`).

export interface RobotsRules {
  allow: string[];
  disallow: string[];
  crawlDelaySec: number | null;
}

interface Group {
  agents: string[];
  rules: RobotsRules;
}

export const ALLOW_ALL: RobotsRules = { allow: [], disallow: [], crawlDelaySec: null };

export function parseRobots(txt: string, agentToken: string): RobotsRules {
  const groups: Group[] = [];
  let current: Group | null = null;
  let lastWasAgent = false;

  for (const rawLine of txt.split(/\r?\n/)) {
    const line = rawLine.replace(/#.*$/, "").trim();
    const sep = line.indexOf(":");
    if (sep === -1) continue;

    const key = line.slice(0, sep).trim().toLowerCase().replace(/^﻿/, "");
    const value = line.slice(sep + 1).trim();

    if (key === "user-agent") {
      // Consecutive user-agent lines share one group
      if (!current || !lastWasAgent) {
        current = { agents: [], rules: { allow: [], disallow: [], crawlDelaySec: null } };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
      lastWasAgent = true;
      continue;
    }

    lastWasAgent = false;
    if (!current) continue;

    if (key === "allow" && value) current.rules.allow.push(value);
    else if (key === "disallow" && value) current.rules.disallow.push(value);
    else if (key === "crawl-delay") {
      const delay = Number(value);
      if (Number.isFinite(delay) && delay >= 0) current.rules.crawlDelaySec = delay;
    }
  }

  const token = agentToken.toLowerCase();
  const specific = groups.filter((g) => g.agents.includes(token));
  const matched = specific.length > 0 ? specific : groups.filter((g) => g.agents.includes("*"));

  return matched.reduce<RobotsRules>(
    (acc, g) => ({
      allow: [...acc.allow, ...g.rules.allow],
      disallow: [...acc.disallow, ...g.rules.disallow],
      crawlDelaySec: g.rules.crawlDelaySec ?? acc.crawlDelaySec,
    }),
    { allow: [], disallow: [], crawlDelaySec: null },
  );
}

function patternMatches(pattern: string, path: string): boolean {
  const anchored = pattern.endsWith("$");
  const body = anchored ? pattern.slice(0, -1) : pattern;
  const regex = body
    .split("*")
    .map((part) => part.replace(/[.+?^${}()|[\]\\]/g, "\\$&"))
    .join(".*");
  return new RegExp(`^${regex}${anchored ? "$" : ""}`).test(path);
}

/** `pathAndQuery` is `url.pathname + url.search`. */
export function isPathAllowed(rules: RobotsRules, pathAndQuery: string): boolean {
  let best: { length: number; allow: boolean } | null = null;

  for (const pattern of rules.disallow) {
    if (patternMatches(pattern, pathAndQuery) && (!best || pattern.length > best.length)) {
      best = { length: pattern.length, allow: false };
    }
  }
  for (const pattern of rules.allow) {
    if (patternMatches(pattern, pathAndQuery) && (!best || pattern.length >= best.length)) {
      best = { length: pattern.length, allow: true };
    }
  }

  return best?.allow ?? true;
}
