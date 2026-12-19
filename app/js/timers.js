/**
 * Таймеры на основе Date.now() (устойчивы к троттлингу setInterval в iOS Safari):
 * 1. HoldTimer — для статических упражнений (5с подготовка + прямой отсчёт + маркер каждые 10с).
 * 2. RestTimer — для отдыха между подходами и между упражнениями.
 */

import { sound } from './audio.js';
import { wakeLock } from './wakeLock.js';

export class HoldTimer {
  constructor({ onPrepTick, onRunTick, onMarker, onStateChange }) {
    this.onPrepTick = onPrepTick || (() => {});
    this.onRunTick = onRunTick || (() => {});
    this.onMarker = onMarker || (() => {});
    this.onStateChange = onStateChange || (() => {});

    this.phase = 'idle'; // 'idle' | 'prep' | 'running'
    this.intervalId = null;
    this.prepEndMs = 0;
    this.runStartMs = 0;
    this.lastPrepSec = null;
    this.lastElapsedSec = -1;
    this.lastMarkerBucket = 0;
  }

  isRunning() {
    return this.phase !== 'idle';
  }

  async start(prepSeconds = 5) {
    await this.stop();
    this.phase = 'prep';
    const prep = Math.max(0, Number(prepSeconds) || 0);
    this.prepEndMs = Date.now() + prep * 1000;
    this.lastPrepSec = prep;
    this.lastElapsedSec = -1;
    this.lastMarkerBucket = 0;

    await wakeLock.acquire('hold_timer');
    this.onStateChange('prep');

    if (prep > 0) {
      sound.playPrepTick();
      this.onPrepTick(prep);
    } else {
      this._beginRunning();
    }

    this.intervalId = window.setInterval(() => this._tick(), 150);
  }

  async stop() {
    if (this.intervalId !== null) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    const wasActive = this.phase !== 'idle';
    this.phase = 'idle';
    this.lastPrepSec = null;
    await wakeLock.release('hold_timer');
    if (wasActive) {
      this.onStateChange('idle');
    }
  }

  _beginRunning() {
    this.phase = 'running';
    this.runStartMs = Date.now();
    this.lastElapsedSec = 0;
    this.lastMarkerBucket = 0;
    sound.playStart();
    this.onStateChange('running');
    this.onRunTick(0);
  }

  _tick() {
    const now = Date.now();
    if (this.phase === 'prep') {
      const remainingMs = this.prepEndMs - now;
      if (remainingMs <= 0) {
        this._beginRunning();
        return;
      }
      const secLeft = Math.ceil(remainingMs / 1000);
      if (secLeft !== this.lastPrepSec) {
        this.lastPrepSec = secLeft;
        sound.playPrepTick();
        this.onPrepTick(secLeft);
      }
      return;
    }

    if (this.phase === 'running') {
      const elapsedSec = Math.max(0, Math.floor((now - this.runStartMs) / 1000));
      if (elapsedSec !== this.lastElapsedSec) {
        this.lastElapsedSec = elapsedSec;
        this.onRunTick(elapsedSec);

        const markerBucket = Math.floor(elapsedSec / 10);
        if (elapsedSec > 0 && markerBucket > this.lastMarkerBucket) {
          this.lastMarkerBucket = markerBucket;
          sound.playTimerMarker();
          this.onMarker(elapsedSec);
        }
      }
    }
  }
}

export class RestTimer {
  constructor({ onTick, onWarn, onDone, onStop }) {
    this.onTick = onTick || (() => {});
    this.onWarn = onWarn || (() => {});
    this.onDone = onDone || (() => {});
    this.onStop = onStop || (() => {});

    this.active = false;
    this.completed = false;
    this.warned = false;
    this.endMs = 0;
    this.totalSec = 0;
    this.label = '';
    this.lastKeepAliveMs = 0;
    this.intervalId = null;
  }

  isActive() {
    return this.active;
  }

  async start(seconds, label = 'Отдых между подходами') {
    const sec = Math.max(5, Math.round(Number(seconds) || 60));
    if (this.intervalId !== null) {
      clearInterval(this.intervalId);
    }

    const now = Date.now();
    this.active = true;
    this.completed = false;
    this.warned = sec <= 5;
    this.totalSec = sec;
    this.label = label;
    this.endMs = now + sec * 1000;
    this.lastKeepAliveMs = now;

    sound.keepAlive();
    await wakeLock.acquire('rest_timer');
    this._tick();
    this.intervalId = window.setInterval(() => this._tick(), 250);
  }

  adjust(deltaSec) {
    if (!this.active) return;
    const now = Date.now();
    const baseMs = this.completed ? now : this.endMs;
    const nextEnd = Math.max(now + 1000, baseMs + deltaSec * 1000);
    const remainingSec = Math.ceil((nextEnd - now) / 1000);
    this.endMs = nextEnd;
    this.totalSec = Math.max(this.totalSec, remainingSec);
    if (remainingSec > 5) {
      this.warned = false;
    }
    if (this.completed && deltaSec > 0) {
      this.completed = false;
      wakeLock.acquire('rest_timer');
    }
    this.lastKeepAliveMs = now;
    sound.keepAlive();
    this._tick();
  }

  async stop() {
    if (this.intervalId !== null) {
      clearInterval(this.intervalId);
      this.intervalId = null;
    }
    const wasActive = this.active;
    this.active = false;
    this.completed = false;
    this.warned = false;
    await wakeLock.release('rest_timer');
    if (wasActive) {
      this.onStop();
    }
  }

  _tick() {
    if (!this.active) return;
    const now = Date.now();
    const diffMs = this.endMs - now;

    if (diffMs > 0) {
      // Поддерживаем AudioContext бодрым на iOS Safari каждые 12 сек во время отдыха
      if (now - this.lastKeepAliveMs >= 12000) {
        this.lastKeepAliveMs = now;
        sound.keepAlive();
      }

      const remainingSec = Math.ceil(diffMs / 1000);
      if (!this.warned && remainingSec <= 5) {
        this.warned = true;
        sound.playRestWarn();
        this.onWarn({ remainingSec, label: this.label });
      }

      this.onTick({
        remainingSec,
        totalSec: this.totalSec,
        label: this.label,
        warn: remainingSec <= 5,
        completed: false,
        overdueSec: 0,
      });
      return;
    }

    const overdueSec = Math.max(0, Math.floor(-diffMs / 1000));
    if (!this.completed) {
      this.completed = true;
      sound.playRestDone();
      wakeLock.release('rest_timer');
      this.onDone({ label: this.label, overdueSec });
    }
    this.onTick({
      remainingSec: 0,
      totalSec: this.totalSec,
      label: this.label,
      warn: false,
      completed: true,
      overdueSec,
    });
  }
}
