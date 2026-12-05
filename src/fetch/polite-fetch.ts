import { ALLOW_ALL, isPathAllowed, parseRobots, type RobotsRules } from "./robots.js";
import { normalizeDomain, sleep } from "../util/misc.js";

// Every page the engine fetches goes through here, so "don't get blocked, don't be a
// burden" is enforced in one place:
//  - robots.txt respected (cached per domain), including Crawl-delay
//  - a minimum interval between requests to the same domain, kept in a DomainStore so it
//    also holds across separate runs
//  - a hard cap on requests per run and per domain per run
//  - 429/503 puts the whole domain on a multi-hour backoff, no retries
//  - conditional GET (ETag / Last-Modified), so an unchanged page costs a 304
//  - redirects are followed by hand, only on the same site and only where robots.txt allows;
//    a redirect to another site is returned to the caller, never followed

export interface DomainRecord {
  lastRequestAt?: number;
  backoffUntil?: number;
  robotsTxt?: string;
  robotsFetchedAt?: number;
}

/** Where per-domain politeness state lives between runs. FileStore and MemoryStore implement it. */
export interface DomainStore {
  getDomain(domain: string): Promise<DomainRecord | null>;
  updateDomain(domain: string, patch: Partial<DomainRecord>): Promise<void>;
}

export type PoliteFetchResult =
  | { kind: "ok"; html: string; url: string; etag: string | null; lastModified: string | null }
  | { kind: "not-modified" }
  | { kind: "disallowed" }
  | { kind: "gone"; status: number }
  | { kind: "skipped"; reason: string }
  /** The page redirects to another site. Not followed: fetch `location` yourself if you trust it. */
  | { kind: "redirected"; location: string }
  | { kind: "error"; message: string };

/** RFC 9309 asks crawlers to follow at least five redirects for robots.txt; the same limit applies to pages */
const MAX_REDIRECTS = 5;

export interface PoliteFetcherOptions {
  /** Sent with every request. Say who you are and how to reach you: "MyBot/1.0 (+https://example.com/bot)" */
  userAgent: string;
  /** The token matched against robots.txt user-agent groups, e.g. "MyBot" */
  robotsToken: string;
  domainStore: DomainStore;
  /** Epoch ms after which nothing new is started. Default: none. */
  deadline?: number;
  maxTotal?: number;
  maxPerDomain?: number;
  minDomainIntervalMs?: number;
  requestTimeoutMs?: number;
  robotsTtlMs?: number;
  throttleBackoffMs?: number;
  maxHtmlChars?: number;
}

interface DomainState {
  lastRequestAt: number;
  backoffUntil: number;
  robots: RobotsRules | null; // null = robots.txt unreachable this run → don't fetch
}

export class PoliteFetcher {
  private total = 0;
  private perDomain = new Map<string, number>();
  private domains = new Map<string, DomainState>();
  private readonly o: Required<PoliteFetcherOptions>;

  constructor(options: PoliteFetcherOptions) {
    this.o = {
      deadline: Number.POSITIVE_INFINITY,
      maxTotal: 15,
      maxPerDomain: 5,
      minDomainIntervalMs: 5_000,
      requestTimeoutMs: 15_000,
      // RFC 9309 §2.4: don't use a cached robots.txt for more than 24 hours
      robotsTtlMs: 86_400_000,
      throttleBackoffMs: 6 * 3_600_000,
      maxHtmlChars: 3_000_000,
      ...options,
    };
  }

  get fetchCount(): number {
    return this.total;
  }

  /** Cheap pre-check so callers can skip work for a domain that's out of budget. */
  hasBudgetFor(domain: string): boolean {
    const d = normalizeDomain(domain);
    return this.total < this.o.maxTotal && (this.perDomain.get(d) ?? 0) < this.o.maxPerDomain && Date.now() < this.o.deadline;
  }

  async fetch(url: string, validators?: { etag?: string | null; lastModified?: string | null }): Promise<PoliteFetchResult> {
    const target = new URL(url);
    if (target.protocol !== "https:" && target.protocol !== "http:") return { kind: "error", message: "not an http(s) URL" };
    const domain = normalizeDomain(target.hostname);

    if (!this.hasBudgetFor(domain)) return { kind: "skipped", reason: "fetch budget used up for this run" };
    const state = await this.domainState(domain, target.origin);
    if (state.backoffUntil > Date.now()) return { kind: "skipped", reason: "domain is backing off after 429/503" };
    if (!state.robots) return { kind: "skipped", reason: "robots.txt unreachable" };
    if (!isPathAllowed(state.robots, target.pathname + target.search)) return { kind: "disallowed" };
    if (!this.hasBudgetFor(domain)) return { kind: "skipped", reason: "fetch budget used up for this run" };
    if (!(await this.waitForTurn(state))) return { kind: "skipped", reason: "would exceed the run's time budget" };

    const headers: Record<string, string> = { "User-Agent": this.o.userAgent, Accept: "text/html" };
    if (validators?.etag) headers["If-None-Match"] = validators.etag;
    if (validators?.lastModified) headers["If-Modified-Since"] = validators.lastModified;

    let res: Response;
    let finalUrl: string;
    try {
      const followed = await this.requestFollowing(domain, state, url, headers, state.robots);
      if (!("res" in followed)) return followed;
      ({ res, url: finalUrl } = followed);
    } catch (err) {
      return { kind: "error", message: (err as Error).message };
    }

    if (res.status === 304) return { kind: "not-modified" };
    if (res.status === 404 || res.status === 410) return { kind: "gone", status: res.status };
    if (res.status === 429 || res.status === 503) {
      await this.backOff(domain, state, res.headers.get("retry-after"));
      return { kind: "skipped", reason: `source answered ${res.status}, backing off` };
    }
    if (!res.ok) return { kind: "error", message: `HTTP ${res.status}` };

    const contentType = res.headers.get("content-type") ?? "";
    if (!contentType.includes("text/html")) return { kind: "error", message: `not HTML (${contentType || "unknown type"})` };
    const html = await res.text();
    if (html.length > this.o.maxHtmlChars) return { kind: "error", message: "page too large" };
    return { kind: "ok", html, url: finalUrl, etag: res.headers.get("etag"), lastModified: res.headers.get("last-modified") };
  }

  private async domainState(domain: string, origin: string): Promise<DomainState> {
    const cached = this.domains.get(domain);
    if (cached) return cached;

    const row = await this.o.domainStore.getDomain(domain);
    const state: DomainState = { lastRequestAt: row?.lastRequestAt ?? 0, backoffUntil: row?.backoffUntil ?? 0, robots: null };
    this.domains.set(domain, state);

    if (row?.robotsFetchedAt && Date.now() - row.robotsFetchedAt < this.o.robotsTtlMs) {
      state.robots = parseRobots(row.robotsTxt ?? "", this.o.robotsToken);
      return state;
    }
    if (state.backoffUntil > Date.now() || !this.hasBudgetFor(domain)) return state;
    if (!(await this.waitForTurn(state))) return state;

    try {
      const followed = await this.requestFollowing(domain, state, `${origin}/robots.txt`, { "User-Agent": this.o.userAgent }, null);
      // A robots.txt that redirects off-site is treated as unreachable: skip the domain this run
      if (!("res" in followed)) return state;
      const res = followed.res;
      if (res.ok) {
        const txt = (await res.text()).slice(0, 500_000);
        state.robots = parseRobots(txt, this.o.robotsToken);
        await this.o.domainStore.updateDomain(domain, { robotsTxt: txt, robotsFetchedAt: Date.now() });
      } else if (res.status >= 400 && res.status < 500 && res.status !== 429) {
        // RFC 9309: an unavailable (4xx) robots.txt means no restrictions
        state.robots = ALLOW_ALL;
        await this.o.domainStore.updateDomain(domain, { robotsTxt: "", robotsFetchedAt: Date.now() });
      } else if (res.status === 429 || res.status === 503) {
        await this.backOff(domain, state, res.headers.get("retry-after"));
      }
      // any other 5xx: RFC 9309 says assume full disallow, so robots stays null
    } catch {
      // network error: same as 5xx, skip the domain this run
    }
    return state;
  }

  /**
   * A request that follows up to MAX_REDIRECTS redirects itself, never automatically: each
   * hop must stay on the same site, be allowed by robots.txt (when known), fit the budget
   * and wait its turn. A redirect to another site is returned, not followed: that site has
   * its own robots.txt and its own trust decision, so the caller decides.
   */
  private async requestFollowing(
    domain: string,
    state: DomainState,
    url: string,
    headers: Record<string, string>,
    robots: RobotsRules | null,
  ): Promise<{ res: Response; url: string } | PoliteFetchResult> {
    let current = url;
    for (let hop = 0; ; hop++) {
      const res = await this.request(domain, state, current, headers);
      const location = res.status >= 300 && res.status < 400 && res.status !== 304 ? res.headers.get("location") : null;
      if (!location) return { res, url: current };
      await res.body?.cancel().catch(() => {});
      const next = new URL(location, current);
      if (next.protocol !== "https:" && next.protocol !== "http:") return { kind: "error", message: "redirected to a non-http URL" };
      if (normalizeDomain(next.hostname) !== domain) return { kind: "redirected", location: next.href };
      if (hop + 1 > MAX_REDIRECTS) return { kind: "error", message: "too many redirects" };
      if (robots && !isPathAllowed(robots, next.pathname + next.search)) return { kind: "disallowed" };
      if (!this.hasBudgetFor(domain)) return { kind: "skipped", reason: "fetch budget used up for this run" };
      if (!(await this.waitForTurn(state))) return { kind: "skipped", reason: "would exceed the run's time budget" };
      current = next.href;
    }
  }

  private async waitForTurn(state: DomainState): Promise<boolean> {
    const interval = Math.max(this.o.minDomainIntervalMs, (state.robots?.crawlDelaySec ?? 0) * 1000);
    const waitMs = state.lastRequestAt + interval - Date.now();
    if (waitMs <= 0) return true;
    if (Date.now() + waitMs + this.o.requestTimeoutMs > this.o.deadline) return false;
    await sleep(waitMs);
    return true;
  }

  private async request(domain: string, state: DomainState, url: string, headers: Record<string, string>): Promise<Response> {
    this.total++;
    this.perDomain.set(domain, (this.perDomain.get(domain) ?? 0) + 1);
    state.lastRequestAt = Date.now();
    try {
      return await fetch(url, { headers, redirect: "manual", signal: AbortSignal.timeout(this.o.requestTimeoutMs) });
    } finally {
      state.lastRequestAt = Date.now();
      await this.o.domainStore.updateDomain(domain, { lastRequestAt: state.lastRequestAt }).catch(() => {});
    }
  }

  private async backOff(domain: string, state: DomainState, retryAfter: string | null): Promise<void> {
    const retryAfterMs = retryAfter ? Number(retryAfter) * 1000 : Number.NaN;
    const until = Date.now() + Math.ceil(Math.max(this.o.throttleBackoffMs, Number.isFinite(retryAfterMs) ? retryAfterMs : 0));
    state.backoffUntil = until;
    await this.o.domainStore.updateDomain(domain, { backoffUntil: until }).catch(() => {});
  }
}
