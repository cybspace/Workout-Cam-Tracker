/**
 * Модальное окно выполнения подхода: режимы Камера / Таймер / Вручную,
 * счётчик повторений/секунд, чипы сторон (Л/П) и автозапуск отдыха после сохранения.
 */

import { sound } from './audio.js';
import { CameraTracker } from './camera.js';
import {
  DETECTORS,
  buildDayBlocks,
  computeNextStepAfterSave,
} from './config.js';
import {
  closeModal,
  hideInlineError,
  openModal,
  showInlineError,
  showToast,
} from './modal.js';
import { store } from './store.js';
import { telegram } from './telegram.js';
import { HoldTimer } from './timers.js';
import {
  getCardDoneCount,
  getCardShortName,
  getSelectedVariant,
  startRestBanner,
  stopRestBanner,
} from './ui-workout.js';
import { formatMMSS, parseMinTargetReps } from './utils.js';

let el = null;
let camera = null;
let holdTimer = null;
let flashTimeoutId = null;

const modalState = {
  open: false,
  card: null,
  item: null,
  mode: 'manual',
  count: 0,
  autoPrefilled: false,
  saving: false,
};

export function openSetModal(card) {
  if (!el || !card) return;
  const item = getSelectedVariant(card);
  modalState.open = true;
  modalState.card = card;
  modalState.item = item;
  modalState.count = 0;
  modalState.saving = false;

  el.modalExerciseTitle.textContent = item.exercise;
  const restPart = item.rest_sec ? ` • отдых ${item.rest_sec}с` : '';
  el.modalExerciseTarget.textContent = `Цель: ${item.target_sets} × ${item.target_reps || '—'}${restPart}`;
  if (item.notes) {
    el.modalExerciseNotes.textContent = item.notes;
    el.modalExerciseNotes.classList.remove('hidden');
  } else {
    el.modalExerciseNotes.classList.add('hidden');
  }

  el.setNoteInput.value = '';
  updateSideChipsActive();
  hideInlineError(el.cameraError);
  hideInlineError(el.saveError);

  let initialMode = item.default_mode || 'manual';
  if (initialMode === 'camera' && (!item.detector || item.detector === 'none')) {
    initialMode = 'manual';
  }

  const detectorKey = DETECTORS[item.detector] ? item.detector : 'squat';
  el.detectorSelect.value = detectorKey;
  applyDetectorToCamera(detectorKey);

  setCounterValue(0);
  modalState.autoPrefilled = false;
  switchModalMode(initialMode);
  updateCameraButtons();
  updateTimerButtons();

  openModal(el.setModal, () => closeSetModal());
}

export async function closeSetModal() {
  if (!modalState.open) return;
  await stopActiveCapture();
  modalState.open = false;
  modalState.card = null;
  modalState.item = null;
  closeModal(el.setModal);
}

async function stopActiveCapture() {
  if (camera?.isRunning()) {
    await camera.stop();
  }
  if (holdTimer?.isRunning()) {
    await holdTimer.stop();
  }
  updateCameraButtons();
  updateTimerButtons();
}

async function switchModalMode(mode) {
  await stopActiveCapture();
  modalState.mode = mode;

  for (const btn of el.modeTabs) {
    btn.classList.toggle('active', btn.dataset.mode === mode);
  }

  el.cameraPanel.classList.toggle('hidden', mode !== 'camera');
  el.timerPanel.classList.toggle('hidden', mode !== 'timer');
  el.counterUnit.textContent = mode === 'timer' ? 'секунд' : 'повторений';

  if (mode === 'manual') {
    if (modalState.count === 0 && modalState.item) {
      const minTarget = parseMinTargetReps(modalState.item.target_reps);
      if (minTarget > 0) {
        setCounterValue(minTarget, { isAutoPrefill: true });
      }
    }
  } else if (modalState.autoPrefilled) {
    setCounterValue(0);
  }

  if (mode === 'timer') {
    el.timerClock.textContent = formatMMSS(modalState.count);
    el.timerStateLabel.textContent = 'Готов к старту';
  }
}

function applyDetectorToCamera(detectorKey) {
  const item = modalState.item;
  const sameAsPlan = item && item.detector === detectorKey;
  const overrides = sameAsPlan
    ? {
        low: Number.isFinite(item.low_angle) ? item.low_angle : undefined,
        high: Number.isFinite(item.high_angle) ? item.high_angle : undefined,
      }
    : {};
  camera.setDetector(detectorKey, overrides);
}

function setCounterValue(val, { isAutoPrefill = false, syncInput = true } = {}) {
  const safe = Math.max(0, Math.min(999, Math.round(Number(val) || 0)));
  modalState.count = safe;
  modalState.autoPrefilled = Boolean(isAutoPrefill);
  if (syncInput) {
    el.counterValue.value = String(safe);
  }
  if (modalState.mode === 'timer' && !holdTimer.isRunning()) {
    el.timerClock.textContent = formatMMSS(safe);
  }
  el.btnSaveSet.disabled = modalState.saving || safe <= 0;
}

function updateCameraButtons() {
  const running = camera.isRunning();
  el.btnCameraToggle.textContent = running ? 'Стоп камеры' : 'Старт камеры';
  el.btnCameraToggle.className = running ? 'btn btn-danger' : 'btn btn-primary';
  el.btnCameraFlip.textContent = camera.getFacingMode() === 'user' ? '↺ Фронт' : '↺ Осн.';
}

function updateTimerButtons() {
  const running = holdTimer.isRunning();
  el.btnTimerStart.disabled = running;
  el.btnTimerStop.disabled = !running;
}

function triggerVisualFlash(kind) {
  const cls = kind === 'rep' ? 'flash-rep' : 'flash-phase';
  el.cameraStage.classList.remove('flash-phase', 'flash-rep');
  el.counterCard.classList.remove('flash-phase', 'flash-rep');
  void el.cameraStage.offsetWidth;
  el.cameraStage.classList.add(cls);
  el.counterCard.classList.add(cls);

  if (flashTimeoutId) clearTimeout(flashTimeoutId);
  flashTimeoutId = window.setTimeout(() => {
    el.cameraStage.classList.remove('flash-phase', 'flash-rep');
    el.counterCard.classList.remove('flash-phase', 'flash-rep');
  }, 260);
}

function toggleSideChip(sideChar) {
  const raw = el.setNoteInput.value.trim();
  const other = sideChar === 'Л' ? 'П' : 'Л';

  if (raw === sideChar) {
    el.setNoteInput.value = '';
  } else if (raw === other) {
    el.setNoteInput.value = sideChar;
  } else if (raw.startsWith(`${sideChar} — `)) {
    el.setNoteInput.value = raw.slice(4);
  } else if (raw.startsWith(`${other} — `)) {
    el.setNoteInput.value = `${sideChar} — ${raw.slice(4)}`;
  } else if (!raw) {
    el.setNoteInput.value = sideChar;
  } else {
    el.setNoteInput.value = `${sideChar} — ${raw}`;
  }
  updateSideChipsActive();
}

function updateSideChipsActive() {
  const raw = el.setNoteInput.value.trim();
  for (const chip of el.sideChips) {
    const tag = chip.dataset.sideChip;
    const isActive = raw === tag || raw.startsWith(`${tag} — `);
    chip.classList.toggle('active', isActive);
  }
}

async function handleSaveSet() {
  if (modalState.saving || modalState.count <= 0 || !modalState.item) return;

  sound.unlock();
  hideInlineError(el.saveError);
  await stopActiveCapture();

  modalState.saving = true;
  el.btnSaveSet.disabled = true;
  el.btnSaveSet.textContent = 'Сохранение…';

  const savedItem = modalState.item;
  const savedCard = modalState.card;
  const payload = {
    day: savedItem.day,
    exercise: savedItem.exercise,
    value: modalState.count,
    mode: modalState.mode,
    note: el.setNoteInput.value.trim(),
  };

  try {
    const result = await store.logSet(payload);

    if (!result.queued) {
      showToast(`Подход #${result.item.set_num} сохранён`);
    } else if (result.authError) {
      showToast('Подход сохранён локально — проверьте авторизацию');
    } else {
      showToast('Нет сети: подход добавлен в очередь Sync');
    }

    await closeSetModal();

    if (savedCard) {
      const settings = store.getSettings();
      const { counts } = store.getEffectiveTodayData();
      const blocks = buildDayBlocks(store.getState().plan, savedItem.day);
      const nextStep = computeNextStepAfterSave({
        blocks,
        savedCard,
        savedItem,
        settings,
        getCardDone: (c) => getCardDoneCount(c, counts),
        getCardTarget: (c) => getSelectedVariant(c).target_sets || 1,
        getCardShortName,
      });

      if (nextStep.workoutComplete) {
        stopRestBanner();
        showToast('Тренировка дня полностью выполнена!');
      } else if (settings.autoRestEnabled && nextStep.restSec > 0) {
        startRestBanner(nextStep.restSec, nextStep.restLabel, {
          nextCard: nextStep.nextCard,
          nextButtonText: nextStep.nextButtonText,
        });
      }
    }
  } catch (err) {
    showInlineError(el.saveError, err?.message || 'Не удалось сохранить подход');
  } finally {
    modalState.saving = false;
    el.btnSaveSet.textContent = 'Сохранить подход';
    el.btnSaveSet.disabled = modalState.count <= 0;
  }
}

export function initSetModalUi() {
  el = {
    setModal: document.getElementById('setModal'),
    btnCloseSetModal: document.getElementById('btnCloseSetModal'),
    modalExerciseTitle: document.getElementById('modalExerciseTitle'),
    modalExerciseTarget: document.getElementById('modalExerciseTarget'),
    modalExerciseNotes: document.getElementById('modalExerciseNotes'),
    modeTabs: Array.from(document.querySelectorAll('.mode-tab')),

    cameraPanel: document.getElementById('cameraPanel'),
    cameraStage: document.getElementById('cameraStage'),
    cameraVideo: document.getElementById('cameraVideo'),
    cameraCanvas: document.getElementById('cameraCanvas'),
    hudStatus: document.getElementById('hudStatus'),
    hudSide: document.getElementById('hudSide'),
    hudDelegate: document.getElementById('hudDelegate'),
    hudAngle: document.getElementById('hudAngle'),
    hudThresholds: document.getElementById('hudThresholds'),
    cameraCountdownOverlay: document.getElementById('cameraCountdownOverlay'),
    cameraError: document.getElementById('cameraError'),
    btnCameraToggle: document.getElementById('btnCameraToggle'),
    btnCameraFlip: document.getElementById('btnCameraFlip'),
    detectorSelect: document.getElementById('detectorSelect'),

    timerPanel: document.getElementById('timerPanel'),
    timerDisplayCard: document.getElementById('timerDisplayCard'),
    timerStateLabel: document.getElementById('timerStateLabel'),
    timerClock: document.getElementById('timerClock'),
    btnTimerStart: document.getElementById('btnTimerStart'),
    btnTimerStop: document.getElementById('btnTimerStop'),

    counterCard: document.getElementById('counterCard'),
    counterValue: document.getElementById('counterValue'),
    counterUnit: document.getElementById('counterUnit'),
    btnCountMinus: document.getElementById('btnCountMinus'),
    btnCountPlus: document.getElementById('btnCountPlus'),
    btnCountMinus5: document.getElementById('btnCountMinus5'),
    btnCountPlus5: document.getElementById('btnCountPlus5'),
    setNoteInput: document.getElementById('setNoteInput'),
    sideChips: Array.from(document.querySelectorAll('[data-side-chip]')),
    saveError: document.getElementById('saveError'),
    btnResetCounter: document.getElementById('btnResetCounter'),
    btnSaveSet: document.getElementById('btnSaveSet'),
  };

  camera = new CameraTracker({
    videoEl: el.cameraVideo,
    canvasEl: el.cameraCanvas,
    onStatus: ({ statusText, delegate, angle, side, low, high }) => {
      el.hudStatus.textContent = statusText;
      el.hudSide.textContent = side;
      el.hudDelegate.textContent = delegate;
      el.hudAngle.textContent = angle !== null ? `${angle}°` : '—°';
      el.hudThresholds.textContent = `(${low}°/${high}°)`;
    },
    onPhase: () => {
      triggerVisualFlash('phase');
      telegram.haptic('light');
    },
    onRep: () => {
      setCounterValue(modalState.count + 1);
      triggerVisualFlash('rep');
      telegram.haptic('success');
    },
    onCountdown: (sec) => {
      if (sec > 0) {
        el.cameraCountdownOverlay.textContent = String(sec);
        el.cameraCountdownOverlay.classList.remove('hidden');
      } else {
        el.cameraCountdownOverlay.classList.add('hidden');
      }
    },
    onError: (msg) => {
      showInlineError(el.cameraError, msg);
      updateCameraButtons();
    },
    onStopped: () => {
      updateCameraButtons();
    },
  });

  holdTimer = new HoldTimer({
    onPrepTick: (secLeft) => {
      el.timerStateLabel.textContent = `Приготовьтесь: ${secLeft} с`;
      el.timerClock.textContent = `00:0${secLeft}`;
      telegram.haptic('selection');
    },
    onRunTick: (elapsedSec) => {
      el.timerStateLabel.textContent = 'Идёт удержание';
      el.timerClock.textContent = formatMMSS(elapsedSec);
      setCounterValue(elapsedSec);
    },
    onMarker: () => {
      el.timerDisplayCard.classList.add('flash-marker');
      telegram.haptic('light');
      window.setTimeout(() => el.timerDisplayCard.classList.remove('flash-marker'), 350);
    },
    onStateChange: (phase) => {
      el.timerDisplayCard.classList.toggle('prep', phase === 'prep');
      el.timerDisplayCard.classList.toggle('running', phase === 'running');
      if (phase === 'idle') {
        el.timerStateLabel.textContent = modalState.count > 0 ? 'Остановлено' : 'Готов к старту';
      }
      updateTimerButtons();
    },
  });

  el.btnCloseSetModal.addEventListener('click', () => closeSetModal());
  document.querySelectorAll('[data-close-modal="set"]').forEach((node) => {
    node.addEventListener('click', () => closeSetModal());
  });

  for (const tab of el.modeTabs) {
    tab.addEventListener('click', () => switchModalMode(tab.dataset.mode));
  }

  el.btnCameraToggle.addEventListener('click', async () => {
    sound.unlock();
    hideInlineError(el.cameraError);
    if (camera.isRunning()) {
      await camera.stop();
    } else {
      el.btnCameraToggle.disabled = true;
      el.btnCameraToggle.textContent = 'Запуск…';
      await camera.start(store.getSettings().cameraStartDelaySec);
      el.btnCameraToggle.disabled = false;
      updateCameraButtons();
    }
  });

  el.btnCameraFlip.addEventListener('click', async () => {
    sound.unlock();
    hideInlineError(el.cameraError);
    await camera.toggleFacingMode(0);
    updateCameraButtons();
  });

  el.detectorSelect.addEventListener('change', () => {
    applyDetectorToCamera(el.detectorSelect.value);
  });

  el.btnTimerStart.addEventListener('click', async () => {
    sound.unlock();
    setCounterValue(0);
    await holdTimer.start(5);
  });

  el.btnTimerStop.addEventListener('click', async () => {
    await holdTimer.stop();
  });

  el.btnCountMinus.addEventListener('click', () => {
    telegram.haptic('selection');
    setCounterValue(modalState.count - 1);
  });
  el.btnCountPlus.addEventListener('click', () => {
    telegram.haptic('selection');
    setCounterValue(modalState.count + 1);
  });
  el.btnCountMinus5.addEventListener('click', () => {
    telegram.haptic('selection');
    setCounterValue(modalState.count - 5);
  });
  el.btnCountPlus5.addEventListener('click', () => {
    telegram.haptic('selection');
    setCounterValue(modalState.count + 5);
  });
  el.counterValue.addEventListener('focus', () => {
    el.counterValue.select();
  });
  el.counterValue.addEventListener('input', () => {
    const raw = el.counterValue.value.trim();
    if (raw === '') {
      setCounterValue(0, { syncInput: false });
      return;
    }
    const parsed = parseInt(raw, 10);
    setCounterValue(Number.isFinite(parsed) ? parsed : 0, { syncInput: false });
  });
  el.counterValue.addEventListener('blur', () => {
    setCounterValue(modalState.count, { syncInput: true });
  });
  el.btnResetCounter.addEventListener('click', async () => {
    if (holdTimer.isRunning()) await holdTimer.stop();
    camera.resetFsm();
    setCounterValue(0);
    el.timerClock.textContent = '00:00';
    el.timerStateLabel.textContent = 'Готов к старту';
  });
  el.btnSaveSet.addEventListener('click', () => handleSaveSet());

  for (const chip of el.sideChips) {
    chip.addEventListener('click', () => toggleSideChip(chip.dataset.sideChip));
  }
  el.setNoteInput.addEventListener('input', () => updateSideChipsActive());
}
