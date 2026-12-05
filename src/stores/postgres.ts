import type { DomainRecord, DomainStore } from "../fetch/polite-fetch.js";
import type { Draft, Hold, Store } from "../types.js";

/**
 * Runs one SQL statement with $1… parameters and returns its rows. Any Postgres driver fits:
 *
 *   pg:                  (text, params) => pool.query(text, params).then((r) => r.rows)
 *   postgres.js:         (text, params) => sql.unsafe(text, params)
 *   @neondatabase/serverless: (text, params) => neon(url).query(text, params)
 *   PGlite:              (text, params) => db.query(text, params).then((r) => r.rows)
 *
 * Every operation is a single statement, so drivers without sessions or multi-statement
 * transactions (HTTP drivers on serverless platforms) work too.
 */
export type SqlQuery = (text: string, params: unknown[]) => Promise<Record<string, unknown>[]>;

export interface PostgresStoreOptions {
  /** Prefix for the two tables. Default "page_engine" → page_engine_jobs, page_engine_domains */
  tablePrefix?: string;
}

/** The schema, for running in your own migrations instead of `ensureSchema()`. */
export function postgresSchema(tablePrefix = "page_engine"): string[] {
  const p = checkPrefix(tablePrefix);
  return [
    `create table if not exists ${p}_jobs (
      id text primary key,
      draft jsonb,
      hold jsonb,
      lease_owner text,
      lease_until timestamptz,
      updated_at timestamptz not null default now()
    )`,
    `create table if not exists ${p}_domains (
      domain text primary key,
      last_request_at bigint,
      backoff_until bigint,
      robots_txt text,
      robots_fetched_at bigint
    )`,
  ];
}

function checkPrefix(prefix: string): string {
  if (!/^[a-z_][a-z0-9_]{0,40}$/.test(prefix)) throw new Error(`invalid table prefix "${prefix}"`);
  return prefix;
}

/** jsonb comes back parsed from most drivers, as a string from some. Written as text and cast
 * in SQL ($n::text::jsonb), so drivers that serialise json parameters themselves (postgres.js)
 * can't encode it twice. */
const json = <T>(value: unknown): T | null =>
  value === null || value === undefined ? null : ((typeof value === "string" ? JSON.parse(value) : value) as T);
/** bigint comes back as a string from pg */
const num = (value: unknown): number | undefined => (value === null || value === undefined ? undefined : Number(value));

const DOMAIN_COLUMNS = {
  lastRequestAt: "last_request_at",
  backoffUntil: "backoff_until",
  robotsTxt: "robots_txt",
  robotsFetchedAt: "robots_fetched_at",
} as const satisfies Record<keyof DomainRecord, string>;

/**
 * Drafts, holds, leases and fetch politeness state in Postgres, shared by every worker that
 * points at the same database.
 *
 * A lease is ONE atomic statement: insert the row, or update it only when the lease is free,
 * expired, or already this owner's. Postgres row locking makes two concurrent claims
 * serialize, so exactly one wins. Expiry is set and compared on the database clock, so
 * workers on machines with drifting clocks still agree.
 */
export class PostgresStore implements Store, DomainStore {
  private readonly jobs: string;
  private readonly domains: string;

  constructor(
    private readonly query: SqlQuery,
    private readonly options: PostgresStoreOptions = {},
  ) {
    const p = checkPrefix(options.tablePrefix ?? "page_engine");
    this.jobs = `${p}_jobs`;
    this.domains = `${p}_domains`;
  }

  /** Creates the tables if they don't exist. Safe to call on every start. */
  async ensureSchema(): Promise<void> {
    for (const statement of postgresSchema(this.options.tablePrefix)) await this.query(statement, []);
  }

  async getDraft(id: string): Promise<Draft | null> {
    const [row] = await this.query(`select draft from ${this.jobs} where id = $1`, [id]);
    return json<Draft>(row?.draft);
  }

  async saveDraft(id: string, draft: Draft): Promise<void> {
    await this.query(
      `insert into ${this.jobs} (id, draft) values ($1, $2::text::jsonb)
       on conflict (id) do update set draft = excluded.draft, updated_at = now()`,
      [id, JSON.stringify(draft)],
    );
  }

  async clearDraft(id: string): Promise<void> {
    await this.query(`update ${this.jobs} set draft = null, updated_at = now() where id = $1`, [id]);
  }

  async getHold(id: string): Promise<Hold | null> {
    const [row] = await this.query(`select hold from ${this.jobs} where id = $1`, [id]);
    return json<Hold>(row?.hold);
  }

  async setHold(id: string, hold: Hold | null): Promise<void> {
    await this.query(
      `insert into ${this.jobs} (id, hold) values ($1, $2::text::jsonb)
       on conflict (id) do update set hold = excluded.hold, updated_at = now()`,
      [id, hold === null ? null : JSON.stringify(hold)],
    );
  }

  async claim(id: string, ms: number, owner: string): Promise<boolean> {
    const rows = await this.query(
      `insert into ${this.jobs} (id, lease_owner, lease_until)
       values ($1, $2, now() + $3::double precision * interval '1 millisecond')
       on conflict (id) do update
         set lease_owner = excluded.lease_owner, lease_until = excluded.lease_until, updated_at = now()
         where ${this.jobs}.lease_until is null
            or ${this.jobs}.lease_until < now()
            or ${this.jobs}.lease_owner = excluded.lease_owner
       returning id`,
      [id, owner, Math.ceil(ms)],
    );
    return rows.length > 0;
  }

  async release(id: string, owner: string): Promise<void> {
    await this.query(
      `update ${this.jobs} set lease_owner = null, lease_until = null, updated_at = now()
       where id = $1 and lease_owner = $2`,
      [id, owner],
    );
  }

  async getDomain(domain: string): Promise<DomainRecord | null> {
    const [row] = await this.query(
      `select last_request_at, backoff_until, robots_txt, robots_fetched_at from ${this.domains} where domain = $1`,
      [domain],
    );
    if (!row) return null;
    const record: DomainRecord = {};
    if (row.last_request_at != null) record.lastRequestAt = num(row.last_request_at);
    if (row.backoff_until != null) record.backoffUntil = num(row.backoff_until);
    if (row.robots_txt != null) record.robotsTxt = String(row.robots_txt);
    if (row.robots_fetched_at != null) record.robotsFetchedAt = num(row.robots_fetched_at);
    return record;
  }

  async updateDomain(domain: string, patch: Partial<DomainRecord>): Promise<void> {
    const keys = (Object.keys(patch) as (keyof DomainRecord)[]).filter((k) => Object.hasOwn(DOMAIN_COLUMNS, k) && patch[k] !== undefined);
    if (keys.length === 0) return;
    const columns = keys.map((k) => DOMAIN_COLUMNS[k]);
    await this.query(
      `insert into ${this.domains} (domain, ${columns.join(", ")})
       values ($1, ${columns.map((_, i) => `$${i + 2}`).join(", ")})
       on conflict (domain) do update set ${columns.map((c) => `${c} = excluded.${c}`).join(", ")}`,
      [domain, ...keys.map((k) => patch[k])],
    );
  }
}
