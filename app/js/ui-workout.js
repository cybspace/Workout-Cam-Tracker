/**
 * Главный экран: статус-бар, очередь Sync, отклонённые операции, таймер отдыха,
 * вкладки дней, карточки упражнений/групп/кругов и блок «Сегодня записано».
 */

import { sound } from './audio.js';
import {
  MODE_LABELS,
  buildDayBlocks,
  buildDayCards,
  getCircuitStats,
} from './config.js';
import { confirmDialog, showToast } from './modal.js';
import { store } from './store.js';
import { telegram } from './telegram.js';
import { RestTimer } from './timers.js';
import {
  escapeHtml,
  formatMMSS,
  getShortExerciseName,
  pluralizeSets,
} from './utils.js';

let el = null;
let restTimer = null;
let pendingNextCardKey = null;
let onOpenSetModalCb = () => {};
let onOpenSettingsModalCb = () => {};

export function getSelectedVariant(card) {
  if (!card.isGroup || card.items.length === 1) return card.items[0];
  const savedExercise = store.getState().selectedVariants[card.key];
  const found = card.items.find((it) => it.exercise === savedExercise);
  return found || card.items[0];
}

export function getCardDoneCount(card, counts) {
  let sum = 0;
  for (const item of card.items) {
    sum += Number(counts[item.exercise] || 0);
  }
  return sum;
}

export function getCardShortName(card) {
  return getShortExerciseName(getSelectedVariant(card).exercise);
}

function findCardByKey(cardKey) {
  const { plan, activeDay } = store.getState();
  const cards = buildDayCards(plan, activeDay);
  return cards.find((c) => c.key === cardKey) || null;
}

export function startRestBanner(seconds, label, { nextCard = null, nextButtonText = '' } = {}) {
  if (!restTimer) return;
  restTimer.start(seconds, label);
  setRestNextButton(nextCard, nextButtonText);
}

export function stopRestBanner() {
  if (!restTimer) return;
  restTimer.stop();
}

function setRestNextButton(card, buttonText) {
  if (!card || !buttonText) {
    clearRestNextButton();
    return;
  }
  pendingNextCardKey = card.key;
  el.btnRestNext.textContent = buttonText;
  el.btnRestNext.classList.remove('hidden');
}

function clearRestNextButton() {
  pendingNextCardKey = null;
  el.btnRestNext.textContent = '';
  el.btnRestNext.classList.add('hidden');
}

/* ==================== Рендер ==================== */

export function renderWorkoutScreen() {
  if (!el) return;
  const state = store.getState();
  renderQuickRestLabels(state);
  renderStatusAndSync(state);
  renderFailedOpsBanner(state);
  renderDayTabs(state);
  renderExercises(state);
  renderTodayLogs();
}

function renderQuickRestLabels(state) {
  el.quickRestExerciseLabel.textContent = `${state.settings.restExerciseSec}с`;
  el.quickRestSetLabel.textContent = `${state.settings.restSetSec}с`;
}

function renderStatusAndSync(state) {
  el.statusBar.className = `status-bar ${state.statusKind}`;
  el.statusText.textContent = state.statusMessage;

  const queueSize = state.queue.length;
  el.syncCount.textContent = String(queueSize);
  el.btnSync.classList.toggle('hidden', queueSize === 0);
  el.btnSync.disabled = state.syncing;
  el.btnRefresh.disabled = state.refreshing;
}

function renderFailedOpsBanner(state) {
  const count = state.failedOps.length;
  el.failedOpsBanner.classList.toggle('hidden', count === 0);
  if (count > 0) {
    const firstMsg = state.failedOps[0]?.message || 'некорректные данные';
    el.failedOpsText.textContent = `Отклонено сервером: ${count} (${firstMsg})`;
  }
}

function renderDayTabs(state) {
  const days = [];
  for (const item of state.plan) {
    if (!days.includes(item.day)) days.push(item.day);
  }

  if (!days.length) {
    el.dayTabs.innerHTML = '';
    const showEmpty = !store.isConfigured();
    el.emptySetup.classList.toggle('hidden', !showEmpty);
    if (showEmpty && el.emptySetupDesc) {
      el.emptySetupDesc.textContent = telegram.hasAuth()
        ? 'Укажите Web App URL вашего Google Apps Script в настройках (⚙) — авторизация выполнится автоматически через Telegram.'
        : 'Укажите Web App URL и API Token вашего Google Apps Script в настройках (⚙), чтобы загрузить программу тренировок.';
    }
    return;
  }

  el.emptySetup.classList.add('hidden');

  el.dayTabs.innerHTML = days
    .map((day) => {
      const active = day === state.activeDay ? 'active' : '';
      return `<button class="day-tab ${active}" type="button" data-day="${escapeHtml(day)}">${escapeHtml(day)}</button>`;
    })
    .join('');
}

function renderCardHtml(card, counts, { stepNumber = null, isNext = false } = {}) {
  const activeItem = getSelectedVariant(card);
  const done = getCardDoneCount(card, counts);
  const target = activeItem.target_sets || 1;
  const isDone = done >= target;
  const modeClass = activeItem.default_mode;
  const modeLabel = MODE_LABELS[activeItem.default_mode] || activeItem.default_mode;
  const restInfo = activeItem.rest_sec ? ` • отдых ${activeItem.rest_sec}с` : '';
  const stepHtml =
    stepNumber !== null
      ? `<div class="step-row"><span class="step-badge">${stepNumber}</span>${
          card.isGroup ? `<span class="card-group-kicker">${escapeHtml(card.group)}</span>` : ''
        }${isNext ? '<span class="next-pill">• Следующее</span>' : ''}</div>`
      : card.isGroup
      ? `<span class="card-group-kicker">${escapeHtml(card.group)}</span>`
      : '';
  const cardStateClasses = `${isDone ? 'completed' : ''} ${isNext ? 'is-next' : ''}`.trim();

  if (!card.isGroup) {
    return `
      <article class="exercise-card clickable ${cardStateClasses}" data-open-card-key="${escapeHtml(card.key)}">
        <div class="card-top">
          <div class="card-titles">
            ${stepHtml}
            <h3 class="card-title">${escapeHtml(activeItem.exercise)}</h3>
          </div>
          <span class="progress-badge ${isDone ? 'done' : ''}">${done} / ${target}</span>
        </div>
        <div class="card-meta">
          <span>${escapeHtml(`${target} × ${activeItem.target_reps || '—'}`)}${escapeHtml(restInfo)}</span>
          <span class="mode-pill ${escapeHtml(modeClass)}">${escapeHtml(modeLabel)}</span>
        </div>
        ${activeItem.notes ? `<div class="card-note">${escapeHtml(activeItem.notes)}</div>` : ''}
      </article>
    `;
  }

  const variantsHtml = card.items
    .map((variant) => {
      const isSelected = variant.exercise === activeItem.exercise;
      const vDone = counts[variant.exercise] || 0;
      const shortTitle = getShortExerciseName(variant.exercise);
      const countSuffix = vDone > 0 ? ` (${vDone})` : '';
      return `
        <button
          class="variant-btn ${isSelected ? 'active' : ''}"
          type="button"
          data-select-variant-key="${escapeHtml(card.key)}"
          data-exercise="${escapeHtml(variant.exercise)}"
        >${escapeHtml(shortTitle + countSuffix)}</button>
      `;
    })
    .join('');

  return `
    <article class="exercise-card ${cardStateClasses}">
      <div class="card-top">
        <div class="card-titles">
          ${stepHtml}
          <h3 class="card-title">${escapeHtml(activeItem.exercise)}</h3>
        </div>
        <span class="progress-badge ${isDone ? 'done' : ''}">${done} / ${target}</span>
      </div>
      <div class="variant-switcher">${variantsHtml}</div>
      <div class="card-meta">
        <span>${escapeHtml(`${target} × ${activeItem.target_reps || '—'}`)}${escapeHtml(restInfo)}</span>
        <span class="mode-pill ${escapeHtml(modeClass)}">${escapeHtml(modeLabel)}</span>
      </div>
      ${activeItem.notes ? `<div class="card-note">${escapeHtml(activeItem.notes)}</div>` : ''}
      <div class="card-footer-action">
        <button class="btn btn-primary btn-sm" type="button" data-open-card-key="${escapeHtml(card.key)}">Начать подход</button>
      </div>
    </article>
  `;
}

function renderExercises(state) {
  if (!state.plan.length || !state.activeDay) {
    el.exerciseList.innerHTML = '';
    return;
  }

  const { counts } = store.getEffectiveTodayData();
  const blocks = buildDayBlocks(state.plan, state.activeDay);
  const getDone = (c) => getCardDoneCount(c, counts);
  const getTarget = (c) => getSelectedVariant(c).target_sets || 1;

  let highlightedCircuitFound = false;

  el.exerciseList.innerHTML = blocks
    .map((block) => {
      if (!block.isCircuit) {
        return renderCardHtml(block.cards[0], counts);
      }

      const stats = getCircuitStats(block, getDone, getTarget);
      const highlightNextKey =
        !stats.allDone && !highlightedCircuitFound && stats.nextCard ? stats.nextCard.key : null;
      if (!stats.allDone) {
        highlightedCircuitFound = true;
      }

      const cardsHtml = block.cards
        .map((card, idx) =>
          renderCardHtml(card, counts, {
            stepNumber: idx + 1,
            isNext: card.key === highlightNextKey,
          })
        )
        .join('');

      return `
        <section class="circuit-block ${stats.allDone ? 'completed' : ''}">
          <div class="circuit-header">
            <div class="circuit-title-wrap">
              <h3 class="circuit-title">${escapeHtml(block.circuit)}</h3>
              <span class="circuit-sub">${state.settings.restExerciseSec}с между упр. • ${state.settings.restSetSec}с между кругами</span>
            </div>
            <span class="progress-badge ${stats.allDone ? 'done' : ''}">Круг ${stats.completedRounds} / ${stats.maxRounds}</span>
          </div>
          <div class="circuit-cards">${cardsHtml}</div>
        </section>
      `;
    })
    .join('');
}

function renderTodayLogs() {
  const { logs } = store.getEffectiveTodayData();
  el.todaySummary.textContent = `${logs.length} ${pluralizeSets(logs.length)}`;

  if (!logs.length) {
    el.todayLogsList.innerHTML = `<div class="log-empty">Сегодня подходов пока нет</div>`;
    return;
  }

  el.todayLogsList.innerHTML = logs
    .map((entry) => {
      const unit = entry.mode === 'timer' ? 'сек' : 'повт.';
      const timeShort = String(entry.timestamp || '').slice(11, 16) || '—';
      const modeLabel = MODE_LABELS[entry.mode] || entry.mode;
      const queuedHtml = entry.queued ? `<span class="queued-badge">Очередь</span>` : '';
      const noteHtml = entry.note ? `<span>• ${escapeHtml(entry.note)}</span>` : '';
      const deleteBtnHtml = entry.event_id
        ? `<button class="btn-delete-log" type="button" data-delete-event="${escapeHtml(entry.event_id)}" title="Удалить запись" aria-label="Удалить запись">✕</button>`
        : '';

      return `
        <div class="log-item ${entry.queued ? 'queued' : ''}">
          <div class="log-main">
            <div class="log-title">${escapeHtml(entry.exercise)}</div>
            <div class="log-sub">
              <span>${escapeHtml(timeShort)}</span>
              <span>• #${escapeHtml(entry.set_num)}</span>
              <span>• ${escapeHtml(modeLabel)}</span>
              ${noteHtml}
              ${queuedHtml}
            </div>
          </div>
          <div class="log-right">
            <span class="log-val">${escapeHtml(entry.value)} ${unit}</span>
            ${deleteBtnHtml}
          </div>
        </div>
      `;
    })
    .join('');
}

/* ==================== Обработчики действий ==================== */

async function handleManualRefresh() {
  if (!store.isConfigured()) {
    onOpenSettingsModalCb();
    return;
  }
  if (store.getState().queue.length > 0) {
    await store.flushQueue();
  }
  const res = await store.refresh({ force: true });
  if (res.ok) {
    showToast('План и прогресс обновлены');
  } else if (res.error) {
    showToast(`Не удалось обновить: ${res.error.message}`);
  }
}

async function handleManualSync() {
  if (!store.isConfigured()) {
    showToast('Сначала настройте подключение (⚙)');
    onOpenSettingsModalCb();
    return;
  }

  const res = await store.flushQueue();
  if (res.skipped) return;

  if (res.authError) {
    showToast(res.error?.message || 'Ошибка авторизации — проверьте настройки');
    return;
  }

  if (res.failed > 0) {
    showToast(`Отправлено: ${res.sent}, отклонено сервером: ${res.failed}`);
  } else if (res.remaining === 0) {
    showToast(`Отправлено из очереди: ${res.sent}`);
    await store.refresh({ force: false });
  } else {
    showToast(`Отправлено: ${res.sent}, осталось в очереди: ${res.remaining}`);
  }
}

async function handleDeleteLog(eventId) {
  const confirmed = await confirmDialog('Удалить эту запись подхода?');
  if (!confirmed) return;

  try {
    const res = await store.deleteSet(eventId);
    if (res.localOnly) {
      showToast('Запись удалена из очереди');
    } else if (res.queued) {
      showToast('Нет сети: удаление добавлено в очередь Sync');
    } else {
      showToast('Запись удалена из таблицы');
    }
  } catch (err) {
    showToast(`Ошибка удаления: ${err?.message || 'нет связи'}`);
  }
}

/* ==================== Инициализация ==================== */

export function initWorkoutUi({ onOpenSetModal, onOpenSettingsModal }) {
  onOpenSetModalCb = onOpenSetModal || (() => {});
  onOpenSettingsModalCb = onOpenSettingsModal || (() => {});

  el = {
    btnSync: document.getElementById('btnSync'),
    syncCount: document.getElementById('syncCount'),
    btnRefresh: document.getElementById('btnRefresh'),
    btnSettings: document.getElementById('btnSettings'),
    statusBar: document.getElementById('statusBar'),
    statusText: document.getElementById('statusText'),
    failedOpsBanner: document.getElementById('failedOpsBanner'),
    failedOpsText: document.getElementById('failedOpsText'),
    btnClearFailedOps: document.getElementById('btnClearFailedOps'),

    restBanner: document.getElementById('restBanner'),
    restLabel: document.getElementById('restLabel'),
    restTime: document.getElementById('restTime'),
    restProgressFill: document.getElementById('restProgressFill'),
    btnRestMinus: document.getElementById('btnRestMinus'),
    btnRestPlus: document.getElementById('btnRestPlus'),
    btnRestStop: document.getElementById('btnRestStop'),
    btnRestNext: document.getElementById('btnRestNext'),
    quickRestExerciseLabel: document.getElementById('quickRestExerciseLabel'),
    quickRestSetLabel: document.getElementById('quickRestSetLabel'),

    dayTabs: document.getElementById('dayTabs'),
    emptySetup: document.getElementById('emptySetup'),
    emptySetupDesc: document.getElementById('emptySetupDesc'),
    btnOpenSetup: document.getElementById('btnOpenSetup'),
    exerciseList: document.getElementById('exerciseList'),
    todaySummary: document.getElementById('todaySummary'),
    todayLogsList: document.getElementById('todayLogsList'),
  };

  restTimer = new RestTimer({
    onTick: ({ remainingSec, totalSec, label, warn, completed, overdueSec }) => {
      el.restBanner.classList.remove('hidden');
      el.restBanner.classList.toggle('warn', Boolean(warn) && !completed);
      el.restBanner.classList.toggle('done', completed);
      el.restLabel.textContent = completed ? `${label} — готово!` : label;
      el.restTime.textContent = completed
        ? overdueSec > 0
          ? `+${formatMMSS(overdueSec)}`
          : '00:00'
        : formatMMSS(remainingSec);

      const ratio = completed ? 1 : Math.max(0, Math.min(1, remainingSec / Math.max(1, totalSec)));
      el.restProgressFill.style.width = `${Math.round(ratio * 100)}%`;
    },
    onWarn: () => {
      telegram.haptic('warning');
    },
    onDone: ({ label }) => {
      telegram.haptic('success');
      telegram.haptic('heavy');
      showToast(`${label}: время вышло!`);
    },
    onStop: () => {
      el.restBanner.classList.add('hidden');
      el.restBanner.classList.remove('warn', 'done');
      clearRestNextButton();
    },
  });

  el.btnRefresh.addEventListener('click', () => handleManualRefresh());
  el.btnSync.addEventListener('click', () => handleManualSync());
  el.btnSettings.addEventListener('click', () => onOpenSettingsModalCb());
  el.btnOpenSetup.addEventListener('click', () => onOpenSettingsModalCb());
  el.btnClearFailedOps.addEventListener('click', () => {
    store.clearFailedOps();
    showToast('Список отклонённых операций очищен');
  });

  el.btnRestMinus.addEventListener('click', () => {
    sound.unlock();
    restTimer.adjust(-15);
  });
  el.btnRestPlus.addEventListener('click', () => {
    sound.unlock();
    restTimer.adjust(15);
  });
  el.btnRestStop.addEventListener('click', () => restTimer.stop());
  el.btnRestNext.addEventListener('click', async () => {
    sound.unlock();
    const targetKey = pendingNextCardKey;
    await restTimer.stop();
    if (!targetKey) return;
    const nextCard = findCardByKey(targetKey);
    if (nextCard) onOpenSetModalCb(nextCard);
  });

  document.querySelectorAll('[data-quick-rest]').forEach((btn) => {
    btn.addEventListener('click', () => {
      sound.unlock();
      clearRestNextButton();
      const s = store.getSettings();
      if (btn.dataset.quickRest === 'exercise') {
        restTimer.start(s.restExerciseSec, 'Отдых между упражнениями');
      } else {
        restTimer.start(s.restSetSec, 'Отдых между кругами / подходами');
      }
    });
  });

  el.dayTabs.addEventListener('click', (e) => {
    const tab = e.target.closest('[data-day]');
    if (!tab) return;
    store.setActiveDay(tab.dataset.day);
  });

  el.exerciseList.addEventListener('click', (e) => {
    const variantBtn = e.target.closest('[data-select-variant-key]');
    if (variantBtn) {
      e.stopPropagation();
      const card = findCardByKey(variantBtn.dataset.selectVariantKey);
      if (!card) return;
      store.setSelectedVariant(card.key, variantBtn.dataset.exercise);
      return;
    }

    const openTarget = e.target.closest('[data-open-card-key]');
    if (!openTarget) return;
    const card = findCardByKey(openTarget.dataset.openCardKey);
    if (card) onOpenSetModalCb(card);
  });

  el.todayLogsList.addEventListener('click', (e) => {
    const delBtn = e.target.closest('[data-delete-event]');
    if (!delBtn) return;
    handleDeleteLog(delBtn.dataset.deleteEvent);
  });

  store.subscribe(() => renderWorkoutScreen());
}
