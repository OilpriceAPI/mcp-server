import type {
  OAuthStore,
  RecordKind,
  StoredRecord,
} from "../src/oauthStore.js";

/** Minimal D1 surface used here, so the store does not need workers-types. */
export interface D1Like {
  prepare(query: string): D1StatementLike;
  batch(statements: D1StatementLike[]): Promise<unknown[]>;
}
interface D1StatementLike {
  bind(...values: unknown[]): D1StatementLike;
  first<T = Record<string, unknown>>(): Promise<T | null>;
  all<T = Record<string, unknown>>(): Promise<{ results: T[] }>;
  run(): Promise<unknown>;
}

const TABLE = "mcp_oauth_records";

const toRecord = (row: Record<string, unknown>): StoredRecord => ({
  clientId: String(row.client_id),
  subject: row.subject == null ? undefined : String(row.subject),
  data: String(row.data),
  expires: Number(row.expires_at),
});

/**
 * Cloudflare D1 implementation of the OAuth store. Same table shape and
 * semantics as PostgresOAuthStore: payloads arrive already sealed by Sealer,
 * ids are SHA-256 hashes, and `take` is a single DELETE ... RETURNING so a
 * code or refresh token is single-use.
 */
export class D1OAuthStore implements OAuthStore {
  readonly durable = true;
  constructor(private db: D1Like) {}

  async get(kind: RecordKind, id: string, now: number) {
    const row = await this.db
      .prepare(
        `SELECT client_id, subject, data, expires_at FROM ${TABLE}
         WHERE kind = ?1 AND id = ?2 AND expires_at > ?3`,
      )
      .bind(kind, id, now)
      .first();
    return row ? toRecord(row) : undefined;
  }

  async put(kind: RecordKind, id: string, record: StoredRecord) {
    await this.db
      .prepare(
        `INSERT INTO ${TABLE} (kind, id, client_id, subject, data, expires_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6)
         ON CONFLICT (kind, id) DO UPDATE SET client_id = excluded.client_id,
           subject = excluded.subject, data = excluded.data,
           expires_at = excluded.expires_at`,
      )
      .bind(
        kind,
        id,
        record.clientId,
        record.subject ?? null,
        record.data,
        record.expires,
      )
      .run();
  }

  async take(kind: RecordKind, id: string, now: number) {
    const row = await this.db
      .prepare(
        `DELETE FROM ${TABLE} WHERE kind = ?1 AND id = ?2
         RETURNING client_id, subject, data, expires_at`,
      )
      .bind(kind, id)
      .first();
    const record = row ? toRecord(row) : undefined;
    return record && record.expires > now ? record : undefined;
  }

  async delete(kind: RecordKind, id: string) {
    await this.db
      .prepare(`DELETE FROM ${TABLE} WHERE kind = ?1 AND id = ?2`)
      .bind(kind, id)
      .run();
  }

  async count(kind: RecordKind, now: number) {
    const row = await this.db
      .prepare(
        `SELECT count(*) AS n FROM ${TABLE} WHERE kind = ?1 AND expires_at > ?2`,
      )
      .bind(kind, now)
      .first<{ n: number }>();
    return Number(row?.n ?? 0);
  }

  async revokeSubject(clientId: string, subject: string, kinds: RecordKind[]) {
    if (kinds.length === 0) return;
    await this.db.batch(
      kinds.map((kind) =>
        this.db
          .prepare(
            `DELETE FROM ${TABLE} WHERE client_id = ?1 AND subject = ?2 AND kind = ?3`,
          )
          .bind(clientId, subject, kind),
      ),
    );
  }

  async prune(now: number) {
    await this.db
      .prepare(`DELETE FROM ${TABLE} WHERE expires_at <= ?1`)
      .bind(now)
      .run();
  }

  async close() {}
}
