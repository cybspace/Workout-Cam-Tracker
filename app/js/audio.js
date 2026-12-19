/**
 * Звуковая обратная связь через Web Audio API (синусоидальные осцилляторы).
 * AudioContext создаётся и разблокируется строго внутри пользовательских кликов (требование iOS),
 * а во время длинного отдыха поддерживается активным тихим 1-сэмпловым keepalive-импульсом.
 */

class SoundEngine {
  constructor() {
    this.ctx = null;
    this.enabled = true;
    this.silentBuffer = null;
  }

  setEnabled(flag) {
    this.enabled = Boolean(flag);
  }

  /**
   * Вызывать строго внутри обработчиков нажатий пользователя (click / touchstart).
   */
  unlock() {
    if (!this.enabled) return;
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return;

    if (!this.ctx) {
      this.ctx = new AudioCtx();
    }
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().catch(() => {});
    }
    this._playSilentPulse();
  }

  /**
   * Тихий 1-сэмпловый импульс — не даёт iOS Safari усыпить AudioContext за 45–90с тишины.
   */
  keepAlive() {
    if (!this.enabled || !this.ctx) return;
    if (this.ctx.state === 'suspended') {
      this.ctx.resume().then(() => this._playSilentPulse()).catch(() => {});
      return;
    }
    this._playSilentPulse();
  }

  _playSilentPulse() {
    if (!this.ctx) return;
    try {
      if (!this.silentBuffer) {
        this.silentBuffer = this.ctx.createBuffer(1, 1, 22050);
      }
      const src = this.ctx.createBufferSource();
      src.buffer = this.silentBuffer;
      src.connect(this.ctx.destination);
      src.start(0);
    } catch {
      // Ignore Web Audio errors on restricted contexts
    }
  }

  beep(freq = 880, durationMs = 110, volume = 0.25, delaySec = 0) {
    if (!this.enabled || !this.ctx) return;

    const schedule = () => {
      try {
        const now = this.ctx.currentTime + delaySec;
        const dur = Math.max(0.04, durationMs / 1000);
        const attack = Math.min(0.015, dur * 0.2);
        const releaseStart = Math.max(now + attack, now + dur - Math.min(0.12, dur * 0.35));

        const osc = this.ctx.createOscillator();
        const gain = this.ctx.createGain();

        osc.type = 'sine';
        osc.frequency.setValueAtTime(freq, now);

        gain.gain.setValueAtTime(0.0001, now);
        gain.gain.linearRampToValueAtTime(volume, now + attack);
        gain.gain.setValueAtTime(volume, releaseStart);
        gain.gain.exponentialRampToValueAtTime(0.0001, now + dur);

        osc.connect(gain);
        gain.connect(this.ctx.destination);

        osc.start(now);
        osc.stop(now + dur + 0.02);
      } catch {
        // Ignore Web Audio errors on restricted contexts
      }
    };

    if (this.ctx.state === 'suspended') {
      this.ctx.resume().then(schedule).catch(() => {});
    } else {
      schedule();
    }
  }

  /** Промежуточная фаза (нижняя точка приседания/отжимания или верхняя подтягивания) */
  playPhase() {
    this.beep(520, 95, 0.22);
  }

  /** Зачёт полного повторения (+1) */
  playRep() {
    this.beep(980, 140, 0.28);
  }

  /** Тик обратного отсчёта подготовки */
  playPrepTick() {
    this.beep(440, 75, 0.2);
  }

  /** Старт рабочего отсчёта таймера или активной детекции */
  playStart() {
    this.beep(880, 180, 0.28);
  }

  /** Маркер каждые 10 секунд в режиме таймера */
  playTimerMarker() {
    this.beep(740, 100, 0.24);
  }

  /** Предупреждение за 5 секунд до окончания отдыха */
  playRestWarn() {
    this.beep(660, 160, 0.42);
  }

  /** Длинный сигнал при завершении таймера отдыха (порог 0) */
  playRestDone() {
    this.beep(920, 720, 0.48);
  }
}

export const sound = new SoundEngine();
