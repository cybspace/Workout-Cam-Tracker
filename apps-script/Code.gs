/**
 * Workout Cam Tracker — Google Apps Script Web App API
 *
 * Архитектура: Static PWA + Telegram Mini App + Google Sheets (GAS)
 *
 * Первичная настройка (без секретов в коде):
 * 1. Откройте Google Таблицу -> Расширения -> Apps Script и вставьте этот код в Code.gs.
 * 2. Для режима PWA выполните вручную функцию `initApiToken()` в редакторе Apps Script
 *    и скопируйте сгенерированный `API_TOKEN` из журнала выполнения (Execution log).
 * 3. Для режима Telegram Mini App добавьте в Настройках проекта -> Свойства скрипта:
 *    - `TG_BOT_TOKEN` — токен бота от @BotFather
 *    - `TG_ALLOWED_USER_IDS` — список разрешённых Telegram user ID через запятую
 *    Затем запустите `checkTelegramConfig()` для проверки конфигурации.
 * 4. Нажмите «Начать развертывание» -> «Новое развертывание» -> Тип: «Веб-приложение»:
 *    - Выполнять от имени: Меня (Execute as: Me)
 *    - У кого есть доступ: Все (Who has access: Anyone)
 * 5. При обновлении кода используйте «Управление развёртываниями -> Редактировать -> Новая версия».
 */

const TIMEZONE = 'Europe/Moscow';
const PLAN_SHEET_NAME = 'Plan';
const LOG_SHEET_NAME = 'Log';
const LOCK_TIMEOUT_MS = 12000;
const MAX_BATCH_OPS = 15;
const TG_AUTH_MAX_AGE_SEC = 86400; // 24 часа

const PROP_API_TOKEN = 'API_TOKEN';
const PROP_LEGACY_TOKEN = 'SECRET_TOKEN'; // Обратная совместимость при миграции
const PROP_TG_BOT_TOKEN = 'TG_BOT_TOKEN';
const PROP_TG_ALLOWED_USER_IDS = 'TG_ALLOWED_USER_IDS';
const PROP_DATA_REV = 'DATA_REV';

const ALLOWED_MODES = { camera: true, timer: true, manual: true };

/* ==================== Служебные функции (ручной запуск в редакторе GAS) ==================== */

/**
 * Генерирует 40-символьный API_TOKEN (если ещё не задан) и инициализирует DATA_REV = '1'.
 */
function initApiToken() {
  const props = PropertiesService.getScriptProperties();
  let token = getConfiguredApiToken(props);
  let created = false;

  if (!token) {
    token = generateRandomToken(40);
    props.setProperty(PROP_API_TOKEN, token);
    created = true;
  }

  let rev = props.getProperty(PROP_DATA_REV);
  if (!rev || !Number.isFinite(Number(rev))) {
    props.setProperty(PROP_DATA_REV, '1');
    rev = '1';
  }

  Logger.log(
    created
      ? 'Создан новый API_TOKEN (сохраните его в настройках PWA): ' + token
      : 'API_TOKEN уже настроен (не перезаписан). Для смены запустите rotateApiToken().'
  );
  Logger.log('Текущий DATA_REV: ' + rev);
}

/**
 * Принудительно перегенерирует API_TOKEN для отзыва доступа со старых PWA-устройств.
 */
function rotateApiToken() {
  const props = PropertiesService.getScriptProperties();
  const nextToken = generateRandomToken(40);
  props.setProperty(PROP_API_TOKEN, nextToken);
  if (props.getProperty(PROP_LEGACY_TOKEN)) {
    props.deleteProperty(PROP_LEGACY_TOKEN);
  }
  Logger.log('API_TOKEN обновлён (старые PWA-токены отозваны). Новый токен: ' + nextToken);
}

/**
 * Проверяет настройки Telegram Mini App и API_TOKEN (без вывода секретов в лог).
 */
function checkTelegramConfig() {
  const props = PropertiesService.getScriptProperties();
  const hasBotToken = Boolean((props.getProperty(PROP_TG_BOT_TOKEN) || '').trim());
  const allowedIds = parseAllowedUserIds(props.getProperty(PROP_TG_ALLOWED_USER_IDS) || '');
  const hasApiToken = Boolean(getConfiguredApiToken(props));
  const rev = getDataRev(props);

  Logger.log('TG_BOT_TOKEN configured: ' + hasBotToken);
  Logger.log('TG_ALLOWED_USER_IDS count: ' + allowedIds.length + ' (' + allowedIds.join(', ') + ')');
  Logger.log('API_TOKEN configured: ' + hasApiToken);
  Logger.log('DATA_REV: ' + rev);
}

/* ==================== HTTP-обработчики ==================== */

/**
 * Read-only healthcheck без секретов.
 */
function doGet() {
  return jsonResponse({
    ok: true,
    data: {
      service: 'Workout Cam Tracker API',
      timezone: TIMEZONE,
      note: 'Use POST with Content-Type: text/plain;charset=utf-8 and JSON body { tgInitData|token, action, data }',
    },
    error: null,
  });
}

/**
 * Единая точка входа API: action = "ping" | "getState" | "logSet" | "deleteSet" | "syncBatch".
 * Клиент отправляет POST с Content-Type: text/plain;charset=utf-8 (обход CORS preflight).
 */
function doPost(e) {
  try {
    if (!e || !e.postData || !e.postData.contents) {
      return jsonResponse(errorResult('INVALID_JSON', { message: 'Empty request body' }));
    }

    let payload;
    try {
      payload = JSON.parse(e.postData.contents);
    } catch (parseErr) {
      return jsonResponse(errorResult('INVALID_JSON', { message: 'Malformed JSON body' }));
    }

    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return jsonResponse(errorResult('INVALID_JSON', { message: 'JSON object expected' }));
    }

    const auth = authenticateRequest(payload);
    if (!auth.ok) {
      return jsonResponse(errorResult(auth.error, auth.details));
    }

    const action = String(payload.action || '').trim();
    const data = payload.data && typeof payload.data === 'object' ? payload.data : {};

    if (action === 'ping') {
      return jsonResponse(handlePing(auth));
    }
    if (action === 'getState') {
      return jsonResponse(handleGetState(data));
    }
    if (action === 'logSet') {
      return jsonResponse(handleLogSet(data));
    }
    if (action === 'deleteSet') {
      return jsonResponse(handleDeleteSet(data));
    }
    if (action === 'syncBatch') {
      return jsonResponse(handleSyncBatch(data));
    }

    return jsonResponse(errorResult('UNKNOWN_ACTION', { action: action }));
  } catch (err) {
    if (err && err.code === 'VALIDATION_ERROR') {
      return jsonResponse(errorResult('VALIDATION_ERROR', { message: err.message }));
    }
    return jsonResponse(
      errorResult('INTERNAL_ERROR', {
        message: err && err.message ? err.message : String(err),
      })
    );
  }
}

/* ==================== Авторизация (Dual-Mode: Telegram HMAC / API_TOKEN) ==================== */

function authenticateRequest(payload) {
  const tgInitData = typeof payload.tgInitData === 'string' ? payload.tgInitData.trim() : '';
  if (tgInitData) {
    return validateTelegramInitData(tgInitData);
  }

  const props = PropertiesService.getScriptProperties();
  const expectedToken = getConfiguredApiToken(props);
  if (!expectedToken) {
    return { ok: false, error: 'NOT_CONFIGURED' };
  }

  const providedToken = typeof payload.token === 'string' ? payload.token.trim() : '';
  if (!providedToken || !constantTimeEquals(providedToken, expectedToken)) {
    return { ok: false, error: 'UNAUTHORIZED' };
  }

  return { ok: true, authMode: 'token', userId: null };
}

/**
 * Криптографическая проверка window.Telegram.WebApp.initData (HMAC-SHA256 + auth_date + allowlist).
 */
function validateTelegramInitData(initData) {
  const props = PropertiesService.getScriptProperties();
  const botToken = (props.getProperty(PROP_TG_BOT_TOKEN) || '').trim();
  const allowedUserIds = parseAllowedUserIds(props.getProperty(PROP_TG_ALLOWED_USER_IDS) || '');

  if (!botToken) {
    return { ok: false, error: 'TG_NOT_CONFIGURED' };
  }

  const params = parseQueryString(initData);
  const providedHash = String(params.hash || '').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(providedHash)) {
    return { ok: false, error: 'TG_INVALID_SIGNATURE' };
  }

  // data_check_string: все ключи кроме hash, отсортированные по коду символов
  const keys = Object.keys(params)
    .filter(function (k) {
      return k !== 'hash';
    })
    .sort();

  const dataCheckString = keys
    .map(function (k) {
      return k + '=' + params[k];
    })
    .join('\n');

  const secretKeyBytes = Utilities.computeHmacSha256Signature(
    botToken,
    'WebAppData',
    Utilities.Charset.UTF_8
  );
  const dataBytes = Utilities.newBlob(dataCheckString, 'text/plain', 'UTF-8').getBytes();
  const calcHashBytes = Utilities.computeHmacSha256Signature(dataBytes, secretKeyBytes);
  const calcHash = bytesToHex(calcHashBytes);

  if (!constantTimeEquals(calcHash, providedHash)) {
    return { ok: false, error: 'TG_INVALID_SIGNATURE' };
  }

  // Проверка свежести auth_date (защита от replay-атак)
  const authDate = parseInt(String(params.auth_date || ''), 10);
  const nowSec = Math.floor(Date.now() / 1000);
  if (!Number.isFinite(authDate) || Math.abs(nowSec - authDate) > TG_AUTH_MAX_AGE_SEC) {
    return { ok: false, error: 'TG_AUTH_EXPIRED' };
  }

  // Извлечение пользователя и проверка allowlist
  let userId = '';
  try {
    const userObj = JSON.parse(String(params.user || '{}'));
    if (userObj && userObj.id !== undefined && userObj.id !== null) {
      userId = String(userObj.id).trim();
    }
  } catch (e) {
    return { ok: false, error: 'TG_INVALID_SIGNATURE' };
  }

  if (!userId || allowedUserIds.indexOf(userId) === -1) {
    return {
      ok: false,
      error: 'TG_USER_NOT_ALLOWED',
      details: { userId: userId || null },
    };
  }

  return { ok: true, authMode: 'telegram', userId: userId };
}

/* ==================== Обработчики действий ==================== */

function handlePing(auth) {
  return okResult({
    status: 'ok',
    rev: getDataRev(),
    today: formatMoscowDate(new Date()),
    timezone: TIMEZONE,
    authMode: auth.authMode,
    userId: auth.userId || null,
  });
}

/**
 * Read-only чтение программы тренировок (Plan) и прогресса за текущие сутки по Москве (Log).
 * Выполняется БЕЗ LockService. При совпадении knownRev и knownDate не обращается к листам.
 */
function handleGetState(data) {
  const rev = getDataRev();
  const today = formatMoscowDate(new Date());

  const knownRev =
    data && data.knownRev !== undefined && data.knownRev !== null && data.knownRev !== ''
      ? Number(data.knownRev)
      : null;
  const knownDate = data && data.knownDate ? String(data.knownDate).trim() : '';

  if (Number.isFinite(knownRev) && knownRev === rev && knownDate === today) {
    return okResult({
      unchanged: true,
      rev: rev,
      today: today,
    });
  }

  const ss = SpreadsheetApp.getActiveSpreadsheet();
  const planSheet = getSheetOrThrow(ss, PLAN_SHEET_NAME);
  const logSheet = getSheetOrThrow(ss, LOG_SHEET_NAME);

  const plan = readPlan(planSheet);
  const logData = readTodayLogs(logSheet, today);

  return okResult({
    unchanged: false,
    rev: rev,
    today: today,
    plan: plan,
    todayCounts: logData.counts,
    todayLogs: logData.logs,
  });
}

/**
 * Идемпотентная запись подхода под LockService.tryLock(12000).
 */
function handleLogSet(data) {
  return withWriteLock(function () {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const logSheet = getSheetOrThrow(ss, LOG_SHEET_NAME);
    const ctx = buildLogSheetContext(logSheet);

    const outcome = executeLogSet(ctx, data);
    let rev = getDataRev();
    if (outcome.mutated) {
      SpreadsheetApp.flush();
      rev = bumpRev();
    }

    return okResult({
      duplicate: outcome.duplicate,
      event_id: outcome.event_id,
      timestamp: outcome.timestamp,
      date: outcome.date,
      set_num: outcome.set_num,
      rev: rev,
    });
  });
}

/**
 * Идемпотентное удаление записи по event_id под LockService.tryLock(12000).
 */
function handleDeleteSet(data) {
  return withWriteLock(function () {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const logSheet = getSheetOrThrow(ss, LOG_SHEET_NAME);
    const ctx = buildLogSheetContext(logSheet);

    const outcome = executeDeleteSet(ctx, data);
    let rev = getDataRev();
    if (outcome.mutated) {
      SpreadsheetApp.flush();
      rev = bumpRev();
    }

    return okResult({
      deleted: outcome.deleted,
      event_id: outcome.event_id,
      rev: rev,
    });
  });
}

/**
 * Пакетная синхронизация (до MAX_BATCH_OPS операций) под одним LockService.tryLock(12000)
 * с поэлементной изоляцией ошибок и однократным flush() + bumpRev() в конце.
 */
function handleSyncBatch(data) {
  const ops = data && Array.isArray(data.ops) ? data.ops : null;
  if (!ops) {
    return errorResult('VALIDATION_ERROR', { message: 'data.ops array is required' });
  }
  if (ops.length > MAX_BATCH_OPS) {
    return errorResult('VALIDATION_ERROR', {
      message: 'Too many operations in batch (max ' + MAX_BATCH_OPS + ')',
    });
  }

  return withWriteLock(function () {
    const ss = SpreadsheetApp.getActiveSpreadsheet();
    const logSheet = getSheetOrThrow(ss, LOG_SHEET_NAME);
    const ctx = buildLogSheetContext(logSheet);

    const results = [];
    let anyMutated = false;

    for (let i = 0; i < ops.length; i++) {
      const op = ops[i] || {};
      const opId = String(op.opId || 'op_' + i);
      const opAction = String(op.action || '').trim();
      const opData = op.data && typeof op.data === 'object' ? op.data : {};

      try {
        if (opAction === 'logSet') {
          const outcome = executeLogSet(ctx, opData);
          if (outcome.mutated) anyMutated = true;
          results.push({
            opId: opId,
            ok: true,
            data: {
              duplicate: outcome.duplicate,
              event_id: outcome.event_id,
              timestamp: outcome.timestamp,
              date: outcome.date,
              set_num: outcome.set_num,
            },
            error: null,
          });
        } else if (opAction === 'deleteSet') {
          // Если в этом же батче уже были записи, сбросим буфер перед TextFinder
          if (anyMutated) {
            SpreadsheetApp.flush();
          }
          const outcome = executeDeleteSet(ctx, opData);
          if (outcome.mutated) anyMutated = true;
          results.push({
            opId: opId,
            ok: true,
            data: {
              deleted: outcome.deleted,
              event_id: outcome.event_id,
            },
            error: null,
          });
        } else {
          results.push({
            opId: opId,
            ok: false,
            data: null,
            error: 'UNKNOWN_ACTION',
          });
        }
      } catch (opErr) {
        const errCode = opErr && opErr.code === 'VALIDATION_ERROR' ? 'VALIDATION_ERROR' : 'INTERNAL_ERROR';
        results.push({
          opId: opId,
          ok: false,
          data: null,
          error: errCode,
          details: { message: opErr && opErr.message ? opErr.message : String(opErr) },
        });
      }
    }

    let rev = getDataRev();
    if (anyMutated) {
      SpreadsheetApp.flush();
      rev = bumpRev();
    }

    return okResult({
      results: results,
      rev: rev,
    });
  });
}

/* ==================== Внутренняя логика записи Log ==================== */

function buildLogSheetContext(logSheet) {
  const lastCol = logSheet.getLastColumn();
  if (lastCol <= 0 || logSheet.getLastRow() <= 0) {
    throw new Error('Лист Log не содержит строки заголовков');
  }
  const headerRow = logSheet.getRange(1, 1, 1, lastCol).getValues()[0];
  const headers = buildHeaderMap(headerRow);
  ensureLogHeaders(headers);

  return {
    sheet: logSheet,
    headers: headers,
    colCount: lastCol,
    // Кэш добавленных в рамках одного батча записей (защита до flush)
    batchAddedByEventId: {},
    dateExerciseCountsCache: null,
  };
}

function findRowByEventId(sheet, eventIdColZeroBased, eventId) {
  const lastRow = sheet.getLastRow();
  if (lastRow < 2) return null;
  const searchRange = sheet.getRange(2, eventIdColZeroBased + 1, lastRow - 1, 1);
  const found = searchRange.createTextFinder(eventId).matchEntireCell(true).findNext();
  return found ? found.getRow() : null;
}

function getDateExerciseCountsMap(ctx) {
  if (ctx.dateExerciseCountsCache) {
    return ctx.dateExerciseCountsCache;
  }
  const counts = {};
  const lastRow = ctx.sheet.getLastRow();
  if (lastRow >= 2) {
    const dateRange = ctx.sheet.getRange(2, ctx.headers.date + 1, lastRow - 1, 1);
    const dateValues = dateRange.getValues();
    const dateDisplays = dateRange.getDisplayValues();
    const exDisplays = ctx.sheet.getRange(2, ctx.headers.exercise + 1, lastRow - 1, 1).getDisplayValues();

    for (let i = 0; i < dateValues.length; i++) {
      const rowDate = normalizeDateCell(dateValues[i][0], dateDisplays[i][0]);
      const rowEx = String(exDisplays[i][0] || '').trim();
      if (!rowDate || !rowEx) continue;
      const key = rowDate + '||' + rowEx;
      counts[key] = (counts[key] || 0) + 1;
    }
  }
  ctx.dateExerciseCountsCache = counts;
  return counts;
}

function executeLogSet(ctx, data) {
  const eventId = String(data.event_id || '').trim();
  const day = String(data.day || '').trim();
  const exercise = String(data.exercise || '').trim();
  const mode = String(data.mode || '').trim();
  const note = String(data.note == null ? '' : data.note).trim();
  const value = Number(data.value);

  if (!eventId) {
    throw createValidationError('event_id is required');
  }
  if (!day || !exercise) {
    throw createValidationError('day and exercise are required');
  }
  if (!Number.isFinite(value) || value <= 0) {
    throw createValidationError('value must be a positive number');
  }
  if (!ALLOWED_MODES[mode]) {
    throw createValidationError('invalid mode: ' + mode);
  }

  // 1. Проверка идемпотентности по event_id (внутри текущего батча + через TextFinder)
  if (ctx.batchAddedByEventId[eventId]) {
    const prev = ctx.batchAddedByEventId[eventId];
    return {
      mutated: false,
      duplicate: true,
      event_id: eventId,
      timestamp: prev.timestamp,
      date: prev.date,
      set_num: prev.set_num,
    };
  }

  const existingRowNum = findRowByEventId(ctx.sheet, ctx.headers.event_id, eventId);
  if (existingRowNum !== null) {
    const rowRange = ctx.sheet.getRange(existingRowNum, 1, 1, ctx.colCount);
    const rowValues = rowRange.getValues()[0];
    const rowDisplays = rowRange.getDisplayValues()[0];
    const existingTs = normalizeTimestampCell(
      rowValues[ctx.headers.timestamp],
      rowDisplays[ctx.headers.timestamp]
    );
    const existingDate =
      normalizeDateCell(rowValues[ctx.headers.date], rowDisplays[ctx.headers.date]) ||
      existingTs.slice(0, 10);
    const existingSetNum = Number(rowValues[ctx.headers.set_num]) || 1;

    return {
      mutated: false,
      duplicate: true,
      event_id: eventId,
      timestamp: existingTs,
      date: existingDate,
      set_num: existingSetNum,
    };
  }

  // 2. Определение timestamp и date (с сохранением client_timestamp из офлайн-очереди)
  const timestamp = resolveTimestamp(data.client_timestamp);
  const date = timestamp.slice(0, 10);

  // 3. Вычисление set_num для упражнения за дату date
  const countsMap = getDateExerciseCountsMap(ctx);
  const countKey = date + '||' + exercise;
  const setNum = (countsMap[countKey] || 0) + 1;
  countsMap[countKey] = setNum;

  // 4. Формирование строки строго по фактическому порядку колонок листа Log
  const newRow = new Array(ctx.colCount).fill('');
  newRow[ctx.headers.timestamp] = timestamp;
  newRow[ctx.headers.date] = date;
  newRow[ctx.headers.day] = day;
  newRow[ctx.headers.exercise] = exercise;
  newRow[ctx.headers.set_num] = setNum;
  newRow[ctx.headers.value] = value;
  newRow[ctx.headers.mode] = mode;
  newRow[ctx.headers.note] = note;
  newRow[ctx.headers.event_id] = eventId;

  const targetRowIndex = ctx.sheet.getLastRow() + 1;
  const targetRange = ctx.sheet.getRange(targetRowIndex, 1, 1, ctx.colCount);

  // Принудительный текстовый формат '@' до setValues(), чтобы Sheets не переконвертировал даты
  const formats = new Array(ctx.colCount).fill('@');
  formats[ctx.headers.set_num] = '0';
  formats[ctx.headers.value] = '0';
  targetRange.setNumberFormats([formats]);
  targetRange.setValues([newRow]);

  const saved = {
    mutated: true,
    duplicate: false,
    event_id: eventId,
    timestamp: timestamp,
    date: date,
    set_num: setNum,
  };
  ctx.batchAddedByEventId[eventId] = saved;
  return saved;
}

function executeDeleteSet(ctx, data) {
  const eventId = String(data.event_id || '').trim();
  if (!eventId) {
    throw createValidationError('event_id is required');
  }

  const foundRowNum = findRowByEventId(ctx.sheet, ctx.headers.event_id, eventId);
  if (foundRowNum === null) {
    return { mutated: false, deleted: false, event_id: eventId };
  }

  ctx.sheet.deleteRow(foundRowNum);
  delete ctx.batchAddedByEventId[eventId];
  ctx.dateExerciseCountsCache = null;

  return { mutated: true, deleted: true, event_id: eventId };
}

/* ==================== Чтение листов (гибридное getValues + getDisplayValues) ==================== */

function readPlan(sheet) {
  const range = sheet.getDataRange();
  const values = range.getValues();
  if (values.length <= 1) return [];
  const displays = range.getDisplayValues();

  const h = buildHeaderMap(values[0]);
  const plan = [];

  for (let i = 1; i < values.length; i++) {
    const row = values[i];
    const disp = displays[i];
    const day = getDisplayString(disp, h.day);
    const exercise = getDisplayString(disp, h.exercise);
    if (!day || !exercise) continue;

    const defaultModeRaw = getDisplayString(disp, h.default_mode) || 'manual';
    const defaultMode = ALLOWED_MODES[defaultModeRaw] ? defaultModeRaw : 'manual';
    const detector = getDisplayString(disp, h.detector) || 'none';
    const targetSets = parsePositiveInt(row[h.target_sets], 1);

    plan.push({
      day: day,
      group: getDisplayString(disp, h.group),
      circuit: getDisplayString(disp, h.circuit),
      exercise: exercise,
      default_mode: defaultMode,
      detector: detector,
      target_sets: targetSets,
      target_reps: getDisplayString(disp, h.target_reps),
      notes: getDisplayString(disp, h.notes),
      low_angle: parseOptionalNumber(h.low_angle !== undefined ? row[h.low_angle] : null),
      high_angle: parseOptionalNumber(h.high_angle !== undefined ? row[h.high_angle] : null),
      rest_sec: parseOptionalPositiveInt(h.rest_sec !== undefined ? row[h.rest_sec] : null),
    });
  }

  return plan;
}

function readTodayLogs(sheet, today) {
  const range = sheet.getDataRange();
  const values = range.getValues();
  const counts = {};
  const logs = [];
  if (values.length <= 1) {
    return { counts: counts, logs: logs };
  }
  const displays = range.getDisplayValues();
  const h = buildHeaderMap(values[0]);

  for (let i = 1; i < values.length; i++) {
    const row = values[i];
    const disp = displays[i];
    const rowDate = normalizeDateCell(
      h.date !== undefined ? row[h.date] : '',
      h.date !== undefined ? disp[h.date] : ''
    );
    if (rowDate !== today) continue;

    const exercise = getDisplayString(disp, h.exercise);
    if (!exercise) continue;

    counts[exercise] = (counts[exercise] || 0) + 1;

    logs.push({
      timestamp: normalizeTimestampCell(
        h.timestamp !== undefined ? row[h.timestamp] : '',
        h.timestamp !== undefined ? disp[h.timestamp] : ''
      ),
      date: rowDate,
      day: getDisplayString(disp, h.day),
      exercise: exercise,
      set_num: Number(h.set_num !== undefined ? row[h.set_num] : 0) || counts[exercise],
      value: Number(h.value !== undefined ? row[h.value] : 0) || 0,
      mode: getDisplayString(disp, h.mode) || 'manual',
      note: getDisplayString(disp, h.note),
      event_id: getDisplayString(disp, h.event_id),
    });
  }

  // Обратный хронологический порядок (свежие сверху)
  logs.reverse();

  return { counts: counts, logs: logs };
}

/* ==================== Утилиты блокировок, ревизий и криптографии ==================== */

function withWriteLock(fn) {
  const lock = LockService.getScriptLock();
  if (!lock.tryLock(LOCK_TIMEOUT_MS)) {
    return errorResult('SERVER_BUSY');
  }
  try {
    return fn();
  } finally {
    lock.releaseLock();
  }
}

function getDataRev(propsArg) {
  const props = propsArg || PropertiesService.getScriptProperties();
  const raw = props.getProperty(PROP_DATA_REV);
  const parsed = parseInt(String(raw || ''), 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : 1;
}

function bumpRev() {
  const props = PropertiesService.getScriptProperties();
  const next = getDataRev(props) + 1;
  props.setProperty(PROP_DATA_REV, String(next));
  return next;
}

function getConfiguredApiToken(propsArg) {
  const props = propsArg || PropertiesService.getScriptProperties();
  const primary = (props.getProperty(PROP_API_TOKEN) || '').trim();
  if (primary) return primary;
  const legacy = (props.getProperty(PROP_LEGACY_TOKEN) || '').trim();
  return legacy || '';
}

function parseAllowedUserIds(raw) {
  return String(raw || '')
    .split(/[\s,;]+/)
    .map(function (s) {
      return s.trim();
    })
    .filter(function (s) {
      return Boolean(s);
    });
}

function generateRandomToken(length) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789';
  let out = '';
  while (out.length < length) {
    const seed = Utilities.getUuid() + ':' + Date.now() + ':' + Math.random();
    const digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, seed);
    for (let i = 0; i < digest.length && out.length < length; i++) {
      const unsigned = digest[i] < 0 ? digest[i] + 256 : digest[i];
      out += chars.charAt(unsigned % chars.length);
    }
  }
  return out;
}

function parseQueryString(qs) {
  const result = {};
  if (!qs) return result;
  const parts = String(qs).split('&');
  for (let i = 0; i < parts.length; i++) {
    const part = parts[i];
    if (!part) continue;
    const eqIdx = part.indexOf('=');
    const rawKey = eqIdx === -1 ? part : part.slice(0, eqIdx);
    const rawVal = eqIdx === -1 ? '' : part.slice(eqIdx + 1);
    const key = decodeFormComponent(rawKey);
    const val = decodeFormComponent(rawVal);
    if (key) result[key] = val;
  }
  return result;
}

function decodeFormComponent(str) {
  try {
    return decodeURIComponent(String(str).replace(/\+/g, ' '));
  } catch (e) {
    return String(str);
  }
}

function bytesToHex(bytes) {
  let hex = '';
  for (let i = 0; i < bytes.length; i++) {
    const b = bytes[i] < 0 ? bytes[i] + 256 : bytes[i];
    hex += (b < 16 ? '0' : '') + b.toString(16);
  }
  return hex;
}

function constantTimeEquals(a, b) {
  const sa = String(a || '');
  const sb = String(b || '');
  if (sa.length !== sb.length) return false;
  let diff = 0;
  for (let i = 0; i < sa.length; i++) {
    diff |= sa.charCodeAt(i) ^ sb.charCodeAt(i);
  }
  return diff === 0;
}

/* ==================== Утилиты таблиц и дат ==================== */

function createValidationError(message) {
  const err = new Error(message);
  err.code = 'VALIDATION_ERROR';
  return err;
}

function getSheetOrThrow(ss, name) {
  const sheet = ss.getSheetByName(name);
  if (!sheet) {
    throw new Error('Sheet not found: ' + name);
  }
  return sheet;
}

function buildHeaderMap(headerRow) {
  const map = {};
  for (let i = 0; i < headerRow.length; i++) {
    const key = String(headerRow[i] || '').trim().toLowerCase();
    if (key) map[key] = i;
  }
  return map;
}

function ensureLogHeaders(headers) {
  const required = ['timestamp', 'date', 'day', 'exercise', 'set_num', 'value', 'mode', 'note', 'event_id'];
  const missing = required.filter(function (col) {
    return headers[col] === undefined;
  });
  if (missing.length) {
    throw new Error('Missing required Log columns: ' + missing.join(', '));
  }
}

function getDisplayString(displayRow, colIndex) {
  if (colIndex === undefined || colIndex < 0 || colIndex >= displayRow.length) return '';
  return String(displayRow[colIndex] == null ? '' : displayRow[colIndex]).trim();
}

function parsePositiveInt(val, fallback) {
  const n = parseInt(String(val == null ? '' : val).trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}

function parseOptionalPositiveInt(val) {
  if (val === null || val === undefined || String(val).trim() === '') return null;
  const n = parseInt(String(val).trim(), 10);
  return Number.isFinite(n) && n > 0 ? n : null;
}

function parseOptionalNumber(val) {
  if (val === null || val === undefined || String(val).trim() === '') return null;
  const normalized = String(val).trim().replace(',', '.');
  const n = Number(normalized);
  return Number.isFinite(n) ? n : null;
}

function formatMoscowDate(dateObj) {
  return Utilities.formatDate(dateObj, TIMEZONE, 'yyyy-MM-dd');
}

function formatMoscowTimestamp(dateObj) {
  return Utilities.formatDate(dateObj, TIMEZONE, 'yyyy-MM-dd HH:mm:ss');
}

function resolveTimestamp(clientTimestamp) {
  const raw = String(clientTimestamp || '').trim();
  const match = raw.match(/^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/);
  if (match) {
    const month = Number(match[2]);
    const day = Number(match[3]);
    const hour = Number(match[4]);
    const min = Number(match[5]);
    const sec = Number(match[6]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31 && hour <= 23 && min <= 59 && sec <= 59) {
      return raw;
    }
  }
  return formatMoscowTimestamp(new Date());
}

function normalizeDateCell(rawVal, displayVal) {
  if (Object.prototype.toString.call(rawVal) === '[object Date]' && !isNaN(rawVal.getTime())) {
    return formatMoscowDate(rawVal);
  }
  const s = String(displayVal != null && displayVal !== '' ? displayVal : rawVal || '').trim();
  if (!s) return '';

  const isoMatch = s.match(/^(\d{4}-\d{2}-\d{2})/);
  if (isoMatch) return isoMatch[1];

  const ruMatch = s.match(/^(\d{2})\.(\d{2})\.(\d{4})/);
  if (ruMatch) return ruMatch[3] + '-' + ruMatch[2] + '-' + ruMatch[1];

  return s;
}

function normalizeTimestampCell(rawVal, displayVal) {
  if (Object.prototype.toString.call(rawVal) === '[object Date]' && !isNaN(rawVal.getTime())) {
    return formatMoscowTimestamp(rawVal);
  }
  return String(displayVal != null && displayVal !== '' ? displayVal : rawVal || '').trim();
}

function okResult(data) {
  return {
    ok: true,
    data: data,
    error: null,
  };
}

function errorResult(code, details) {
  const res = {
    ok: false,
    data: null,
    error: code,
  };
  if (details !== undefined && details !== null) {
    res.details = details;
  }
  return res;
}

function jsonResponse(obj) {
  return ContentService.createTextOutput(JSON.stringify(obj)).setMimeType(
    ContentService.MimeType.JSON
  );
}
