/**
 * Управление Screen Wake Lock API с поддержкой нескольких активных потребителей
 * (камера, таймер удержания, таймер отдыха) и автоматическим перезахватом при visibilitychange.
 */

class WakeLockManager {
  constructor() {
    this.holders = new Set();
    this.sentinel = null;
    this.acquiring = false;

    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && this.holders.size > 0) {
          this._request();
        }
      });
    }
  }

  async acquire(tag) {
    this.holders.add(tag);
    await this._request();
  }

  async release(tag) {
    this.holders.delete(tag);
    if (this.holders.size === 0) {
      await this._releaseSentinel();
    }
  }

  async releaseAll() {
    this.holders.clear();
    await this._releaseSentinel();
  }

  async _request() {
    if (typeof navigator === 'undefined' || !('wakeLock' in navigator)) return;
    if (document.visibilityState !== 'visible') return;
    if (this.sentinel && !this.sentinel.released) return;
    if (this.acquiring) return;

    this.acquiring = true;
    try {
      const sentinel = await navigator.wakeLock.request('screen');
      this.sentinel = sentinel;
      sentinel.addEventListener('release', () => {
        if (this.sentinel === sentinel) {
          this.sentinel = null;
        }
      });
    } catch {
      // На iOS 16.4-18.3 standalone PWA или в режиме энергосбережения запрос может быть отклонён
    } finally {
      this.acquiring = false;
    }
  }

  async _releaseSentinel() {
    if (!this.sentinel) return;
    const current = this.sentinel;
    this.sentinel = null;
    try {
      await current.release();
    } catch {
      // Ignore release errors
    }
  }
}

export const wakeLock = new WakeLockManager();
