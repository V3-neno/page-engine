import type { DomainRecord, DomainStore } from "../fetch/polite-fetch.js";
import type { Draft, Hold, PublishedArticle, Publisher, Store } from "../types.js";
import type { CachedSource, SourceCache } from "../sources/sources.js";

/** Keeps everything in memory. For tests and one-off scripts: nothing survives the process. */
export class MemoryStore implements Store, DomainStore, SourceCache {
  readonly drafts = new Map<string, Draft>();
  readonly holds = new Map<string, Hold>();
  readonly leases = new Map<string, { owner: string; until: number }>();
  readonly domains = new Map<string, DomainRecord>();
  readonly sources = new Map<string, CachedSource>();

  async getSource(url: string) {
    return this.sources.get(url) ?? null;
  }
  async setSource(url: string, entry: CachedSource) {
    this.sources.set(url, entry);
  }

  async getDraft(id: string) {
    const d = this.drafts.get(id);
    return d ? structuredClone(d) : null;
  }
  async saveDraft(id: string, draft: Draft) {
    this.drafts.set(id, structuredClone(draft));
  }
  async clearDraft(id: string) {
    this.drafts.delete(id);
  }
  async getHold(id: string) {
    return this.holds.get(id) ?? null;
  }
  async setHold(id: string, hold: Hold | null) {
    if (hold) this.holds.set(id, hold);
    else this.holds.delete(id);
  }
  async claim(id: string, ms: number, owner: string) {
    const current = this.leases.get(id);
    if (current && current.owner !== owner && current.until > Date.now()) return false;
    this.leases.set(id, { owner, until: Date.now() + ms });
    return true;
  }
  async release(id: string, owner: string) {
    if (this.leases.get(id)?.owner === owner) this.leases.delete(id);
  }
  async getDomain(domain: string) {
    return this.domains.get(domain) ?? null;
  }
  async updateDomain(domain: string, patch: Partial<DomainRecord>) {
    this.domains.set(domain, { ...this.domains.get(domain), ...patch });
  }
}

/** Collects published pages in memory. */
export class MemoryPublisher implements Publisher {
  readonly published: PublishedArticle[] = [];
  async publish(article: PublishedArticle) {
    this.published.push(article);
  }
}
