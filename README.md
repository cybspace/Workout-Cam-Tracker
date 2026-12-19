# Workout Cam Tracker

Персональное offline-first веб-приложение (Static PWA + Telegram Mini App) для автоматического подсчёта повторений и времени удержания в упражнениях с собственным весом на iPhone с выгрузкой в Google Sheets через Google Apps Script.

## Возможности
* **Компьютерное зрение на устройстве (MediaPipe Pose Landmarker):** расчёт 3D-углов суставов (`worldLandmarks`), гистерезис выбора стороны, фильтрация шума, сглаживание EMA, debounce фаз (150 мс), задержка старта (0/3/5 с) и HUD с текущим углом для калибровки. Видео никуда не отправляется.
* **Два равноправных режима (PWA + Telegram Mini App) с Dual-Mode авторизацией:**
  * В **Telegram Mini App** авторизация выполняется криптографически на сервере по `tgInitData` (HMAC-SHA256 + проверка `auth_date <= 24 ч` + allowlist `TG_ALLOWED_USER_IDS`) — секретный `API_TOKEN` вводить и хранить в Telegram не нужно.
  * В **автономной PWA** используется `API_TOKEN` из `localStorage` и безопасные инвайт-ссылки `#setup=...` (секрет передаётся только в URL Hash).
* **Три режима фиксации:** `Камера`, `Таймер` (5 с подготовки + отсчёт с маркерами каждые 10 с) и `Вручную` (автоподстановка минимума из `target_reps`, шаги `−1/+1` и `−5/+5`, прямой ввод числа), плюс чипы сторон `Л / П`.
* **Группы прогрессий и альтернатив (`group`):** варианты одного движения объединяются в одну карточку с переключателем и общим прогрессом, а в `Log` пишется точное выполненное упражнение.
* **Круги и суперсеты (`circuit`) + таймеры отдыха:** упражнения в цепочке объединяются в визуальный блок со счётчиком кругов и подсветкой следующего шага. Между упражнениями в круге запускается **45 с**, между кругами/подходами — **90 с** (или `rest_sec` из таблицы).
* **Надёжная автономность:** Service Worker кэширует интерфейс (Network-First 2.5с с откатом на кэш) и локальные файлы MediaPipe (~21 МБ, Cache-First); офлайн-очередь поддерживает пакетную выгрузку (`syncBatch`), защиту от «битых» операций (`failedOps`), ревизии `DATA_REV`/`knownRev` и автоматический досыл при возвращении сети (`online` / `visibilitychange`).

## Структура проекта

```text
fitness_tracker/
├── .github/workflows/
│   └── deploy-pages.yml         # Автопроверка verify_project.py + деплой app/ на GitHub Pages
├── GEMINI.md                    # Инженерные инварианты проекта
├── README.md                    # Документация и инструкция развёртывания
├── apps-script/
│   └── Code.gs                  # Backend API (ping, getState/knownRev, logSet, deleteSet, syncBatch)
├── app/                         # Zero-build статическая PWA-сборка (относительные пути ./)
│   ├── index.html
│   ├── manifest.webmanifest
│   ├── sw.js                    # Service Worker (Cache-First для MediaPipe/иконок, Network-First 2.5с для App Shell)
│   ├── css/styles.css
│   ├── js/
│   │   ├── app.js               # Точка входа (Instant Boot, SW)
│   │   ├── api.js               # Чистый HTTP-клиент GAS + ApiError (без localStorage/DOM)
│   │   ├── store.js             # State (pub/sub), кэш, DATA_REV, офлайн-очередь + syncBatch
│   │   ├── telegram.js          # Ленивый Telegram Mini App Bridge
│   │   ├── modal.js             # Модалки (BackButton), toast, confirmDialog
│   │   ├── utils.js             # escapeHtml, UUID v4, даты Europe/Moscow
│   │   ├── config.js            # Профили детекторов, deep links (?api=, #setup=), круги/группы
│   │   ├── ui-workout.js        # Главный экран, статус, отдых, карточки, лог дня
│   │   ├── ui-set-modal.js      # Модалка подхода (камера / таймер / вручную)
│   │   ├── ui-settings.js       # Настройки Dual-Mode (TMA / PWA) и генерация ссылок
│   │   └── audio.js, wakeLock.js, poseMath.js, camera.js, timers.js
│   ├── icons/                   # PNG-иконки (180/192/512)
│   └── vendor/mediapipe/        # Self-hosted @mediapipe/tasks-vision + WASM + pose_landmarker_lite.task
├── scripts/
│   ├── download_mediapipe.py    # Обновление локальных файлов MediaPipe
│   └── generate_icons.py        # Генерация PNG-иконок
└── tests/
    └── verify_project.py        # Автопроверка целостности, безопасности и HTTP/WASM
```

---

## Управление программой через Google Sheets

Программа меняется напрямую в таблице Google Sheets (часовой пояс `Europe/Moscow`, GMT+3) без правки кода — изменения подхватываются по кнопке обновления `↻`.

### Лист `Plan`
| Колонка | Обяз. | Описание |
| :--- | :---: | :--- |
| `day` | Да | Название тренировочного дня (вкладки на главном экране; автовыбор по `Пн`/`Вт`/`Пт`) |
| `group` | Нет | Имя группы альтернатив/прогрессий (`Тяга`, `Жим`, `Кор`, `Ноги`); пусто = отдельная карточка |
| `exercise` | Да | Название упражнения |
| `default_mode` | Да | `camera`, `timer` или `manual` |
| `detector` | Да | `squat`, `pushup`, `pullup`, `knee_raise` или `none` |
| `target_sets` | Да | Целевое число подходов за день |
| `target_reps` | Да | Целевой ориентир повторений/времени (`15–20`, `30–45 сек`) |
| `notes` | Нет | Подсказка по технике/ступени |
| `low_angle` | Нет | Переопределение нижнего порога угла (в градусах, например `90` для австралийских подтягиваний) |
| `high_angle` | Нет | Переопределение верхнего порога угла (в градусах) |
| `rest_sec` | Нет | Индивидуальный отдых после упражнения в секундах |
| `circuit` | Нет | Имя цепочки/круга/суперсета (`Круг`, `Суперсет 1`); пусто = отдельное упражнение |

### Лист `Log`
`timestamp` | `date` | `day` | `exercise` | `set_num` | `value` | `mode` | `note` | `event_id`

---

## Шаг 1. Настройка Google Apps Script (бэкенд)

1. Откройте Google Таблицу → **Расширения → Apps Script**.
2. Замените содержимое `Code.gs` кодом из [apps-script/Code.gs](apps-script/Code.gs).
3. Для режима автономной PWA выберите вверху функцию **`initApiToken`** и нажмите **Выполнить** — в журнале появится сгенерированный 40-символьный `API_TOKEN` (сохраняется в `Script Properties`; для отзыва старых устройств запустите `rotateApiToken`).
4. *(Для Telegram Mini App)* Откройте **Настройки проекта → Свойства скрипта** и добавьте:
   * `TG_BOT_TOKEN` — токен вашего бота от `@BotFather`
   * `TG_ALLOWED_USER_IDS` — ваш числовой Telegram User ID (или список ID через запятую)
   Затем запустите функцию **`checkTelegramConfig`** и убедитесь, что в журнале `TG_BOT_TOKEN configured: true`.
5. Нажмите **Начать развёртывание → Новое развёртывание → Тип: Веб-приложение**:
   * **Выполнять от имени:** Меня (`Me`)
   * **У кого есть доступ:** Все (`Anyone`)
6. Скопируйте **URL веб-приложения** (заканчивается на `/exec`).

> При дальнейших обновлениях `Code.gs` выбирайте **Управление развёртываниями → Редактировать → Новая версия**, чтобы URL веб-приложения не менялся.

---

## Шаг 2. Развёртывание PWA-клиента (HTTPS)

### Вариант А: GitHub Pages (через GitHub Actions)
1. В настройках репозитория откройте **Settings → Pages → Build and deployment → Source: GitHub Actions**.
2. При каждом push в `main` пайплайн [.github/workflows/deploy-pages.yml](.github/workflows/deploy-pages.yml) автоматически запускает `python tests/verify_project.py` и публикует папку `app/`.

### Вариант Б: Свой VPS (Nginx + Let's Encrypt HTTPS)
Скопируйте содержимое папки `app/` на сервер (например, в `/var/www/workout-cam/`), отдавайте `/sw.js` с `Cache-Control: no-cache` и MIME-типами для `.wasm`, `.mjs`, `.webmanifest`, `.task`.

---

## Шаг 3. Подключение iPhone (PWA) и Telegram Mini App

### Автономная PWA на iPhone (Safari)
1. Откройте приложение на ПК, введите **Web App URL** и **API Token** в настройках (⚙).
2. Нажмите **«Скопировать PWA-инвайт для iPhone (#setup)»** — ссылка передаёт данные строго в `#setup=...` (URL Hash не уходит на сервер) и сразу очищает адресную строку после импорта.
3. Откройте ссылку в Safari на iPhone и нажмите **Поделиться → На экран «Домой»**.

### Telegram Mini App (`@BotFather`)
1. В настройках приложения нажмите **«Скопировать URL для @BotFather (?api)»** — получится ссылка вида `https://<host>/<path>/?api=<GAS_URL>` (без секретного токена!).
2. В **[@BotFather](https://t.me/BotFather)** укажите эту ссылку в **Menu Button** (`/mybots` → Bot Settings → Menu Button) или в `/newapp`.
3. При открытии Mini App авторизация пройдёт автоматически по криптографической подписи Telegram (`initData`). Если ваш ID ещё не добавлен в `TG_ALLOWED_USER_IDS`, приложение покажет его в сообщении об ошибке для быстрой настройки.

---

## Локальный запуск и проверка

```powershell
# Автопроверка целостности, безопасности, контракта Code.gs и локальной HTTP-отдачи
python tests/verify_project.py

# Локальный сервер для тестирования на ПК (http://localhost:8080)
python -m http.server 8080 -d app
```
