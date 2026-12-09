/**
 * Cookies аккаунтов-сборщиков: разбор того, что вставил пользователь, и
 * шифрование при хранении в D1 (COOKIE_ENCRYPTION_KEY, AES-GCM).
 *
 * Поддерживаемые форматы вставки:
 *  - JSON-экспорт расширения Cookie-Editor / EditThisCookie: [{ "name", "value", "domain", ... }]
 *  - JSON-объект: { "sessionid": "...", "csrftoken": "..." }
 *  - строка заголовка: "sessionid=...; csrftoken=...; ds_user_id=..." (можно с "Cookie: ")
 *  - cookies.txt (Netscape, через табуляцию)
 */

export interface ParsedCookies {
  cookies: Record<string, string>;
  format: "json-array" | "json-object" | "header" | "netscape";
  warnings: string[];
}

const THREADS_DOMAIN_RE = /(^|\.)(threads\.com|threads\.net|instagram\.com)$/i;
export const REQUIRED_COOKIES = ["sessionid"];
export const RECOMMENDED_COOKIES = ["csrftoken", "ds_user_id"];

function domainOk(domain: unknown): boolean {
  if (typeof domain !== "string" || !domain) return true; // домен не указан — принимаем
  return THREADS_DOMAIN_RE.test(domain.replace(/^\./, ""));
}

export function parseCookieInput(input: string): ParsedCookies {
  const text = input.trim().replace(/^cookie:\s*/i, "");
  if (!text) throw new Error("Пустое поле cookies");
  const cookies: Record<string, string> = {};
  let format: ParsedCookies["format"];
  let skippedDomains = 0;

  if (text.startsWith("[") || text.startsWith("{")) {
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      throw new Error("Похоже на JSON, но он не разобрался — скопируй экспорт целиком");
    }
    if (Array.isArray(data)) {
      format = "json-array";
      for (const c of data) {
        if (!c || typeof c !== "object") continue;
        const { name, value, domain } = c as Record<string, unknown>;
        if (typeof name !== "string" || typeof value !== "string") continue;
        if (!domainOk(domain)) {
          skippedDomains++;
          continue;
        }
        cookies[name] = value;
      }
    } else {
      format = "json-object";
      for (const [k, v] of Object.entries(data as Record<string, unknown>)) {
        if (typeof v === "string" || typeof v === "number") cookies[k] = String(v);
      }
    }
  } else if (text.includes("\t")) {
    format = "netscape";
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim() || (line.startsWith("#") && !line.startsWith("#HttpOnly_"))) continue;
      const f = line.split("\t");
      if (f.length < 7) continue;
      if (!domainOk(f[0].replace(/^#HttpOnly_/, ""))) {
        skippedDomains++;
        continue;
      }
      cookies[f[5].trim()] = f[6].trim();
    }
  } else {
    format = "header";
    for (const part of text.split(/;\s*/)) {
      const i = part.indexOf("=");
      if (i <= 0) continue;
      cookies[part.slice(0, i).trim()] = part.slice(i + 1).trim();
    }
  }

  const warnings: string[] = [];
  if (skippedDomains) warnings.push(`Пропущено cookies других сайтов: ${skippedDomains}`);
  const missing = REQUIRED_COOKIES.filter((k) => !cookies[k]);
  if (missing.length) {
    throw new Error(
      `Нет cookie ${missing.join(", ")} — значит, экспорт сделан не со страницы threads.com или аккаунт не залогинен`,
    );
  }
  const rec = RECOMMENDED_COOKIES.filter((k) => !cookies[k]);
  if (rec.length) warnings.push(`Нет желательных cookies: ${rec.join(", ")} — сбор может не работать`);
  return { cookies, format, warnings };
}

// ── Шифрование ─────────────────────────────────────────────────────────────

const PREFIX = "v1:";

function b64encode(bytes: Uint8Array): string {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

function b64decode(s: string): Uint8Array {
  const bin = atob(s);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/**
 * Ключ: если COOKIE_ENCRYPTION_KEY — base64 от 32 байт, берём как есть;
 * иначе (любая строка из генератора паролей) — SHA-256 от неё.
 */
async function importKey(secret: string): Promise<CryptoKey> {
  let raw: Uint8Array | null = null;
  try {
    const d = b64decode(secret.trim());
    if (d.length === 32) raw = d;
  } catch {
    raw = null;
  }
  if (!raw) raw = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret)));
  return crypto.subtle.importKey("raw", raw, "AES-GCM", false, ["encrypt", "decrypt"]);
}

/** Зашифровать cookies для записи в accounts.cookies_enc. Без ключа — обычный JSON. */
export async function sealCookies(cookies: Record<string, string>, secret?: string): Promise<string> {
  const json = JSON.stringify(cookies);
  if (!secret) return json;
  const key = await importKey(secret);
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(json)));
  const packed = new Uint8Array(iv.length + ct.length);
  packed.set(iv);
  packed.set(ct, iv.length);
  return PREFIX + b64encode(packed);
}

/** Прочитать cookies из БД (зашифрованные или старые в открытом JSON). */
export async function openCookies(stored: string, secret?: string): Promise<Record<string, string>> {
  if (!stored) return {};
  if (!stored.startsWith(PREFIX)) {
    try {
      return JSON.parse(stored) as Record<string, string>;
    } catch {
      return {};
    }
  }
  if (!secret) throw new Error("Cookies зашифрованы, а COOKIE_ENCRYPTION_KEY не задан");
  const packed = b64decode(stored.slice(PREFIX.length));
  const key = await importKey(secret);
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: packed.slice(0, 12) }, key, packed.slice(12));
  return JSON.parse(new TextDecoder().decode(pt)) as Record<string, string>;
}

/** Случайный ключ для подсказки на странице /setup (base64, 32 байта). */
export function generateKey(): string {
  return b64encode(crypto.getRandomValues(new Uint8Array(32)));
}
