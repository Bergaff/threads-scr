import { describe, it, expect, beforeEach } from "vitest";
import { readFileSync } from "node:fs";
import { SCHEMA_SQL, splitStatements } from "../src/db/schema.js";
import {
  normalizeBaseUrl,
  isValidTunnelUrl,
  registerLocalService,
  localServiceBase,
  resetLocalServiceCache,
} from "../src/lib/localService.js";
import type { Env } from "../src/env.js";

describe("схема D1, вшитая в Worker", () => {
  it("совпадает с src/db/migrations/0001_init.sql", () => {
    expect(SCHEMA_SQL).toBe(readFileSync("src/db/migrations/0001_init.sql", "utf8"));
  });
  it("бьётся на выражения без комментариев", () => {
    const stmts = splitStatements(SCHEMA_SQL);
    expect(stmts.length).toBe((SCHEMA_SQL.match(/CREATE /g) ?? []).length);
    expect(stmts.every((s) => s.startsWith("CREATE"))).toBe(true);
    expect(stmts.some((s) => s.includes("--"))).toBe(false);
  });
});

describe("адрес локального сервиса", () => {
  beforeEach(() => resetLocalServiceCache());

  it("normalizeBaseUrl срезает слэш и путь", () => {
    expect(normalizeBaseUrl("https://a.trycloudflare.com/render")).toBe("https://a.trycloudflare.com");
    expect(normalizeBaseUrl("https://a.trycloudflare.com/")).toBe("https://a.trycloudflare.com");
  });
  it("принимает только https и не локальные адреса", () => {
    expect(isValidTunnelUrl("https://a.trycloudflare.com")).toBe(true);
    expect(isValidTunnelUrl("http://a.trycloudflare.com")).toBe(false);
    expect(isValidTunnelUrl("https://localhost:8080")).toBe(false);
    expect(isValidTunnelUrl("мусор")).toBe(false);
  });

  function fakeDb() {
    const kv = new Map<string, string>();
    let writes = 0;
    const stmt = (sql: string, args: unknown[] = []) => ({
      bind: (...a: unknown[]) => stmt(sql, a),
      first: async () => (kv.has(String(args[0])) ? { value: kv.get(String(args[0])) } : null),
      run: async () => {
        if (sql.startsWith("INSERT INTO app_config")) {
          writes++;
          kv.set(String(args[0]), String(args[1]));
        }
        return {};
      },
    });
    return { db: { prepare: (s: string) => stmt(s) } as unknown as D1Database, writes: () => writes };
  }

  it("регистрация сохраняет адрес, повторный пинг не пишет в D1", async () => {
    const { db, writes } = fakeDb();
    const env = { DB: db, VIDEO_RENDERER_URL: "https://old.example.com" } as unknown as Env;
    expect(await localServiceBase(env, "render")).toBe("https://old.example.com");

    const t0 = new Date("2026-11-22T10:00:00Z");
    const r1 = await registerLocalService(env, { url: "https://x-y.trycloudflare.com/" }, t0);
    expect(r1).toEqual({ ok: true, changed: true });
    expect(await localServiceBase(env, "proxy")).toBe("https://x-y.trycloudflare.com");

    const r2 = await registerLocalService(env, { url: "https://x-y.trycloudflare.com" }, new Date(t0.getTime() + 10 * 60_000));
    expect(r2.changed).toBe(false);
    expect(writes()).toBe(1);

    const r3 = await registerLocalService(env, { url: "http://evil" }, t0);
    expect(r3.ok).toBe(false);
  });
});
