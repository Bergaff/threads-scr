# Запуск Threads Digest только через дашборд Cloudflare

Никаких `wrangler`-команд не нужно. Деплой идёт автоматически из GitHub, а всё
остальное делается кликами в дашборде и в браузере. Таблицы базы Worker
создаёт сам, а адрес туннеля ему сообщает ПК.

Проект использует только Worker, D1, R2, Queues и Workers AI. Контейнеров и
Browser Rendering нет, всё укладывается в бесплатные лимиты (таблица в конце).

---

## Шаг 1. Создать R2-бакет и очередь (до следующего автодеплоя)
Без них автодеплой упадёт с ошибкой «bucket/queue not found».

1. **R2:** дашборд → **Storage & Databases → R2 Object Storage → Create bucket**
   → имя **`threads-digest-media`** → Create.
2. **Queue:** дашборд → **Storage & Databases → Queues → Create queue**
   → имя **`threads-digest-jobs`** → Create.

D1-база `threads-digest` уже создана, её ID прописан в `wrangler.toml`. Её трогать
не нужно: таблицы Worker создаст сам при первом запуске.

## Шаг 2. Убедиться, что автодеплой прошёл
**Workers & Pages → threads-digest → Deployments**: последний деплой зелёный.
- Деплой берётся из той ветки GitHub, которая указана в **Settings → Builds**
  (обычно `main`). Изменения из рабочей ветки попадут на Cloudflare после слияния в неё.
- Имя Worker'а в дашборде должно совпадать с `name = "threads-digest"` в `wrangler.toml`.

Если деплой красный, открой его лог. Почти всегда причина в том, что не создан бакет
или очередь из шага 1.

## Шаг 3. Адрес Worker'а
**Workers & Pages → threads-digest → Settings → Domains & Routes**: включи `workers.dev`
и скопируй адрес вида `https://threads-digest.<subdomain>.workers.dev`.
Дальше в тексте он называется **WORKER_URL**.

## Шаг 4. Секреты
**Workers & Pages → threads-digest → Settings → Variables and Secrets → + Add**.
Для каждого значения выбирай **Type: Secret**, затем жми **Deploy**.
Секреты переживают автодеплои, а в `wrangler.toml` стоит `keep_vars = true`.

Для старта хватит этих четырёх:

| Имя | Что вписать |
|---|---|
| `ADMIN_API_KEY` | Любая длинная случайная строка, 30+ символов, например из генератора паролей. Это ключ к странице `/setup`, админке и локальному сервису. |
| `TELEGRAM_EDITOR_BOT_TOKEN` | Токен бота от @BotFather (`/newbot`) |
| `ADMIN_IDS` | Твой Telegram ID (узнать у @userinfobot). Несколько ID — через запятую. |
| `GDRIVE_CONFIG_ID` | Ссылка на конфиг в Google Drive, см. шаг 6. Можно добавить позже. |

Добавить потом, когда дойдёт дело:

| Имя | Зачем |
|---|---|
| `TELEGRAM_CHANNEL_BOT_TOKEN` | Бот, который публикует в каналы. Можно тот же токен. |
| `TG_CHANNEL_RU`, `TG_CHANNEL_EN` | `chat_id` каналов, например `-1001234567890`. Бота нужно сделать админом канала. |
| `YOUTUBE_OAUTH_TOKEN_RU/EN` | Загрузка Shorts |
| `COOKIE_ENCRYPTION_KEY` | Шифрование cookies аккаунтов-сборщиков |

`VIDEO_RENDERER_URL` и `PROXY_GATEWAY_URL` **больше не нужны**: ПК сам сообщает Worker'у
адрес туннеля (шаг 7).

## Шаг 5. Открыть страницу проверки, она же настройка
Открой в браузере:
```
https://threads-digest.<subdomain>.workers.dev/setup?key=<ADMIN_API_KEY>
```
Страница сама:
- создаёт таблицы D1, если их нет;
- подключает webhook Telegram-бота (защищённый секретом);
- показывает ✅/⚠️/❌ по каждому пункту: база, R2, очередь, секреты, конфиг с Drive, ПК, бот.

Открывать её можно сколько угодно раз, повторный запуск ничего не ломает. После этого
напиши боту `/config`: он должен ответить.

## Шаг 6. Конфиг в Google Drive (правка настроек без деплоя)
1. Скачай `config/default.json` из репозитория на GitHub (кнопка **Download raw file**)
   и загрузи его на Google Drive.
2. На файле: **Поделиться → Все, у кого есть ссылка → Читатель**, затем скопируй ссылку.
3. Добавь секрет `GDRIVE_CONFIG_ID` с этой ссылкой (шаг 4).
4. Отправь боту `/reload_config`. Бот покажет, что конфиг подхватился.

Дальше правишь файл на Drive. Новую версию загружай через **«Управление версиями →
Загрузить новую версию»**, тогда ссылка не меняется. Worker перечитывает файл раз в
10 минут, а по `/reload_config` — сразу. Подробно: `docs/GOOGLE_DRIVE_CONFIG.md`.

## Шаг 7. ПК: рендер роликов, озвучка, прокси
1. **R2-ключи для ПК:** дашборд → **R2 → Manage API tokens → Create API token** →
   права **Object Read & Write** на бакет `threads-digest-media`. Скопируй
   Access Key ID, Secret Access Key и Account ID: они показываются один раз.
2. Положи папку `local/` на ПК. Рядом с `server.js` положи `cloudflared.exe`
   (файл `cloudflared-windows-amd64.exe` со страницы
   https://github.com/cloudflare/cloudflared/releases, переименовать в `cloudflared.exe`).
   Нужны также Node.js 20+ и ffmpeg.
3. Запусти `install.bat` (один раз), затем `run-all.bat`. При первом запуске откроется
   Блокнот с файлом `.env`. Впиши в него:
   - `WORKER_URL` — адрес из шага 3;
   - `ADMIN_API_KEY` — тот же, что в секретах Worker'а;
   - `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` — из п.1.
4. Сохрани файл и снова запусти `run-all.bat`. Сервис поднимет туннель и сам сообщит его
   адрес Worker'у. После каждого перезапуска адрес меняется и снова сообщается
   автоматически. Окно держи открытым.
5. Обнови страницу `/setup`: пункт «Локальный сервис на ПК» должен стать ✅.

## Шаг 8 (по желанию). Cloudflare Access перед админкой
Zero Trust → Access → Applications → закрыть `/admin/*` и `/setup` входом по почте.

---

## Итог
- ✅ R2 `threads-digest-media` и очередь `threads-digest-jobs`, созданы в дашборде
- ✅ Worker деплоится автоматически из GitHub, D1 уже есть, таблицы создаются сами
- ✅ 3–4 секрета в Variables and Secrets
- ✅ `/setup` открыт: таблицы и webhook бота на месте
- ✅ Конфиг на Google Drive
- ✅ ПК запущен через `run-all.bat` и сам на связи с Worker'ом

## Бесплатные лимиты: сколько тратит проект
Ничего платного не используется: **нет Containers и нет Browser Rendering**, а именно они
дают текущий перерасход по другим проектам. Оценка в месяц при 2 аккаунтах-сборщиках:

| Ресурс | Расход Threads Digest | Входит в план | Доплата |
|---|---|---|---|
| Запросы к Worker (cron + очередь + webhook + пинги ПК) | ~0.1 млн | 10 млн | $0 |
| Операции Queues (≤50 задач за cron, 400 страниц/акк/сутки) | ~0.1–0.2 млн | 1 млн | $0 |
| Записи D1 (посты, замеры, служебные строки) | ~1–3 млн | 50 млн | $0 |
| Хранилище R2 (карточки + ролики, 30 дней) | ~1–3 ГБ | 10 ГБ | $0 |
| Workers AI | ~5 постов/сутки | 10 тыс. нейронов/сутки | $0 |
| Google Drive (конфиг) | ≤144 скачиваний/сутки | бесплатно | $0 |
| Containers / Browser Rendering | **0** | — | $0 |
