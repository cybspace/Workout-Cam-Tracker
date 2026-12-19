/**
 * Точка входа (Instant Boot):
 * 1. Регистрация Service Worker (updateViaCache: 'none' + reg.update()).
 * 2. await telegram.init() — строго первым шагом (до чтения настроек и первого запроса).
 * 3. Применение deep links (?api=... и #setup=...).
 * 4. Мгновенный рендер из localStorage-кэша.
 * 5. Мягкий мерж несекретных UI-настроек из Telegram CloudStorage.
 * 6. Выгрузка офлайн-очереди (flushQueue) -> лёгкий refresh({ force: false }) с knownRev.
 */

import { sound } from './audio.js';
import { showToast } from './modal.js';
import { store } from './store.js';
import { telegram } from './telegram.js';
import { initSetModalUi, openSetModal } from './ui-set-modal.js';
import { initSettingsUi, openSettingsModal } from './ui-settings.js';
import { initWorkoutUi, renderWorkoutScreen } from './ui-workout.js';

function registerServiceWorker() {
  if ('serviceWorker' in navigator) {
    window.addEventListener('load', () => {
      navigator.serviceWorker
        .register('./sw.js', { updateViaCache: 'none' })
        .then((reg) => reg.update().catch(() => {}))
        .catch((err) => {
          console.warn('[SW] registration failed:', err);
        });
    });
  }
}

async function bootstrap() {
  registerServiceWorker();

  // 1. Инициализация Telegram Mini App строго первым шагом (готовим tgInitData)
  const isTg = await telegram.init();

  // 2. Безопасный импорт ?api=... / #setup=... из адресной строки
  const imported = store.applyLocationConnection();

  // 3. Применение настроек звука и инициализация UI-модулей
  sound.setEnabled(store.getSettings().soundEnabled);
  initSettingsUi();
  initSetModalUi();
  initWorkoutUi({
    onOpenSetModal: (card) => openSetModal(card),
    onOpenSettingsModal: () => openSettingsModal(),
  });

  // 4. Instant Boot: мгновенный подъём последнего снимка из кэша и рендер UI
  store.hydrateFromCache();
  renderWorkoutScreen();

  if (imported.updated) {
    showToast(
      imported.source === 'api'
        ? 'Адрес API подключён из ссылки'
        : 'Настройки импортированы из инвайт-ссылки'
    );
  }

  // 5. Подключение фоновых триггеров синхронизации (online + visibilitychange debounce 10с)
  store.attachLifecycleListeners({
    onSyncDone: ({ hadQueue, flushRes }) => {
      if (hadQueue && flushRes?.sent > 0) {
        showToast(`Фоновая синхронизация: отправлено ${flushRes.sent}`);
      }
    },
  });

  // 6. Внутри Telegram мягко подгружаем несекретные UI-настройки из CloudStorage
  if (isTg) {
    const merged = await store.mergeCloudPrefs();
    if (merged) {
      sound.setEnabled(store.getSettings().soundEnabled);
    }
  }

  // 7. Если приложение настроено: сначала доотправить очередь, затем лёгкий refresh (knownRev)
  if (store.isConfigured()) {
    const flushRes = await store.flushQueue();
    if (!flushRes.authError) {
      await store.refresh({ force: false });
    }
  } else {
    store.refresh({ force: false });
  }
}

bootstrap();
