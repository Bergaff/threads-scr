/**
 * Cron-диспетчер — раздел 4.8 ТЗ.
 * Workers Cron запускается каждые 5 минут (см. wrangler.toml):
 *  - ставит задачи сбора в Queue по расписанию источников;
 *  - раз в сутки — «Топ-20 дня» и сводку.
 */

import type { Env } from "./env.js";
import { planJobs } from "./scheduler/planner.js";
import { getConfig } from "./config/remote.js";
import { collectionAllowed } from "./lib/localService.js";

/** Когда последний раз ставили ленту/поиск — чтобы не дёргать их каждые 5 минут. */
interface SchedulerState {
  feed: Record<string, string>;
  search: Record<string, string>;
}

async function readSchedulerState(db: D1Database): Promise<SchedulerState> {
  const row = await db.prepare("SELECT value FROM app_config WHERE key = 'scheduler_state'").first<{ value: string }>();
  try {
    const s = row ? (JSON.parse(row.value) as Partial<SchedulerState>) : {};
    return { feed: s.feed ?? {}, search: s.search ?? {} };
  } catch {
    return { feed: {}, search: {} };
  }
}

const toDate = (iso: string | undefined): Date | null => (iso ? new Date(iso) : null);

export async function handleCron(env: Env, scheduledTime: number): Promise<void> {
  const now = new Date(scheduledTime);
  // Рабочий конфиг (Google Drive → кэш → config/default.json). Правится без передеплоя.
  const { config } = await getConfig(env);
  const src = config.collector.sources;
  const state = await readSchedulerState(env.DB);

  const accounts = await env.DB.prepare(
    "SELECT id, lang, enabled, status, pause_until, pages_today, pages_date FROM accounts",
  ).all<Record<string, unknown>>();

  const today = now.toISOString().slice(0, 10);
  const plannerAccounts = accounts.results.map((a) => ({
    id: String(a.id),
    lang: a.lang as "ru" | "en",
    enabled: Number(a.enabled) === 1,
    // Пауза снимается сама, когда истёк pause_until; «dead» — только вручную (новые cookies).
    paused: String(a.status) === "dead" || (a.pause_until != null && new Date(String(a.pause_until)) > now),
    pagesToday: String(a.pages_date ?? "") === today ? Number(a.pages_today ?? 0) : 0,
  }));

  // Треды младше remeasureMaxAgeHours (48ч) без замера за последний час — кандидаты на remeasure.
  const remeasureRows = await env.DB.prepare(
    `SELECT p.code, p.lang, MAX(s.measured_at) AS last_at
     FROM posts p LEFT JOIN post_snapshots s ON s.post_code = p.code
     WHERE p.taken_at >= datetime('now', ?)
     GROUP BY p.code
     HAVING last_at IS NULL OR last_at < datetime('now','-1 hour')
     LIMIT 50`,
  ).bind(`-${config.collector.remeasureMaxAgeHours} hours`).all<{ code: string; lang: string; last_at: string | null }>();

  const authors = await env.DB.prepare(
    "SELECT username, lang, is_hot, updated_at FROM authors WHERE in_seed = 1 AND in_stoplist = 0",
  ).all<{ username: string; lang: string; is_hot: number; updated_at: string }>();

  const jobs = planJobs({
    now,
    accounts: plannerAccounts,
    remeasureDue: remeasureRows.results.map((r) => ({
      code: r.code,
      lang: (r.lang === "en" ? "en" : "ru") as "ru" | "en",
      lastMeasuredAt: r.last_at ? new Date(r.last_at) : new Date(0),
    })),
    hotAuthors: !src.authors.enabled ? [] : authors.results.filter((a) => a.is_hot === 1).map((a) => ({
      username: a.username, lang: (a.lang === "en" ? "en" : "ru") as "ru" | "en",
      lastCollectedAt: new Date(a.updated_at),
    })),
    coldAuthors: !src.authors.enabled ? [] : authors.results.filter((a) => a.is_hot !== 1).map((a) => ({
      username: a.username, lang: (a.lang === "en" ? "en" : "ru") as "ru" | "en",
      lastCollectedAt: new Date(a.updated_at),
    })),
    keywords: !src.search.enabled ? [] : (["ru", "en"] as const).flatMap((lang) =>
      config.seeds.keywords[lang].map((word) => ({ word, lang, lastSearchedAt: toDate(state.search[`${lang}:${word}`]) })),
    ),
    dailyPageBudget: config.collector.dailyPageBudgetPerAccount,
    hotIntervalMinutes: src.authors.hotIntervalMinutes,
    coldIntervalMinutes: src.authors.coldIntervalMinutes,
    searchIntervalMinutes: src.search.intervalMinutes,
    // Лента выключена в конфиге → «бесконечный» интервал.
    feedIntervalMinutes: src.feed.enabled ? src.feed.intervalMinutes : Number.POSITIVE_INFINITY,
    lastFeedAt: Object.fromEntries(plannerAccounts.map((a) => [a.id, toDate(state.feed[a.id])])),
  });

  // Без ПК сбор не ставим вовсе: cookies не светятся с IP Cloudflare, а очередь не тратится впустую.
  const gate = await collectionAllowed(env, config.collector.allowDirectWithoutPc);
  const queued = gate.ok ? jobs.slice(0, 50) : [];
  let stateChanged = false;
  for (const job of queued) {
    if (job.type === "collect_feed" && job.accountId) {
      state.feed[job.accountId] = now.toISOString();
      stateChanged = true;
    }
    if (job.type === "collect_search" && job.query && job.lang) {
      state.search[`${job.lang}:${job.query}`] = now.toISOString();
      stateChanged = true;
    }
  }
  if (stateChanged) {
    // Одна запись в D1 только когда реально что-то поставили — бесплатный лимит не тратим.
    await env.DB.prepare(
      "INSERT INTO app_config (key, value) VALUES ('scheduler_state', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
    ).bind(JSON.stringify(state)).run();
  }

  for (const job of queued) {
    await env.JOBS.send({
      type: job.type as never,
      accountId: job.accountId,
      lang: job.lang,
      postCode: job.postCode,
      payload: { username: job.username, query: job.query, reason: job.reason },
    });
  }

  // Ежедневные задачи: скоринг кандидатов + «Топ-20 дня» (06:00 UTC ≈ 09:00 МСК).
  if (now.getUTCHours() === 6 && now.getUTCMinutes() < 5) {
    await env.JOBS.send({ type: "score_candidates" });
    await env.JOBS.send({ type: "daily_digest" });
  }
}
