/**
 * Страница проверки и настройки: GET /setup?key=<ADMIN_API_KEY>
 *
 * Для тех, у кого есть только дашборд Cloudflare (без wrangler): открываешь
 * ссылку в браузере — Worker сам создаёт таблицы D1, подключает webhook
 * Telegram-бота и показывает, что настроено, а что нет.
 */

import type { Env } from "../env.js";
import { ensureSchema } from "../db/schema.js";
import { getConfig, describeConfig } from "../config/remote.js";
import { readLocalService, localServiceBase, isPcOnline } from "../lib/localService.js";
import { generateKey } from "../lib/cookies.js";

type Status = "ok" | "warn" | "fail";
interface Check {
  title: string;
  status: Status;
  detail: string;
}

/** Секрет для заголовка X-Telegram-Bot-Api-Secret-Token (из ADMIN_API_KEY, только [A-Za-z0-9_-]). */
export async function telegramWebhookSecret(env: Env): Promise<string | null> {
  if (!env.ADMIN_API_KEY) return null;
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`tg-webhook:${env.ADMIN_API_KEY}`));
  return [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, "0")).join("").slice(0, 48);
}

const REQUIRED_SECRETS: Array<[keyof Env, string]> = [
  ["ADMIN_API_KEY", "ключ админки, страницы /setup и локального сервиса"],
  ["TELEGRAM_EDITOR_BOT_TOKEN", "бот-редактор (черновики, команды)"],
  ["ADMIN_IDS", "Telegram ID админов через запятую"],
];
const OPTIONAL_SECRETS: Array<[keyof Env, string]> = [
  ["GDRIVE_CONFIG_ID", "рабочий конфиг на Google Drive"],
  ["TELEGRAM_CHANNEL_BOT_TOKEN", "бот, публикующий в каналы (можно тот же токен)"],
  ["TG_CHANNEL_RU", "chat_id канала RU"],
  ["TG_CHANNEL_EN", "chat_id канала EN"],
  ["YOUTUBE_OAUTH_TOKEN_RU", "загрузка Shorts RU"],
  ["YOUTUBE_OAUTH_TOKEN_EN", "загрузка Shorts EN"],
];

async function run(title: string, fn: () => Promise<Omit<Check, "title">>): Promise<Check> {
  try {
    return { title, ...(await fn()) };
  } catch (err) {
    return { title, status: "fail", detail: err instanceof Error ? err.message : String(err) };
  }
}

export async function runSetup(env: Env, origin: string): Promise<Check[]> {
  const checks: Check[] = [];

  checks.push(
    await run("База D1 (таблицы)", async () => {
      const { created } = await ensureSchema(env.DB);
      const t = await env.DB.prepare("SELECT count(*) AS n FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%'").first<{ n: number }>();
      return { status: "ok", detail: `${created ? "Таблицы созданы сейчас" : "Таблицы на месте"} (${t?.n ?? "?"} шт.)` };
    }),
  );

  checks.push(
    await run("R2 (медиа)", async () => {
      await env.MEDIA.head("__setup_check__");
      return { status: "ok", detail: "Бакет threads-digest-media доступен" };
    }),
  );

  checks.push({
    title: "Очередь и Workers AI",
    status: env.JOBS && env.AI ? "ok" : "fail",
    detail: env.JOBS && env.AI ? "Привязки JOBS и AI есть" : "Нет привязки JOBS или AI — проверь, что деплой прошёл",
  });

  const missing = REQUIRED_SECRETS.filter(([k]) => !env[k]);
  checks.push({
    title: "Обязательные секреты",
    status: missing.length ? "fail" : "ok",
    detail: missing.length
      ? `Не заданы: ${missing.map(([k, d]) => `${String(k)} (${d})`).join("; ")}`
      : REQUIRED_SECRETS.map(([k]) => String(k)).join(", ") + " — заданы",
  });
  const optMissing = OPTIONAL_SECRETS.filter(([k]) => !env[k]);
  checks.push({
    title: "Необязательные секреты",
    status: optMissing.length ? "warn" : "ok",
    detail: optMissing.length
      ? `Пока не заданы: ${optMissing.map(([k]) => String(k)).join(", ")}`
      : "Все заданы",
  });

  checks.push(
    env.COOKIE_ENCRYPTION_KEY
      ? { title: "Шифрование cookies", status: "ok", detail: "COOKIE_ENCRYPTION_KEY задан — cookies в базе зашифрованы" }
      : {
          title: "Шифрование cookies",
          status: "warn",
          detail:
            "Добавь секрет COOKIE_ENCRYPTION_KEY ДО того, как вставлять cookies. Готовый случайный ключ (каждое обновление страницы — новый):\n" +
            generateKey() +
            "\nВажно: потом ключ не меняй — иначе сохранённые cookies придётся вставить заново.",
        },
  );

  checks.push(
    await run("Аккаунты-сборщики (cookies)", async () => {
      const r = await env.DB.prepare(
        "SELECT count(*) AS n, sum(CASE WHEN enabled = 1 AND status != 'dead' AND (pause_until IS NULL OR pause_until < datetime('now')) THEN 1 ELSE 0 END) AS active FROM accounts",
      ).first<{ n: number; active: number | null }>();
      const link = `${origin}/accounts?key=…`;
      if (!r?.n) return { status: "warn", detail: `Пока нет ни одного. Добавить: ${link}` };
      return { status: (r.active ?? 0) > 0 ? "ok" : "warn", detail: `Всего ${r.n}, активных ${r.active ?? 0}. Управление: ${link}` };
    }),
  );

  checks.push(
    await run("Конфиг (Google Drive)", async () => {
      const loaded = await getConfig(env, { force: true });
      const status: Status = loaded.meta.lastError ? "fail" : loaded.meta.origin === "default" ? "warn" : "ok";
      return { status, detail: describeConfig(loaded) };
    }),
  );

  checks.push(
    await run("Локальный сервис на ПК", async () => {
      const info = await readLocalService(env.DB);
      const base = await localServiceBase(env, "render");
      if (!base) {
        return { status: "warn", detail: "ПК ещё не подключался. Запусти local/run-all.bat (в local/.env впиши WORKER_URL и ADMIN_API_KEY)." };
      }
      const res = await fetch(`${base}/health`, { signal: AbortSignal.timeout(6000) }).catch((e: unknown) => {
        throw new Error(`${base} не отвечает: ${e instanceof Error ? e.message : String(e)}. ПК выключен или окно сервиса закрыто?`);
      });
      const seen = info?.seenAt ? `, последний раз на связи ${info.seenAt}` : "";
      const online = isPcOnline(info?.seenAt, Boolean(env.PROXY_GATEWAY_URL));
      if (!online && !res.ok) return { status: "fail", detail: `${base} не отвечает${seen}. Пока ПК не на связи, сбор не запускается.` };
      return res.ok
        ? { status: "ok", detail: `${base} отвечает${seen}` }
        : { status: "fail", detail: `${base} ответил HTTP ${res.status}${seen}` };
    }),
  );

  checks.push(
    await run("Telegram-бот (webhook)", async () => {
      const token = env.TELEGRAM_EDITOR_BOT_TOKEN;
      if (!token) return { status: "fail", detail: "Нет TELEGRAM_EDITOR_BOT_TOKEN" };
      const secret = await telegramWebhookSecret(env);
      const hook = `${origin}/webhook/telegram`;
      const params = new URLSearchParams({ url: hook, allowed_updates: JSON.stringify(["message", "callback_query"]) });
      if (secret) params.set("secret_token", secret);
      const r = (await (await fetch(`https://api.telegram.org/bot${token}/setWebhook?${params}`)).json()) as { ok: boolean; description?: string };
      const me = (await (await fetch(`https://api.telegram.org/bot${token}/getMe`)).json()) as { ok: boolean; result?: { username?: string } };
      return r.ok
        ? { status: "ok", detail: `Webhook → ${hook}. Бот @${me.result?.username ?? "?"} — напиши ему /config` }
        : { status: "fail", detail: `Telegram: ${r.description ?? "ошибка"} — проверь токен` };
    }),
  );

  return checks;
}

function esc(s: string): string {
  return s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
}

export function renderSetupHtml(checks: Check[], accountsLink = ""): string {
  const icon = { ok: "✅", warn: "⚠️", fail: "❌" };
  const rows = checks
    .map((c) => `<tr class="${c.status}"><td>${icon[c.status]}</td><td><b>${esc(c.title)}</b><pre>${esc(c.detail)}</pre></td></tr>`)
    .join("");
  const fails = checks.filter((c) => c.status === "fail").length;
  return `<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Threads Digest — проверка</title>
<style>body{font:15px/1.45 system-ui,sans-serif;max-width:860px;margin:24px auto;padding:0 12px;color:#222}
td{vertical-align:top;padding:8px 6px;border-bottom:1px solid #eee}pre{white-space:pre-wrap;margin:4px 0 0;font:13px/1.4 ui-monospace,monospace;color:#444}
.fail b{color:#b00020}h1{font-size:20px}</style>
<h1>Threads Digest — ${fails ? `есть проблемы: ${fails}` : "всё готово"}</h1>
<p>Страницу можно обновлять сколько угодно — повторный запуск ничего не ломает.</p>
<p>${accountsLink ? `<a href="${accountsLink}">→ Аккаунты-сборщики (вставить cookies)</a>` : ""}</p>
<table>${rows}</table></html>`;
}

export async function handleSetup(env: Env, req: Request): Promise<Response> {
  const url = new URL(req.url);
  if (!env.ADMIN_API_KEY) {
    return new Response(
      renderSetupHtml([{ title: "ADMIN_API_KEY", status: "fail", detail: "Сначала добавь секрет ADMIN_API_KEY (Worker → Settings → Variables and Secrets → Add → Secret), затем открой /setup?key=<этот ключ>" }]),
      { status: 200, headers: { "Content-Type": "text/html; charset=utf-8" } },
    );
  }
  if (url.searchParams.get("key") !== env.ADMIN_API_KEY) {
    return new Response("Нужен ?key=<ADMIN_API_KEY>", { status: 401, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  }
  const checks = await runSetup(env, url.origin);
  const accountsLink = `/accounts?key=${encodeURIComponent(env.ADMIN_API_KEY)}`;
  return new Response(renderSetupHtml(checks, accountsLink), { headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" } });
}
