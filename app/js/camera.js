/**
 * Управление камерой, self-hosted MediaPipe Pose Landmarker (GPU -> CPU fallback),
 * троттлингом ~18 FPS, точным совмещением скелета с object-fit: cover и задержкой старта.
 */

import { RepCounterFSM } from './poseMath.js';
import { sound } from './audio.js';
import { wakeLock } from './wakeLock.js';

const INFER_INTERVAL_MS = 55; // ~18 FPS для снижения нагрева и расхода батареи iPhone

let cachedLandmarker = null;
let cachedDelegate = null;
let landmarkerInitPromise = null;

async function getOrCreatePoseLandmarker() {
  if (cachedLandmarker) {
    return { landmarker: cachedLandmarker, delegate: cachedDelegate };
  }
  if (landmarkerInitPromise) {
    return landmarkerInitPromise;
  }

  landmarkerInitPromise = (async () => {
    const mpModule = await import('../vendor/mediapipe/vision_bundle.mjs');
    const { FilesetResolver, PoseLandmarker } = mpModule;

    const wasmUrl = new URL('../vendor/mediapipe/wasm', import.meta.url).href;
    const modelUrl = new URL('../vendor/mediapipe/pose_landmarker_lite.task', import.meta.url).href;
    const vision = await FilesetResolver.forVisionTasks(wasmUrl);

    const createWithDelegate = async (delegate) => {
      return PoseLandmarker.createFromOptions(vision, {
        baseOptions: {
          modelAssetPath: modelUrl,
          delegate,
        },
        runningMode: 'VIDEO',
        numPoses: 1,
        minPoseDetectionConfidence: 0.45,
        minPosePresenceConfidence: 0.45,
        minTrackingConfidence: 0.45,
      });
    };

    try {
      cachedLandmarker = await createWithDelegate('GPU');
      cachedDelegate = 'GPU';
    } catch (gpuErr) {
      console.warn('[MediaPipe] GPU delegate failed, falling back to CPU:', gpuErr);
      cachedLandmarker = await createWithDelegate('CPU');
      cachedDelegate = 'CPU';
    }

    return { landmarker: cachedLandmarker, delegate: cachedDelegate };
  })();

  try {
    return await landmarkerInitPromise;
  } catch (err) {
    landmarkerInitPromise = null;
    throw err;
  }
}

export class CameraTracker {
  constructor({ videoEl, canvasEl, onStatus, onPhase, onRep, onCountdown, onError, onStopped }) {
    this.videoEl = videoEl;
    this.canvasEl = canvasEl;
    this.ctx = canvasEl.getContext('2d');

    this.onStatus = onStatus || (() => {});
    this.onPhase = onPhase || (() => {});
    this.onRep = onRep || (() => {});
    this.onCountdown = onCountdown || (() => {});
    this.onError = onError || (() => {});
    this.onStopped = onStopped || (() => {});

    this.fsm = new RepCounterFSM('squat');
    this.facingMode = 'user';
    this.stream = null;
    this.landmarker = null;
    this.delegate = '—';
    this.running = false;
    this.starting = false;
    this.rafId = null;

    this.lastInferWallMs = 0;
    this.lastMonotonicTs = 0;
    this.delayUntilMs = 0;
    this.lastCountdownSec = null;

    this._onVisibilityChange = () => {
      if (document.visibilityState === 'hidden' && this.running) {
        this.stop();
      }
    };
    document.addEventListener('visibilitychange', this._onVisibilityChange);
  }

  setDetector(detectorKey, overrides = {}) {
    this.fsm.configure(detectorKey, overrides);
    this._emitHud(null, this.fsm.getPhaseLabel());
  }

  resetFsm() {
    this.fsm.reset();
    this._emitHud(null, this.fsm.getPhaseLabel());
  }

  getThresholds() {
    return this.fsm.getThresholds();
  }

  getFacingMode() {
    return this.facingMode;
  }

  isRunning() {
    return this.running || this.starting;
  }

  async toggleFacingMode(startDelaySec = 0) {
    this.facingMode = this.facingMode === 'user' ? 'environment' : 'user';
    this._applyMirror();
    if (this.running) {
      await this.stop({ silentCallback: true });
      await this.start(startDelaySec);
    }
    return this.facingMode;
  }

  _applyMirror() {
    const mirror = this.facingMode === 'user';
    this.videoEl.classList.toggle('mirrored', mirror);
    this.canvasEl.classList.toggle('mirrored', mirror);
  }

  async start(startDelaySec = 3) {
    if (this.running || this.starting) return;
    this.starting = true;
    this._applyMirror();
    this._emitHud(null, 'Загрузка модели…');

    try {
      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        throw new Error('Браузер не поддерживает доступ к камере (нужен HTTPS).');
      }

      const [{ landmarker, delegate }, stream] = await Promise.all([
        getOrCreatePoseLandmarker(),
        navigator.mediaDevices.getUserMedia({
          audio: false,
          video: {
            facingMode: { ideal: this.facingMode },
            width: { ideal: 640 },
            height: { ideal: 480 },
          },
        }),
      ]);

      // Если пользователь нажал «Стоп» пока шла инициализация
      if (!this.starting) {
        stream.getTracks().forEach((t) => t.stop());
        return;
      }

      this.landmarker = landmarker;
      this.delegate = delegate;
      this.stream = stream;
      this.videoEl.srcObject = stream;
      await this.videoEl.play();

      this.fsm.reset();
      this.running = true;
      this.starting = false;
      this.lastInferWallMs = 0;

      const delaySec = Math.max(0, Number(startDelaySec) || 0);
      this.delayUntilMs = delaySec > 0 ? Date.now() + delaySec * 1000 : 0;
      this.lastCountdownSec = delaySec > 0 ? delaySec : null;
      this.onCountdown(delaySec > 0 ? delaySec : 0);

      await wakeLock.acquire('camera');
      this._emitHud(null, delaySec > 0 ? `Старт через ${delaySec}с` : this.fsm.getPhaseLabel());
      this._loop();
    } catch (err) {
      this.starting = false;
      this.running = false;
      if (this.stream) {
        this.stream.getTracks().forEach((t) => t.stop());
        this.stream = null;
      }
      const message = this._humanizeError(err);
      this._emitHud(null, 'Ошибка камеры');
      this.onError(message);
    }
  }

  async stop({ silentCallback = false } = {}) {
    this.starting = false;
    const wasRunning = this.running;
    this.running = false;

    if (this.rafId !== null) {
      cancelAnimationFrame(this.rafId);
      this.rafId = null;
    }

    if (this.stream) {
      this.stream.getTracks().forEach((t) => t.stop());
      this.stream = null;
    }

    if (this.videoEl) {
      this.videoEl.pause();
      this.videoEl.srcObject = null;
    }

    this._clearCanvas();
    this.delayUntilMs = 0;
    this.lastCountdownSec = null;
    this.onCountdown(0);
    await wakeLock.release('camera');

    this._emitHud(null, 'Камера остановлена');
    if (wasRunning && !silentCallback) {
      this.onStopped();
    }
  }

  _loop() {
    if (!this.running) return;
    this.rafId = requestAnimationFrame(() => this._loop());

    const nowWall = performance.now();
    if (nowWall - this.lastInferWallMs < INFER_INTERVAL_MS) return;
    if (this.videoEl.readyState < 2 || !this.videoEl.videoWidth || !this.videoEl.videoHeight) return;

    this.lastInferWallMs = nowWall;

    // Проверка задержки старта счёта
    let countingActive = true;
    if (this.delayUntilMs > 0) {
      const remainingMs = this.delayUntilMs - Date.now();
      if (remainingMs > 0) {
        countingActive = false;
        const secLeft = Math.ceil(remainingMs / 1000);
        if (secLeft !== this.lastCountdownSec) {
          this.lastCountdownSec = secLeft;
          this.onCountdown(secLeft);
          sound.playPrepTick();
        }
      } else {
        this.delayUntilMs = 0;
        this.lastCountdownSec = null;
        this.onCountdown(0);
        this.fsm.reset();
        sound.playStart();
      }
    }

    // Строго монотонно возрастающая целочисленная метка времени для MediaPipe
    const ts = Math.max(Math.floor(nowWall), this.lastMonotonicTs + 1);
    this.lastMonotonicTs = ts;

    let result;
    try {
      result = this.landmarker.detectForVideo(this.videoEl, ts);
    } catch (err) {
      console.warn('[MediaPipe] detectForVideo error:', err);
      return;
    }

    const landmarks2D = result?.landmarks?.[0] || null;
    const worldLandmarks = result?.worldLandmarks?.[0] || null;

    const frame = this.fsm.update(landmarks2D, worldLandmarks, ts, countingActive);
    this._drawSkeleton(landmarks2D, frame.indices, frame.state, countingActive);

    const statusLabel = !countingActive
      ? `Старт через ${this.lastCountdownSec || 1}с`
      : frame.skipped && frame.reason === 'low_visibility'
      ? 'Плохо видно сустав'
      : frame.skipped && frame.reason === 'no_pose'
      ? 'Человек не в кадре'
      : frame.phaseLabel;

    this._emitHud(frame.angle, statusLabel, frame.side);

    if (frame.event === 'phase') {
      sound.playPhase();
      this.onPhase(frame);
    } else if (frame.event === 'rep') {
      sound.playRep();
      this.onRep(frame);
    }
  }

  _emitHud(angle, statusText, side = null) {
    const thresholds = this.fsm.getThresholds();
    this.onStatus({
      statusText,
      delegate: this.delegate,
      angle: Number.isFinite(angle) ? Math.round(angle) : null,
      side: side === 'left' ? 'L' : side === 'right' ? 'R' : '—',
      low: thresholds.low,
      high: thresholds.high,
    });
  }

  _clearCanvas() {
    if (!this.ctx || !this.canvasEl) return;
    this.ctx.clearRect(0, 0, this.canvasEl.width, this.canvasEl.height);
  }

  /**
   * Точная проекция 2D-координат MediaPipe поверх <video style="object-fit: cover">.
   */
  _drawSkeleton(landmarks2D, indices, state, countingActive) {
    const displayW = this.videoEl.clientWidth;
    const displayH = this.videoEl.clientHeight;
    const videoW = this.videoEl.videoWidth;
    const videoH = this.videoEl.videoHeight;
    if (!displayW || !displayH || !videoW || !videoH) return;

    const dpr = Math.min(window.devicePixelRatio || 1, 2);
    const targetW = Math.round(displayW * dpr);
    const targetH = Math.round(displayH * dpr);
    if (this.canvasEl.width !== targetW || this.canvasEl.height !== targetH) {
      this.canvasEl.width = targetW;
      this.canvasEl.height = targetH;
    }

    const ctx = this.ctx;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, displayW, displayH);

    if (!landmarks2D || !indices) return;

    // Параметры кадрирования object-fit: cover
    const scale = Math.max(displayW / videoW, displayH / videoH);
    const renderedW = videoW * scale;
    const renderedH = videoH * scale;
    const offsetX = (displayW - renderedW) / 2;
    const offsetY = (displayH - renderedH) / 2;

    const toPoint = (idx) => {
      const lm = landmarks2D[idx];
      if (!lm) return null;
      return {
        x: lm.x * renderedW + offsetX,
        y: lm.y * renderedH + offsetY,
        v: typeof lm.visibility === 'number' ? lm.visibility : 1,
      };
    };

    const p0 = toPoint(indices[0]);
    const p1 = toPoint(indices[1]);
    const p2 = toPoint(indices[2]);
    if (!p0 || !p1 || !p2) return;

    const strokeColor = !countingActive
      ? '#94a3b8'
      : state === 'FLEXED'
      ? '#f59e0b'
      : state === 'EXTENDED'
      ? '#22c55e'
      : '#38bdf8';

    // Две соединяющие линии сегментов
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = 5;
    ctx.strokeStyle = strokeColor;
    ctx.beginPath();
    ctx.moveTo(p0.x, p0.y);
    ctx.lineTo(p1.x, p1.y);
    ctx.lineTo(p2.x, p2.y);
    ctx.stroke();

    // Три ключевые точки
    for (const [idx, pt] of [p0, p1, p2].entries()) {
      const isVertex = idx === 1;
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, isVertex ? 8 : 6, 0, Math.PI * 2);
      ctx.fillStyle = isVertex ? '#ffffff' : strokeColor;
      ctx.fill();
      ctx.lineWidth = 3;
      ctx.strokeStyle = isVertex ? strokeColor : '#0f172a';
      ctx.stroke();
    }
  }

  _humanizeError(err) {
    const name = err?.name || '';
    if (name === 'NotAllowedError' || name === 'PermissionDeniedError') {
      return 'Доступ к камере запрещён. Разрешите камеру в настройках Safari.';
    }
    if (name === 'NotFoundError' || name === 'DevicesNotFoundError') {
      return 'Камера не найдена на устройстве.';
    }
    if (name === 'NotReadableError') {
      return 'Камера занята другим приложением.';
    }
    return err?.message || 'Не удалось запустить камеру или модель MediaPipe.';
  }
}
