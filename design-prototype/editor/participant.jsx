import { useEffect, useMemo, useRef, useState } from "react";
import { busyMessage, defaults, videoLayoutStart } from "./shared.mjs";
import { command, watch, updateSnapshot } from "./stream";
import { requestError, startInteraction } from "../telemetry";
const mode = document.querySelector('meta[name="radio-local"]')?.content;
export const adminPreview = document.querySelector('meta[name="radio-admin-preview"]')?.content === "1";
export const linked = !adminPreview && Boolean(mode);
export const publicPreview = linked && mode === "public-preview";
export const accountLogin = !adminPreview && document.querySelector('meta[name="radio-accounts"]')?.content === "email";
export const cardUrl = (id) => "/local/media/" + id;
async function local(path, data, signal, interactionId) {
  let r;
  try { r = await command("/local/" + path, data, signal, interactionId); }
  catch { throw Error("Нет связи с сайтом. Проверьте соединение и попробуйте ещё раз."); }
  const res = await r.json().catch(() => null);
  if (!r.ok) {
    const message = res?.error || ([429, 503].includes(r.status) ? busyMessage
      : r.status === 413 ? "Файл слишком большой" : "Сервис недоступен. Попробуйте позже.");
    const error = data?.media || path === "map-vote" || r.status >= 500 ? requestError(message, r) : Error(message);
    throw Object.assign(error, { code: res?.code, retryAfterSeconds: res?.retryAfterSeconds ?? (Number(r.headers.get("Retry-After")) || undefined) });
  }
  if (!res) throw Error("Сайт вернул неполный ответ. Попробуйте позже.");
  return res;
}
let currentProfile;
export async function allowedEmail(email) {
  return local("check-email", { email });
}
export const accountRequest = (operation, data, signal) => local("account-" + operation, data, signal);
export function mailStatus(job, signal) {
  return local("mail-status", { job }, signal);
}
export function logoutAccount() {
  return local("account-logout", {});
}
export function event(name, value = "") {
  if (linked) local("event", { name, value: String(value), email: currentProfile }).catch(() => {});
}
const status = { pending: "На проверке", approved: "Одобрено", rejected: "Отклонено", aired: "В эфире" };
export function usePortal(user, mode, patch, setMapData, notify, syncMember, resetAdvent) {
  const [config, configure] = useState(defaults),
    [documents, setDocuments] = useState([]),
    [clockOffset, setClockOffset] = useState(0),
    [videoFirst, setVideoFirst] = useState(false),
    [memberReady, setMemberReady] = useState(!accountLogin),
    last = useRef(),
    feed = useRef(),
    saved = useRef(""),
    resetAt = useRef(null),
    first = useRef(true);
  const foreignCities = config.foreignCities;
  const cities = useMemo(() => foreignCities?.length
    ? [...CITIES, ...foreignCities.map(([name, country]) => [name, country, ""])]
    : CITIES, [foreignCities]);
  useEffect(() => {
    if (!linked) return;
    let timer;
    const update = () => {
      clearTimeout(timer);
      const remaining = videoLayoutStart(config) - (Date.now() + clockOffset);
      setVideoFirst(remaining <= 0);
      if (Number.isFinite(remaining) && remaining > 0) timer = setTimeout(update, Math.min(remaining, 2147483647));
    };
    update();
    document.addEventListener("visibilitychange", update);
    window.addEventListener("pageshow", update);
    return () => {
      clearTimeout(timer);
      document.removeEventListener("visibilitychange", update);
      window.removeEventListener("pageshow", update);
    };
  }, [config.date, config.preview, clockOffset]);
  function apply(data) {
    const c = data.config;
    configure(c);
    setDocuments(data.documents || []);
    if (last.current !== data.phase) {
      mode(data.phase);
      last.current = data.phase;
    }
    if (accountLogin && (data.member?.email !== (user?.verified ? user.email : undefined) ||
      data.member?.city !== (user?.verified ? user.city : undefined) ||
      data.member?.admin !== (user?.verified ? user.admin : undefined))) {
      syncMember(data.member);
      setMemberReady(true);
      return;
    }
    if (accountLogin) setMemberReady(true);
    if (!user || (accountLogin && !data.member)) return;
    currentProfile = user.email;
    if (first.current) {
      first.current = false;
      event("visit");
    }
    if (resetAt.current?.email === user.email && resetAt.current.value !== data.adventReset) {
      resetAdvent(user.email);
    }
    resetAt.current = { email: user.email, value: data.adventReset };
    const next = JSON.stringify([data.mine, data.stories, data.chatSentAt, data.chat, data.blocked, data.chatBlocked, user.email, data.adventReset, data.cardLimitReset, data.mapVote, data.starsWon, data.pairsWon, data.confettiWon, data.warmWon, data.globeWon, data.phoneGroups]);
    if (saved.current === next) return;
    saved.current = next;
    const filter = (k) =>
      data.mine
        .filter((x) => x.kind === k)
        .map((x) => ({ ...x, cat: x.category, status: status[x.status] }));
    const songs = filter("tracks"),
      stories = filter("stories"),
      traditions = filter("traditions"),
      cardEntries = filter("cards"),
      cards = cardEntries.filter((card) => card.hasMedia && !card.hidden),
      hiddenCards = cardEntries.filter((card) => card.hasMedia && card.hidden),
      guesses = {};
    filter("answers").forEach((x) => (guesses[x.round] ??= []).push({ ...x, time: time(x.created) }));
    const posts = data.chat.map((x) => ({
      ...x,
      time: time(x.created),
      status: x.mine
        ? { pending: "На проверке", approved: "Опубликовано", rejected: "Не опубликовано" }[x.status]
        : null,
    }));
    patch((old) => ({
      ...old,
      songs,
      stories,
      guesses,
      posts,
      ...(accountLogin ? { cards: cards.map((card) => cardUrl(card.id)),
        cardTimes: cards.map((card) => time(card.created)),
        hiddenCards: hiddenCards.map((card) => cardUrl(card.id)),
        hiddenCardTimes: hiddenCards.map((card) => time(card.created)),
        ...(hiddenCards.some(card => cardUrl(card.id) === old.cardPreview) ? { cardPreview: null, cardTiming: null } : {}) } : {}),
      cardLimitReset: data.cardLimitReset || 0,
      cardLimitRemaining: Math.max(0, 5 - cardEntries.filter(card =>
        !data.cardLimitReset || (card.generationCreated ?? card.created) > data.cardLimitReset).length),
      blocked: data.blocked,
      chatBlocked: data.chatBlocked,
      chatSentAt: data.chatSentAt || 0,
      publishedStories: data.stories,
      phoneGroups: data.phoneGroups || {},
      starsWon: Boolean(data.starsWon),
      pairsWon: Boolean(data.pairsWon),
      confettiWon: Boolean(data.confettiWon),
      warmWon: Boolean(data.warmWon),
      globeWon: Boolean(data.globeWon),
      done: [
        ...new Set([
          ...old.done,
          ...(songs.length ? [2] : []),
          ...(stories.length ? [4] : []),
          ...(accountLogin && (cards.length || hiddenCards.length) ? [6] : []),
          ...(data.mapVote ? [7] : []),
          ...(data.starsWon ? [8] : []),
          ...(data.pairsWon ? [12] : []),
          ...(data.confettiWon ? [9] : []),
          ...(data.warmWon ? [10] : []),
          ...(data.globeWon ? [11] : []),
          ...Object.keys(guesses).map(Number),
        ]),
      ],
    }));
    setMapData((old) => ({
      ...old,
      ...(accountLogin ? { votes: data.mapVote ? [{ ...data.mapVote, account: user.email.trim().toLowerCase() }] : [] } : {}),
      traditions: traditions.map((x) => ({
        ...x,
        account: user.email.trim().toLowerCase(),
        name: user.first,
        city: data.member?.cityName || CITIES[user.city]?.[0] || "",
      })),
    }));
  }
  function time(t) {
    return new Date(t).toLocaleTimeString("ru-RU", {
      timeZone: "Europe/Moscow",
      hour: "2-digit",
      minute: "2-digit",
    });
  }
  const refresh = () => feed.current.refresh();
  useEffect(() => {
    if (!linked) return;
    first.current = true;
    saved.current = "";
    // Let a returning session arrive during the intro, but never block the form on the API.
    const fallback = accountLogin && setTimeout(() => setMemberReady(true), 1100);
    let warned = false;
    let disposed = false;
    let snapshot;
    feed.current = watch("/local/ws",
      async () => {
        snapshot = await local("state", { email: user?.email }, AbortSignal.timeout(6000));
        if (!disposed) {
          if (Number.isFinite(snapshot.serverNow)) setClockOffset(snapshot.serverNow - Date.now());
          apply(snapshot);
        }
        return snapshot.stream;
      },
      (events) => {
        if (updateSnapshot(snapshot, events)) return true;
        apply(snapshot);
      },
      () => {
        if (disposed || warned || !first.current) return;
        warned = true;
        setMemberReady(true);
        notify(publicPreview ? "Не удалось обновить данные. Попробуем ещё раз" : "Нет связи с кабинетом редактора");
      });
    return () => {
      disposed = true;
      clearTimeout(fallback);
      feed.current.close();
    };
  }, [user?.email, user?.verified, user?.city, user?.admin]);
  async function submit(kind, data, interactionId) {
    if (!linked) return {};
    const request = {
      ...data,
      kind,
      name: user.first + " " + user.last,
      city: cities[user.city]?.[0] || "",
      email: user.email,
    };
    const measurement = startInteraction("entry_" + kind, interactionId);
    try {
      const result = await local("entry", request, undefined, measurement.id);
      // Chat and private answers arrive in the stream. Reloading would reconnect the socket.
      if (kind !== "chat" && kind !== "answers") await refresh().catch(() => notify("Заявка сохранена. Ожидаем обновления списка"));
      measurement.finish();
      return result;
    } catch (e) {
      measurement.finish("failed");
      throw e;
    }
  }
  async function likeStory(story, liked) {
    await local("story-like", { story, liked, email: publicPreview ? undefined : user.email });
    await refresh().catch(() => notify("Оценка сохранена. Ожидаем обновления списка"));
  }
  async function voteMap(city, fx) {
    const measurement = startInteraction("map_vote");
    try {
      const { vote } = await local("map-vote", { city, fx }, undefined, measurement.id);
      if (!vote) throw Error("Сайт не подтвердил выбор. Попробуй ещё раз.");
      const account = user.email.trim().toLowerCase();
      setMapData((old) => ({ ...old, votes: [...old.votes.filter((item) => item.account !== account), { ...vote, account }] }));
      measurement.finish();
      return vote;
    } catch (error) {
      measurement.finish("failed");
      throw error;
    }
  }
  const gameEvent = (name, data = {}) => local("event", { name, ...data, email: user.email });
  return { config, clockOffset, videoFirst, cities, documents, memberReady, submit, likeStory, voteMap, refresh, gameEvent };
}
export function RequestForm({ air, portal, Btn, Line, Owner, home }) {
  const [sent, done] = useState(false),
    [err, error] = useState(""),
    [busy, lock] = useState(false),
    [dirty, mark] = useState(false);
  if (sent)
    return (
      <div className="stack">
        <h3>{air ? "Заявка передана редактору" : "Привет передан редактору"}</h3>
        <p>Статус можно проверить в локальном кабинете.</p>
        <Btn onClick={home}>К эфиру</Btn>
      </div>
    );
  async function send(e) {
    e.preventDefault();
    if (busy) return;
    lock(true);
    error("");
    let preparation;
    try {
      const data = Object.fromEntries(new FormData(e.target));
      if (!air) {
        data.consent = !!data.consent;
        const file = data.recording;
        delete data.recording;
        if (file?.size) {
          preparation = startInteraction("greeting_file");
          if (file.size > 6000000) throw Error("Размер записи до 6 МБ");
          data.media = await new Promise((ok, fail) => {
            const reader = new FileReader();
            reader.onload = () => ok(reader.result.replace("audio/x-wav;", "audio/wav;"));
            reader.onerror = () => fail(Error("Ошибка чтения"));
            reader.readAsDataURL(file);
          });
          preparation.finish();
        }
      }
      await portal.submit(air ? "air" : "greetings", data, preparation?.id);
      done(true);
    } catch (e) {
      preparation?.finish("failed");
      error(e.message);
    } finally {
      lock(false);
    }
  }
  return (
    <form className="stack" onSubmit={send} onChange={() => mark(true)} data-dirty={dirty}>
      <small>Заявка сохранится в локальном кабинете редактора. Используй тестовые данные.</small>
      <Owner />
      {air ? (
        <>
          <Line title="Рубрика">
            <select name="category">
              {["История года", "Поздравление", "Традиция", "Будущее", "Игра", "Музыкальный привет"].map(
                (x) => (
                  <option key={x}>{x}</option>
                ),
              )}
            </select>
          </Line>
          <Line title="Отдел">
            <input name="team" maxLength={120} />
          </Line>
          <Line title="Телефон для связи">
            <input
              type="tel"
              name="phone"
              minLength={5}
              maxLength={40}
              required
              placeholder="+7 000 000-00-00"
            />
          </Line>
        </>
      ) : (
        <Line title="Кому">
          <input required name="to" maxLength={140} />
        </Line>
      )}
      <Line title={air ? "О чём хочешь рассказать?" : "Текст привета"}>
        <textarea name="text" maxLength={500} required={air} />
      </Line>
      {!air && (
        <>
          <Line title="Голосовой привет · MP3 или WAV до 6 МБ">
            <input name="recording" type="file" accept="audio/mpeg,audio/wav" />
          </Line>
          <label className="terms">
            <input type="checkbox" name="consent" />
            Разрешаю использовать привет в эфире
          </label>
        </>
      )}
      {err && (
        <p role="alert" className="error">
          {err}
        </p>
      )}
      <Btn disabled={busy} type="submit">
        {air ? "Отправить заявку" : "Отправить привет"}
      </Btn>
    </form>
  );
}
