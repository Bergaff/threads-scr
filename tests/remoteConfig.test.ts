import { describe, it, expect, beforeEach } from "vitest";
import {
  resolveDriveSource,
  normalizeJsonText,
  mergeConfig,
  buildConfig,
  getConfig,
  resetConfigCache,
  DEFAULT_CONFIG,
} from "../src/config/remote.js";
import type { Env } from "../src/env.js";

const ID = "1AbCdEfGhIjKlMnOpQrStUvWxYz012345";

describe("resolveDriveSource", () => {
  it("голый ID → прямое скачивание", () => {
    expect(resolveDriveSource(ID)?.url).toBe(`https://drive.usercontent.google.com/download?id=${ID}&export=download&confirm=t`);
  });
  it("ссылка «Поделиться» /file/d/ID/view", () => {
    const r = resolveDriveSource(`https://drive.google.com/file/d/${ID}/view?usp=sharing`);
    expect(r?.kind).toBe("drive");
    expect(r?.id).toBe(ID);
  });
  it("open?id=ID", () => {
    expect(resolveDriveSource(`https://drive.google.com/open?id=${ID}`)?.id).toBe(ID);
  });
  it("Google Документ → экспорт txt", () => {
    const r = resolveDriveSource(`https://docs.google.com/document/d/${ID}/edit`);
    expect(r?.url).toBe(`https://docs.google.com/document/d/${ID}/export?format=txt`);
  });
  it("произвольный https-URL как есть, мусор → null", () => {
    expect(resolveDriveSource("https://example.com/c.json")?.kind).toBe("url");
    expect(resolveDriveSource("abc")).toBeNull();
    expect(resolveDriveSource("   ")).toBeNull();
  });
});

describe("normalizeJsonText", () => {
  it("убирает BOM и «умные» кавычки Google Docs", () => {
    expect(JSON.parse(normalizeJsonText("\uFEFF{\u201Ca\u201D: 1}"))).toEqual({ a: 1 });
  });
});

describe("mergeConfig", () => {
  it("частичный файл меняет только указанные ключи", () => {
    const w: string[] = [];
    const cfg = mergeConfig(DEFAULT_CONFIG, { scoring: { replyWeight: 5 } }, w);
    expect(cfg.scoring.replyWeight).toBe(5);
    expect(cfg.scoring.repostWeight).toBe(DEFAULT_CONFIG.scoring.repostWeight);
    expect(cfg.filters).toEqual(DEFAULT_CONFIG.filters);
    expect(w).toEqual([]);
  });
  it("опечатки и неверные типы — пропуск с предупреждением, _comment — тихо", () => {
    const w: string[] = [];
    const cfg = mergeConfig(
      DEFAULT_CONFIG,
      { _comment: "заметка", scoring: { replyWieght: 9, ageExponent: "2" }, shorts: { fps: 60 } },
      w,
    );
    expect(cfg.scoring.ageExponent).toBe(DEFAULT_CONFIG.scoring.ageExponent);
    expect(cfg.shorts.fps).toBe(60);
    expect(w.some((x) => x.includes("scoring.replyWieght"))).toBe(true);
    expect(w.some((x) => x.includes("scoring.ageExponent"))).toBe(true);
    expect(w.some((x) => x.includes("_comment"))).toBe(false);
  });
  it("массивы заменяются целиком", () => {
    const cfg = mergeConfig(DEFAULT_CONFIG, { channels: { tg_ru: { slots: ["10:00"] } } });
    expect(cfg.channels.tg_ru.slots).toEqual(["10:00"]);
    expect(cfg.channels.tg_ru.timezone).toBe("Europe/Moscow");
  });
});

describe("buildConfig: сиды", () => {
  it("нормализует авторов и ключевые слова", () => {
    const w: string[] = [];
    const cfg = buildConfig(
      JSON.stringify({
        seeds: {
          authors: [
            { username: "@Alice", lang: "ru", hot: true },
            { username: "alice", lang: "ru" },
            { username: "bob", lang: "de" },
            { lang: "en" },
          ],
          keywords: { ru: ["книги", " книги ", ""], en: ["ai"] },
        },
      }),
      w,
    );
    expect(cfg.seeds.authors).toEqual([{ username: "alice", lang: "ru", hot: true }]);
    expect(cfg.seeds.keywords.ru).toEqual(["книги"]);
    expect(cfg.seeds.keywords.en).toEqual(["ai"]);
    expect(w.length).toBe(2);
  });
  it("битый JSON → ошибка", () => {
    expect(() => buildConfig("{ scoring: ")).toThrow(/JSON/);
  });
});

// ── getConfig с фейковой D1 ────────────────────────────────────────────────

function fakeDb() {
  const kv = new Map<string, string>();
  const logs: string[] = [];
  const stmt = (sql: string, args: unknown[] = []) => ({
    bind: (...a: unknown[]) => stmt(sql, a),
    first: async () => (sql.includes("FROM app_config") && kv.has(String(args[0])) ? { value: kv.get(String(args[0])) } : null),
    run: async () => {
      if (sql.startsWith("INSERT INTO app_config")) kv.set(String(args[0]), String(args[1]));
      if (sql.startsWith("INSERT INTO logs")) logs.push(String(args[1]));
      return {};
    },
    all: async () => ({ results: [] }),
  });
  const db = { prepare: (sql: string) => stmt(sql), batch: async () => [] };
  return { db: db as unknown as D1Database, kv, logs };
}

function envWith(db: D1Database, id?: string): Env {
  return { DB: db, GDRIVE_CONFIG_ID: id } as unknown as Env;
}

function fakeFetch(body: string, init: { status?: number; type?: string } = {}) {
  let calls = 0;
  const fn = (async () => {
    calls++;
    return new Response(body, { status: init.status ?? 200, headers: { "content-type": init.type ?? "application/json" } });
  }) as unknown as typeof fetch;
  return { fn, calls: () => calls };
}

describe("getConfig", () => {
  beforeEach(() => resetConfigCache());

  it("без GDRIVE_CONFIG_ID — дефолты, без сети", async () => {
    const { db } = fakeDb();
    const f = fakeFetch("{}");
    const r = await getConfig(envWith(db), { fetchImpl: f.fn });
    expect(r.meta.origin).toBe("default");
    expect(f.calls()).toBe(0);
  });

  it("грузит с Drive, кэширует и не ходит повторно до refreshMinutes", async () => {
    const { db, kv } = fakeDb();
    const f = fakeFetch(JSON.stringify({ scoring: { replyWeight: 7 } }));
    const t0 = Date.parse("2026-11-22T10:00:00Z");
    const r1 = await getConfig(envWith(db, ID), { fetchImpl: f.fn, now: t0 });
    expect(r1.meta.origin).toBe("drive");
    expect(r1.config.scoring.replyWeight).toBe(7);
    expect(kv.has("remote_config")).toBe(true);

    resetConfigCache(); // другой изолят: память пуста, но D1-кэш свежий
    const r2 = await getConfig(envWith(db, ID), { fetchImpl: f.fn, now: t0 + 5 * 60_000 });
    expect(r2.meta.origin).toBe("drive-cache");
    expect(r2.config.scoring.replyWeight).toBe(7);
    expect(f.calls()).toBe(1);

    await getConfig(envWith(db, ID), { fetchImpl: f.fn, now: t0 + 11 * 60_000 });
    expect(f.calls()).toBe(2);
  });

  it("force: true перечитывает сразу", async () => {
    const { db } = fakeDb();
    const f = fakeFetch("{}");
    await getConfig(envWith(db, ID), { fetchImpl: f.fn });
    await getConfig(envWith(db, ID), { fetchImpl: f.fn, force: true });
    expect(f.calls()).toBe(2);
  });

  it("Drive сломался / отдал битый JSON — остаёмся на последней удачной версии", async () => {
    const { db, logs } = fakeDb();
    const t0 = Date.parse("2026-11-22T10:00:00Z");
    await getConfig(envWith(db, ID), { fetchImpl: fakeFetch(JSON.stringify({ shorts: { fps: 60 } })).fn, now: t0 });

    const bad = await getConfig(envWith(db, ID), { fetchImpl: fakeFetch("{ oops").fn, force: true, now: t0 + 1000 });
    expect(bad.meta.origin).toBe("drive-cache");
    expect(bad.meta.lastError).toMatch(/JSON/);
    expect(bad.config.shorts.fps).toBe(60);

    const down = await getConfig(envWith(db, ID), { fetchImpl: fakeFetch("err", { status: 500 }).fn, force: true, now: t0 + 2000 });
    expect(down.config.shorts.fps).toBe(60);
    expect(down.meta.lastError).toMatch(/500/);
    expect(logs.some((l) => l.includes("не загружен"))).toBe(true);
  });

  it("файл не открыт по ссылке (HTML вместо JSON) — понятная ошибка и дефолты", async () => {
    const { db } = fakeDb();
    const r = await getConfig(envWith(db, ID), {
      fetchImpl: fakeFetch("<!DOCTYPE html><html>Sign in</html>", { type: "text/html" }).fn,
    });
    expect(r.meta.origin).toBe("default");
    expect(r.meta.lastError).toMatch(/Все, у кого есть ссылка/);
    expect(r.config.scoring).toEqual(DEFAULT_CONFIG.scoring);
  });
});
