/**
 * Веб-админка (минимум) — раздел 12 ТЗ.
 * Защита: заголовок X-Admin-Key == ADMIN_API_KEY. Пароль + лимит попыток —
 * на уровне Cloudflare Access / Rate Limiting (см. docs/ARCHITECTURE.md).
 */

import type { Env } from "../env.js";
import { getConfig } from "../config/remote.js";
import { saveAccount } from "./accountsPage.js";

function authorized(env: Env, req: Request): boolean {
  const key = req.headers.get("X-Admin-Key");
  return Boolean(env.ADMIN_API_KEY) && key === env.ADMIN_API_KEY;
}

function json(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data, null, 2), {
    status,
    headers: { "Content-Type": "application/json; charset=utf-8" },
  });
}

export async function handleAdmin(env: Env, req: Request, path: string): Promise<Response> {
  if (!authorized(env, req)) return json({ error: "unauthorized" }, 401);

  if (path === "/admin/accounts" && req.method === "GET") {
    const rows = await env.DB.prepare(
      "SELECT id, label, lang, status, pause_until, last_error, last_ok_at, pages_today FROM accounts",
    ).all();
    return json(rows.results);
  }

  if (path === "/admin/accounts" && req.method === "POST") {
    // То же, что форма /accounts: cookies в любом формате, шифруются COOKIE_ENCRYPTION_KEY.
    const body = (await req.json()) as Record<string, unknown>;
    try {
      const r = await saveAccount(env, {
        label: String(body.label ?? ""),
        lang: String(body.lang ?? "ru"),
        cookies: typeof body.cookies === "string" ? body.cookies : JSON.stringify(body.cookies ?? {}),
        proxy: body.proxy ? String(body.proxy) : "",
        userAgent: body.user_agent ? String(body.user_agent) : "",
      });
      return json(r, r.created ? 201 : 200);
    } catch (err) {
      return json({ error: err instanceof Error ? err.message : String(err) }, 400);
    }
  }

  if (path === "/admin/authors" && req.method === "GET") {
    const rows = await env.DB.prepare(
      "SELECT username, followers, lang, in_seed, in_stoplist, is_hot FROM authors ORDER BY followers DESC LIMIT 500",
    ).all();
    return json(rows.results);
  }

  if (path === "/admin/top" && req.method === "GET") {
    const url = new URL(req.url);
    const lang = url.searchParams.get("lang") === "en" ? "en" : "ru";
    const rows = await env.DB.prepare(
      `SELECT c.score, c.status, p.code, p.author_username, substr(p.text,1,120) AS snippet
       FROM candidates c JOIN posts p ON p.code = c.post_code
       WHERE c.lang = ? ORDER BY c.score DESC LIMIT 50`,
    ).bind(lang).all();
    return json(rows.results);
  }

  // Действующий конфиг: Google Drive (GDRIVE_CONFIG_ID) поверх config/default.json.
  if (path === "/admin/config" && req.method === "GET") {
    const loaded = await getConfig(env);
    return json(loaded);
  }

  // Перечитать конфиг с Google Drive прямо сейчас (не дожидаясь refreshMinutes).
  if (path === "/admin/config/reload" && req.method === "POST") {
    const loaded = await getConfig(env, { force: true });
    return json(loaded.meta, loaded.meta.lastError ? 502 : 200);
  }

  return json({ error: "not found" }, 404);
}
