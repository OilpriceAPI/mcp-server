import type { DemoCacheEntry, DemoCacheStore } from "../src/energyPlugin.js";
import type { D1Like } from "./d1OAuthStore.js";

const TABLE = "mcp_demo_cache";

/**
 * Cloudflare D1 backing store for keyless demo responses (`/v1/demo/prices` and
 * `/v1/demo/commodities`). Keeps all Worker isolates across PoPs sharing one
 * 1-hour cache instead of refetching upstream on every cold start.
 */
export class D1DemoCacheStore implements DemoCacheStore {
  constructor(private db: D1Like) {}

  async get(key: string, now: number): Promise<DemoCacheEntry | undefined> {
    const row = await this.db
      .prepare(
        `SELECT data, fetched_at, expires_at FROM ${TABLE}
         WHERE cache_key = ?1 AND expires_at > ?2`,
      )
      .bind(key, now)
      .first<{ data: string; fetched_at: string; expires_at: number }>();
    if (!row) return undefined;
    try {
      const expires = Number(row.expires_at);
      if (!Number.isFinite(expires) || expires <= now) return undefined;
      return {
        data: JSON.parse(String(row.data)),
        fetchedAt: String(row.fetched_at),
        expires,
      };
    } catch {
      return undefined;
    }
  }

  async put(key: string, entry: DemoCacheEntry): Promise<void> {
    await this.db
      .prepare(
        `INSERT INTO ${TABLE} (cache_key, data, fetched_at, expires_at)
         VALUES (?1, ?2, ?3, ?4)
         ON CONFLICT (cache_key) DO UPDATE SET data = excluded.data,
           fetched_at = excluded.fetched_at,
           expires_at = excluded.expires_at`,
      )
      .bind(key, JSON.stringify(entry.data), entry.fetchedAt, entry.expires)
      .run();
  }

  async prune(now: number): Promise<void> {
    await this.db
      .prepare(`DELETE FROM ${TABLE} WHERE expires_at <= ?1`)
      .bind(now)
      .run();
  }
}
