/**
 * Адрес локального сервиса на ПК (ffmpeg-рендер, Piper TTS, прокси-шлюз).
 *
 * Бесплатный туннель cloudflared меняет адрес при каждом перезапуске, а секреты
 * в дашборде руками обновлять неудобно. Поэтому local/server.js сам поднимает
 * туннель и сообщает адрес Worker'у: POST /local/register (X-Admin-Key).
 * Worker хранит его в D1 (app_config.local_service) и берёт оттуда.
 *
 * Запасной вариант — секреты VIDEO_RENDERER_URL / PROXY_GATEWAY_URL (если заданы,
 * используются, пока ПК ни разу не регистрировался).
 */

import type { Env } from "../env.js";

const KEY = "local_service";
const MEMO_MS = 60_000;

export interface LocalServiceInfo {
  url: string;
  registeredAt: string;
  seenAt: string;
  version?: string;
}

let memo: { info: LocalServiceInfo | null; at: number } | null = null;

export function resetLocalServiceCache(): void {
  memo = null;
}

/** Убрать хвостовой слэш и случайно вписанный путь /render или /fetch. */
export function normalizeBaseUrl(url: string): string {
  return url.trim().replace(/\/+$/, "").replace(/\/(render|fetch|tts|health)$/, "");
}

export function isValidTunnelUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return u.protocol === "https:" && !/^(localhost|127\.|10\.|192\.168\.)/.test(u.hostname);
  } catch {
    return false;
  }
}

export async function readLocalService(db: D1Database): Promise<LocalServiceInfo | null> {
  if (memo && Date.now() - memo.at < MEMO_MS) return memo.info;
  let info: LocalServiceInfo | null = null;
  try {
    const row = await db.prepare("SELECT value FROM app_config WHERE key = ?").bind(KEY).first<{ value: string }>();
    info = row ? (JSON.parse(row.value) as LocalServiceInfo) : null;
  } catch {
    info = null;
  }
  memo = { info, at: Date.now() };
  return info;
}

/** Базовый адрес локального сервиса или null, если ПК не подключён. */
export async function localServiceBase(env: Env, kind: "render" | "proxy"): Promise<string | null> {
  const info = await readLocalService(env.DB);
  if (info?.url) return normalizeBaseUrl(info.url);
  const fallback = kind === "render" ? env.VIDEO_RENDERER_URL : env.PROXY_GATEWAY_URL;
  return fallback ? normalizeBaseUrl(fallback) : null;
}

/**
 * Регистрация/heartbeat от local/server.js. Пишем в D1 только при смене адреса
 * или раз в 15 минут (чтобы видеть «последний раз на связи»), а не на каждый пинг.
 */
export async function registerLocalService(
  env: Env,
  body: { url?: unknown; version?: unknown },
  now = new Date(),
): Promise<{ ok: boolean; changed: boolean; error?: string }> {
  const url = typeof body.url === "string" ? normalizeBaseUrl(body.url) : "";
  if (!isValidTunnelUrl(url)) return { ok: false, changed: false, error: "url должен быть https-адресом туннеля" };
  memo = null;
  const prev = await readLocalService(env.DB);
  const changed = prev?.url !== url;
  // seenAt освежаем раз в 15 минут: этого хватает для «ПК на связи» (порог 30 мин) и почти не тратит записи D1.
  const stale = !prev || now.getTime() - Date.parse(prev.seenAt) > 15 * 60_000;
  if (changed || stale) {
    const info: LocalServiceInfo = {
      url,
      registeredAt: changed ? now.toISOString() : prev!.registeredAt,
      seenAt: now.toISOString(),
      version: typeof body.version === "string" ? body.version.slice(0, 40) : undefined,
    };
    await env.DB.prepare("INSERT INTO app_config (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .bind(KEY, JSON.stringify(info))
      .run();
    memo = { info, at: Date.now() };
    if (changed) {
      await env.DB.prepare("INSERT INTO logs (level, message) VALUES ('info', ?)").bind(`Локальный сервис на связи: ${url}`).run().catch(() => {});
    }
  }
  return { ok: true, changed };
}

/** ПК считается на связи, если пинговал за последние 30 минут (пинг — раз в 10). */
export function isPcOnline(seenAt: string | null | undefined, manualGateway = false, now = Date.now()): boolean {
  if (manualGateway) return true;
  return Boolean(seenAt) && now - Date.parse(String(seenAt)) < 30 * 60_000;
}

/** Можно ли сейчас собирать: ПК на связи (или явно разрешён сбор напрямую с IP Cloudflare). */
export async function collectionAllowed(env: Env, allowDirect: boolean): Promise<{ ok: boolean; reason?: string }> {
  if (allowDirect) return { ok: true };
  const info = await readLocalService(env.DB);
  if (isPcOnline(info?.seenAt, Boolean(env.PROXY_GATEWAY_URL))) return { ok: true };
  return { ok: false, reason: "ПК не на связи — сбор отложен (cookies не светим с IP Cloudflare)" };
}
