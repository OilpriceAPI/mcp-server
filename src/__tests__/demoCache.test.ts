import { describe, it, expect, vi, afterEach } from "vitest";
import { DemoCache, type DemoCacheEntry, type DemoCacheStore } from "../energyPlugin.js";
import { D1DemoCacheStore } from "../../worker/d1DemoCacheStore.js";
import type { D1Like } from "../../worker/d1OAuthStore.js";

function createFakeD1(): {
  db: D1Like;
  rows: Map<string, { data: string; fetched_at: string; expires_at: number }>;
} {
  const rows = new Map<
    string,
    { data: string; fetched_at: string; expires_at: number }
  >();
  const db: D1Like = {
    prepare(query: string) {
      let args: unknown[] = [];
      const stmt = {
        bind(...values: unknown[]) {
          args = values;
          return stmt;
        },
        async first<T = Record<string, unknown>>(): Promise<T | null> {
          if (query.includes("SELECT data, fetched_at, expires_at")) {
            const [key, now] = args as [string, number];
            const row = rows.get(key);
            if (!row || row.expires_at <= now) return null;
            return { ...row } as unknown as T;
          }
          return null;
        },
        async all<T = Record<string, unknown>>() {
          return { results: [] as T[] };
        },
        async run() {
          if (query.includes("INSERT INTO mcp_demo_cache")) {
            const [key, data, fetched_at, expires_at] = args as [
              string,
              string,
              string,
              number,
            ];
            rows.set(key, { data, fetched_at, expires_at });
          } else if (query.includes("DELETE FROM mcp_demo_cache")) {
            const [now] = args as [number];
            for (const [key, row] of rows.entries()) {
              if (row.expires_at <= now) rows.delete(key);
            }
          }
          return {};
        },
      };
      return stmt;
    },
    async batch() {
      return [];
    },
  };
  return { db, rows };
}

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("DemoCache with shared backing store", () => {
  it("reuses a persisted entry across separate isolate instances without refetching upstream", async () => {
    const { db } = createFakeD1();
    const store = new D1DemoCacheStore(db);
    const isolateA = new DemoCache({ store, key: "demo_prices" });
    const isolateB = new DemoCache({ store, key: "demo_prices" });

    const loadA = vi.fn().mockResolvedValue({
      status: "success",
      data: { prices: [{ code: "BRENT_CRUDE_USD", price: 75.5 }] },
    });
    const loadB = vi.fn().mockRejectedValue(new Error("should not be called"));

    const first = await isolateA.get(loadA);
    const second = await isolateB.get(loadB);

    expect(loadA).toHaveBeenCalledTimes(1);
    expect(loadB).not.toHaveBeenCalled();
    expect(second.data).toEqual(first.data);
    expect(second.fetchedAt).toBe(first.fetchedAt);
  });

  it("refetches once the shared entry expires and prunes expired rows", async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date("2026-12-20T10:00:00Z"));
    const { db, rows } = createFakeD1();
    const store = new D1DemoCacheStore(db);
    const isolateA = new DemoCache({ store, key: "demo_prices", ttlMs: 60_000 });
    const isolateB = new DemoCache({ store, key: "demo_prices", ttlMs: 60_000 });

    const loadA = vi.fn().mockResolvedValue({ v: 1 });
    const loadB = vi.fn().mockResolvedValue({ v: 2 });

    expect((await isolateA.get(loadA)).data).toEqual({ v: 1 });
    vi.advanceTimersByTime(60_001);

    await store.prune(Date.now());
    expect(rows.size).toBe(0);

    expect((await isolateB.get(loadB)).data).toEqual({ v: 2 });
    expect(loadB).toHaveBeenCalledTimes(1);
  });

  it("does not persist upstream failures into the backing store", async () => {
    const { db, rows } = createFakeD1();
    const store = new D1DemoCacheStore(db);
    const cache = new DemoCache({ store, key: "demo_prices" });

    await expect(
      cache.get(async () => {
        throw new Error("429 rate limited");
      }),
    ).rejects.toThrow("429 rate limited");
    expect(rows.size).toBe(0);
  });

  it("degrades gracefully when backing-store reads or writes throw", async () => {
    const failingStore: DemoCacheStore = {
      get: vi.fn().mockRejectedValue(new Error("D1 read timeout")),
      put: vi.fn().mockRejectedValue(new Error("D1 write timeout")),
    };
    const cache = new DemoCache({ store: failingStore, key: "demo_prices" });
    const load = vi.fn().mockResolvedValue({ ok: true });

    const first = await cache.get(load);
    const second = await cache.get(load);

    expect(first.data).toEqual({ ok: true });
    expect(second.data).toEqual({ ok: true });
    expect(load).toHaveBeenCalledTimes(1);
    expect(failingStore.get).toHaveBeenCalledTimes(1);
    expect(failingStore.put).toHaveBeenCalledTimes(1);
  });

  it("treats corrupted JSON in D1 as a cache miss rather than throwing", async () => {
    const { db, rows } = createFakeD1();
    rows.set("demo_prices", {
      data: "{not-valid-json",
      fetched_at: "2026-12-20T10:00:00Z",
      expires_at: Date.now() + 60_000,
    });
    const store = new D1DemoCacheStore(db);
    const entry: DemoCacheEntry | undefined = await store.get(
      "demo_prices",
      Date.now(),
    );
    expect(entry).toBeUndefined();
  });
});
