/**
 * Рабочий конфиг из Google Drive — правка настроек без передеплоя.
 *
 * Как работает:
 *  1. Базовые значения — config/default.json (вшиты в Worker при деплое).
 *  2. Если задан секрет GDRIVE_CONFIG_ID (ID файла или ссылка «Поделиться»),
 *     Worker скачивает JSON с Google Drive и накладывает его поверх базовых
 *     значений (deep merge). В файле можно держать только изменённые ключи.
 *  3. Скачанный файл кэшируется: в памяти изолята и в D1 (app_config), чтобы
 *     не дёргать Drive на каждый запрос. Перечитывается раз в
 *     remote.refreshMinutes (по умолчанию 10 мин) или по команде
 *     /reload_config в боте-редакторе / POST /admin/config/reload.
 *  4. Если Drive недоступен или JSON битый — работаем на последнем удачном
 *     варианте из D1, а если его нет — на config/default.json. Ошибка пишется
 *     в logs и видна в /config.
 *
 * Стоимость: одно исходящее обращение к Drive раз в 10 минут (subrequest —
 * бесплатно) + 1 чтение/запись строки D1. Никаких контейнеров, браузеров и
 * платных сервисов; Google Drive API-ключ не нужен (файл открыт по ссылке).
 */

import defaultConfigJson from "../../config/default.json";
import type { Env } from "../env.js";

export type AppConfig = typeof defaultConfigJson;
export type SeedAuthor = { username: string; lang: "ru" | "en"; hot: boolean };

export const DEFAULT_CONFIG: AppConfig = defaultConfigJson as AppConfig;

const STATE_KEY = "remote_config";
const FETCH_TIMEOUT_MS = 8000;
const MAX_BYTES = 512 * 1024;

export interface RemoteState {
  /** Сырой JSON последнего удачно скачанного файла */
  raw: string | null;
  hash: string | null;
  /** Когда последний раз ходили на Drive (удачно или нет) */
  checkedAt: string | null;
  /** Когда последний раз содержимое реально поменялось */
  changedAt: string | null;
  source: string | null;
  lastError: string | null;
  warnings: string[];
}

export interface LoadedConfig {
  config: AppConfig;
  meta: {
    origin: "default" | "drive" | "drive-cache";
    source: string | null;
    checkedAt: string | null;
    changedAt: string | null;
    lastError: string | null;
    warnings: string[];
  };
}

// ── Разбор ссылок Google Drive ─────────────────────────────────────────────

/**
 * Принимает ID файла или любую ссылку Google Drive / Docs и возвращает URL
 * прямого скачивания. Поддерживается:
 *   - голый ID:                         1AbC...xyz
 *   - https://drive.google.com/file/d/ID/view?usp=sharing
 *   - https://drive.google.com/open?id=ID, ...uc?id=ID
 *   - https://docs.google.com/document/d/ID/edit  (Google Документ → экспорт txt)
 *   - любой другой https-URL (raw GitHub, gist и т.п.) — как есть.
 */
export function resolveDriveSource(input: string): { url: string; kind: "drive" | "docs" | "url"; id: string | null } | null {
  const s = input.trim();
  if (!s) return null;

  if (/drive\.google\.com\/(drive\/)?(u\/\d+\/)?folders\//.test(s)) {
    throw new Error("Это ссылка на ПАПКУ. Нужна ссылка на сам файл: ПКМ по файлу → Поделиться → Копировать ссылку");
  }
  if (/docs\.google\.com\/(spreadsheets|presentation)\//.test(s)) {
    throw new Error("Это Google Таблица/Презентация. Нужен обычный .json-файл (или Google Документ)");
  }
  const docs = s.match(/docs\.google\.com\/document\/(?:u\/\d+\/)?d\/([\w-]{10,})/);
  if (docs) {
    return { url: `https://docs.google.com/document/d/${docs[1]}/export?format=txt`, kind: "docs", id: docs[1] };
  }
  const fileD = s.match(/drive\.google\.com\/(?:u\/\d+\/)?file\/(?:u\/\d+\/)?d\/([\w-]{10,})/);
  const idParam = s.match(/(?:drive|docs)\.google\.com\/.*[?&]id=([\w-]{10,})/);
  const id = fileD?.[1] ?? idParam?.[1] ?? (/^[\w-]{10,}$/.test(s) ? s : null);
  if (id) {
    // Прямой адрес скачивания (без промежуточного редиректа); confirm=t — без страницы «не удалось проверить на вирусы».
    return { url: `https://drive.usercontent.google.com/download?id=${id}&export=download&confirm=t`, kind: "drive", id };
  }
  if (/^https:\/\//i.test(s)) return { url: s, kind: "url", id: null };
  return null;
}

/**
 * Google Документы при экспорте в txt добавляют BOM, а при наборе часто
 * заменяют прямые кавычки на «умные». Чиним, чтобы JSON распарсился.
 */
export function normalizeJsonText(text: string): string {
  return text
    .replace(/^\uFEFF/, "")
    .replace(/[\u201C\u201D\u201E\u201F\u2033]/g, '"')
    .replace(/[\u2018\u2019\u201A\u201B\u2032]/g, "'")
    .replace(/\u00A0/g, " ")
    .trim();
}

// ── Слияние и проверка ─────────────────────────────────────────────────────

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

/**
 * Накладывает override на base. Правила:
 *  - объекты сливаются рекурсивно;
 *  - массивы и примитивы заменяются целиком, но только если тип совпадает
 *    с базовым (число на число, массив на массив и т.д.);
 *  - неизвестные ключи и ключи, начинающиеся с "_" (комментарии), пропускаются.
 * Все отклонённые значения возвращаются в warnings, чтобы админ видел опечатки.
 */
export function mergeConfig<T>(base: T, override: unknown, warnings: string[] = [], path = ""): T {
  if (!isPlainObject(base) || !isPlainObject(override)) return base;
  const out: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (key.startsWith("_")) continue; // "_comment": "..." — для заметок прямо в файле
    const p = path ? `${path}.${key}` : key;
    if (!(key in base)) {
      warnings.push(`${p}: неизвестный ключ — пропущен`);
      continue;
    }
    const b = (base as Record<string, unknown>)[key];
    if (isPlainObject(b)) {
      if (!isPlainObject(value)) {
        warnings.push(`${p}: ожидался объект — пропущено`);
        continue;
      }
      out[key] = mergeConfig(b, value, warnings, p);
    } else if (Array.isArray(b)) {
      if (!Array.isArray(value)) {
        warnings.push(`${p}: ожидался массив — пропущено`);
        continue;
      }
      out[key] = value;
    } else if (typeof b !== typeof value) {
      warnings.push(`${p}: ожидался тип ${typeof b}, получен ${Array.isArray(value) ? "array" : typeof value} — пропущено`);
    } else {
      out[key] = value;
    }
  }
  return out as T;
}

/** Строгая проверка списков сидов: авторы и ключевые слова. */
export function sanitizeSeeds(cfg: AppConfig, warnings: string[]): AppConfig {
  const authors: SeedAuthor[] = [];
  const seen = new Set<string>();
  for (const [i, a] of (cfg.seeds.authors as unknown[]).entries()) {
    if (!isPlainObject(a) || typeof a.username !== "string" || !a.username.trim()) {
      warnings.push(`seeds.authors[${i}]: нужен username — пропущено`);
      continue;
    }
    const username = a.username.trim().replace(/^@/, "").toLowerCase();
    if (seen.has(username)) continue;
    seen.add(username);
    const lang = a.lang === "en" ? "en" : a.lang === "ru" ? "ru" : null;
    if (!lang) {
      warnings.push(`seeds.authors[${i}] (@${username}): lang должен быть "ru" или "en" — пропущено`);
      continue;
    }
    authors.push({ username, lang, hot: a.hot === true });
  }
  const kw = cfg.seeds.keywords as Record<string, unknown>;
  const cleanList = (lang: "ru" | "en"): string[] => {
    const list = Array.isArray(kw?.[lang]) ? (kw[lang] as unknown[]) : [];
    return [...new Set(list.filter((w): w is string => typeof w === "string").map((w) => w.trim()).filter(Boolean))];
  };
  return { ...cfg, seeds: { authors, keywords: { ru: cleanList("ru"), en: cleanList("en") } } } as AppConfig;
}

/** Разобрать текст файла с Drive в итоговый конфиг. Бросает ошибку на битом JSON. */
export function buildConfig(raw: string | null, warnings: string[] = []): AppConfig {
  let cfg = DEFAULT_CONFIG;
  if (raw) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(normalizeJsonText(raw));
    } catch (err) {
      throw new Error(`JSON не разобран: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!isPlainObject(parsed)) throw new Error("В корне файла должен быть объект { ... }");
    cfg = mergeConfig(DEFAULT_CONFIG, parsed, warnings);
  }
  return sanitizeSeeds(cfg, warnings);
}

async function sha256(text: string): Promise<string> {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

// ── Загрузка с Drive ───────────────────────────────────────────────────────

export async function fetchRemoteText(url: string, fetchImpl: typeof fetch = fetch): Promise<string> {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetchImpl(url, { redirect: "follow", signal: ctrl.signal, headers: { Accept: "application/json,text/plain,*/*" } });
    const text = await res.text();
    if (res.status === 404) throw new Error("Файл не найден (HTTP 404): проверь ссылку, файл мог быть удалён или заменён новым");
    if (res.status === 401 || res.status === 403) throw new Error(`Нет доступа (HTTP ${res.status}): открой доступ «Все, у кого есть ссылка → Читатель»`);
    if (!res.ok) throw new Error(`Drive ответил HTTP ${res.status}`);
    if (text.length > MAX_BYTES) throw new Error(`Файл больше ${MAX_BYTES / 1024} КБ`);
    const ct = res.headers.get("content-type") ?? "";
    if (ct.includes("text/html") || /^\s*<(!doctype|html)/i.test(text)) {
      throw new Error(explainHtml(text, res.url));
    }
    return text;
  } finally {
    clearTimeout(timer);
  }
}

/** Понять по HTML-странице Google, что не так, и сказать человеческими словами. */
export function explainHtml(html: string, finalUrl = ""): string {
  const title = (html.match(/<title[^>]*>([^<]*)<\/title>/i)?.[1] ?? "").trim().slice(0, 80);
  const t = `${title} ${finalUrl}`.toLowerCase();
  const where = title ? ` (страница Google: «${title}»)` : "";
  if (/accounts\.google|sign in|signin|вход|войдите|servicelogin/.test(t)) {
    return `Файл закрыт${where}: открой доступ «Все, у кого есть ссылка → Читатель». Если Drive рабочий/учебный — администратор мог запретить внешний доступ, загрузи файл на личный Gmail-диск`;
  }
  if (/virus|вирус/.test(t)) return `Drive просит подтвердить скачивание${where} — загрузи файл заново, он должен быть меньше 100 МБ`;
  if (/404|not found|не найден|does not exist/.test(t)) return `Файл не найден${where}: проверь ссылку`;
  if (/quota|limit|превышен/.test(t)) return `Drive временно ограничил скачивание${where} — попробуй позже или загрузи файл заново`;
  return `Drive вернул HTML-страницу вместо файла${where}: открой доступ «Все, у кого есть ссылка → Читатель» и проверь, что ссылка ведёт на .json-файл`;
}

// ── Кэш ────────────────────────────────────────────────────────────────────

let memo: { loaded: LoadedConfig; at: number; sourceKey: string } | null = null;

/** Для тестов. */
export function resetConfigCache(): void {
  memo = null;
}

async function readState(db: D1Database): Promise<RemoteState | null> {
  const row = await db.prepare("SELECT value FROM app_config WHERE key = ?").bind(STATE_KEY).first<{ value: string }>();
  if (!row) return null;
  try {
    return JSON.parse(row.value) as RemoteState;
  } catch {
    return null;
  }
}

async function writeState(db: D1Database, state: RemoteState): Promise<void> {
  await db
    .prepare("INSERT INTO app_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .bind(STATE_KEY, JSON.stringify(state))
    .run();
}

function toLoaded(cfg: AppConfig, state: RemoteState | null, origin: LoadedConfig["meta"]["origin"]): LoadedConfig {
  return {
    config: cfg,
    meta: {
      origin,
      source: state?.source ?? null,
      checkedAt: state?.checkedAt ?? null,
      changedAt: state?.changedAt ?? null,
      lastError: state?.lastError ?? null,
      warnings: state?.warnings ?? [],
    },
  };
}

function refreshMs(cfg: AppConfig): number {
  const m = Number(cfg.remote?.refreshMinutes);
  return (Number.isFinite(m) && m >= 1 ? m : 10) * 60_000;
}

export interface GetConfigOptions {
  /** Игнорировать кэш и сходить на Drive прямо сейчас */
  force?: boolean;
  fetchImpl?: typeof fetch;
  now?: number;
}

/**
 * Главная точка входа: вернуть действующий конфиг.
 * Никогда не бросает исключение — в худшем случае отдаёт config/default.json.
 */
export async function getConfig(env: Env, opts: GetConfigOptions = {}): Promise<LoadedConfig> {
  const now = opts.now ?? Date.now();
  const sourceInput = env.GDRIVE_CONFIG_ID?.trim() ?? "";
  let source: ReturnType<typeof resolveDriveSource> = null;
  let sourceError: string | null = null;
  try {
    source = sourceInput ? resolveDriveSource(sourceInput) : null;
  } catch (err) {
    sourceError = err instanceof Error ? err.message : String(err);
  }

  // Drive не настроен — просто дефолты, без обращений к D1 и сети.
  if (!source) {
    const loaded = toLoaded(buildConfig(null), null, "default");
    if (sourceInput) loaded.meta.lastError = sourceError ?? "GDRIVE_CONFIG_ID не похож на ID файла или ссылку Google Drive";
    return loaded;
  }

  if (!opts.force && memo && memo.sourceKey === source.url && now - memo.at < refreshMs(memo.loaded.config)) {
    return memo.loaded;
  }

  let state: RemoteState | null = null;
  try {
    state = await readState(env.DB);
  } catch {
    state = null; // D1 недоступна (например, миграции не применены) — идём на Drive напрямую
  }
  const sameSource = state?.source === source.url;

  // Свежий кэш в D1 — берём его (другой изолят уже сходил на Drive).
  if (!opts.force && state && sameSource && state.checkedAt) {
    try {
      const cached = buildConfig(state.raw);
      if (now - Date.parse(state.checkedAt) < refreshMs(cached)) {
        const loaded = toLoaded(cached, state, state.raw ? "drive-cache" : "default");
        // Отсчёт от момента проверки Drive, а не от чтения D1 — иначе обновление запаздывает.
        memo = { loaded, at: Date.parse(state.checkedAt), sourceKey: source.url };
        return loaded;
      }
    } catch {
      // битый кэш — перекачаем
    }
  }

  const nowIso = new Date(now).toISOString();
  const lastGoodRaw = sameSource ? state?.raw ?? null : null;
  let next: RemoteState;
  let cfg: AppConfig;
  let origin: LoadedConfig["meta"]["origin"];

  try {
    const raw = await fetchRemoteText(source.url, opts.fetchImpl);
    const warnings: string[] = [];
    cfg = buildConfig(raw, warnings); // бросит на битом JSON → уйдём в catch с последним удачным
    const hash = await sha256(normalizeJsonText(raw));
    const changed = !sameSource || hash !== state?.hash;
    next = {
      raw,
      hash,
      checkedAt: nowIso,
      changedAt: changed ? nowIso : state?.changedAt ?? nowIso,
      source: source.url,
      lastError: null,
      warnings: warnings.slice(0, 50),
    };
    origin = "drive";
    if (changed) {
      await syncSeedAuthors(env.DB, cfg).catch(() => {});
      await logSafe(env.DB, "info", `Конфиг с Google Drive обновлён (${warnings.length} предупреждений)`);
    }
  } catch (err) {
    const message = err instanceof Error ? (err.name === "AbortError" ? "Drive не ответил за 8 с" : err.message) : String(err);
    try {
      cfg = buildConfig(lastGoodRaw);
    } catch {
      cfg = buildConfig(null);
    }
    next = {
      raw: lastGoodRaw,
      hash: sameSource ? state?.hash ?? null : null,
      checkedAt: nowIso,
      changedAt: sameSource ? state?.changedAt ?? null : null,
      source: source.url,
      lastError: message.slice(0, 500),
      warnings: sameSource ? state?.warnings ?? [] : [],
    };
    origin = lastGoodRaw ? "drive-cache" : "default";
    if (message !== state?.lastError) {
      await logSafe(env.DB, "warn", `Конфиг с Google Drive не загружен: ${message}. Работаем на ${lastGoodRaw ? "последней удачной версии" : "config/default.json"}`);
    }
  }

  await writeState(env.DB, next).catch(() => {});
  const loaded = toLoaded(cfg, next, origin);
  memo = { loaded, at: now, sourceKey: source.url };
  return loaded;
}

async function logSafe(db: D1Database, level: string, message: string): Promise<void> {
  await db.prepare("INSERT INTO logs (level, message) VALUES (?, ?)").bind(level, message.slice(0, 2000)).run().catch(() => {});
}

/**
 * Синхронизировать seeds.authors с таблицей authors (только при изменении
 * файла — несколько записей в D1, а не на каждом cron).
 */
export async function syncSeedAuthors(db: D1Database, cfg: AppConfig): Promise<void> {
  const authors = cfg.seeds.authors as SeedAuthor[];
  const stmts: D1PreparedStatement[] = [db.prepare("UPDATE authors SET in_seed = 0 WHERE in_seed = 1")];
  for (const a of authors) {
    stmts.push(
      db
        .prepare(
          `INSERT INTO authors (username, lang, in_seed, is_hot, updated_at)
           VALUES (?, ?, 1, ?, '1970-01-01 00:00:00')
           ON CONFLICT(username) DO UPDATE SET in_seed = 1, is_hot = excluded.is_hot, lang = excluded.lang`,
        )
        .bind(a.username, a.lang, a.hot ? 1 : 0),
    );
  }
  await db.batch(stmts);
}

/** Короткая сводка для бота-редактора. */
export function describeConfig(loaded: LoadedConfig): string {
  const m = loaded.meta;
  const originText = {
    default: "config/default.json (Drive не подключён или ни разу не загрузился)",
    drive: "Google Drive (свежая загрузка)",
    "drive-cache": "Google Drive (кэш)",
  }[m.origin];
  const c = loaded.config;
  const lines = [
    `⚙️ Конфиг: ${originText}`,
    m.source ? `Скачиваю отсюда: ${m.source}` : null,
    m.checkedAt ? `Проверен: ${m.checkedAt}` : null,
    m.changedAt ? `Изменён: ${m.changedAt}` : null,
    `Обновление: раз в ${c.remote.refreshMinutes} мин`,
    `Сиды: авторов ${c.seeds.authors.length}, ключевых слов RU ${c.seeds.keywords.ru.length} / EN ${c.seeds.keywords.en.length}`,
    m.lastError ? `❌ Ошибка: ${m.lastError}` : null,
    m.warnings.length ? `⚠️ Предупреждения:\n- ${m.warnings.slice(0, 10).join("\n- ")}` : null,
  ];
  return lines.filter(Boolean).join("\n");
}
