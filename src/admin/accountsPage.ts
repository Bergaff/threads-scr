/**
 * Аккаунты-сборщики через браузер: GET/POST /accounts?key=<ADMIN_API_KEY>
 * Добавить аккаунт (вставить cookies), обновить cookies, включить/выключить, удалить.
 * Для тех, у кого нет curl/wrangler — только браузер.
 */

import type { Env } from "../env.js";
import { parseCookieInput, sealCookies } from "../lib/cookies.js";
import { readLocalService, isPcOnline } from "../lib/localService.js";

function esc(v: unknown): string {
  return String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
}

const DEFAULTS = {
  ru: { locale: "ru-RU", timezone: "Europe/Moscow" },
  en: { locale: "en-US", timezone: "America/New_York" },
} as const;

interface AccountRow {
  id: string;
  label: string;
  lang: string;
  enabled: number;
  status: string;
  pause_until: string | null;
  last_error: string | null;
  last_ok_at: string | null;
  pages_today: number;
  pages_date: string | null;
  proxy: string | null;
  updated_at: string;
}

export async function saveAccount(
  env: Env,
  form: { label: string; lang: string; cookies: string; proxy?: string; userAgent?: string },
): Promise<{ id: string; created: boolean; warnings: string[] }> {
  const label = form.label.trim().slice(0, 60);
  if (!label) throw new Error("Укажи название аккаунта (например, ru-1)");
  const lang = form.lang === "en" ? "en" : "ru";
  const parsed = parseCookieInput(form.cookies);
  const sealed = await sealCookies(parsed.cookies, env.COOKIE_ENCRYPTION_KEY);
  const proxy = (form.proxy ?? "").trim();
  if (proxy && !/^(https?|socks5h?):\/\/\S+$/i.test(proxy)) {
    throw new Error("Прокси должен выглядеть так: http://user:pass@host:port (или socks5://...)");
  }
  const ua = (form.userAgent ?? "").trim().slice(0, 400) || "Mozilla/5.0";
  const d = DEFAULTS[lang];
  const warnings = [...parsed.warnings];
  if (!env.COOKIE_ENCRYPTION_KEY) warnings.push("COOKIE_ENCRYPTION_KEY не задан — cookies сохранены без шифрования (ключ можно добавить позже, см. /setup)");

  const existing = await env.DB.prepare("SELECT id FROM accounts WHERE label = ?").bind(label).first<{ id: string }>();
  if (existing) {
    // Обновили cookies → снимаем паузу и сбрасываем счётчик ошибок.
    await env.DB.prepare(
      `UPDATE accounts SET lang = ?, cookies_enc = ?, proxy = ?, user_agent = ?, locale = ?, timezone = ?,
         status = 'ok', pause_until = NULL, backoff_level = 0, last_error = NULL, updated_at = datetime('now')
       WHERE id = ?`,
    ).bind(lang, sealed, proxy, ua, d.locale, d.timezone, existing.id).run();
    return { id: existing.id, created: false, warnings };
  }
  const id = `acc_${Date.now().toString(36)}`;
  await env.DB.prepare(
    `INSERT INTO accounts (id, label, lang, cookies_enc, proxy, user_agent, locale, timezone)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).bind(id, label, lang, sealed, proxy, ua, d.locale, d.timezone).run();
  return { id, created: true, warnings };
}

function page(key: string, rows: AccountRow[], notice: string, error: string, pcOnline: boolean): string {
  const list = rows.length
    ? rows
        .map((r) => {
          const paused = r.pause_until && Date.parse(r.pause_until) > Date.now();
          const state = !r.enabled ? "⏸ выключен" : r.status === "dead" ? "❌ мёртв" : paused ? `⏳ пауза до ${esc(r.pause_until)}` : "✅ активен";
          const today = r.pages_date === new Date().toISOString().slice(0, 10) ? r.pages_today : 0;
          return `<tr><td><b>${esc(r.label)}</b><br><small>${esc(r.lang.toUpperCase())}${r.proxy ? " · свой прокси" : " · IP ПК"}</small></td>
<td>${state}${r.last_error ? `<br><small class="err">${esc(r.last_error)}</small>` : ""}</td>
<td><small>страниц сегодня: ${esc(today)}<br>последний успех: ${esc(r.last_ok_at ?? "—")}</small></td>
<td><form method="post"><input type="hidden" name="key" value="${esc(key)}"><input type="hidden" name="id" value="${esc(r.id)}">
<button name="action" value="toggle">${r.enabled ? "Выключить" : "Включить"}</button>
<button name="action" value="delete" onclick="return confirm('Удалить аккаунт ${esc(r.label)}?')">Удалить</button></form></td></tr>`;
        })
        .join("")
    : `<tr><td colspan="4">Аккаунтов пока нет — добавь первый ниже.</td></tr>`;

  return `<!doctype html><html lang="ru"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Threads Digest — аккаунты</title>
<style>body{font:15px/1.45 system-ui,sans-serif;max-width:900px;margin:24px auto;padding:0 12px;color:#222}
table{width:100%;border-collapse:collapse}td{vertical-align:top;padding:8px 6px;border-bottom:1px solid #eee}
label{display:block;margin:10px 0 4px;font-weight:600}input,select,textarea{width:100%;box-sizing:border-box;padding:7px;font:14px ui-monospace,monospace}
textarea{height:140px}button{padding:6px 12px;margin:2px;cursor:pointer}.err{color:#b00020}.ok{background:#e8f5e9;padding:10px}.bad{background:#fdecea;padding:10px}
.warn{background:#fff8e1;padding:10px}details{margin:12px 0}h1{font-size:20px}h2{font-size:17px;margin-top:28px}</style>
<h1>Аккаунты-сборщики Threads</h1>
<p><a href="/setup?key=${encodeURIComponent(key)}">← Проверка /setup</a></p>
${notice ? `<div class="ok">${notice}</div>` : ""}${error ? `<div class="bad">${esc(error)}</div>` : ""}
${pcOnline ? "" : `<div class="warn">⚠️ ПК не на связи — сбор <b>не запускается</b>, пока не запущен <code>local/run-all.bat</code>. Так cookies не засветятся с IP дата-центра Cloudflare.</div>`}
<table>${list}</table>

<h2>Добавить аккаунт или обновить cookies</h2>
<details open><summary><b>Как достать cookies (2 минуты)</b></summary><ol>
<li>Возьми <b>отдельный</b> аккаунт Threads, не основной: сбор нарушает правила площадки, и аккаунт могут ограничить.</li>
<li>Открой браузер (лучше отдельный профиль) → войди на <a href="https://www.threads.com" target="_blank" rel="noopener">threads.com</a>.</li>
<li>Поставь расширение <b>Cookie-Editor</b> (Chrome/Edge/Firefox) → на вкладке threads.com нажми его → <b>Export → JSON</b> (скопируется в буфер).</li>
<li>Вставь сюда. <b>Не нажимай «Выйти»</b> в браузере — выход обнуляет cookies. Просто закрой вкладку.</li>
</ol>Подходят также строка вида <code>sessionid=…; csrftoken=…</code> и файл cookies.txt.
Чтобы обновить cookies существующего аккаунта, введи то же название — пауза снимется.</details>
<form method="post"><input type="hidden" name="key" value="${esc(key)}"><input type="hidden" name="action" value="save">
<label>Название</label><input name="label" placeholder="ru-1" required maxlength="60">
<label>Язык ленты</label><select name="lang"><option value="ru">RU</option><option value="en">EN</option></select>
<label>Cookies</label><textarea name="cookies" required placeholder='[{"name":"sessionid","value":"...","domain":".threads.com"}, ...]'></textarea>
<label>Прокси (необязательно)</label><input name="proxy" placeholder="http://user:pass@host:port — пусто = IP твоего ПК">
<label>User-Agent браузера (заполнен автоматически — открывай эту страницу в том же браузере, где брал cookies)</label>
<input name="userAgent" id="ua">
<p><button type="submit">Сохранить</button></p></form>
<script>document.getElementById('ua').value=navigator.userAgent</script>
</html>`;
}

export async function handleAccountsPage(env: Env, req: Request): Promise<Response> {
  const url = new URL(req.url);
  let key = url.searchParams.get("key") ?? "";
  let notice = "";
  let error = "";
  let form: FormData | null = null;
  if (req.method === "POST") {
    form = await req.formData();
    key = String(form.get("key") ?? "");
  }
  if (!env.ADMIN_API_KEY || key !== env.ADMIN_API_KEY) {
    return new Response("Нужен ?key=<ADMIN_API_KEY>", { status: 401, headers: { "Content-Type": "text/plain; charset=utf-8" } });
  }

  if (form) {
    const action = String(form.get("action") ?? "");
    const id = String(form.get("id") ?? "");
    try {
      if (action === "save") {
        const r = await saveAccount(env, {
          label: String(form.get("label") ?? ""),
          lang: String(form.get("lang") ?? "ru"),
          cookies: String(form.get("cookies") ?? ""),
          proxy: String(form.get("proxy") ?? ""),
          userAgent: String(form.get("userAgent") ?? ""),
        });
        notice = (r.created ? "✅ Аккаунт добавлен." : "✅ Cookies обновлены, пауза снята.") +
          (r.warnings.length ? `<br>⚠️ ${r.warnings.map(esc).join("<br>⚠️ ")}` : "");
      } else if (action === "toggle" && id) {
        await env.DB.prepare("UPDATE accounts SET enabled = 1 - enabled, updated_at = datetime('now') WHERE id = ?").bind(id).run();
        notice = "Готово.";
      } else if (action === "delete" && id) {
        await env.DB.prepare("DELETE FROM accounts WHERE id = ?").bind(id).run();
        notice = "Аккаунт удалён.";
      }
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
  }

  const rows = await env.DB.prepare(
    "SELECT id, label, lang, enabled, status, pause_until, last_error, last_ok_at, pages_today, pages_date, proxy, updated_at FROM accounts ORDER BY created_at",
  ).all<AccountRow>();
  const info = await readLocalService(env.DB);
  const pcOnline = isPcOnline(info?.seenAt, Boolean(env.PROXY_GATEWAY_URL));
  return new Response(page(key, rows.results, notice, error, pcOnline), {
    headers: { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-store" },
  });
}
