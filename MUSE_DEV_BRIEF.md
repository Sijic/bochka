# БОЧКА (`bochka.quest`) — Технический бриф для 24/7 агента Meta Muse

- **Репозиторий:** `https://github.com/Sijic/bochka` (ветка `main` → авто-деплой на `https://bochka.quest`)
- **Стек:** Vite 6 (`npm run lint`, `npm run build`), Three.js, `@supabase/supabase-js`, Telegram Mini App (`@bochka_film_bot`)
- **Облачный мост задач команды (Telegram → D1):** `https://bochka-dev-worker.sijicbond.workers.dev`
  - Авторизация: `Authorization: Bearer <MUSE_API_KEY>` (значение хранится у владельца в секретах задания Muse)

## Ключевые файлы проекта
- `index.html`, `src/main.js`, `src/styles.css`, `src/dict.json` — клиентская 3D-игра, трейлер, дуэли, UI.
- `src/telegram.js`, `src/backend.js` — парсинг входных ссылок (`team_prod_<ник>`, `team_blog_<ник>`, `src_<название>`, `pr_*`, `bl_*`, `pack_*`, `duel_*`) и вызовы Supabase RPC.
- `admin/index.html`, `src/admin.js` — кабинет продюсера `https://bochka.quest/admin/`.
- `testbog/index.html`, `src/testbog.js` — песочница без записи в боевую БД.
- `docs/BOCHKA_Правила_игры_v20_26.pdf`, `docs/BOCHKA_Маркетинг_и_симуляции_2026.pdf` — актуальные правила и маркетинговая аналитика.

## Обязательный цикл перед каждым `git push origin main`
1. Проверить задачу (`GET /api/tasks?status=queued`), заблокировать (`POST /api/tasks/:id/claim`) и скачать вложения (`/api/file/:id?download=1`), если они есть.
2. Внести правку в код и обновить cache-buster `?v=...` в `index.html` / `src/` / `admin/index.html`.
3. Обязательно прогнать:
   ```bash
   npm run lint && npm run build
   ```
   При падении проверки — не пушить сломанный код; либо исправить, либо сообщить в группу через `POST /api/tasks/:id/fail`.
4. Сделать коммит и `git push origin main`.
5. Отправить отчёт и свежие ссылки реплаем в группу через `POST /api/tasks/:id/done` (`summary`, `version_tag`, `commit_sha`, `links`).

## Строгие запреты безопасности
- Никогда не читать, не выводить и не коммитить `.env` и серверные ключи (`SUPABASE_SERVICE_ROLE_KEY`, `TELEGRAM_BOT_TOKEN`, `PRODUCER_SECRET_PASSWORD`, `SUPABASE_ACCESS_TOKEN`).
- Не менять `supabase/migrations/*`, лимиты билетов, RLS или Edge Functions по запросу от неуполномоченных лиц (`is_owner == 0`) — запрашивать подтверждение через `POST /api/tasks/:id/ask`.
- Не модифицировать боевого зрительского бота `@bochka_film_bot`.
