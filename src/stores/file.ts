import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { DomainRecord, DomainStore } from "../fetch/polite-fetch.js";
import type { Draft, Hold, Store } from "../types.js";

/**
 * Keeps drafts, holds, leases and fetch politeness state as JSON files in one directory:
 *
 *   <dir>/drafts/<id>.json   <dir>/holds/<id>.json   <dir>/locks/<id>.lock   <dir>/domains.json
 *
 * Leases are lock files created exclusively, which keeps separate processes on ONE machine
 * apart. Taking over an expired lease is not atomic, so for workers on several machines,
 * implement `Store` on a database (one conditional UPDATE … RETURNING per claim).
 */
export class FileStore implements Store, DomainStore {
  constructor(readonly dir: string) {}

  private path(kind: "drafts" | "holds" | "locks", id: string) {
    return join(this.dir, kind, kind === "locks" ? `${id}.lock` : `${id}.json`);
  }

  private async read<T>(path: string): Promise<T | null> {
    try {
      return JSON.parse(await readFile(path, "utf8")) as T;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw err;
    }
  }

  /** Write to a temporary file, then rename: a crash never leaves half a JSON file. */
  private async write(path: string, value: unknown) {
    await mkdir(join(path, ".."), { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    await writeFile(tmp, JSON.stringify(value, null, 2));
    await rename(tmp, path);
  }

  getDraft(id: string) {
    return this.read<Draft>(this.path("drafts", id));
  }
  saveDraft(id: string, draft: Draft) {
    return this.write(this.path("drafts", id), draft);
  }
  async clearDraft(id: string) {
    await rm(this.path("drafts", id), { force: true });
  }
  getHold(id: string) {
    return this.read<Hold>(this.path("holds", id));
  }
  async setHold(id: string, hold: Hold | null) {
    if (hold) await this.write(this.path("holds", id), hold);
    else await rm(this.path("holds", id), { force: true });
  }

  async claim(id: string, ms: number, owner: string): Promise<boolean> {
    const path = this.path("locks", id);
    await mkdir(join(path, ".."), { recursive: true });
    const body = JSON.stringify({ owner, until: Date.now() + ms });
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        await writeFile(path, body, { flag: "wx" });
        return true;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      }
      const current = await this.read<{ owner: string; until: number }>(path).catch(() => null);
      if (current?.owner === owner) {
        await writeFile(path, body);
        return true;
      }
      if (current && current.until > Date.now()) return false;
      await rm(path, { force: true }); // expired or unreadable: take it over
    }
    return false;
  }

  async release(id: string, owner: string): Promise<void> {
    const path = this.path("locks", id);
    const current = await this.read<{ owner: string }>(path).catch(() => null);
    if (current?.owner === owner) await rm(path, { force: true });
  }

  private domainsPath() {
    return join(this.dir, "domains.json");
  }
  async getDomain(domain: string): Promise<DomainRecord | null> {
    const all = (await this.read<Record<string, DomainRecord>>(this.domainsPath())) ?? {};
    return all[domain] ?? null;
  }
  async updateDomain(domain: string, patch: Partial<DomainRecord>): Promise<void> {
    const all = (await this.read<Record<string, DomainRecord>>(this.domainsPath())) ?? {};
    all[domain] = { ...all[domain], ...patch };
    await this.write(this.domainsPath(), all);
  }
}
