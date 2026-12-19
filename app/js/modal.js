/**
 * Менеджер модальных окон (интеграция с Telegram BackButton), toast-уведомления,
 * inline-ошибки и нативный confirm().
 */

import { telegram } from './telegram.js';

const openModals = [];
let toastTimeoutId = null;

function syncBackButtonAndScroll() {
  const top = openModals[openModals.length - 1];
  if (top) {
    document.body.style.overflow = 'hidden';
    telegram.setBackButton(() => top.onRequestClose());
  } else {
    document.body.style.overflow = '';
    telegram.setBackButton(null);
  }
}

export function openModal(modalEl, onRequestClose) {
  if (!modalEl) return;
  modalEl.classList.remove('hidden');
  const existingIdx = openModals.findIndex((m) => m.el === modalEl);
  if (existingIdx !== -1) {
    openModals.splice(existingIdx, 1);
  }
  openModals.push({ el: modalEl, onRequestClose });
  syncBackButtonAndScroll();
}

export function closeModal(modalEl) {
  if (!modalEl) return;
  modalEl.classList.add('hidden');
  const idx = openModals.findIndex((m) => m.el === modalEl);
  if (idx !== -1) {
    openModals.splice(idx, 1);
  }
  syncBackButtonAndScroll();
}

export function showToast(message, durationMs = 2800) {
  const toastEl = document.getElementById('toast');
  if (!toastEl) return;
  toastEl.textContent = String(message || '');
  toastEl.classList.remove('hidden');
  if (toastTimeoutId) clearTimeout(toastTimeoutId);
  toastTimeoutId = window.setTimeout(() => {
    toastEl.classList.add('hidden');
  }, durationMs);
}

export function showInlineError(node, message) {
  if (!node) return;
  node.textContent = String(message || '');
  node.classList.remove('hidden');
}

export function hideInlineError(node) {
  if (!node) return;
  node.textContent = '';
  node.classList.add('hidden');
}

export function confirmDialog(message) {
  return telegram.confirm(message);
}
