# GEMINI.md — Workout Cam Tracker

Персональная offline-first PWA + Telegram Mini App для подсчёта повторений камерой (MediaPipe Pose Landmarker) и логирования тренировок в Google Sheets через Google Apps Script. Целевая платформа — **iPhone (iOS Safari standalone PWA и Telegram iOS)**, часовой пояс — **`Europe/Moscow` (GMT+3)**.

## Стек и структура
- `app/` — чистая статика (**HTML / CSS / Vanilla JS ES Modules**), без сборщика и без Node.js/npm.
  - `app/js/`: `app.js` (bootstrap), `api.js` (чистый HTTP-клиент + `ApiError`), `store.js` (state, кэш, `knownRev`, офлайн-очередь + `syncBatch`), `telegram.js` (ленивый TMA Bridge), `modal.js`, `utils.js`, `config.js`, `ui-workout.js`, `ui-set-modal.js`, `ui-settings.js`, `audio.js`, `wakeLock.js`, `poseMath.js`, `camera.js`, `timers.js`.
- `app/vendor/mediapipe/` — self-hosted `@mediapipe/tasks-vision` (`.mjs`, `.wasm`, `pose_landmarker_lite.task`). **Запрещено** возвращать внешние CDN для MediaPipe; `telegram-web-app.js` в `app/js/telegram.js` подгружается динамически **только** при обнаружении среды Telegram Mini App, чтобы офлайн-PWA не делала внешних запросов.
- `apps-script/Code.gs` — единственный бэкенд (Google Apps Script Web App).
- `.github/workflows/deploy-pages.yml` — автопроверка (`verify_project.py`) + деплой `app/` на GitHub Pages.
- `scripts/` — Python 3 утилиты (`download_mediapipe.py`, `generate_icons.py`).
- `tests/verify_project.py` — автопроверка целостности, безопасности и соответствия архитектуре.

## Архитектурные инварианты (не нарушать)
1. **Относительные пути:** все пути в `app/` должны быть относительными (`./...` в HTML/CSS/manifest/SW и `import.meta.url` в JS), чтобы сборка одинаково работала и на подпути (`username.github.io/repo/`), и в корне домена (Nginx).
2. **Без секретов в коде и query string:**
   - В `app/` и `apps-script/Code.gs` запрещены захардкоженные токены и реальные GAS URL. Все секреты бэкенда (`API_TOKEN`, `TG_BOT_TOKEN`, `TG_ALLOWED_USER_IDS`) хранятся только в `Script Properties`.
   - Авторизация Dual-Mode: внутри Telegram Mini App используется криптографическая подпись `tgInitData` (HMAC-SHA256 + `auth_date <= 24h` + `TG_ALLOWED_USER_IDS`), токен не вводится и не сохраняется в `CloudStorage`; в автономной PWA используется `API_TOKEN` из `localStorage`.
   - Безопасный онбординг: `?api=<GAS_URL>` (только URL для `@BotFather`, без токена) и `#setup=<base64({ url, token })>` (строго в URL Hash для PWA-инвайта, с немедленной очисткой через `history.replaceState`). Передача `?token=` / `&token=` запрещена.
3. **Service Worker (`app/sw.js`):** при добавлении, удалении или переименовании файлов в `app/` обязательно обновлять `PRECACHE_ASSETS` и увеличивать `CACHE_NAME`. Тяжёлые ассеты (`vendor/`, `icons/`, `.wasm`, `.task`) — Cache-First; код приложения и `navigate` — Network-First с таймаутом 2500 мс и `cache: 'no-cache'`. Не кэшировать `POST` и сторонние домены. Регистрация в `app.js` с `{ updateViaCache: 'none' }` и `reg.update()`.
4. **Контракт Google Apps Script (`apps-script/Code.gs`):**
   - Все запросы к GAS идут методом **`POST`** с `Content-Type: text/plain;charset=utf-8`, `redirect: 'follow'`, таймаутом `20000 мс`, телом `{ tgInitData | token, action, data }`.
   - Единый ответ: `{ ok: true, data, error: null }` | `{ ok: false, data: null, error: 'CODE', details? }`.
   - Действия: `ping`, `getState` (read-only без лока, поддержка `knownRev` + `knownDate` → `{ unchanged: true }` без чтения листов), `logSet`, `deleteSet`, `syncBatch` (до 15 операций с поэлементным `try/catch`, однократным `flush()` и `bumpRev()`).
   - Пишущие операции выполняются строго под `LockService.getScriptLock().tryLock(12000)` с кодом `SERVER_BUSY` (не использовать `waitLock()`).
   - Идемпотентность по клиентскому `event_id` (UUID v4) через `createTextFinder`, время офлайн-подходов сохраняется из `client_timestamp`.
   - При записи в `Log` строковым/датным колонкам принудительно выставляется формат `@` (`setNumberFormats`) до `setValues`.
5. **Офлайн-очередь и Store (`app/js/store.js`):**
   - `api.js` — чистый HTTP-клиент с `ApiError` (`retryable`, `isAuthError`), без `localStorage` и DOM.
   - `store.js` управляет состоянием (pub/sub), кэшем, `DATA_REV`, офлайн-очередью (`syncBatch`), изоляцией битых операций (`failedOps`) и автосинком по `online` и `visibilitychange` (debounce 10с).
   - В `app.js` `await telegram.init()` выполняется строго первым шагом (Instant Boot).
6. **Ограничения iOS Safari и Telegram Mini App:**
   - `AudioContext` создавать/возобновлять строго внутри пользовательских кликов (с 1-сэмпловым тихим unlock); во время длинного отдыха поддерживать `keepAlive()` раз в 12 сек.
   - В Telegram Mini App (`app/js/telegram.js`): класс `is-tma`, `expand()`, `disableVerticalSwipes()`, `safeAreaInset` + `contentSafeAreaInset` + `viewportStableHeight`, `BackButton` (через `modal.js`), `confirm()`, `haptic(kind)` и `CloudStorage` **только** для несекретных UI-настроек.
   - У `<video>` обязательны атрибуты `playsinline muted autoplay`; проекция 2D-скелета на `<canvas>` должна учитывать `object-fit: cover` и `videoWidth × videoHeight`; для фронтальной камеры класс `.mirrored` вешается синхронно на `<video>` и `<canvas>`.
   - Инференс MediaPipe троттлить до ~18 FPS (`>= 55 мс`), передавать строго монотонно возрастающий целочисленный timestamp, при ошибке WebGL автоматически откатываться с `GPU` на `CPU`.
   - Все таймеры (удержания, отдыха, задержки старта) считать строго по разнице `Date.now()`, а не инкрементом `setInterval`.
   - Звуковые сигналы дублировать визуальной индикацией (Web Audio молчит при аппаратном беззвучном режиме iPhone).
7. **Безопасность:** любые пользовательские строки из Google Sheets и `tgUser` при рендере в `innerHTML` обязательно экранировать через `escapeHtml()`.

## Google Sheets (источник данных)
- Таблица: **«Трекер тренировок (Собственный вес)»** (`1IiWMtQxi5TF9g9E-wJeOXLsOyjxIh80czbvfjq-XApI`), `timeZone: Europe/Moscow`, `locale: ru_RU`.
- **`Plan`:** `day`, `group`, `exercise`, `default_mode`, `detector`, `target_sets`, `target_reps`, `notes`, `low_angle`, `high_angle`, `rest_sec`, `circuit`.
- **`Log`:** `timestamp`, `date`, `day`, `exercise`, `set_num`, `value`, `mode`, `note`, `event_id`.

## Параметры CV и таймеров по умолчанию
- Углы считаются в 3D по `worldLandmarks` (откат на 2D `landmarks`), 2D `landmarks` — для скелета.
- Выбор стороны с гистерезисом (`+0.15` по сумме visibility за `4` кадра подряд); фильтрация шума: центральный сустав `>= 0.45`, крайние `>= 0.35`; сглаживание EMA (`α = 0.35`).
- FSM `FLEXED` / `EXTENDED`: `EXTENDED → FLEXED` = промежуточная фаза, `FLEXED → EXTENDED` = зачёт `+1`; debounce фазы `150 мс`, мин. интервал между повторениями `600 мс`.
- Пороги по умолчанию (`low / high`): `squat` `105°/155°`, `pushup` `95°/150°`, `pullup` `80°/145°` (австралийские: `low_angle = 90` в `Plan`), `knee_raise` `95°/145°`.
- Отдых по умолчанию: **90 сек** между подходами/кругами (переопределяется колонкой `rest_sec`), **45 сек** между упражнениями; короткий предупредительный сигнал за 5 сек до конца и длинный сигнал в `00:00`.
- Ручной режим: автоподстановка минимума из `target_reps`, кнопки `−1/+1` и `−5/+5`, прямой ввод числа (`inputmode="numeric"`).

## Проверка перед завершением изменений
После любых правок в `app/` или `apps-script/Code.gs` обязательно запускать:
```powershell
python tests/verify_project.py
```

## Ограничения среды и правила изменений
- **Git-процесс (коммит и пуш с валидацией пользователя):**
  1. После внесения правок обязательно запустить `python tests/verify_project.py` и убедиться в `0` ошибок, затем кратко показать пользователю сводку изменений (`git status -s` / `git diff --stat`) и дождаться явного подтверждения на коммит и пуш.
  2. Read-only команды (`git status`, `git diff`, `git log`) выполнять в стандартном режиме. Пишущие и сетевые Git-команды (`git add`, `git commit`, `git push`) в этом окружении на Windows всегда требуют запуска вне песочницы (`BypassSandbox: true`), так как в песочнице блокируется создание `.git/index.lock` и доступ к `github.com`.
  3. Выполнять коммит и пуш раздельными простыми командами без цепочек (`git add -A` → `git commit -m "..."` → `git push`), чтобы каждая команда проходила с первого раза. Если изменялся `apps-script/Code.gs`, после пуша напомнить обновить существующий Web App deployment в Apps Script (новая версия).
