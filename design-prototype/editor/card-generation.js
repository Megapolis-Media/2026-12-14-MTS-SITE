import { command } from "./stream";
import { requestError, startInteraction } from "../telemetry";
import { prepareCardPhoto, prepareOriginalCardPhoto } from "../card-photo";
export { createCardExamples } from "../card-examples";
export { renderPhotoCard } from "../postcard.js";
export { createCardGallery } from "../card-gallery";

const path = "/local/card-generation";
const pending = (job) => job.state === "queued" || job.state === "processing";
const failure = {
  expired: "Срок хранения фото истёк. Загрузи фото ещё раз.",
  provider_busy: "Сервис обработки занят. Попробуй чуть позже.",
  provider_down: "Сервис обработки фото временно недоступен. Попробуй позже.",
  provider_unknown: "Пока не удалось подтвердить результат. Проверь статус позже, чтобы не отправить фото повторно.",
  no_foreground: "Не удалось отделить человека от фона. Выбери другой снимок, где человека хорошо видно.",
  result_too_large: "После обработки снимок оказался слишком большим. Выбери фото меньшего размера.",
  provider_timeout: "Обработка заняла слишком много времени. Проверь статус чуть позже.",
  account_required: "Сервис обработки фото ещё не подключён.",
  insufficient_funds: "Лимит сервиса обработки закончился.",
};

function deadline(signal) {
  const timeout = AbortSignal.timeout(15000);
  return signal ? AbortSignal.any([timeout, signal]) : timeout;
}

async function response(url, signal, data, interactionId) {
  let result;
  try {
    result = data ? await command(url, data, deadline(signal), interactionId) : await fetch(url, { signal: deadline(signal) });
  } catch (error) {
    if (signal?.aborted) throw error;
    throw Object.assign(Error("Нет связи с сайтом. Проверь соединение и попробуй ещё раз."), { temporary: true });
  }
  if (!result.ok) {
    const body = await result.json().catch(() => null);
    const seconds = Number(result.headers.get("Retry-After")) || 3;
    throw Object.assign(requestError(body?.error || "Обработка фото временно недоступна.", result), {
      status: result.status,
      temporary: result.status >= 500,
      refresh: result.status === 409,
      busy: result.status === 503 && body?.code === "ADMISSION_BUSY",
      retryMs: 1000 * Math.min(15, Math.max(1, seconds)),
    });
  }
  return result;
}

export async function cardAccess(signal) {
  const state = await response(path, signal).then((result) => result.json());
  if (state.mode === "postcard") {
    state.photoHint = "Выбери портрет, фон и надпись. Получишь готовую открытку с рамкой и выбранным текстом. JPEG или PNG до 10 МБ";
  } else if (state.mode === "portrait") {
    state.photoHint = "Выбери портрет. Мы уберём фон и сохраним твою одежду. JPEG или PNG до 10 МБ";
  }
  if (state.cards) {
    const visible = state.cards.filter(card => !card.hidden), hidden = state.cards.filter(card => card.hidden);
    const urls = cards => cards.map(({ id }) => "/local/media/" + id);
    const times = cards => cards.map(({ created }) => new Date(created).toLocaleTimeString("ru-RU", {
      timeZone: "Europe/Moscow", hour: "2-digit", minute: "2-digit",
    }));
    state.gallery = { cards: urls(visible), cardTimes: times(visible), hiddenCards: urls(hidden), hiddenCardTimes: times(hidden) };
  }
  return state;
}

export const saveAdminCard = (data, signal, interactionId) =>
  response("/local/entry", signal, { kind: "cards", ...data }, interactionId).then(result => result.json());

async function submitCardPhoto(prepared, bg, tx, signal, interactionId, update) {
  const data = {
    ...prepared, bg, tx, requestId: crypto.randomUUID(), consent: true, retry: true,
  };
  for (let attempts = 0; ; attempts++) {
    try {
      const result = await response(path, signal, data, interactionId);
      return result.json();
    } catch (error) {
      if (!error.busy || attempts >= 4) throw error;
      update("Сервис занят. Повторяем постановку в очередь…");
      await new Promise(resolve => setTimeout(resolve, error.retryMs + Math.random() * 3000));
      signal.throwIfAborted();
    }
  }
}

async function waitForCardPhoto(job, update, signal) {
  let failures = 0;
  while (pending(job)) {
    update(job);
    await new Promise((resolve) => setTimeout(resolve, job.state === "queued" ? 5000 : 2500));
    signal.throwIfAborted();
    try {
      job = await response(path + "?job=" + encodeURIComponent(job.id), signal).then((result) => result.json());
      failures = 0;
    } catch (error) {
      if (!error.temporary || ++failures >= 3) throw error;
    }
  }
  if (job.state !== "ready") {
    const message = (failure[job.reason] || "Не удалось завершить обработку фото.") + " Номер задачи " + job.id;
    throw Object.assign(Error(message), { refresh: job.reason === "provider_unknown" || job.retryable === false });
  }
  return job;
}

function duration(ms) {
  if (ms === null) return "—";
  if (ms < 1000) return "менее секунды";
  const seconds = Math.round(ms / 1000);
  return seconds < 60 ? seconds + " с" : Math.floor(seconds / 60) + " мин " + (seconds % 60) + " с";
}

export async function generateCardPhoto({ url, bg, tx, signal, interactionId, resume, photoOnly, mode, provider, update }) {
  let job = resume;
  const original = mode === "portrait" || mode === "postcard" || photoOnly;
  if (!job) {
    update(original ? "Подготавливаем фото…" : "Выделяем одежду и фон на фото…");
    const preparation = startInteraction(original ? "card_prepare" : "card_mask", interactionId);
    let prepared;
    try {
      prepared = await (original ? prepareOriginalCardPhoto(url) : prepareCardPhoto(url));
      preparation.finish();
    } catch (error) {
      preparation.finish("failed");
      throw error;
    }
    signal.throwIfAborted();
    update("Отправляем фото в очередь…");
    job = await submitCardPhoto({ ...prepared, mode, provider }, bg, tx, signal, interactionId, update);
  }
  // A resumed job retains its original mode even after the administrator switches providers.
  const jobMode = job.mode ?? mode;
  job = await waitForCardPhoto(job, (current) => update(current.state === "queued"
    ? "Место в очереди: " + current.position : current.reason === "provider_unknown" ? "Проверяем результат обработки…"
      : jobMode === "postcard" ? "Создаём открытку с рамкой и надписью…"
      : jobMode === "portrait" ? "Убираем фон на фото…" : "Меняем одежду на фото…"), signal);
  const timing = "В очереди " + duration(job.waitMs) + " · Обработка " + duration(job.generationMs);
  // Complete postcards are saved directly from the server's generated JPEG.
  if (job.cardId || job.mode === "postcard") return { job, timing };
  update("Собираем открытку…");
  const query = "?job=" + encodeURIComponent(job.id);
  try {
    const image = await response(path + "/image" + query, signal).then(result => result.blob());
    return { job, image, timing };
  } catch (error) {
    if (error.status !== 404) throw error;
    const current = await response(path + query, signal).then(result => result.json());
    if (current.cardId) return { job: current, timing };
    throw error;
  }
}
