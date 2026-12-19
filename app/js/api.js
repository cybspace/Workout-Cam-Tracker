/**
 * Чистый HTTP-клиент для Google Apps Script Web App API (без localStorage и DOM).
 *
 * Контракт:
 * - POST, Content-Type: text/plain;charset=utf-8, redirect: 'follow'
 * - Тело: { tgInitData | token, action, data }
 * - Ответ: { ok: true, data, error: null } | { ok: false, data: null, error, details? }
 */

export const DEFAULT_TIMEOUT_MS = 20000;

export const RETRYABLE_ERROR_CODES = new Set([
  'NETWORK_ERROR',
  'TIMEOUT',
  'HTTP_5XX',
  'SERVER_BUSY',
]);

export const AUTH_ERROR_CODES = new Set([
  'UNAUTHORIZED',
  'TG_AUTH_EXPIRED',
  'TG_INVALID_SIGNATURE',
  'TG_NOT_CONFIGURED',
  'TG_USER_NOT_ALLOWED',
  'HTML_RESPONSE',
  'NOT_CONFIGURED',
]);

export function formatApiErrorMessage(code, details = null) {
  switch (code) {
    case 'NETWORK_ERROR':
      return 'Нет соединения с сервером';
    case 'TIMEOUT':
      return 'Превышено время ожидания ответа сервера';
    case 'HTTP_5XX':
      return 'Временная ошибка сервера Google (5xx)';
    case 'HTTP_4XX':
      return 'Ошибка HTTP-запроса (4xx)';
    case 'SERVER_BUSY':
      return 'Сервер занят параллельной записью, повтор позже';
    case 'HTML_RESPONSE':
      return 'Сервер вернул HTML вместо JSON (проверьте права Web App: Anyone)';
    case 'BAD_JSON':
      return 'Сервер вернул некорректный JSON';
    case 'NOT_CONFIGURED':
      return 'На сервере не настроен API_TOKEN (запустите initApiToken() в Apps Script)';
    case 'UNAUTHORIZED':
      return 'Неверный API Token — проверьте настройки подключения';
    case 'TG_NOT_CONFIGURED':
      return 'В Apps Script не задан TG_BOT_TOKEN для Telegram Mini App';
    case 'TG_INVALID_SIGNATURE':
      return 'Ошибка подписи Telegram — перезапустите Mini App';
    case 'TG_AUTH_EXPIRED':
      return 'Сессия Telegram устарела (24ч) — закройте и откройте Mini App заново';
    case 'TG_USER_NOT_ALLOWED': {
      const uid = details?.userId;
      return uid
        ? `Доступ запрещён для Telegram ID ${uid}. Добавьте его в TG_ALLOWED_USER_IDS`
        : 'Ваш Telegram ID не добавлен в TG_ALLOWED_USER_IDS';
    }
    case 'VALIDATION_ERROR':
      return details?.message
        ? `Некорректные данные: ${details.message}`
        : 'Сервер отклонил некорректные данные';
    case 'INVALID_JSON':
      return 'Некорректный формат запроса';
    case 'UNKNOWN_ACTION':
      return 'Неизвестное действие API (обновите деплой Code.gs)';
    case 'INTERNAL_ERROR':
      return details?.message ? `Ошибка Apps Script: ${details.message}` : 'Внутренняя ошибка Apps Script';
    default:
      return details?.message || code || 'Неизвестная ошибка API';
  }
}

export class ApiError extends Error {
  constructor(message, code, { retryable = false, isAuthError = false, details = null, status = null } = {}) {
    super(message);
    this.name = 'ApiError';
    this.code = code;
    this.retryable = Boolean(retryable);
    this.isAuthError = Boolean(isAuthError);
    this.details = details;
    this.status = status;
  }
}

export function isRetryableCode(code) {
  return RETRYABLE_ERROR_CODES.has(code);
}

export function isAuthErrorCode(code) {
  return AUTH_ERROR_CODES.has(code);
}

/**
 * Базовый вызов GAS Web App.
 */
export async function callApi({
  url,
  token = '',
  tgInitData = '',
  action,
  data = {},
  timeoutMs = DEFAULT_TIMEOUT_MS,
}) {
  const cleanUrl = String(url || '').trim();
  const cleanTg = String(tgInitData || '').trim();
  const cleanToken = String(token || '').trim();

  if (!cleanUrl || (!cleanTg && !cleanToken)) {
    throw new ApiError(
      'Не настроено подключение к Google Apps Script',
      'NOT_CONFIGURED',
      { retryable: false, isAuthError: true }
    );
  }

  const bodyObj = cleanTg
    ? { tgInitData: cleanTg, action, data }
    : { token: cleanToken, action, data };

  const controller = new AbortController();
  const timerId = setTimeout(() => controller.abort(), timeoutMs);

  let response;
  try {
    response = await fetch(cleanUrl, {
      method: 'POST',
      redirect: 'follow',
      headers: {
        'Content-Type': 'text/plain;charset=utf-8',
      },
      body: JSON.stringify(bodyObj),
      signal: controller.signal,
    });
  } catch (err) {
    clearTimeout(timerId);
    if (err?.name === 'AbortError') {
      throw new ApiError(formatApiErrorMessage('TIMEOUT'), 'TIMEOUT', {
        retryable: true,
        isAuthError: false,
      });
    }
    throw new ApiError(formatApiErrorMessage('NETWORK_ERROR'), 'NETWORK_ERROR', {
      retryable: true,
      isAuthError: false,
    });
  }

  let rawText = '';
  try {
    // 1. Проверка HTTP статуса
    if (!response.ok) {
      const code = response.status >= 500 ? 'HTTP_5XX' : 'HTTP_4XX';
      throw new ApiError(
        `${formatApiErrorMessage(code)} (HTTP ${response.status})`,
        code,
        {
          retryable: response.status >= 500,
          isAuthError: false,
          status: response.status,
        }
      );
    }

    // 2. Чтение текста и защита от HTML-ответа (неверные права деплоя Anyone)
    rawText = await response.text();
  } catch (err) {
    if (err instanceof ApiError) throw err;
    if (err?.name === 'AbortError') {
      throw new ApiError(formatApiErrorMessage('TIMEOUT'), 'TIMEOUT', { retryable: true });
    }
    throw new ApiError(formatApiErrorMessage('NETWORK_ERROR'), 'NETWORK_ERROR', { retryable: true });
  } finally {
    clearTimeout(timerId);
  }

  const trimmed = rawText.trim();
  if (!trimmed || trimmed.startsWith('<')) {
    throw new ApiError(formatApiErrorMessage('HTML_RESPONSE'), 'HTML_RESPONSE', {
      retryable: false,
      isAuthError: true,
    });
  }

  // 3. Парсинг JSON
  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new ApiError(formatApiErrorMessage('BAD_JSON'), 'BAD_JSON', {
      retryable: false,
      isAuthError: false,
    });
  }

  // 4. Проверка контракта { ok, data, error, details }
  if (!parsed || typeof parsed !== 'object') {
    throw new ApiError(formatApiErrorMessage('BAD_JSON'), 'BAD_JSON', {
      retryable: false,
      isAuthError: false,
    });
  }

  if (parsed.ok !== true) {
    const code = String(parsed.error || 'INTERNAL_ERROR');
    const details = parsed.details || null;
    throw new ApiError(formatApiErrorMessage(code, details), code, {
      retryable: isRetryableCode(code),
      isAuthError: isAuthErrorCode(code),
      details,
    });
  }

  return parsed.data;
}

export function apiPing(auth, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return callApi({ ...auth, action: 'ping', data: {}, timeoutMs });
}

export function apiGetState(auth, { knownRev = null, knownDate = '' } = {}, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return callApi({
    ...auth,
    action: 'getState',
    data: { knownRev, knownDate },
    timeoutMs,
  });
}

export function apiLogSet(auth, setData, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return callApi({ ...auth, action: 'logSet', data: setData, timeoutMs });
}

export function apiDeleteSet(auth, eventId, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return callApi({ ...auth, action: 'deleteSet', data: { event_id: eventId }, timeoutMs });
}

export function apiSyncBatch(auth, ops, timeoutMs = DEFAULT_TIMEOUT_MS) {
  return callApi({ ...auth, action: 'syncBatch', data: { ops }, timeoutMs });
}
