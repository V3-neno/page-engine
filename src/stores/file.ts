import { randomUUID } from "node:crypto";
import { link, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { DomainRecord, DomainStore } from "../fetch/polite-fetch.js";
import type { Draft, Hold, Store } from "../types.js";
import type { CachedSource, SourceCache } from "../sources/sources.js";
import { hash } from "../util/misc.js";
import { sleep } from "../util/misc.js";

interface Lock {
  owner: string;
  until: number;
}

/** A lock file that can't be read and is younger than this is still being written: treat it as held. */
const UNREADABLE_GRACE_MS = 10_000;

const code = (err: unknown) => (err as NodeJS.ErrnoException).code;

/**
 * Keeps drafts, holds, leases and fetch politeness state as JSON files in one directory:
 *
 *   <dir>/drafts/<id>.json   <dir>/holds/<id>.json   <dir>/locks/<id>.lock   <dir>/domains.json
 *   <dir>/sources/<url hash>.json (fetched pages, for conditional requests)
 *
 * For processes on ONE machine. Every file is written to a temporary name and then moved
 * into place, so a reader never sees half a file. A lock is created with its contents in one
 * step (hard link, which fails if the lock exists), and an expired lock is taken over by
 * renaming it away first, which only one process can win.
 *
 * Remaining limits: a process paused past its own lease can overwrite the new owner's lock
 * in the instant before it notices; `domains.json` updates from separate processes can
 * overwrite each other (politeness state only). For several machines, use PostgresStore.
 */
export class FileStore implements Store, DomainStore, SourceCache {
  /** Serialises this process's read-modify-write updates of domains.json */
  private domainQueue: Promise<unknown> = Promise.resolve();

  constructor(readonly dir: string) {}

  private path(kind: "drafts" | "holds" | "locks", id: string) {
    return join(this.dir, kind, kind === "locks" ? `${id}.lock` : `${id}.json`);
  }

  private tmp(path: string) {
    return `${path}.${process.pid}.${randomUUID().slice(0, 8)}.tmp`;
  }

  private async read<T>(path: string): Promise<T | null> {
    try {
      return JSON.parse(await readFile(path, "utf8")) as T;
    } catch (err) {
      if (code(err) === "ENOENT") return null;
      throw err;
    }
  }

  /**
   * Rename, retried briefly on Windows, where replacing a file another process (or a virus
   * scanner) has open fails with EPERM/EACCES/EBUSY for a moment.
   */
  private async move(from: string, to: string) {
    for (let attempt = 0; ; attempt++) {
      try {
        await rename(from, to);
        return;
      } catch (err) {
        if (attempt >= 5 || !["EPERM", "EACCES", "EBUSY"].includes(code(err) ?? "")) throw err;
        await sleep(20 * 2 ** attempt);
      }
    }
  }

  /** Write to a temporary file, then move it into place. */
  private async write(path: string, value: unknown) {
    await mkdir(join(path, ".."), { recursive: true });
    const tmp = this.tmp(path);
    await writeFile(tmp, JSON.stringify(value, null, 2));
    try {
      await this.move(tmp, path);
    } catch (err) {
      await rm(tmp, { force: true });
      throw err;
    }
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

  /** Creates the lock with its contents in one step. False if a lock already exists. */
  private async createLock(path: string, lock: Lock): Promise<boolean> {
    const tmp = this.tmp(path);
    await writeFile(tmp, JSON.stringify(lock));
    try {
      await link(tmp, path);
      return true;
    } catch (err) {
      if (code(err) === "EEXIST") return false;
      throw err;
    } finally {
      await rm(tmp, { force: true });
    }
  }

  /** The lock's contents; "busy" when it exists but can't be read yet. */
  private async readLock(path: string): Promise<Lock | "busy" | null> {
    try {
      return JSON.parse(await readFile(path, "utf8")) as Lock;
    } catch (err) {
      if (code(err) === "ENOENT") return null;
      const info = await stat(path).catch(() => null);
      if (!info) return null;
      return Date.now() - info.mtimeMs < UNREADABLE_GRACE_MS ? "busy" : { owner: "", until: 0 };
    }
  }

  async claim(id: string, ms: number, owner: string): Promise<boolean> {
    const path = this.path("locks", id);
    await mkdir(join(path, ".."), { recursive: true });
    const lock: Lock = { owner, until: Date.now() + ms };

    for (let attempt = 0; attempt < 3; attempt++) {
      if (await this.createLock(path, lock)) return true;
      const current = await this.readLock(path);
      if (current === null) continue; // released in between: try to create again
      if (current === "busy") return false;
      if (current.owner === owner) {
        await this.write(path, lock); // extend our own lease
        return true;
      }
      if (current.until > Date.now()) return false;

      // Expired: move it aside first. Only one process can win this rename.
      const aside = this.tmp(path);
      try {
        await rename(path, aside);
      } catch (err) {
        if (code(err) === "ENOENT") continue; // someone else got there first
        throw err;
      }
      const moved = await this.read<Lock>(aside).catch(() => null);
      if (moved && moved.owner !== current.owner && moved.until > Date.now()) {
        // We moved a lock someone created a moment ago, not the expired one: put it back
        await link(aside, path).catch(() => {});
        await rm(aside, { force: true });
        return false;
      }
      await rm(aside, { force: true });
    }
    return false;
  }

  async release(id: string, owner: string): Promise<void> {
    const path = this.path("locks", id);
    // Move it aside, then check: deleting after a separate read could remove a lock someone else just took
    const aside = this.tmp(path);
    try {
      await rename(path, aside);
    } catch (err) {
      if (code(err) === "ENOENT") return;
      throw err;
    }
    const current = await this.read<Lock>(aside).catch(() => null);
    if (current && current.owner !== owner) await link(aside, path).catch(() => {}); // not ours: put it back
    await rm(aside, { force: true });
  }

  getSource(url: string): Promise<CachedSource | null> {
    return this.read<CachedSource>(join(this.dir, "sources", `${hash(url)}.json`));
  }
  setSource(url: string, entry: CachedSource): Promise<void> {
    return this.write(join(this.dir, "sources", `${hash(url)}.json`), entry);
  }

  private domainsPath() {
    return join(this.dir, "domains.json");
  }
  async getDomain(domain: string): Promise<DomainRecord | null> {
    const all = (await this.read<Record<string, DomainRecord>>(this.domainsPath())) ?? {};
    return all[domain] ?? null;
  }
  updateDomain(domain: string, patch: Partial<DomainRecord>): Promise<void> {
    const next = this.domainQueue.then(async () => {
      const all = (await this.read<Record<string, DomainRecord>>(this.domainsPath())) ?? {};
      all[domain] = { ...all[domain], ...patch };
      await this.write(this.domainsPath(), all);
    });
    this.domainQueue = next.catch(() => {});
    return next;
  }
}
