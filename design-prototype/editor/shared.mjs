import { radioStream } from "../media-config.mjs";

export const adminPreviewPath = "/admin/preview";

export const siteDocuments = {
  rules: "Правила акции",
  consent: "Согласие на\u00a0обработку данных",
};
export const documentUrl = (kind) => "/documents/" + kind + ".pdf";
export const maxDocumentBytes = 10 * 1024 * 1024;
export const storyLeaderLimit = 6;

export const regions = [
  "Дальний Восток",
  "Северо-Запад",
  "Поволжье",
  "Сибирь",
  "Урал",
  "Центр",
  "Юг",
  "Москва и МО",
];
export const sections = {
  air: "Хочу в эфир",
  greetings: "Приветы",
  stories: "Истории 2026",
  tracks: "Треки",
  traditions: "Традиции",
  cards: "Открытки",
  answers: "Ответы эфира",
  chat: "Чат",
  users: "Пользователи",
  mail: "Почта",
  stats: "Статистика",
  settings: "Настройки",
};
export const states = {
  all: "Все",
  pending: "На модерации",
  approved: "Одобрено",
  aired: "В эфире",
  rejected: "Отклонено",
};
export const onAir = ["air", "greetings", "cards"];
export const chatIntervals = [0, 1, 5, 20, 30];
export const busyMessage = "Сейчас очень много запросов. Попробуй ещё раз чуть позже.";
export const chatModerator = "Модератор";
export const chatBlockKey = (author) => "chat/" + author;
export const queues = Object.keys(sections).slice(0, 8);
export const cardIntakePausedMessage = "Сейчас заявок на открытки слишком много. Вернись немного позже.";
export const defaults = {
  start: "2026-12-16",
  date: "2026-12-23",
  time: "08:00",
  header: "Эфир 23 декабря",
  final: false,
  preview: true,
  title: "Новогодний радиоэфир",
  subtitle: "Итоги года и приветы коллег",
  stream: radioStream,
  video: "",
  visibility: "always",
  ending: "",
  ai: false, // Keep the legacy settings payload compatible with older builds.
  chat: true,
  domains: "mts.ru",
  allowed: "anna@example.org",
  companies: "МТС\nМТС Банк\nМТС Медиа\nМТС Диджитал\nМТС Линк\nМТС Юрент\nМТС Web Services",
};
export const keyFor = (value) =>
  String(value)
    .normalize("NFKC")
    .toLowerCase()
    .replace(/ё/g, "е")
    .replace(/[‐‑‒–—―−-]+/g, " ")
    .replace(/[«»“”"]/g, "")
    .trim()
    .replace(/\s+/g, " ");
const spaceAfterPreposition =
  /(?<![\p{L}\p{N}-])(без|благодаря|близ|в|вблизи|вдоль|взамен|вместо|вне|внутри|во|возле|вокруг|вопреки|вроде|вслед|для|до|за|из|из-за|из-под|к|ко|кроме|между|мимо|на|над|насч[её]т|напротив|о|об|обо|около|от|ото|перед|по|под|помимо|после|посреди|при|про|против|ради|с|сквозь|со|согласно|среди|у|через)[ \t]+(?=[\p{L}\p{N}«„“‘'\[(])/giu;
export const keepPrepositions = (text) =>
  typeof text === "string" ? text.replace(spaceAfterPreposition, "$1\u00a0") : text;
export const trackTitle = (value) => value.trim().replace(/^.+?\s+[‐‑‒–—―−-]+\s+/, "");
export const trackKey = (value) => keyFor(trackTitle(value));
export function topTracks(rows, region = "", approvedOnly = false) {
  const groups = new Map();
  for (const x of rows) {
    if (
      x.kind !== "tracks" ||
      x.status === "rejected" ||
      (approvedOnly && x.status !== "approved") ||
      (region && region !== x.region)
    )
      continue;
    const key = trackKey(x.text);
    if (!key) continue;
    if (!groups.has(key)) groups.set(key, { title: trackTitle(x.text), key, authors: new Set(), ids: [] });
    const group = groups.get(key);
    group.authors.add(x.email?.trim().toLowerCase() || x.author);
    group.ids.push(x.id);
  }
  return [...groups.values()]
    .map(({ title, key, authors, ids }) => ({ title, key, count: authors.size, ids }))
    .sort((a, b) => b.count - a.count || a.key.localeCompare(b.key, "ru"))
    .slice(0, 10);
}
export function csv(rows) {
  const field = (value) =>
    '"' +
    String(value ?? "")
      .replace(/^[\s\u0000-\u001f]*[=+@-]/, (m) => "'" + m)
      .replaceAll('"', '""') +
    '"';
  return "\ufeff" + rows.map((row) => row.map(field).join(";")).join("\r\n");
}
export function videoLayoutStart(config) {
  return config.preview ? Infinity : Date.parse(config.date + "T06:00:00+03:00");
}
export function chatAccepting(config, now = Date.now()) {
  return config.preview || (now >= videoLayoutStart(config) && phaseAt(config, now) <= 12);
}
export function phaseAt(config, now = Date.now()) {
  if (config.preview) return 0;
  const start = Date.parse(config.start + "T00:00:00+03:00"),
    live = Date.parse(config.date + "T" + config.time + ":00+03:00");
  if (now < start) return -1;
  if (now < live) return Math.min(7, 1 + Math.floor((now - start) / 86400000));
  if (now >= live + 4 * 3600000) return 13;
  return 8 + Math.floor((now - live) / 3600000);
}
