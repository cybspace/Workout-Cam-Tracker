/**
 * Математика компьютерного зрения и конечный автомат (FSM) подсчёта повторений.
 *
 * Особенности по ТЗ:
 * - Углы вычисляются в 3D по worldLandmarks MediaPipe (устойчиво к ракурсу), с откатом на 2D.
 * - Выбор стороны тела (левая/правая) с гистерезисом (+0.15 по сумме visibility за 4 кадра подряд).
 * - Фильтрация шума: центральный сустав >= 0.45, крайние суставы >= 0.35.
 * - Сглаживание EMA (alpha = 0.35).
 * - FSM с гистерезисом (low / high), debounce фазы (>= 150 мс) и минимальным интервалом повтора (>= 600 мс).
 */

import { DETECTORS } from './config.js';

export const DEFAULT_CV_PARAMS = {
  emaAlpha: 0.35,
  minVertexVisibility: 0.45,
  minOuterVisibility: 0.35,
  sideSwitchMargin: 0.15,
  sideSwitchFrames: 4,
  phaseDwellMs: 150,
  minRepIntervalMs: 600,
};

/**
 * Плоский/пространственный угол ABC (в вершине B) в градусах [0..180].
 */
export function calculateAngle3D(a, b, c) {
  if (!a || !b || !c) return null;
  const bax = (a.x ?? 0) - (b.x ?? 0);
  const bay = (a.y ?? 0) - (b.y ?? 0);
  const baz = (a.z ?? 0) - (b.z ?? 0);

  const bcx = (c.x ?? 0) - (b.x ?? 0);
  const bcy = (c.y ?? 0) - (b.y ?? 0);
  const bcz = (c.z ?? 0) - (b.z ?? 0);

  const magBA = Math.hypot(bax, bay, baz);
  const magBC = Math.hypot(bcx, bcy, bcz);
  if (magBA < 1e-6 || magBC < 1e-6) return null;

  const dot = bax * bcx + bay * bcy + baz * bcz;
  const cosTheta = Math.max(-1, Math.min(1, dot / (magBA * magBC)));
  return (Math.acos(cosTheta) * 180) / Math.PI;
}

function getVisibility(landmarks2D, worldLandmarks, idx) {
  const lm2d = landmarks2D?.[idx];
  if (lm2d && typeof lm2d.visibility === 'number') return lm2d.visibility;
  const lm3d = worldLandmarks?.[idx];
  if (lm3d && typeof lm3d.visibility === 'number') return lm3d.visibility;
  return lm2d || lm3d ? 1 : 0;
}

export class RepCounterFSM {
  constructor(detectorKey = 'squat', overrides = {}) {
    this.params = { ...DEFAULT_CV_PARAMS };
    this.configure(detectorKey, overrides);
  }

  configure(detectorKey, overrides = {}) {
    const base = DETECTORS[detectorKey] || DETECTORS.squat;
    this.detector = base;
    this.low = Number.isFinite(overrides.low) ? Number(overrides.low) : base.low;
    this.high = Number.isFinite(overrides.high) ? Number(overrides.high) : base.high;
    if (this.low >= this.high) {
      this.low = base.low;
      this.high = base.high;
    }
    this.reset();
  }

  reset() {
    this.state = 'INIT';
    this.smoothedAngle = null;
    this.activeSide = null;
    this.switchStreak = 0;
    this.pendingZone = null;
    this.pendingSinceMs = null;
    this.lastRepMs = -Infinity;
    this.reps = 0;
  }

  getThresholds() {
    return { low: this.low, high: this.high };
  }

  getPhaseLabel() {
    return this.detector.phaseLabels[this.state] || this.state;
  }

  /**
   * Обработка одного кадра.
   * @param {Array} landmarks2D - 2D нормализованные точки MediaPipe (для visibility и отрисовки)
   * @param {Array} worldLandmarks - 3D метрические точки MediaPipe (для расчёта угла)
   * @param {number} timestampMs - монотонная метка времени в мс
   * @param {boolean} countingActive - false во время задержки старта (скелет и угол считаются, но FSM не тикает)
   */
  update(landmarks2D, worldLandmarks, timestampMs, countingActive = true) {
    const source3D = Array.isArray(worldLandmarks) && worldLandmarks.length >= 29
      ? worldLandmarks
      : landmarks2D;

    if (!Array.isArray(landmarks2D) || landmarks2D.length < 29 || !source3D) {
      this.pendingZone = null;
      this.pendingSinceMs = null;
      return {
        skipped: true,
        reason: 'no_pose',
        side: this.activeSide,
        indices: null,
        angle: this.smoothedAngle,
        state: this.state,
        phaseLabel: this.getPhaseLabel(),
        event: null,
      };
    }

    const leftIdx = this.detector.left;
    const rightIdx = this.detector.right;

    const leftVis = leftIdx.map((idx) => getVisibility(landmarks2D, worldLandmarks, idx));
    const rightVis = rightIdx.map((idx) => getVisibility(landmarks2D, worldLandmarks, idx));
    const leftSum = leftVis[0] + leftVis[1] + leftVis[2];
    const rightSum = rightVis[0] + rightVis[1] + rightVis[2];

    // Выбор стороны тела с гистерезисом
    if (!this.activeSide) {
      this.activeSide = rightSum > leftSum ? 'right' : 'left';
      this.switchStreak = 0;
    } else {
      const currentSum = this.activeSide === 'left' ? leftSum : rightSum;
      const otherSide = this.activeSide === 'left' ? 'right' : 'left';
      const otherSum = otherSide === 'left' ? leftSum : rightSum;

      if (otherSum >= currentSum + this.params.sideSwitchMargin) {
        this.switchStreak += 1;
        if (this.switchStreak >= this.params.sideSwitchFrames) {
          this.activeSide = otherSide;
          this.switchStreak = 0;
        }
      } else {
        this.switchStreak = 0;
      }
    }

    const indices = this.activeSide === 'left' ? leftIdx : rightIdx;
    const vis = this.activeSide === 'left' ? leftVis : rightVis;

    // Фильтрация шума по видимости суставов
    if (
      vis[1] < this.params.minVertexVisibility ||
      vis[0] < this.params.minOuterVisibility ||
      vis[2] < this.params.minOuterVisibility
    ) {
      this.pendingZone = null;
      this.pendingSinceMs = null;
      return {
        skipped: true,
        reason: 'low_visibility',
        side: this.activeSide,
        indices,
        angle: this.smoothedAngle,
        state: this.state,
        phaseLabel: this.getPhaseLabel(),
        event: null,
      };
    }

    const rawAngle = calculateAngle3D(
      source3D[indices[0]],
      source3D[indices[1]],
      source3D[indices[2]]
    );

    if (rawAngle === null) {
      return {
        skipped: true,
        reason: 'invalid_angle',
        side: this.activeSide,
        indices,
        angle: this.smoothedAngle,
        state: this.state,
        phaseLabel: this.getPhaseLabel(),
        event: null,
      };
    }

    // EMA сглаживание
    if (this.smoothedAngle === null) {
      this.smoothedAngle = rawAngle;
    } else {
      const a = this.params.emaAlpha;
      this.smoothedAngle = a * rawAngle + (1 - a) * this.smoothedAngle;
    }

    if (!countingActive) {
      this.pendingZone = null;
      this.pendingSinceMs = null;
      return {
        skipped: false,
        side: this.activeSide,
        indices,
        angle: this.smoothedAngle,
        state: this.state,
        phaseLabel: 'Подготовка',
        event: null,
      };
    }

    // Определение зоны гистерезиса
    let zone = 'MID';
    if (this.smoothedAngle < this.low) zone = 'FLEXED';
    else if (this.smoothedAngle > this.high) zone = 'EXTENDED';

    let event = null;

    if (zone === 'MID' || zone === this.state) {
      this.pendingZone = null;
      this.pendingSinceMs = null;
    } else {
      if (this.pendingZone !== zone) {
        this.pendingZone = zone;
        this.pendingSinceMs = timestampMs;
      }

      const dwellMs = timestampMs - this.pendingSinceMs;
      if (dwellMs >= this.params.phaseDwellMs) {
        if (this.state === 'INIT') {
          // Начальная фиксация состояния без ложного +1 на старте
          this.state = zone;
        } else if (this.state === 'EXTENDED' && zone === 'FLEXED') {
          this.state = 'FLEXED';
          event = 'phase';
        } else if (this.state === 'FLEXED' && zone === 'EXTENDED') {
          if (timestampMs - this.lastRepMs >= this.params.minRepIntervalMs) {
            this.state = 'EXTENDED';
            this.reps += 1;
            this.lastRepMs = timestampMs;
            event = 'rep';
          }
        }
        this.pendingZone = null;
        this.pendingSinceMs = null;
      }
    }

    return {
      skipped: false,
      side: this.activeSide,
      indices,
      angle: this.smoothedAngle,
      state: this.state,
      phaseLabel: this.getPhaseLabel(),
      event,
    };
  }
}
