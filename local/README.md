# Локальный сервис Threads Digest (на ПК пользователя)

Тяжёлые задачи крутим **локально**, чтобы не тратить бюджет Cloudflare-контейнеров
аккаунта (там уже жрёт другой проект). Worker в Клауде дёргает этот сервис по туннелю.

Работает на **Windows и Linux/macOS**. На Windows запуск — **только через `.bat`-файлы**
(см. ниже).

## Что делает

- `POST /render` — монтаж Shorts: ffmpeg + Piper TTS (офлайн) + karaoke-субтитры.
  Читает SVG-карточку/фон/музыку из R2, кладёт готовый mp4 + превью обратно в R2.
- `POST /tts` — Piper TTS: `{ text, lang }` → `{ audioBase64, durationSec }`.
- `GET /fetch?url=...` — прозрачный прокси сборщика. Per-account прокси берётся из
  заголовка `X-Proxy-Url` (его ставит Worker из `account.proxy`).
- `GET /health` — проверка живости.

## Запуск на Windows (через .bat)

Открой папку `local/` в проводнике и запускай батники двойным кликом:

1. **`install.bat`** — проверяет Node.js и ffmpeg, ставит npm-зависимости (один раз).
2. **`run-all.bat`** — при первом запуске создаёт `.env` и открывает его в Блокноте.
   Впиши:
   - `WORKER_URL` — адрес Worker'а (`https://threads-digest.<subdomain>.workers.dev`);
   - `ADMIN_API_KEY` — тот же, что в секретах Worker'а в дашборде;
   - `R2_ACCOUNT_ID`, `R2_ACCESS_KEY_ID`, `R2_SECRET_ACCESS_KEY` — R2 API-токен.
3. Снова **`run-all.bat`** — запускает сервер, сам поднимает туннель cloudflared и
   **сам сообщает его адрес Worker'у**. Ничего копировать в дашборд не нужно, а после
   перезапуска новый адрес тоже уходит автоматически. Окно держи открытым.

Проверка: страница `https://<WORKER_URL>/setup?key=<ADMIN_API_KEY>` → «Локальный сервис на ПК» ✅.

Запасные батники: `start.bat` (то же, что run-all, без проверки cloudflared),
`tunnel.bat` (ручной туннель, только при `AUTO_TUNNEL=0` в `.env`).

**Безопасность:** адрес туннеля публичный, поэтому всё, кроме `/health`, сервис выполняет
только с заголовком `X-Local-Key` = `ADMIN_API_KEY`. Без ключа в `.env` сервис
предупреждает в консоли, что открыт для всех.

### Портативный режим (всё в папке `local/`, ничего лишнего на C:)
- `node_modules`, `.npm-cache`, `.cache` (Piper+голоса), `.tmp` (рендер), `.env` —
  создаются **внутри папки `local/`**, рядом с батниками.
- Можно положить прямо в папку `local/`:
  - `ffmpeg.exe` + его DLL (тогда `ffmpeg` не нужен в PATH),
  - `cloudflared.exe` (тогда `cloudflared` не нужен в PATH).
  Батники сначала ищут эти `.exe` в своей папке, потом в PATH.
- Исключение: сам **Node.js** и **системный PATH** — их ставим обычно (на C:), это рантайм,
  а не файлы проекта. Всё остальное проекта живёт в `local/`.

Проверить живость: открой `http://localhost:8080/health` в браузере.

## Запуск вручную (Linux/macOS) — опционально

```bash
cd local
npm install
cp .env.example .env   # заполнить R2_*
npm start              # → listening on 8080
cloudflared tunnel --url http://localhost:8080
```

## Требования

- Node.js ≥ 20 (проверяется в `install.bat`)
- **ffmpeg** в PATH (для монтажа; без него рендер упадёт)
- **Piper** TTS — скачается **автоматически** при первом `/tts` или `/render` под твою ОС
  (Windows/Linux/macOS) с GitHub Releases. Нужен доступ в интернет при первом запуске.
- Ключи R2 — в `local/.env` либо Worker передаёт их в теле `/render`.

## Как Worker видит этот сервис

Локальный ПК за NAT → сервис сам поднимает бесплатный туннель (`cloudflared tunnel --url`)
и регистрирует адрес: `POST {WORKER_URL}/local/register` (раз в 10 минут — повтор, как пинг).
Worker хранит адрес в D1 и шлёт (с заголовком `X-Local-Key`):
- `POST {адрес}/render` — для монтажа Shorts
- `GET  {адрес}/fetch?url=...` — для сборщика через прокси

Готово — ffmpeg и прокси крутятся на твоём ПК бесплатно, а Клауд платит только
за Worker/D1/R2/Queues/Workers AI (копейки, вне бюджета контейнеров).

## Примечание про IP прокси

Если `account.proxy` не задан, `/fetch` ходит с реального IP твоего ПК
(часто резидентный/домашний — это даже плюс для Threads, реже банят).
Если нужен привязанный прокси — укажи `account.proxy` в таблице `accounts`
(формат `http://user:pass@host:port`), и Worker передаст его в `X-Proxy-Url`.
