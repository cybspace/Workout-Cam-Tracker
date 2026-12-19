/**
 * Централизованный Store (pub/sub): состояние, кэш, DATA_REV (knownRev),
 * офлайн-очередь с syncBatch и защитой от poison pill, фоновый синк (online / visibilitychange).
 */

import {
  ApiError,
  apiDeleteSet,
  apiGetState,
  apiLogSet,
  apiSyncBatch,
  formatApiErrorMessage,
  isAuthErrorCode,
  isRetryableCode,
} from './api.js';
import {
  STORAGE_KEYS,
  importConnectionFromLocation,
  loadSettings,
  normalizeSettings,
  pickCloudSettings,
  pickDefaultDay,
  saveSettings,
} from './config.js';
import { telegram } from './telegram.js';
import {
  formatMoscowDate,
  formatMoscowTimestamp,
  generateEventId,
  loadJsonStorage,
  saveJsonStorage,
} from './utils.js';

const MAX_BATCH_OPS = 15;
const VISIBILITY_DEBOUNCE_MS = 10000;

class AppStore {
  constructor() {
    this._listeners = new Set();
    this._flushing = false;
    this._refreshSeq = 0;
    this._lastVisibilitySyncMs = 0;
    this._lifecycleAttached = false;

    this.state = {
      settings: loadSettings(),
      today: formatMoscowDate(),
      rev: null,
      plan: [],
      serverCounts: {},
      serverLogs: [],
      syncedAt: null,
      activeDay: loadJsonStorage(STORAGE_KEYS.activeDay, ''),
      selectedVariants: loadJsonStorage(STORAGE_KEYS.selectedVariants, {}),
      queue: this._loadAndMigrateQueue(),
      failedOps: this._loadFailedOps(),
      syncing: false,
      refreshing: false,
      statusKind: 'idle', // 'idle' | 'ok' | 'offline' | 'auth_error' | 'error'
      statusMessage: 'Инициализация…',
      lastError: null,
    };
  }

  /* ==================== Pub / Sub ==================== */

  subscribe(listener) {
    this._listeners.add(listener);
    return () => this._listeners.delete(listener);
  }

  emit() {
    for (const fn of this._listeners) {
      try {
        fn(this.state);
      } catch (err) {
        console.error('[Store] listener error:', err);
      }
    }
  }

  getState() {
    return this.state;
  }

  getSettings() {
    return this.state.settings;
  }

  /* ==================== Авторизация и настройки ==================== */

  isConfigured() {
    const { apiUrl, token } = this.state.settings;
    if (!apiUrl || !apiUrl.trim()) return false;
    return telegram.hasAuth() || Boolean(token && token.trim());
  }

  getAuthPayload() {
    const { apiUrl, token } = this.state.settings;
    return {
      url: apiUrl,
      tgInitData: telegram.hasAuth() ? telegram.getInitData() : '',
      token: telegram.hasAuth() ? '' : token,
    };
  }

  applyLocationConnection() {
    const res = importConnectionFromLocation(this.state.settings);
    if (res.updated) {
      this.state.settings = res.settings;
      this.emit();
    }
    return res;
  }

  updateSettings(partial, { syncCloud = true } = {}) {
    const next = normalizeSettings({ ...this.state.settings, ...partial });
    this.state.settings = next;
    saveSettings(next);
    if (syncCloud) {
      telegram.saveCloudSettings(pickCloudSettings(next));
    }
    this.emit();
    return next;
  }

  async mergeCloudPrefs() {
    const cloud = await telegram.loadCloudSettings();
    if (!cloud) {
      // Первичная запись локальных несекретных UI-настроек в CloudStorage
      await telegram.saveCloudSettings(pickCloudSettings(this.state.settings));
      return false;
    }
    const next = normalizeSettings({
      ...this.state.settings,
      ...pickCloudSettings(cloud),
    });
    this.state.settings = next;
    saveSettings(next);
    this.emit();
    return true;
  }

  setActiveDay(day) {
    this.state.activeDay = day;
    saveJsonStorage(STORAGE_KEYS.activeDay, day);
    this.emit();
  }

  setSelectedVariant(cardKey, exerciseName) {
    this.state.selectedVariants = {
      ...this.state.selectedVariants,
      [cardKey]: exerciseName,
    };
    saveJsonStorage(STORAGE_KEYS.selectedVariants, this.state.selectedVariants);
    this.emit();
  }

  /* ==================== Кэш и эффективное состояние дня ==================== */

  hydrateFromCache() {
    const cached = loadJsonStorage(STORAGE_KEYS.cachedState, null);
    if (!cached || typeof cached !== 'object') return false;

    const today = formatMoscowDate();
    this.state.plan = Array.isArray(cached.plan) ? cached.plan : [];
    this.state.today = cached.today || today;
    this.state.rev = Number.isFinite(Number(cached.rev)) ? Number(cached.rev) : null;
    this.state.syncedAt = cached.syncedAt || null;

    if (cached.today === today) {
      this.state.serverCounts = cached.todayCounts || {};
      this.state.serverLogs = Array.isArray(cached.todayLogs) ? cached.todayLogs : [];
    } else {
      this.state.serverCounts = {};
      this.state.serverLogs = [];
    }

    this._ensureValidActiveDay();
    this.state.statusKind = 'idle';
    this.state.statusMessage = `Кэш от ${this.state.today} — проверка обновлений…`;
    this.emit();
    return true;
  }

  _persistCache() {
    saveJsonStorage(STORAGE_KEYS.cachedState, {
      today: this.state.today,
      rev: this.state.rev,
      plan: this.state.plan,
      todayCounts: this.state.serverCounts,
      todayLogs: this.state.serverLogs,
      syncedAt: this.state.syncedAt,
    });
  }

  _ensureValidActiveDay() {
    const days = [];
    for (const item of this.state.plan) {
      if (!days.includes(item.day)) days.push(item.day);
    }
    if (days.length && !days.includes(this.state.activeDay)) {
      this.state.activeDay = pickDefaultDay(days, this.state.activeDay);
      saveJsonStorage(STORAGE_KEYS.activeDay, this.state.activeDay);
    }
  }

  /**
   * Возвращает актуальные на сегодня счётчики и список подходов
   * с наложением оптимистичных операций из офлайн-очереди (logSet и deleteSet).
   */
  getEffectiveTodayData() {
    const today = formatMoscowDate();
    const isSameDay = this.state.today === today;

    const pendingDeletes = new Set();
    for (const op of this.state.queue) {
      if (op.action === 'deleteSet' && op.data?.event_id) {
        pendingDeletes.add(op.data.event_id);
      }
    }

    const logs = [];
    const counts = {};
    const existingIds = new Set();

    if (isSameDay) {
      for (const entry of this.state.serverLogs) {
        if (entry.event_id && pendingDeletes.has(entry.event_id)) continue;
        logs.push(entry);
        if (entry.event_id) existingIds.add(entry.event_id);
        counts[entry.exercise] = (counts[entry.exercise] || 0) + 1;
      }
    }

    const queuedToday = [];
    for (const op of this.state.queue) {
      if (op.action !== 'logSet' || !op.data) continue;
      const item = op.data;
      if (item.event_id && pendingDeletes.has(item.event_id)) continue;
      const itemDate = item.date || String(item.client_timestamp || '').slice(0, 10);
      if (itemDate !== today) continue;
      if (item.event_id && existingIds.has(item.event_id)) continue;

      counts[item.exercise] = (counts[item.exercise] || 0) + 1;
      queuedToday.push({
        ...item,
        timestamp: item.client_timestamp,
        set_num: counts[item.exercise],
        queued: true,
      });
    }

    const mergedLogs = [...queuedToday.reverse(), ...logs];
    mergedLogs.sort((a, b) => String(b.timestamp || '').localeCompare(String(a.timestamp || '')));

    return {
      today,
      counts,
      logs: mergedLogs,
      queueSize: this.state.queue.length,
      failedCount: this.state.failedOps.length,
    };
  }

  /* ==================== Загрузка с сервера (knownRev) ==================== */

  async refresh({ force = false } = {}) {
    if (!this.isConfigured()) {
      this.state.statusKind = 'offline';
      this.state.statusMessage = telegram.hasAuth()
        ? 'Укажите Web App URL в настройках (⚙)'
        : 'Требуется настройка подключения (⚙)';
      this.emit();
      return { ok: false, reason: 'NOT_CONFIGURED' };
    }

    const seq = ++this._refreshSeq;
    const todayNow = formatMoscowDate();
    const knownRev = force || this.state.today !== todayNow ? null : this.state.rev;
    const knownDate = force ? '' : this.state.today;

    this.state.refreshing = true;
    this.state.statusKind = 'idle';
    this.state.statusMessage = 'Обновление данных…';
    this.emit();

    try {
      const data = await apiGetState(this.getAuthPayload(), { knownRev, knownDate });
      // Защита от гонок: игнорируем устаревший ответ
      if (seq !== this._refreshSeq) {
        return { ok: true, stale: true };
      }

      const nowTs = formatMoscowTimestamp();
      if (data.unchanged === true) {
        this.state.rev = Number.isFinite(Number(data.rev)) ? Number(data.rev) : this.state.rev;
        this.state.today = data.today || this.state.today;
        this.state.syncedAt = nowTs;
        this._persistCache();
      } else {
        this.state.rev = Number.isFinite(Number(data.rev)) ? Number(data.rev) : this.state.rev;
        this.state.today = data.today || todayNow;
        this.state.plan = Array.isArray(data.plan) ? data.plan : [];
        this.state.serverCounts = data.todayCounts || {};
        this.state.serverLogs = Array.isArray(data.todayLogs) ? data.todayLogs : [];
        this.state.syncedAt = nowTs;
        this._ensureValidActiveDay();
        this._persistCache();
      }

      this.state.lastError = null;
      this.state.statusKind = 'ok';
      this.state.statusMessage = `Синхронизировано (${this.state.today})`;
      return { ok: true, unchanged: Boolean(data.unchanged) };
    } catch (err) {
      if (seq !== this._refreshSeq) {
        return { ok: false, stale: true };
      }
      this._applyErrorStatus(err);
      return { ok: false, error: err };
    } finally {
      if (seq === this._refreshSeq) {
        this.state.refreshing = false;
        this.emit();
      }
    }
  }

  /* ==================== Оптимистичная запись / удаление + Очередь ==================== */

  async logSet({ day, exercise, value, mode, note }) {
    const now = new Date();
    const eventId = generateEventId();
    const event = {
      event_id: eventId,
      client_timestamp: formatMoscowTimestamp(now),
      date: formatMoscowDate(now),
      day,
      exercise,
      value: Number(value),
      mode,
      note: String(note || '').trim(),
    };

    const op = {
      opId: eventId,
      action: 'logSet',
      data: event,
      createdAt: now.toISOString(),
    };

    // Optimistic UI: сразу добавляем в очередь и оповещаем UI
    this.state.queue = [...this.state.queue, op];
    this._saveQueue();
    this.emit();

    if (!this.isConfigured()) {
      return { queued: true, authError: false, item: { ...event, timestamp: event.client_timestamp, queued: true } };
    }

    const flushRes = await this.flushQueue();

    // Если конкретно эта операция попала в failedOps (ошибка валидации) — удалим её из failedOps и пробросим ошибку в форму
    const rejectedIdx = this.state.failedOps.findIndex((f) => f.opId === eventId);
    if (rejectedIdx !== -1) {
      const [rejected] = this.state.failedOps.splice(rejectedIdx, 1);
      this._saveFailedOps();
      this.emit();
      throw new ApiError(rejected.message, rejected.error, { retryable: false });
    }

    const stillQueued = this.state.queue.some((q) => q.opId === eventId);
    if (stillQueued) {
      return {
        queued: true,
        authError: Boolean(flushRes.authError),
        error: flushRes.error?.message || 'Нет соединения',
        item: { ...event, timestamp: event.client_timestamp, queued: true },
      };
    }

    const savedEntry = this.state.serverLogs.find((item) => item.event_id === eventId);
    return {
      queued: false,
      authError: false,
      item: savedEntry || { ...event, timestamp: event.client_timestamp, set_num: 1 },
    };
  }

  async deleteSet(eventId) {
    if (!eventId) {
      throw new Error('У этой записи отсутствует event_id');
    }

    // Если запись ещё не ушла на сервер (лежит в очереди как logSet) — просто удаляем локально
    const queuedIdx = this.state.queue.findIndex(
      (op) => op.action === 'logSet' && op.data?.event_id === eventId
    );
    if (queuedIdx !== -1) {
      this.state.queue = this.state.queue.filter((_, idx) => idx !== queuedIdx);
      this._saveQueue();
      this.emit();
      return { deleted: true, localOnly: true, queued: false };
    }

    // Оптимистично ставим deleteSet в очередь и сразу отправляем
    const opId = generateEventId();
    const op = {
      opId,
      action: 'deleteSet',
      data: { event_id: eventId },
      createdAt: new Date().toISOString(),
    };
    this.state.queue = [...this.state.queue, op];
    this._saveQueue();
    this.emit();

    if (!this.isConfigured()) {
      return { deleted: true, localOnly: false, queued: true };
    }

    const flushRes = await this.flushQueue();
    const stillQueued = this.state.queue.some((q) => q.opId === opId);
    if (stillQueued) {
      return { deleted: false, localOnly: false, queued: true, error: flushRes.error?.message };
    }

    return { deleted: true, localOnly: false, queued: false };
  }

  /**
   * Выгрузка офлайн-очереди с клиентским мьютексом, syncBatch (пачками до 15)
   * и изоляцией битых операций (poison pill -> failedOps).
   */
  async flushQueue() {
    if (this._flushing) {
      return { skipped: true, sent: 0, remaining: this.state.queue.length, failed: 0 };
    }
    if (!this.state.queue.length) {
      return { skipped: false, sent: 0, remaining: 0, failed: 0 };
    }
    if (!this.isConfigured()) {
      return { skipped: true, sent: 0, remaining: this.state.queue.length, failed: 0 };
    }

    this._flushing = true;
    this.state.syncing = true;
    this.state.statusKind = 'idle';
    this.state.statusMessage = `Синхронизация очереди (${this.state.queue.length})…`;
    this.emit();

    let sent = 0;
    let failed = 0;
    let lastErr = null;
    let authError = false;

    try {
      while (this.state.queue.length > 0) {
        if (this.state.queue.length === 1) {
          const op = this.state.queue[0];
          try {
            const res = await this._sendSingleOp(op);
            this._applyCommittedOp(op, res);
            this.state.queue = this.state.queue.slice(1);
            this._saveQueue();
            this._persistCache();
            sent += 1;
            this.emit();
          } catch (err) {
            lastErr = err;
            if (err instanceof ApiError && err.retryable) {
              this._applyErrorStatus(err);
              break;
            }
            if (err instanceof ApiError && err.isAuthError) {
              authError = true;
              this._applyErrorStatus(err);
              break;
            }
            // Постоянная ошибка данных -> изолируем битую операцию
            this._isolateFailedOp(op, err?.code || 'VALIDATION_ERROR', err?.message);
            this.state.queue = this.state.queue.slice(1);
            this._saveQueue();
            failed += 1;
            this.emit();
          }
          continue;
        }

        // > 1 элемента: пакетная отправка syncBatch (до 15 операций)
        const batch = this.state.queue.slice(0, MAX_BATCH_OPS);
        try {
          const batchRes = await apiSyncBatch(
            this.getAuthPayload(),
            batch.map((op) => ({ opId: op.opId, action: op.action, data: op.data }))
          );

          const resultById = new Map();
          for (const r of batchRes?.results || []) {
            resultById.set(r.opId, r);
          }

          if (Number.isFinite(Number(batchRes?.rev))) {
            this.state.rev = Number(batchRes.rev);
          }

          const toRemove = new Set();
          let hitRetryable = false;

          for (const op of batch) {
            const r = resultById.get(op.opId);
            if (!r) continue;
            if (r.ok === true) {
              this._applyCommittedOp(op, r.data || {});
              toRemove.add(op.opId);
              sent += 1;
            } else {
              const code = String(r.error || 'VALIDATION_ERROR');
              if (isRetryableCode(code)) {
                hitRetryable = true;
                lastErr = new ApiError(formatApiErrorMessage(code, r.details), code, { retryable: true });
                break;
              }
              if (isAuthErrorCode(code)) {
                authError = true;
                lastErr = new ApiError(formatApiErrorMessage(code, r.details), code, { isAuthError: true });
                break;
              }
              this._isolateFailedOp(op, code, formatApiErrorMessage(code, r.details));
              toRemove.add(op.opId);
              failed += 1;
            }
          }

          if (toRemove.size > 0) {
            this.state.queue = this.state.queue.filter((op) => !toRemove.has(op.opId));
            this._saveQueue();
            this._persistCache();
            this.emit();
          }

          if (hitRetryable || authError) {
            if (lastErr) this._applyErrorStatus(lastErr);
            break;
          }
        } catch (err) {
          lastErr = err;
          if (err instanceof ApiError && err.isAuthError) {
            authError = true;
          }
          this._applyErrorStatus(err);
          break;
        }
      }

      if (this.state.queue.length === 0 && !lastErr) {
        this.state.lastError = null;
        this.state.statusKind = 'ok';
        this.state.statusMessage = `Синхронизировано (${this.state.today})`;
      }

      return {
        skipped: false,
        sent,
        failed,
        remaining: this.state.queue.length,
        authError,
        error: lastErr,
      };
    } finally {
      this._flushing = false;
      this.state.syncing = false;
      this.emit();
    }
  }

  clearFailedOps() {
    this.state.failedOps = [];
    this._saveFailedOps();
    this.emit();
  }

  /* ==================== Фоновые триггеры синхронизации ==================== */

  attachLifecycleListeners({ onSyncDone } = {}) {
    if (this._lifecycleAttached) return;
    this._lifecycleAttached = true;

    const triggerBackgroundSync = async () => {
      if (!this.isConfigured() || !navigator.onLine) return;
      const hadQueue = this.state.queue.length > 0;
      const flushRes = hadQueue ? await this.flushQueue() : { sent: 0, remaining: 0, authError: false };
      if (!flushRes.authError) {
        await this.refresh({ force: false });
      }
      if (typeof onSyncDone === 'function') {
        onSyncDone({ hadQueue, flushRes });
      }
    };

    window.addEventListener('online', () => {
      triggerBackgroundSync();
    });

    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (now - this._lastVisibilitySyncMs < VISIBILITY_DEBOUNCE_MS) return;
      this._lastVisibilitySyncMs = now;
      triggerBackgroundSync();
    });
  }

  /* ==================== Внутренние хелперы ==================== */

  _sendSingleOp(op) {
    const auth = this.getAuthPayload();
    if (op.action === 'logSet') {
      return apiLogSet(auth, op.data);
    }
    if (op.action === 'deleteSet') {
      return apiDeleteSet(auth, op.data.event_id);
    }
    return Promise.reject(new ApiError('Неизвестное действие очереди', 'UNKNOWN_ACTION'));
  }

  _applyCommittedOp(op, resData) {
    if (Number.isFinite(Number(resData?.rev))) {
      this.state.rev = Number(resData.rev);
    }

    const today = formatMoscowDate();
    if (this.state.today !== today) {
      this.state.today = today;
      this.state.serverCounts = {};
      this.state.serverLogs = [];
    }

    if (op.action === 'logSet') {
      const event = op.data;
      const itemDate = resData?.date || event.date || String(event.client_timestamp || '').slice(0, 10);
      if (itemDate === today) {
        const exists = this.state.serverLogs.some((x) => x.event_id === event.event_id);
        if (!exists && !resData?.duplicate) {
          this.state.serverCounts = {
            ...this.state.serverCounts,
            [event.exercise]: (this.state.serverCounts[event.exercise] || 0) + 1,
          };
          this.state.serverLogs = [
            {
              ...event,
              timestamp: resData?.timestamp || event.client_timestamp,
              date: itemDate,
              set_num: resData?.set_num || this.state.serverCounts[event.exercise],
            },
            ...this.state.serverLogs,
          ];
        }
      }
    } else if (op.action === 'deleteSet') {
      const eventId = op.data?.event_id;
      const idx = this.state.serverLogs.findIndex((x) => x.event_id === eventId);
      if (idx !== -1) {
        const removed = this.state.serverLogs[idx];
        this.state.serverLogs = this.state.serverLogs.filter((_, i) => i !== idx);
        const prevCount = this.state.serverCounts[removed.exercise] || 0;
        this.state.serverCounts = {
          ...this.state.serverCounts,
          [removed.exercise]: Math.max(0, prevCount - 1),
        };
      }
    }
  }

  _applyErrorStatus(err) {
    this.state.lastError = err;
    const msg = err?.message || 'нет соединения';
    if (err instanceof ApiError && err.isAuthError) {
      this.state.statusKind = 'auth_error';
      this.state.statusMessage = `Ошибка доступа: ${msg}`;
    } else if (err instanceof ApiError && err.retryable) {
      this.state.statusKind = 'offline';
      this.state.statusMessage = `Офлайн-режим (${msg})`;
    } else {
      this.state.statusKind = 'error';
      this.state.statusMessage = `Ошибка: ${msg}`;
    }
  }

  _isolateFailedOp(op, code, message) {
    this.state.failedOps = [
      ...this.state.failedOps,
      {
        ...op,
        error: code,
        message: message || formatApiErrorMessage(code),
        failedAt: formatMoscowTimestamp(),
      },
    ];
    this._saveFailedOps();
  }

  _loadAndMigrateQueue() {
    const v2 = loadJsonStorage(STORAGE_KEYS.offlineQueue, null);
    if (Array.isArray(v2)) return v2;

    // Миграция legacy очереди v1 (массив событий logSet) -> формат { opId, action, data, createdAt }
    const legacy = loadJsonStorage(STORAGE_KEYS.legacyOfflineQueue, []);
    if (Array.isArray(legacy) && legacy.length > 0) {
      const migrated = legacy.map((ev) => ({
        opId: ev.event_id || generateEventId(),
        action: 'logSet',
        data: ev,
        createdAt: new Date().toISOString(),
      }));
      saveJsonStorage(STORAGE_KEYS.offlineQueue, migrated);
      try {
        localStorage.removeItem(STORAGE_KEYS.legacyOfflineQueue);
      } catch {}
      return migrated;
    }
    return [];
  }

  _saveQueue() {
    saveJsonStorage(STORAGE_KEYS.offlineQueue, this.state.queue);
  }

  _loadFailedOps() {
    const items = loadJsonStorage(STORAGE_KEYS.failedOps, []);
    return Array.isArray(items) ? items : [];
  }

  _saveFailedOps() {
    saveJsonStorage(STORAGE_KEYS.failedOps, this.state.failedOps);
  }
}

export const store = new AppStore();
