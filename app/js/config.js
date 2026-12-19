/**
 * Константы предметной области, профили CV-детекторов, настройки,
 * безопасный онбординг (?api=... и #setup=...) и логика группировки/кругов.
 */

import {
  getMoscowWeekdayRu,
  isValidGasUrl,
  loadJsonStorage,
  saveJsonStorage,
} from './utils.js';

export const STORAGE_KEYS = {
  settings: 'wct_settings_v1',
  cachedState: 'wct_cached_state_v1',
  offlineQueue: 'wct_offline_queue_v2',
  legacyOfflineQueue: 'wct_offline_queue_v1',
  failedOps: 'wct_failed_ops_v1',
  selectedVariants: 'wct_selected_variants_v1',
  activeDay: 'wct_active_day_v1',
};

export const DEFAULT_SETTINGS = {
  apiUrl: '',
  token: '',
  soundEnabled: true,
  cameraStartDelaySec: 3,
  autoRestEnabled: true,
  restSetSec: 90,
  restExerciseSec: 45,
};

/**
 * Белый список несекретных UI-настроек для синхронизации через Telegram CloudStorage.
 * Секретный token и apiUrl сюда не входят.
 */
export const CLOUD_SETTING_KEYS = [
  'soundEnabled',
  'cameraStartDelaySec',
  'autoRestEnabled',
  'restSetSec',
  'restExerciseSec',
];

/**
 * Профили детекторов (индексы ключевых точек MediaPipe Pose Landmarker 33).
 * Все детекторы используют единую схему FSM:
 * - промежуточная фаза: EXTENDED -> FLEXED (angle < low)
 * - зачёт повторения (+1): FLEXED -> EXTENDED (angle > high)
 */
export const DETECTORS = {
  squat: {
    key: 'squat',
    label: 'Приседания (squat)',
    left: [23, 25, 27], // Бедро - Колено - Лодыжка
    right: [24, 26, 28],
    low: 105,
    high: 155,
    phaseLabels: {
      INIT: 'Поиск позы',
      EXTENDED: 'Верх',
      FLEXED: 'Низ (присед)',
    },
  },
  pushup: {
    key: 'pushup',
    label: 'Отжимания / брусья (pushup)',
    left: [11, 13, 15], // Плечо - Локоть - Запястье
    right: [12, 14, 16],
    low: 95,
    high: 150,
    phaseLabels: {
      INIT: 'Поиск позы',
      EXTENDED: 'Упор наверху',
      FLEXED: 'Нижняя точка',
    },
  },
  pullup: {
    key: 'pullup',
    label: 'Подтягивания (pullup)',
    left: [11, 13, 15], // Плечо - Локоть - Запястье
    right: [12, 14, 16],
    low: 80,
    high: 145,
    phaseLabels: {
      INIT: 'Поиск позы',
      EXTENDED: 'Вис',
      FLEXED: 'Верхняя точка',
    },
  },
  knee_raise: {
    key: 'knee_raise',
    label: 'Подъём коленей (knee_raise)',
    left: [11, 23, 25], // Плечо - Бедро - Колено
    right: [12, 24, 26],
    low: 95,
    high: 145,
    phaseLabels: {
      INIT: 'Поиск позы',
      EXTENDED: 'Ноги внизу',
      FLEXED: 'Колени у груди',
    },
  },
};

export const MODE_LABELS = {
  camera: 'Камера',
  timer: 'Таймер',
  manual: 'Вручную',
};

export function normalizeSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  return {
    ...DEFAULT_SETTINGS,
    apiUrl: typeof src.apiUrl === 'string' ? src.apiUrl.trim() : DEFAULT_SETTINGS.apiUrl,
    token: typeof src.token === 'string' ? src.token.trim() : DEFAULT_SETTINGS.token,
    soundEnabled:
      typeof src.soundEnabled === 'boolean' ? src.soundEnabled : DEFAULT_SETTINGS.soundEnabled,
    cameraStartDelaySec: [0, 3, 5].includes(Number(src.cameraStartDelaySec))
      ? Number(src.cameraStartDelaySec)
      : DEFAULT_SETTINGS.cameraStartDelaySec,
    autoRestEnabled:
      typeof src.autoRestEnabled === 'boolean'
        ? src.autoRestEnabled
        : DEFAULT_SETTINGS.autoRestEnabled,
    restSetSec: Math.max(5, Math.min(600, Number(src.restSetSec) || DEFAULT_SETTINGS.restSetSec)),
    restExerciseSec: Math.max(
      5,
      Math.min(600, Number(src.restExerciseSec) || DEFAULT_SETTINGS.restExerciseSec)
    ),
  };
}

export function loadSettings() {
  return normalizeSettings(loadJsonStorage(STORAGE_KEYS.settings, {}));
}

export function saveSettings(settings) {
  saveJsonStorage(STORAGE_KEYS.settings, normalizeSettings(settings));
}

export function pickCloudSettings(settings) {
  const clean = {};
  for (const key of CLOUD_SETTING_KEYS) {
    if (key in settings) {
      clean[key] = settings[key];
    }
  }
  return clean;
}

/**
 * Безопасный онбординг:
 * 1) ?api=<GAS_URL> (для @BotFather / Telegram Mini App, без токена)
 * 2) #setup=<encodeURIComponent(btoa(JSON.stringify({ url, token })))> (PWA-инвайт строго в hash)
 *
 * После парсинга очищает чувствительный #setup= через history.replaceState,
 * не затрагивая #tgWebAppData=... при запуске внутри Telegram.
 */
export function importConnectionFromLocation(currentSettings) {
  let next = { ...currentSettings };
  let updated = false;
  let source = null;

  try {
    const params = new URLSearchParams(window.location.search);
    const apiParam = params.get('api')?.trim() || '';
    let searchChanged = false;

    if (apiParam && isValidGasUrl(apiParam)) {
      if (next.apiUrl !== apiParam) {
        next.apiUrl = apiParam;
        updated = true;
        source = 'api';
      }
      params.delete('api');
      searchChanged = true;
    }

    let hashStr = window.location.hash || '';
    let hashChanged = false;

    if (hashStr.startsWith('#setup=')) {
      const encoded = hashStr.slice('#setup='.length);
      try {
        const decodedB64 = decodeURIComponent(encoded);
        const jsonStr = atob(decodedB64);
        const parsed = JSON.parse(jsonStr);
        const inviteUrl = typeof parsed?.url === 'string' ? parsed.url.trim() : '';
        const inviteToken = typeof parsed?.token === 'string' ? parsed.token.trim() : '';

        if (inviteUrl && isValidGasUrl(inviteUrl)) {
          next.apiUrl = inviteUrl;
          updated = true;
          source = 'setup';
        }
        if (inviteToken) {
          next.token = inviteToken;
          updated = true;
          source = 'setup';
        }
      } catch {
        // Игнорируем повреждённый hash #setup=
      }
      hashStr = '';
      hashChanged = true;
    }

    if (updated) {
      next = normalizeSettings(next);
      saveSettings(next);
    }

    if (searchChanged || hashChanged) {
      const remainingSearch = params.toString();
      const cleanUrl = `${window.location.pathname}${remainingSearch ? `?${remainingSearch}` : ''}${hashStr}`;
      window.history.replaceState(null, '', cleanUrl);
    }
  } catch {
    return { updated: false, source: null, settings: currentSettings };
  }

  return { updated, source, settings: next };
}

/**
 * Формирует безопасную PWA-ссылку для второго устройства (секрет строго в URL Hash #setup=...).
 */
export function buildPwaSetupLink(apiUrl, token) {
  const base = `${window.location.origin}${window.location.pathname}`;
  const payload = btoa(JSON.stringify({ url: apiUrl.trim(), token: token.trim() }));
  return `${base}#setup=${encodeURIComponent(payload)}`;
}

/**
 * Формирует URL для @BotFather (только адрес GAS, без секретного токена).
 */
export function buildBotFatherLink(apiUrl) {
  const base = `${window.location.origin}${window.location.pathname}`;
  return `${base}?api=${encodeURIComponent(apiUrl.trim())}`;
}

/**
 * Автовыбор вкладки дня по дню недели (Пн/Вт/Пт) или последнему открытому дню.
 */
export function pickDefaultDay(days, savedDay, todayWeekdayRu = getMoscowWeekdayRu()) {
  if (!days.length) return '';
  if (todayWeekdayRu) {
    const weekdayRegex = new RegExp(`(^|[^А-Яа-яЁё])${todayWeekdayRu}($|[^А-Яа-яЁё])`, 'i');
    const matched = days.find((d) => weekdayRegex.test(d));
    if (matched) return matched;
  }
  if (savedDay && days.includes(savedDay)) return savedDay;
  return days[0];
}

/**
 * Группировка упражнений выбранного дня по полю `group`.
 */
export function buildDayCards(planItems, day) {
  const dayItems = planItems.filter((item) => item.day === day);
  const cards = [];
  const groupIndexByName = new Map();

  for (const item of dayItems) {
    const groupName = (item.group || '').trim();
    const circuitName = (item.circuit || '').trim();
    if (!groupName) {
      cards.push({
        key: `single::${day}::${item.exercise}`,
        isGroup: false,
        group: '',
        circuit: circuitName,
        items: [item],
      });
      continue;
    }

    const groupKey = `${circuitName}::${groupName}`;
    if (groupIndexByName.has(groupKey)) {
      cards[groupIndexByName.get(groupKey)].items.push(item);
    } else {
      groupIndexByName.set(groupKey, cards.length);
      cards.push({
        key: `group::${day}::${groupName}`,
        isGroup: true,
        group: groupName,
        circuit: circuitName,
        items: [item],
      });
    }
  }

  return cards;
}

/**
 * Разбиение карточек дня на блоки: цепочки (круги/суперсеты по `circuit`) и отдельные упражнения.
 */
export function buildDayBlocks(planItems, day) {
  const cards = buildDayCards(planItems, day);
  const blocks = [];
  const circuitBlockIndex = new Map();

  for (const card of cards) {
    const circuitName = (card.circuit || '').trim();
    if (!circuitName) {
      blocks.push({
        key: card.key,
        isCircuit: false,
        circuit: '',
        cards: [card],
      });
      continue;
    }

    if (circuitBlockIndex.has(circuitName)) {
      blocks[circuitBlockIndex.get(circuitName)].cards.push(card);
    } else {
      circuitBlockIndex.set(circuitName, blocks.length);
      blocks.push({
        key: `circuit::${day}::${circuitName}`,
        isCircuit: true,
        circuit: circuitName,
        cards: [card],
      });
    }
  }

  return blocks;
}

/**
 * Прогресс по кругам/суперсету и вычисление следующего рекомендованного упражнения.
 */
export function getCircuitStats(block, getCardDone, getCardTarget) {
  const cards = block.cards || [];
  if (!cards.length) {
    return { completedRounds: 0, maxRounds: 0, allDone: true, nextCard: null };
  }

  const maxRounds = Math.max(...cards.map((c) => Math.max(1, getCardTarget(c))));
  let completedRounds = maxRounds;
  let allDone = true;

  for (const card of cards) {
    const done = getCardDone(card);
    const target = Math.max(1, getCardTarget(card));
    if (done < target) {
      allDone = false;
      completedRounds = Math.min(completedRounds, done);
    }
  }

  if (allDone) {
    return { completedRounds: maxRounds, maxRounds, allDone: true, nextCard: null };
  }

  const currentRoundTarget = completedRounds + 1;
  const nextCard =
    cards.find((c) => {
      const done = getCardDone(c);
      const target = Math.max(1, getCardTarget(c));
      return done < currentRoundTarget && done < target;
    }) ||
    cards.find((c) => getCardDone(c) < Math.max(1, getCardTarget(c))) ||
    null;

  return { completedRounds, maxRounds, allDone: false, nextCard };
}

/**
 * Расчёт длительности отдыха (45с между упражнениями в круге / 90с между кругами и подходами)
 * и следующего упражнения после сохранения подхода.
 */
export function computeNextStepAfterSave({
  blocks,
  savedCard,
  savedItem,
  settings,
  getCardDone,
  getCardTarget,
  getCardShortName,
}) {
  const blockIdx = blocks.findIndex((b) => b.cards.some((c) => c.key === savedCard.key));
  const savedBlock = blockIdx !== -1 ? blocks[blockIdx] : null;

  const findNextIncompleteInOtherBlocks = () => {
    for (let i = blockIdx + 1; i < blocks.length; i++) {
      const found = blocks[i].cards.find((c) => getCardDone(c) < Math.max(1, getCardTarget(c)));
      if (found) return found;
    }
    for (let i = 0; i < blockIdx; i++) {
      const found = blocks[i].cards.find((c) => getCardDone(c) < Math.max(1, getCardTarget(c)));
      if (found) return found;
    }
    return null;
  };

  if (savedBlock && savedBlock.isCircuit) {
    const cards = savedBlock.cards;
    const cardIdx = cards.findIndex((c) => c.key === savedCard.key);
    const savedDone = getCardDone(savedCard);

    let nextInRound = null;
    for (let j = cardIdx + 1; j < cards.length; j++) {
      const candidate = cards[j];
      const d = getCardDone(candidate);
      const t = Math.max(1, getCardTarget(candidate));
      if (d < savedDone && d < t) {
        nextInRound = candidate;
        break;
      }
    }

    if (nextInRound) {
      const nextName = getCardShortName(nextInRound);
      return {
        restSec: savedItem.rest_sec || settings.restExerciseSec,
        restLabel: `Отдых перед: ${nextName}`,
        nextCard: nextInRound,
        nextButtonText: `Дальше: ${nextName} →`,
      };
    }

    const stats = getCircuitStats(savedBlock, getCardDone, getCardTarget);
    if (!stats.allDone && stats.nextCard) {
      const nextName = getCardShortName(stats.nextCard);
      const nextRoundNum = stats.completedRounds + 1;
      return {
        restSec: savedItem.rest_sec || settings.restSetSec,
        restLabel: `Отдых между кругами (${savedBlock.circuit} ${stats.completedRounds}/${stats.maxRounds})`,
        nextCard: stats.nextCard,
        nextButtonText: `Круг ${nextRoundNum}: ${nextName} →`,
      };
    }

    const nextOther = findNextIncompleteInOtherBlocks();
    if (nextOther) {
      const nextName = getCardShortName(nextOther);
      return {
        restSec: savedItem.rest_sec || settings.restSetSec,
        restLabel: `${savedBlock.circuit} завершён! Отдых перед следующим блоком`,
        nextCard: nextOther,
        nextButtonText: `Дальше: ${nextName} →`,
      };
    }

    return {
      restSec: 0,
      restLabel: '',
      nextCard: null,
      nextButtonText: '',
      workoutComplete: true,
    };
  }

  const doneAfter = getCardDone(savedCard);
  const target = Math.max(1, getCardTarget(savedCard));
  if (doneAfter < target) {
    const curName = getCardShortName(savedCard);
    return {
      restSec: savedItem.rest_sec || settings.restSetSec,
      restLabel: 'Отдых между подходами',
      nextCard: savedCard,
      nextButtonText: `Ещё подход: ${curName} →`,
    };
  }

  const nextOther = findNextIncompleteInOtherBlocks();
  if (nextOther) {
    const nextName = getCardShortName(nextOther);
    return {
      restSec: settings.restExerciseSec,
      restLabel: `Отдых перед: ${nextName}`,
      nextCard: nextOther,
      nextButtonText: `Дальше: ${nextName} →`,
    };
  }

  return {
    restSec: 0,
    restLabel: '',
    nextCard: null,
    nextButtonText: '',
    workoutComplete: true,
  };
}
