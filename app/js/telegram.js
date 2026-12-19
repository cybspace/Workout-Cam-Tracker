/**
 * Ленивый Telegram Mini App Bridge (Web Apps API).
 *
 * Особенности:
 * - Подгружает telegram-web-app.js динамически ТОЛЬКО при обнаружении среды Telegram
 *   (в обычном браузере / авиарежиме PWA не делает внешних сетевых запросов).
 * - Разделяет UI-режим (isActive) и криптографическую авторизацию (hasAuth / getInitData).
 * - Управляет expand(), disableVerticalSwipes(), safeAreaInset + contentSafeAreaInset,
 *   viewportStableHeight, BackButton, confirm(), HapticFeedback и CloudStorage
 *   (строго для несекретных UI-настроек).
 */

const TELEGRAM_SCRIPT_URL = 'https://telegram.org/js/telegram-web-app.js';
const CLOUD_SETTINGS_KEY = 'wct_ui_prefs_v2';
const LEGACY_CLOUD_KEY = 'wct_settings_v1';

const ALLOWED_CLOUD_KEYS = [
  'soundEnabled',
  'cameraStartDelaySec',
  'autoRestEnabled',
  'restSetSec',
  'restExerciseSec',
];

function detectTelegramEnvironment() {
  if (typeof window === 'undefined') return false;
  if (window.Telegram?.WebApp?.initData) return true;
  if (window.Telegram?.WebApp?.platform && window.Telegram.WebApp.platform !== 'unknown') return true;
  if (window.TelegramWebviewProxy || window.TelegramWebview) return true;
  if (/(^|[#&])tgWebApp(Version|Platform|Data)=/.test(window.location.hash || '')) return true;
  return false;
}

function loadTelegramScript(timeoutMs = 3500) {
  if (window.Telegram?.WebApp) {
    return Promise.resolve(window.Telegram.WebApp);
  }

  return new Promise((resolve) => {
    const existing = document.querySelector(`script[src="${TELEGRAM_SCRIPT_URL}"]`);
    if (existing) {
      const done = () => resolve(window.Telegram?.WebApp || null);
      existing.addEventListener('load', done, { once: true });
      existing.addEventListener('error', () => resolve(null), { once: true });
      window.setTimeout(done, timeoutMs);
      return;
    }

    const script = document.createElement('script');
    script.src = TELEGRAM_SCRIPT_URL;
    script.async = true;

    let settled = false;
    const finish = (val) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };

    const timer = window.setTimeout(() => finish(window.Telegram?.WebApp || null), timeoutMs);
    script.addEventListener('load', () => {
      clearTimeout(timer);
      finish(window.Telegram?.WebApp || null);
    });
    script.addEventListener('error', () => {
      clearTimeout(timer);
      finish(null);
    });
    document.head.appendChild(script);
  });
}

function sanitizeCloudPrefs(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const clean = {};
  let hasAny = false;
  for (const key of ALLOWED_CLOUD_KEYS) {
    if (key in raw && raw[key] !== undefined && raw[key] !== null) {
      clean[key] = raw[key];
      hasAny = true;
    }
  }
  return hasAny ? clean : null;
}

class TelegramBridge {
  constructor() {
    this.tg = null;
    this.active = false;
    this.backHandler = null;
  }

  /** true внутри Telegram WebView (UI: BackButton, haptics, safeArea, swipes) */
  isActive() {
    return this.active && Boolean(this.tg);
  }

  /** true ТОЛЬКО если есть непустая подписанная строка tg.initData */
  hasAuth() {
    return this.isActive() && typeof this.tg.initData === 'string' && this.tg.initData.length > 0;
  }

  /** Возвращает подписанный initData или пустую строку */
  getInitData() {
    return this.hasAuth() ? this.tg.initData : '';
  }

  /** Возвращает tg.initDataUnsafe.user (только для отображения в UI!) */
  getUser() {
    return this.isActive() ? this.tg.initDataUnsafe?.user || null : null;
  }

  async init() {
    if (!detectTelegramEnvironment()) {
      return false;
    }

    const tg = await loadTelegramScript(3500);
    if (!tg) return false;

    const hasRealSession =
      Boolean(tg.initData) ||
      (tg.platform && tg.platform !== 'unknown') ||
      Boolean(window.TelegramWebviewProxy || window.TelegramWebview);

    if (!hasRealSession) {
      return false;
    }

    this.tg = tg;
    this.active = true;
    document.documentElement.classList.add('is-tma');

    try {
      tg.ready();
      tg.expand();
      if (typeof tg.disableVerticalSwipes === 'function') {
        tg.disableVerticalSwipes();
      }
      if (typeof tg.setHeaderColor === 'function') {
        tg.setHeaderColor('#0b0f17');
      }
      if (typeof tg.setBackgroundColor === 'function') {
        tg.setBackgroundColor('#0b0f17');
      }
    } catch {
      // Игнорируем неподдерживаемые методы на старых версиях клиента Telegram
    }

    this._applySafeAreas();
    try {
      tg.onEvent?.('safeAreaChanged', () => this._applySafeAreas());
      tg.onEvent?.('contentSafeAreaChanged', () => this._applySafeAreas());
      tg.onEvent?.('viewportChanged', () => this._applySafeAreas());
    } catch {
      // Ignore event binding errors
    }

    return true;
  }

  _applySafeAreas() {
    if (!this.tg) return;
    const safe = this.tg.safeAreaInset || {};
    const content = this.tg.contentSafeAreaInset || {};
    const topPx = (Number(safe.top) || 0) + (Number(content.top) || 0);
    const bottomPx = (Number(safe.bottom) || 0) + (Number(content.bottom) || 0);
    document.documentElement.style.setProperty('--tg-safe-top', `${topPx}px`);
    document.documentElement.style.setProperty('--tg-safe-bottom', `${bottomPx}px`);

    const stableHeight = Number(this.tg.viewportStableHeight);
    if (Number.isFinite(stableHeight) && stableHeight > 0) {
      document.documentElement.style.setProperty('--tg-viewport-stable-height', `${stableHeight}px`);
    }
  }

  /**
   * Нативная кнопка «Назад» Telegram.
   * Передайте callback для показа или null для скрытия.
   */
  setBackButton(onClick = null) {
    if (!this.isActive() || !this.tg.BackButton) return;
    try {
      if (this.backHandler) {
        this.tg.BackButton.offClick(this.backHandler);
        this.backHandler = null;
      }
      if (typeof onClick === 'function') {
        this.backHandler = onClick;
        this.tg.BackButton.onClick(this.backHandler);
        this.tg.BackButton.show();
      } else {
        this.tg.BackButton.hide();
      }
    } catch {
      // Ignore BackButton errors
    }
  }

  /**
   * Нативный диалог подтверждения (с прозрачным фолбеком на window.confirm).
   */
  confirm(message) {
    if (this.isActive() && typeof this.tg.showConfirm === 'function') {
      return new Promise((resolve) => {
        try {
          this.tg.showConfirm(String(message), (ok) => resolve(Boolean(ok)));
        } catch {
          resolve(window.confirm(String(message)));
        }
      });
    }
    return Promise.resolve(window.confirm(String(message)));
  }

  /**
   * Единый метод виброотклика: light | medium | heavy | selection | success | warning | error.
   */
  haptic(kind) {
    const hf = this.tg?.HapticFeedback;
    if (!hf) return;
    try {
      switch (kind) {
        case 'light':
        case 'medium':
        case 'heavy':
          hf.impactOccurred(kind);
          break;
        case 'selection':
          hf.selectionChanged();
          break;
        case 'success':
        case 'warning':
        case 'error':
          hf.notificationOccurred(kind);
          break;
        default:
          break;
      }
    } catch {
      // Ignore HapticFeedback errors
    }
  }

  /* ==================== CloudStorage (ТОЛЬКО несекретные UI-настройки) ==================== */

  _hasCloudStorage() {
    return (
      this.isActive() &&
      Boolean(this.tg.CloudStorage) &&
      (typeof this.tg.isVersionAtLeast !== 'function' || this.tg.isVersionAtLeast('6.9'))
    );
  }

  _readCloudKey(key) {
    return new Promise((resolve) => {
      try {
        this.tg.CloudStorage.getItem(key, (err, value) => {
          if (err || !value) {
            resolve(null);
            return;
          }
          try {
            const parsed = JSON.parse(value);
            resolve(parsed && typeof parsed === 'object' ? parsed : null);
          } catch {
            resolve(null);
          }
        });
      } catch {
        resolve(null);
      }
    });
  }

  async loadCloudSettings() {
    if (!this._hasCloudStorage()) return null;
    const v2 = await this._readCloudKey(CLOUD_SETTINGS_KEY);
    if (v2) return sanitizeCloudPrefs(v2);

    // Мягкая миграция со старого ключа (отфильтровывая токен/URL и очищая старый ключ)
    const legacy = await this._readCloudKey(LEGACY_CLOUD_KEY);
    if (legacy) {
      const clean = sanitizeCloudPrefs(legacy);
      if (clean) {
        await this.saveCloudSettings(clean);
      }
      try {
        this.tg.CloudStorage.removeItem?.(LEGACY_CLOUD_KEY, () => {});
      } catch {
        // Ignore cleanup errors
      }
      return clean;
    }
    return null;
  }

  saveCloudSettings(settingsObj) {
    if (!this._hasCloudStorage()) return Promise.resolve(false);
    const clean = sanitizeCloudPrefs(settingsObj);
    if (!clean) return Promise.resolve(false);

    return new Promise((resolve) => {
      try {
        this.tg.CloudStorage.setItem(CLOUD_SETTINGS_KEY, JSON.stringify(clean), (err, stored) => {
          resolve(!err && Boolean(stored));
        });
      } catch {
        resolve(false);
      }
    });
  }
}

export const telegram = new TelegramBridge();
