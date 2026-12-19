/**
 * Модальное окно настроек: Dual-Mode авторизация (Telegram HMAC без токена / PWA API Token),
 * параметры звука, камеры, отдыха и генерация безопасных ссылок (#setup=... и ?api=...).
 */

import { sound } from './audio.js';
import { buildBotFatherLink, buildPwaSetupLink } from './config.js';
import {
  closeModal,
  hideInlineError,
  openModal,
  showInlineError,
  showToast,
} from './modal.js';
import { store } from './store.js';
import { telegram } from './telegram.js';
import { isValidGasUrl } from './utils.js';

let el = null;

export function openSettingsModal() {
  if (!el) return;
  const s = store.getSettings();
  const hasTgAuth = telegram.hasAuth();
  const tgUser = telegram.getUser();

  el.inputApiUrl.value = s.apiUrl || '';
  el.inputToken.value = s.token || '';
  el.inputToken.type = 'password';
  el.inputSoundEnabled.checked = Boolean(s.soundEnabled);
  el.inputCameraDelay.value = String(s.cameraStartDelaySec);
  el.inputAutoRest.checked = Boolean(s.autoRestEnabled);
  el.inputRestSet.value = String(s.restSetSec);
  el.inputRestExercise.value = String(s.restExerciseSec);

  // В Telegram Mini App токен не нужен (авторизация по HMAC initData)
  el.tokenFieldWrap.classList.toggle('hidden', hasTgAuth);
  el.inputToken.required = !hasTgAuth;
  el.btnCopySetupLink.classList.toggle('hidden', hasTgAuth);

  if (hasTgAuth) {
    const userLabel = tgUser
      ? `${tgUser.first_name || 'Пользователь'} (ID: ${tgUser.id})`
      : 'активна';
    el.settingsAuthBadge.textContent = `Telegram Mini App: вход по подписи (${userLabel}). API Token не требуется.`;
    el.settingsAuthBadge.className = 'auth-mode-badge tma';
  } else {
    el.settingsAuthBadge.textContent = 'Режим автономной PWA: авторизация по API Token.';
    el.settingsAuthBadge.className = 'auth-mode-badge pwa';
  }

  hideInlineError(el.settingsError);
  openModal(el.settingsModal, () => closeSettingsModal());
}

export function closeSettingsModal() {
  if (!el) return;
  closeModal(el.settingsModal);
}

async function handleSaveSettings(event) {
  event.preventDefault();
  hideInlineError(el.settingsError);

  const apiUrl = el.inputApiUrl.value.trim();
  const token = el.inputToken.value.trim();
  const hasTgAuth = telegram.hasAuth();

  if (!apiUrl) {
    showInlineError(el.settingsError, 'Укажите Apps Script Web App URL');
    return;
  }
  if (!isValidGasUrl(apiUrl)) {
    showInlineError(
      el.settingsError,
      'URL должен иметь вид https://script.google.com/macros/s/.../exec'
    );
    return;
  }
  if (!hasTgAuth && !token) {
    showInlineError(el.settingsError, 'Укажите API Token (сгенерированный через initApiToken() в Code.gs)');
    return;
  }

  const next = store.updateSettings({
    apiUrl,
    token: hasTgAuth ? store.getSettings().token : token,
    soundEnabled: el.inputSoundEnabled.checked,
    cameraStartDelaySec: Number(el.inputCameraDelay.value) || 0,
    autoRestEnabled: el.inputAutoRest.checked,
    restSetSec: Math.max(5, Number(el.inputRestSet.value) || 90),
    restExerciseSec: Math.max(5, Number(el.inputRestExercise.value) || 45),
  });

  sound.setEnabled(next.soundEnabled);
  closeSettingsModal();

  if (store.getState().queue.length > 0) {
    await store.flushQueue();
  }
  const res = await store.refresh({ force: true });
  if (res.ok) {
    showToast('Подключение проверено, план загружен');
  } else if (res.error) {
    showToast(res.error.message);
  }
}

async function copyToClipboard(text, successMsg, promptLabel) {
  try {
    await navigator.clipboard.writeText(text);
    showToast(successMsg);
  } catch {
    window.prompt(promptLabel, text);
  }
}

export function initSettingsUi() {
  el = {
    settingsModal: document.getElementById('settingsModal'),
    btnCloseSettings: document.getElementById('btnCloseSettings'),
    settingsForm: document.getElementById('settingsForm'),
    settingsAuthBadge: document.getElementById('settingsAuthBadge'),
    tokenFieldWrap: document.getElementById('tokenFieldWrap'),
    inputApiUrl: document.getElementById('inputApiUrl'),
    inputToken: document.getElementById('inputToken'),
    btnPasteUrl: document.getElementById('btnPasteUrl'),
    btnToggleToken: document.getElementById('btnToggleToken'),
    inputSoundEnabled: document.getElementById('inputSoundEnabled'),
    inputCameraDelay: document.getElementById('inputCameraDelay'),
    inputAutoRest: document.getElementById('inputAutoRest'),
    inputRestSet: document.getElementById('inputRestSet'),
    inputRestExercise: document.getElementById('inputRestExercise'),
    btnCopySetupLink: document.getElementById('btnCopySetupLink'),
    btnCopyBotLink: document.getElementById('btnCopyBotLink'),
    settingsError: document.getElementById('settingsError'),
  };

  el.btnCloseSettings.addEventListener('click', () => closeSettingsModal());
  document.querySelectorAll('[data-close-modal="settings"]').forEach((node) => {
    node.addEventListener('click', () => closeSettingsModal());
  });

  el.settingsForm.addEventListener('submit', (e) => handleSaveSettings(e));

  el.btnToggleToken.addEventListener('click', () => {
    el.inputToken.type = el.inputToken.type === 'password' ? 'text' : 'password';
  });

  el.btnPasteUrl.addEventListener('click', async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (text) el.inputApiUrl.value = text.trim();
    } catch {
      showToast('Вставьте URL вручную через долгое нажатие');
    }
  });

  el.btnCopySetupLink.addEventListener('click', async () => {
    const apiUrl = el.inputApiUrl.value.trim();
    const token = el.inputToken.value.trim();
    if (!isValidGasUrl(apiUrl) || !token) {
      showToast('Сначала заполните корректный GAS URL и API Token');
      return;
    }
    const setupUrl = buildPwaSetupLink(apiUrl, token);
    await copyToClipboard(
      setupUrl,
      'Безопасная ссылка (#setup=...) скопирована',
      'Скопируйте инвайт-ссылку для открытия на iPhone:'
    );
  });

  el.btnCopyBotLink.addEventListener('click', async () => {
    const apiUrl = el.inputApiUrl.value.trim();
    if (!isValidGasUrl(apiUrl)) {
      showToast('Сначала заполните корректный Apps Script Web App URL');
      return;
    }
    const botUrl = buildBotFatherLink(apiUrl);
    await copyToClipboard(
      botUrl,
      'URL для @BotFather (?api=...) скопирован',
      'Скопируйте URL для настройки Web App в @BotFather:'
    );
  });
}
