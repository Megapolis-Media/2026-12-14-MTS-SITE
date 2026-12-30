import { createRoot } from "react-dom/client";
import { useState as state, useEffect as effect, useRef as ref, useCallback } from "react";
import { saveMedia } from "../download";
import {
  Check,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Download,
  FileDown,
  X,
  Search,
  ArrowUpRight,
  RotateCw,
  ShieldCheck,
  Menu,
  Pencil,
  ListMusic,
  Play,
  Star,
  Mic,
  ChartNoAxesColumn,
  ArrowLeft,
  Ban,
} from "lucide-react";
import {
  regions, states, sections, queues, onAir, csv, keyFor, trackKey, topTracks, phaseAt,
  adminPreviewPath, siteDocuments, documentUrl, maxDocumentBytes, chatIntervals, chatBlockKey, chatModerator, storyLeaderLimit,
} from "./shared.mjs";
import { topics, quizResults, forecastStations, jingle } from "../content.js";
import { AnswerPanel } from "./answer-panel";
import { MailPanel } from "./mail-panel";
import { Registrations } from "./registration-panel";
import { CardGenerationSettings, CardProviderStatus } from "./card-account";
import { command, watch, rankStories } from "./stream";
import { dailyColumns, moscowDay } from "./daily-report.mjs";
const sidebarSections = ["tracks", "stories", "chat", "users", "stats", "settings"];
const chatStates = { all: "Все", approved: "В чате", rejected: "Удалённые", pending: "Ожидают публикации" };
const localTime = (ts) =>
  new Date(ts).toLocaleString("ru-RU", {
    day: "2-digit",
    month: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    timeZone: "Europe/Moscow",
  });
const yes = (v) => (v ? "Да" : "Нет");
const buttonText = {
  approved: "Одобрить",
  aired: "В эфире",
  rejected: "Отклонить",
  pending: "На модерацию",
};
async function api(action, body) {
  const url = "/admin/api/" + action;
  const res = await (body ? command(url, body) : fetch(url, { cache: "no-store", signal: AbortSignal.timeout(12000) }));
  if (res.status === 413) throw new Error("Слишком большой файл");
  let value = await res.json();
  if (!res.ok)
    throw Object.assign(new Error(value.error || "Не удалось сохранить"), { status: res.status });
  return value;
}
function download(name, rows) {
  const url = URL.createObjectURL(new Blob([csv(rows)], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name + ".csv";
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
function Select({ label, value, onChange, options }) {
  return (
    <label className="select">
      <select aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>
        {options.map((o) => {
          const [key, label] = Array.isArray(o) ? o : [o, o];
          return (
            <option value={key} key={key}>
              {label}
            </option>
          );
        })}
      </select>
      <ChevronDown />
    </label>
  );
}
function AdminAccess() {
  return (
    <main className="gate">
      <section className="paper login">
        <div className="brand">
          <img src="/admin/logo.webp" alt="МТС" />
          Радио МТС
        </div>
        <h1>Админская панель</h1>
        <p>Откройте сайт и войдите в аккаунт администратора.</p>
        <a href="/" className="primary adminLink">На сайт <ArrowUpRight aria-hidden="true" /></a>
      </section>
    </main>
  );
}
function Panel() {
  const [user, auth] = state(),
    [data, set] = state(),
    [tab, go] = state("tracks"),
    [drawer, expand] = state(false),
    [error, fail] = state(""),
    [notice, tell] = state(""),
    [busy, lock] = state(false),
    [demo, showDemo] = state(() => localStorage.getItem("radio-show-examples") !== "no");
  const counter = ref(0),
    timer = ref(),
    inFlight = ref(false);
  const toast = (text) => {
    clearTimeout(timer.current);
    tell(text);
    timer.current = setTimeout(() => tell(""), 3200);
  };
  const leave = useCallback(() => {
    counter.current++;
    set(null);
    auth({ login: null });
    go("tracks");
    expand(false);
    tell("");
    fail("");
  }, []);
  async function refresh() {
    const n = ++counter.current;
    try {
      const d = await api("state");
      while (d.next && n === counter.current) {
        const page = await api("state?before=" + d.next);
        d.rows.push(...page.rows);
        d.next = page.next;
      }
      if (n === counter.current) {
        d.rows = rankStories(d.rows);
        set(d);
        fail("");
      }
      return d.stream;
    } catch (e) {
      if (n !== counter.current) return;
      if (e.status === 401) leave();
      else fail("Нет связи с кабинетом. Проверьте локальный сервер.");
    }
  }
  function applyChatMode({ version, mode }) {
    set(old => old && old.version < version
      ? { ...old, version, config: { ...old.config, chatMode: mode } } : old);
  }
  function start() {
    api("session")
      .then((info) => {
        auth(info);
        fail("");
      })
      .catch(() => fail("Не удалось открыть кабинет"));
  }
  effect(start, []);
  effect(() => {
    if (!user?.login || tab !== "stats") return;
    let active = true, updating = false;
    async function update() {
      if (document.hidden || updating) return;
      updating = true;
      try {
        const stats = await api("statistics");
        if (active) set((old) => old && { ...old, ...stats, statsStale: false });
      } catch (error) {
        if (active && error.status === 401) leave();
        else if (active) set((old) => old && { ...old, statsStale: true });
      } finally { updating = false; }
    }
    update();
    const timer = setInterval(update, 15000);
    document.addEventListener("visibilitychange", update);
    return () => { active = false; clearInterval(timer); document.removeEventListener("visibilitychange", update); };
  }, [tab, user?.login]);
  effect(() => {
    if (!user?.login) return;
    // Merge moderation changes by revision. Rebuild only for settings, bulk updates or gaps.
    let active = true, timer, fetching = false;
    const pending = new Set();
    async function flush() {
      timer = null;
      if (fetching) return;
      const ids = [...pending];
      pending.clear();
      if (ids.length > 100) return channel.refresh();
      fetching = true;
      try {
        const { rows } = await api("rows?ids=" + ids.join(","));
        if (active) set((old) => {
          if (!old) return old;
          const byId = new Map(old.rows.map((row) => [row.id, row]));
          for (const row of rows) {
            if ((byId.get(row.id)?.rev ?? -1) <= row.rev) byId.set(row.id, row);
          }
          return { ...old, rows: rankStories([...byId.values()].sort((a, b) => b.id - a.id)) };
        });
      } catch {
        if (active) channel.refresh();
      } finally {
        fetching = false;
        if (active && pending.size) timer ??= setTimeout(flush, 300);
      }
    }
    const channel = watch("/admin/ws", refresh, (events) => {
      for (const event of events) if (event.type === "chatRevision") applyChatMode(event);
      events = events.filter(event => !["chatRevision", "chatMode"].includes(event.type));
      if (!events.length) return;
      if (events.some((event) => !event.id)) return true;
      for (const event of events) pending.add(event.id);
      timer ??= setTimeout(flush, 300);
    }, () => fail("Нет связи с кабинетом"));
    return () => {
      active = false;
      clearTimeout(timer);
      counter.current++;
      channel.close();
    };
  }, [user?.login]);
  async function mutate(action, fields = {}, msg = "", onError = toast) {
    if (inFlight.current) return false;
    inFlight.current = true;
    lock(true);
    try {
      const result = await api(action, fields);
      if (action === "chat-mode") applyChatMode(result);
      else await refresh();
      if (msg) toast(msg);
      return result;
    } catch (e) {
      if (e.status === 401) leave();
      else {
        onError(e.message);
        await refresh();
      }
      return false;
    } finally {
      inFlight.current = false;
      lock(false);
    }
  }
  if (!user || (user.login && !data))
    return (
      <main className="gate">
        {error ? <button onClick={user?.login ? refresh : start}>{error} · Повторить</button> : "Загрузка…"}
      </main>
    );
  if (!user.login) return <AdminAccess />;
  const rows = data.rows.filter((x) => demo || !x.sample);
  const jump = (key) => {
    go(key);
    expand(false);
    window.scrollTo(0, 0);
  };
  const props = { data, rows, tab, mutate, busy, jump, toast };
  return (
    <>
      <header>
        <div className="brand">
          <button
            className="hamburger"
            aria-label="Разделы"
            aria-expanded={drawer}
            onClick={() => expand(!drawer)}
          >
            {drawer ? <X /> : <Menu />}
          </button>
          <img src="/admin/logo.webp" alt="МТС" />
          Админская панель
        </div>
        <div className="who">
          <span>{user.login}</span>
          <a className="adminLink" href="/">На сайт <ArrowUpRight aria-hidden="true" /></a>
        </div>
      </header>
      <div className="shell">
        <aside className={drawer ? "open" : ""}>
          <nav aria-label="Разделы">
            {sidebarSections.map((key) => {
              const n = rows.filter((x) => x.kind === key && x.status === "pending").length;
              return (
                <button key={key} aria-current={tab === key ? "page" : undefined} onClick={() => jump(key)}>
                  {sections[key]}
                  {n > 0 && <b>{n}</b>}
                </button>
              );
            })}
          </nav>
          <div className="environment">
            <label>
              <input
                type="checkbox"
                checked={demo}
                onChange={(e) => {
                  localStorage.setItem("radio-show-examples", e.target.checked ? "yes" : "no");
                  showDemo(e.target.checked);
                }}
              />
              Показывать примеры
            </label>
            <a href={adminPreviewPath}>
              Предпросмотр окошек <ArrowUpRight aria-hidden="true" />
            </a>
          </div>
        </aside>
        {drawer && <button className="veil" aria-label="Закрыть меню" onClick={() => expand(false)} />}
        <main>
          {error && (
            <div role="alert">
              {error} <button onClick={refresh}>Повторить</button>
            </div>
          )}
          {tab === "stats" ? (
            <Stats {...props} onSessionExpired={leave} />
          ) : tab === "users" ? (
            <Users onSessionExpired={leave} mutate={mutate} busy={busy} canInvite={data.registrationInvites} />
          ) : tab === "mail" ? (
            <MailPanel api={api} onSessionExpired={leave} />
          ) : tab === "settings" ? (
            <Settings {...props} onSessionExpired={leave} />
          ) : (
            <Queue key={tab} {...props} />
          )}
        </main>
      </div>
      {notice && (
        <div className="notice" role="status">
          {notice}
        </div>
      )}
    </>
  );
}
function Modal({ title, children, close }) {
  const element = ref();
  effect(() => {
    let d = element.current;
    d.showModal();
    return () => d.close();
  }, []);
  return (
    <dialog ref={element} onCancel={close} aria-label={title}>
      <div className="between">
        <h2>{title}</h2>
        <button className="icon" aria-label="Закрыть" onClick={close}>
          <X />
        </button>
      </div>
      {children}
    </dialog>
  );
}
function Composer({ mutate, busy, enabled, data }) {
  const [text, type] = state("");
  return (
    <form
      className="paper compose"
      onSubmit={async (e) => {
        e.preventDefault();
        if (await mutate("message", { text }, "Сообщение опубликовано в чате")) type("");
      }}
    >
      <label>
        Режим чата
        <select disabled={busy || !enabled} value={data.config.chatMode ?? 0}
          onChange={e => {
            const mode = e.target.value === "paused" ? "paused" : Number(e.target.value);
            mutate("chat-mode", { mode, version: data.version }, "Режим чата изменён");
          }}>
          {chatIntervals.map(n => <option key={n} value={n}>{n ? "Раз в " + n + " с" : "Обычный"}</option>)}
          <option value="paused">Пауза</option>
        </select>
      </label>
      <label>
        Подпись
        <input value={chatModerator} readOnly />
      </label>
      <label>
        Сообщение
        <input
          value={text}
          onChange={(e) => type(e.target.value)}
          maxLength={300}
          placeholder="Сообщение от модератора"
        />
      </label>
      <button className="primary" disabled={!enabled || busy || !text.trim()}>
        {enabled ? "Написать в чат" : "Чат отключён"}
      </button>
      {enabled && <small className="chatModeHelp">{data.config.chatMode === "paused"
        ? "Приём приостановлен. Участники могут читать чат, модератор может писать."
        : "Интервал действует для каждого участника. Модератор может писать без пауз."}</small>}
    </form>
  );
}
function Card({ item: x, data, rows, mutate, busy, show }) {
  const [downloading, setDownloading] = state(false);
  const [mediaError, setMediaError] = state("");
  const chat = x.kind === "chat",
    generalBlock = chat && data.blocked.includes(x.author),
    blocked = data.blocked.includes(chat ? chatBlockKey(x.author) : x.author),
    media = "/admin/media/" + x.id,
    storyConsent = x.consent === true;
  const edit = (action, extra = {}) => mutate("edit", { id: x.id, rev: x.rev, action, ...extra });
  const chatActions = { approved: x.status === "rejected" ? "Восстановить" : "Опубликовать", rejected: "Удалить из чата" };
  const blockLabel = chat
    ? (blocked ? "Разблокировать в чате" : "Заблокировать в чате")
    : (blocked ? "Вернуть доступ автору" : "Закрыть доступ автору");
  const buttons =
    chat
      ? x.status === "approved"
        ? ["rejected"]
        : ["approved", "rejected"]
      : ["approved", ...(onAir.includes(x.kind) ? ["aired"] : []), "rejected"];
  return (
    <article className={`paper entry${x.storyRank ? " storyLeader" : ""}`}>
      <div className="meta">
        <span>№{x.id}</span>
        <time>{localTime(x.created)}</time>
        <strong>
          {x.name}
          {x.city ? ", " + x.city : ""}
        </strong>
        {x.email && <span>{x.kind === "stories" && "Почта автора · "}{x.email}</span>}
        {x.kind === "answers" && !x.sample && <small>{x.verified ? "Почта подтверждена" : "Почта не подтверждена"}</small>}
        {x.sample === 1 && <small>Пример</small>}
        <span className={"status " + x.status}>{(chat ? chatStates : states)[x.status]}</span>
        {chat && (blocked || generalBlock) && <small>Автор заблокирован</small>}
      </div>
      {x.category && (
        <div className="details">
          {x.category}
          {x.ready && (x.kind !== "stories" || storyConsent) ? " · Готов к эфиру" : ""}
        </div>
      )}
      {x.kind === "stories" && (
        <div className="details storyRating">
          <span>Лайки · <b>{x.likes ?? 0}</b></span>
          {x.storyRank && <strong>Место {x.storyRank} в категории</strong>}
          <span>{storyConsent ? "Согласие на эфир получено" : "Без согласия на эфир"}</span>
        </div>
      )}
      {x.to && (
        <div className="details">
          Кому — {x.to} · {x.consent ? "Можно в эфир" : "Без разрешения на эфир"}
        </div>
      )}
      <p>{x.text}</p>
      {x.original && <small>Исходное название — {x.original}</small>}
      {x.team && <div className="details">{x.team}</div>}
      {x.phone && <div className="details">Телефон · {x.phone}</div>}
      {x.round && (
        <div className="details">
          Окошко №{x.round} · {String(x.round).padStart(2, "0")}:00
        </div>
      )}
      {x.region && (
        <div className="details">
          Регион · <b>{x.region}</b>　 Запросов в регионе ·{" "}
          <b>
            {
              new Set(
                rows
                  .filter(
                    (v) =>
                      v.kind === "tracks" &&
                      v.status !== "rejected" &&
                      v.region === x.region &&
                      trackKey(x.text) === trackKey(v.text),
                  )
                  .map((v) => v.email?.trim().toLowerCase() || v.author),
              ).size
            }
          </b>
        </div>
      )}
      {(x.mime || x.fixture) && (
        <div className="media">
          {x.kind === "cards" ? (
            <button className="preview" onClick={() => show({ mode: "image", x })}>
              <img src={media} alt="Посмотреть открытку" />
            </button>
          ) : (
            <audio
              src={media}
              controls
              preload="none"
              onPlay={(e) =>
                document.querySelectorAll("audio").forEach((a) => {
                  if (a !== e.target) a.pause();
                })
              }
            />
          )}
          <a href={media} aria-disabled={downloading} onClick={async (event) => {
            event.preventDefault();
            if (downloading) return;
            setMediaError("");
            setDownloading(true);
            const extension = { "image/jpeg": "jpg", "audio/wav": "wav", "audio/webm": "webm", "audio/mp4": "m4a" }[
              x.mime
            ] || (x.fixture === "card" ? "webp" : "mp3");
            try { await saveMedia(media, `radio-${x.id}.${extension}`); }
            catch (error) { setMediaError(error.message); }
            finally { setDownloading(false); }
          }}>
            <Download />
            Скачать {x.kind === "cards" ? "открытку" : "запись"}
          </a>
          {mediaError && <p role="alert">{mediaError}</p>}
        </div>
      )}
      <div className="actions">
        {x.kind === "stories" && (
          <>
            <button aria-pressed={!!x.interesting} onClick={() => edit("interesting")}>
              <Star />
              {x.interesting ? "Интересная" : "Отметить интересной"}
            </button>
            <button
              aria-pressed={!!x.selected}
              disabled={busy || (!storyConsent && !x.selected)}
              onClick={() => edit("selected")}
            >
              <Mic />
              {x.selected ? "В подборке для эфира" : "В подборку для эфира"}
            </button>
          </>
        )}
        {buttons
          .filter((k) => k !== x.status)
          .map((k) => (
            <button
              key={k}
              className={k}
              disabled={busy || (k === "aired" && x.consent === false)}
              onClick={() => edit("status", { status: k })}
            >
              {k === "approved" ? <Check /> : k === "rejected" ? <X /> : <Play />}
              {(chat ? chatActions : buttonText)[k]}
            </button>
          ))}
        {x.kind === "tracks" && (
          <button onClick={() => show({ mode: "track", x })}>
            <Pencil />
            Уточнить трек
          </button>
        )}
        {!x.host && !generalBlock && (
          <button className="block" disabled={busy} onClick={() => show({ mode: "block", x, blocked })}>
            {blockLabel}
          </button>
        )}
      </div>
    </article>
  );
}
function ActionModal({ dialog, show, mutate, busy }) {
  const { mode, x, blocked } = dialog;
  const close = () => show(null);
  async function send(fields) {
    if (await mutate("edit", { id: x.id, rev: x.rev, ...fields }, "Изменения сохранены")) close();
  }
  if (mode === "image")
    return (
      <Modal title={"Открытка №" + x.id} close={close}>
        <img className="enlarged" alt={x.text} src={"/admin/media/" + x.id} />
      </Modal>
    );
  if (mode === "block") {
    const chat = x.kind === "chat";
    const action = chat ? (blocked ? "Разблокировать" : "Заблокировать") : (blocked ? "Вернуть доступ" : "Закрыть доступ");
    const consequence = chat
      ? (blocked ? "снова сможет писать в чат." : "не сможет отправлять новые сообщения в чат.")
      : (blocked ? "снова сможет отправлять заявки и писать в чат." : "не сможет отправлять новые заявки и писать в чате. Прежние записи останутся в кабинете.");
    return (
      <Modal title={action + (chat ? " автора в чате?" : " автору?")} close={close}>
        <p>
          <b>{x.name}</b> {consequence}
        </p>
        <div className="actions">
          <button
            disabled={busy}
            className="primary"
            onClick={() => send({ action: "block", blocked: !blocked })}
          >
            {action}
          </button>
          <button onClick={close}>Отмена</button>
        </div>
      </Modal>
    );
  }
  return (
    <Modal title="Уточнить трек" close={close}>
      <form
        className="stack"
        onSubmit={(e) => {
          e.preventDefault();
          send({ action: "track", ...Object.fromEntries(new FormData(e.target)) });
        }}
      >
        <p>Одинаковые названия объединяются в рейтинге. Исходная заявка сохранится.</p>
        <label>
          Исполнитель и название
          <input name="text" defaultValue={x.text} minLength={2} maxLength={160} required />
        </label>
        <label>
          Регион
          <select name="region" defaultValue={x.region}>
            {regions.map((r) => (
              <option key={r}>{r}</option>
            ))}
          </select>
        </label>
        <button disabled={busy} className="primary">
          Сохранить
        </button>
      </form>
    </Modal>
  );
}
function exportQueue(tab, rows) {
  const fields = {
    id: "Номер",
    created: "Дата (МСК)",
    name: "Автор",
    city: "Город",
    email: "Почта",
    status: "Статус",
    text: "Текст",
    region: "Регион",
    original: "Исходный трек",
    category: "Категория",
    phone: "Телефон",
    team: "Отдел",
    ready: "Готов к эфиру",
    interesting: "Интересная",
    likes: "Лайки",
    storyRank: "Место в категории",
    selected: "Подборка",
    to: "Кому",
    consent: "Согласие на эфир",
    round: "Окошко",
    sample: "Пример",
  };
  const keys = Object.keys(fields).filter((k) => rows.some((x) => x[k] != null));
  download(sections[tab], [
    keys.map((k) => fields[k]),
    ...rows.map((x) =>
      keys.map((k) =>
        k === "created"
          ? localTime(x[k])
          : k === "status"
            ? states[x.status]
            : typeof x[k] === "boolean"
              ? yes(x[k])
              : x[k],
      ),
    ),
  ]);
}
const regionOptions = [["", "Все регионы"], ...regions.slice().sort((a, b) => a.localeCompare(b, "ru"))];
function Leaders({ rows, region, chooseRegion, drill, country = false }) {
  const [approved, only] = state(false);
  const groups = region ? [region] : country ? ["", ...regions] : regions;
  const charts = groups.map((r) => [r, topTracks(rows, r, approved)]);
  function exportAll() {
    download("Топ-10 — " + (region || "регионы") + (rows.some((x) => x.sample) ? " (с примерами)" : ""), [
      ["Регион", "Место", "Трек", "Участники"],
      ...charts.flatMap(([r, items]) => items.map((t, i) => [r || "Вся страна", i + 1, t.title, t.count])),
    ]);
  }
  return (
    <div className="stack charts">
      <div className="between">
        <Select label="Регион рейтинга" value={region} onChange={chooseRegion} options={regionOptions} />
        <label className="check">
          <input type="checkbox" checked={approved} onChange={(e) => only(e.target.checked)} />
          Только одобренные
        </label>
        <button className="export" onClick={exportAll}>
          <FileDown />
          Выгрузить топ-10 (CSV)
        </button>
      </div>
      <p className="hint">
        {rows.some((x) => x.sample) && <b>Включены примеры. </b>}Регион определяется по городу из профиля.
        Запросы объединяются по названию трека. На каждый трек учитывается один запрос от участника.
        Отклонённые заявки исключены. {drill ? "Нажмите на трек, чтобы увидеть заявки." : ""}
      </p>
      <div className={"chartsGrid " + (region ? "single" : "")}>
        {charts.map(([r, items]) => (
          <section className="paper chart" key={r}>
            <div className="between">
              <h2>{r || "Вся страна"}</h2>
              <small>Запросы</small>
            </div>
            {items.length === 0 && <p className="empty">Нет подходящих заявок</p>}
            {items.map((item, i) => {
              const Tag = drill ? "button" : "div";
              return (
                <Tag
                  key={item.key}
                  className="trackRow"
                  onClick={drill ? () => drill(r, item, approved) : undefined}
                >
                  <b>{i + 1}</b>
                  <span>
                    {item.title}
                    <i style={{ width: (100 * item.count) / items[0].count + "%" }} />
                  </span>
                  <strong>{item.count}</strong>
                  {drill && <ChevronRight />}
                </Tag>
              );
            })}
          </section>
        ))}
      </div>
    </div>
  );
}
function StoryLeaders({ show, rows, ...props }) {
  return (
    <div className="stack">
      <p className="hint">
        В топ входят опубликованные истории с лайками. При равном счёте выше история, отправленная позже.
      </p>
      {topics.map((topic) => {
        const leaders = rows.filter((x) => x.category === topic && x.storyRank)
          .sort((a, b) => a.storyRank - b.storyRank);
        return (
          <section className="stack" key={topic}>
            <h2>{topic}</h2>
            {leaders.length ? leaders.map((x) => <Card key={x.id} item={x} rows={rows} show={show} {...props} />)
              : <p className="paper empty">Пока нет историй с лайками</p>}
          </section>
        );
      })}
    </div>
  );
}
function Queue(props) {
  const { rows, tab, data } = props;
  const tracks = tab === "tracks";
  const answers = tab === "answers";
  const [filter, status] = state(tab === "chat" || answers ? "all" : "pending"),
    [q, search] = state(""),
    [region, select] = state(""),
    [view, mode] = state("list"),
    [order, sort] = state(tracks ? "title" : "new"),
    [cat, category] = state(answers ? "8" : ""),
    [selection, selectStory] = state(""),
    [page, paginate] = state(0),
    [dialog, show] = state(),
    [match, focus] = state(null),
    [correctOnly, setCorrectOnly] = state(false);
  function isCorrect(row) {
    const key = data.answerRounds?.find((item) => item.round === row.round)?.correct;
    return !!key && row.status !== "rejected" && keyFor(row.text) === keyFor(key);
  }
  const filtered = rows.filter(
    (x) =>
      x.kind === tab &&
      (filter === "all" || filter === x.status) &&
      (!region || x.region === region) &&
      (!cat || x.category === cat || String(x.round) === cat) &&
      (!correctOnly || isCorrect(x)) &&
      (!selection || (x[selection] && (selection === "interesting" || x.consent === true))) &&
      (!match || (trackKey(x.text) === match.key && x.status !== "rejected")) &&
      (!q ||
        keyFor(
          [
            x.name,
            x.email,
            x.city,
            x.text,
            x.to,
            x.phone,
            x.team,
            x.region,
            x.category,
            x.original,
            x.id,
          ].join(" "),
        ).includes(keyFor(q))),
  );
  filtered.sort((a, b) => {
    if (order === "title") return trackKey(a.text).localeCompare(trackKey(b.text), "ru") || b.created - a.created;
    return order === "region"
      ? a.region.localeCompare(b.region, "ru") || b.created - a.created
      : answers && isCorrect(a) !== isCorrect(b)
        ? Number(isCorrect(b)) - Number(isCorrect(a))
        : order === "old"
        ? a.created - b.created
        : b.created - a.created;
  });
  const pages = Math.max(1, Math.ceil(filtered.length / 15)),
    index = Math.min(page, pages - 1);
  const change = (fn) => (v) => {
    paginate(0);
    focus(null);
    fn(v);
  };
  function clear() {
    search("");
    category("");
    selectStory("");
    select("");
    status("all");
    setCorrectOnly(false);
    paginate(0);
    focus(null);
  }
  function drill(r, item, approved) {
    clear();
    select(r);
    focus(item);
    status(approved ? "approved" : "all");
    mode("list");
    window.scrollTo(0, 0);
  }
  const statuses = tab === "chat"
    ? ["all", "approved", "rejected", ...(rows.some((row) => row.kind === "chat" && row.status === "pending") ? ["pending"] : [])]
    : ["all", "pending", "approved", ...(onAir.includes(tab) ? ["aired"] : []), "rejected"];
  return (
    <div className="stack">
      <div className="between heading">
        <h1>{sections[tab]}</h1>
        {(tracks || tab === "stories") && (
          <div className="pills modes">
            {[
              ["list", "Заявки"],
              tracks ? ["top", "Топ-10 по регионам"] : ["storyLeaders", `Топ-${storyLeaderLimit} по категориям`],
            ].map(([key, title]) => (
              <button key={key} aria-pressed={view === key} onClick={() => mode(key)}>
                {title}
              </button>
            ))}
          </div>
        )}
      </div>
      {view === "storyLeaders" ? (
        <StoryLeaders show={show} {...props} />
      ) : view === "top" ? (
        <Leaders region={region} chooseRegion={change(select)} rows={rows} drill={drill} />
      ) : (
        <>
          <div className="tools">
            <div className="pills" aria-label="Статус">
              {statuses.map((k) => (
                <button key={k} aria-pressed={filter === k} onClick={() => change(status)(k)}>
                  {(tab === "chat" ? chatStates : states)[k]}
                </button>
              ))}
            </div>
            <div className="search">
              <Search />
              <input
                type="search"
                aria-label="Поиск"
                placeholder="Поиск"
                value={q}
                onChange={(e) => change(search)(e.target.value)}
              />
            </div>
            <button
              className="export"
              disabled={!filtered.length}
              onClick={() => exportQueue(tab, filtered)}
            >
              <FileDown />
              Выгрузить в Excel (CSV)
            </button>
          </div>
          <div className="line">
            {tracks && (
              <>
                <Select label="Регион" value={region} onChange={change(select)} options={regionOptions} />
                <Select
                  label="Сортировка"
                  value={order}
                  onChange={sort}
                  options={[
                    ["title", "По названию трека А–Я"],
                    ["new", "Сначала новые"],
                    ["old", "Сначала старые"],
                    ["region", "По регионам А–Я"],
                  ]}
                />
              </>
            )}
            {tab === "stories" && (
              <>
                <Select
                  label="Категория"
                  value={cat}
                  onChange={change(category)}
                  options={[["", "Все категории"], ...topics]}
                />
                <Select
                  label="Подборка"
                  value={selection}
                  onChange={change(selectStory)}
                  options={[
                    ["", "Все истории"],
                    ["interesting", "Интересные"],
                    ["selected", "В подборке для эфира"],
                    ["ready", "Готовы к эфиру"],
                  ]}
                />
              </>
            )}
            {answers && (
              <>
                <Select
                  label="Окошко"
                  value={cat}
                  onChange={change(category)}
                  options={[["", "Все окошки"], ...[8, 9, 10, 11].map((n) => [n, "Окошко №" + n])]}
                />
                <label>
                  <input type="checkbox" checked={correctOnly} onChange={(e) => change(setCorrectOnly)(e.target.checked)} />
                  Только верные ответы
                </label>
              </>
            )}
            {match && (
              <button onClick={() => mode("top")}>
                <ArrowLeft />К топ-10
              </button>
            )}
            {(match || q || region || cat || selection) && (
              <button onClick={clear}>
                <X />
                Сбросить
              </button>
            )}
            <small>Найдено · {filtered.length}</small>
          </div>
          {answers && cat && <AnswerPanel key={cat} round={Number(cat)} {...props} />}
          {match && <h2>{match.title}</h2>}
          {tab === "chat" && <Composer {...props} enabled={data.config.chat} />}
          {filtered.length === 0 && <div className="paper empty">Здесь пока пусто</div>}
          {filtered.slice(index * 15, index * 15 + 15).map((x) => (
            <Card key={x.id} item={x} show={show} {...props} />
          ))}
          {pages > 1 && (
            <div className="pager">
              <button
                disabled={!index}
                onClick={() => {
                  paginate(index - 1);
                  window.scrollTo(0, 0);
                }}
              >
                <ChevronLeft />
                Назад
              </button>
              {index + 1} из {pages}
              <button
                disabled={index >= pages - 1}
                onClick={() => {
                  paginate(index + 1);
                  window.scrollTo(0, 0);
                }}
              >
                Далее
                <ChevronRight />
              </button>
            </div>
          )}
        </>
      )}
      {dialog && <ActionModal {...props} dialog={dialog} show={show} />}
    </div>
  );
}
function Users({ canInvite, ...props }) {
  const [view, choose] = state("registered");
  if (!canInvite) return <RegisteredUsers {...props} />;
  const tabs = [["registered", "Зарегистрированные"], ["requests", "Заявки на регистрацию"]];
  function navigate(event) {
    const keys = { Home: "registered", End: "requests" };
    if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) return;
    event.preventDefault();
    const next = keys[event.key] || (view === "registered" ? "requests" : "registered");
    choose(next);
    document.getElementById("users-tab-" + next).focus();
  }
  return <section className="stack registrationPage">
    <h1>{sections.users}</h1>
    <div className="registrationTabs" role="tablist" aria-label={sections.users} onKeyDown={navigate}>
      {tabs.map(([key, title]) => <button key={key} type="button" role="tab" id={"users-tab-" + key}
        tabIndex={view === key ? 0 : -1} aria-selected={view === key} aria-controls={"users-panel-" + key}
        onClick={() => choose(key)}>{title}</button>)}
    </div>
    <div role="tabpanel" id="users-panel-registered" aria-labelledby="users-tab-registered" hidden={view !== "registered"}>
      {view === "registered" && <RegisteredUsers {...props} embedded />}
    </div>
    <div role="tabpanel" id="users-panel-requests" aria-labelledby="users-tab-requests" hidden={view !== "requests"}>
      {view === "requests" && <Registrations api={api} onSessionExpired={props.onSessionExpired} />}
    </div>
  </section>;
}
function RegisteredUsers({ onSessionExpired, mutate, busy, embedded = false }) {
  const [search, setSearch] = state("");
  const [resetUser, selectResetUser] = state(null);
  const [resetError, setResetError] = state("");
  const [request, setRequest] = state({ page: 1, search: "" });
  const [result, setResult] = state(null);
  const [exporting, setExporting] = state(false);
  const [exportError, setExportError] = state("");
  const heading = ref(null);
  function load(page, search = request.search) {
    setResult(null);
    setRequest({ page, search });
  }
  function paginate(page) {
    heading.current.focus();
    window.scrollTo(0, 0);
    load(page);
  }
  effect(() => {
    let active = true;
    const query = new URLSearchParams({ page: request.page });
    if (request.search) query.set("q", request.search);
    api("users?" + query).then((data) => {
      if (active) setResult({ data });
    }).catch((error) => {
      if (!active) return;
      if (error.status === 401) onSessionExpired();
      else setResult({ failed: true });
    });
    return () => { active = false; };
  }, [request, onSessionExpired]);
  const { data, failed } = result ?? {};
  async function changeRole(email, action) {
    const message = action === "grant" ? "Администратор назначен" : "Роль администратора снята";
    await mutate("user-role", { email, action }, message);
    setResult(null);
    setRequest((current) => ({ ...current }));
  }
  async function exportUsers() {
    setExporting(true);
    setExportError("");
    try {
      const { rows } = await api("users-export");
      download("Зарегистрированные пользователи-" + new Date().toISOString().slice(0, 10),
        [["ФИО", "Почта", "Компания"], ...rows]);
    } catch (error) {
      if (error.status === 401) onSessionExpired();
      else setExportError("Не удалось выгрузить пользователей. Попробуйте ещё раз.");
    } finally {
      setExporting(false);
    }
  }
  function closeReset(event) {
    if (busy) {
      event?.preventDefault();
      return;
    }
    selectResetUser(null);
  }
  return (
    <section className="stack usersPanel" aria-labelledby="users-title">
      <div className="between heading">
        {embedded ? <h2 id="users-title" className="registrationSrOnly" tabIndex={-1} ref={heading}>Зарегистрированные пользователи</h2>
          : <h1 id="users-title" tabIndex={-1} ref={heading}>{sections.users}</h1>}
        <button className="primary" disabled={exporting} onClick={exportUsers}>
          <Download aria-hidden="true" /> {exporting ? "Выгружаем…" : "Выгрузить всех в Excel (CSV)"}
        </button>
        <button onClick={() => load(data?.page ?? request.page)} disabled={!result}>
          <RotateCw aria-hidden="true" /> Обновить
        </button>
      </div>
      {exportError && <p role="alert">{exportError}</p>}
      <form className="usersSearch" role="search" onSubmit={(event) => {
        event.preventDefault();
        load(1, search.trim());
      }}>
        <label>
          Поиск пользователей
          <input type="search" value={search} onChange={(event) => setSearch(event.target.value)}
            placeholder="Имя, фамилия, компания, город, роль или почта" maxLength={160}
            aria-describedby="users-search-hint" />
        </label>
        <button>Найти</button>
        {(search || request.search) && <button type="button" onClick={() => { setSearch(""); load(1, ""); }}>Сбросить</button>}
      </form>
      <small id="users-search-hint">Можно сочетать несколько условий, например «МТС Минск» или «администратор @mts.ru».</small>
      <small role="status">
        {data ? `${request.search ? "Найдено" : "Всего"} · ${data.total.toLocaleString("ru-RU")}` :
          !failed && "Загружаем список…"}
      </small>
      {failed && (
        <div className="paper between">
          <p role="alert">Не удалось загрузить список пользователей</p>
          <button onClick={() => load(request.page)}>Повторить</button>
        </div>
      )}
      {data && (data.users.length ? (
        <ul className="paper usersList" role="list" aria-label="Зарегистрированные пользователи">
          {data.users.map(({ email, name, company, city, migrated, admin, canRevokeAdmin }) => (
            <li key={email}>
              <div className="userIdentity">
                <strong>{name || email}</strong>
                {name && <span>{email}</span>}
                {migrated && <small>Аккаунт перенесён</small>}
                <div className="userActions">
                  <button disabled={busy} onClick={() => {
                    setResetError("");
                    selectResetUser({ email, name });
                  }}
                    aria-label={`Сбросить прогресс в окошках у ${email}`}>Сбросить прогресс в окошках</button>
                  <button disabled={busy} onClick={() => {
                    setResetError("");
                    selectResetUser({ email, name, cards: true });
                  }} aria-label={`Сбросить лимит открыток у ${email}`}>Сбросить лимит открыток</button>
                </div>
              </div>
              <dl className="userFacts">
                <div><dt>Компания</dt><dd>{company || "—"}</dd></div>
                <div><dt>Город</dt><dd>{city || "—"}</dd></div>
                <div>
                  <dt>Роль</dt>
                  <dd>{admin ? "Администратор" : "Участник"}</dd>
                  {!admin && <button className="roleButton" disabled={busy} onClick={() => changeRole(email, "grant")}
                    aria-label={`Назначить администратором ${email}`}>Назначить</button>}
                  {canRevokeAdmin && <button className="roleButton" disabled={busy} onClick={() => changeRole(email, "revoke")}
                    aria-label={`Снять роль администратора у ${email}`}>Снять роль</button>}
                </div>
              </dl>
            </li>
          ))}
        </ul>
      ) : <p className="paper empty">{request.search ? "По этому запросу никого не нашли. Попробуйте сократить запрос." : "Пока нет зарегистрированных пользователей"}</p>)}
      {data?.pages > 1 && (
        <div className="pager" role="group" aria-label="Страницы списка пользователей">
          <button disabled={data.page === 1} onClick={() => paginate(data.page - 1)}>
            <ChevronLeft aria-hidden="true" /> Назад
          </button>
          <span>{data.page} из {data.pages}</span>
          <button disabled={data.page === data.pages} onClick={() => paginate(data.page + 1)}>
            Далее <ChevronRight aria-hidden="true" />
          </button>
        </div>
      )}
      {resetUser && (
        <Modal title={resetUser.cards ? "Сбросить лимит открыток?" : "Сбросить прогресс в окошках?"} close={closeReset}>
          <p><b>{resetUser.name || resetUser.email}</b>{resetUser.name && <> · {resetUser.email}</>}</p>
          {resetUser.cards ? <p>Пользователю снова будут доступны пять генераций в окошке 6. Ранее созданные открытки сохранятся в профиле. Общий лимит кампании учитывается как прежде.</p>
            : <p>Будут удалены результаты и выборы в окошках, предложенные треки, истории, включая опубликованные, открытки, голоса, лайки и ответы. Аккаунт, сообщения чата и протоколы завершённых розыгрышей сохранятся.</p>}
          {resetError && <p role="alert">{resetError}</p>}
          <div className="actions">
            <button autoFocus disabled={busy} onClick={closeReset}>Отмена</button>
            <button className="primary" disabled={busy} onClick={async () => {
              setResetError("");
              if (await mutate(resetUser.cards ? "user-reset-card-limit" : "user-reset-advent", { email: resetUser.email, confirmed: true },
                resetUser.cards ? "Лимит открыток восстановлен" : "Прогресс в окошках сброшен", setResetError)) {
                selectResetUser(null);
              }
            }}>{resetUser.cards ? "Сбросить лимит" : "Сбросить прогресс"}</button>
          </div>
        </Modal>
      )}
    </section>
  );
}
function DailyStats({ onSessionExpired }) {
  const [date, setDate] = state(moscowDay);
  const [report, setReport] = state(null);
  const [failure, setFailure] = state("");
  const [refresh, reload] = state(0);
  const [activeOnly, setActiveOnly] = state(false);
  const [search, setSearch] = state("");
  const [page, setPage] = state(1);
  effect(() => {
    let active = true;
    setReport(null);
    setFailure("");
    if (date) api("daily-report?" + new URLSearchParams({ date })).then((result) => {
      if (active) setReport(result);
    }).catch((error) => {
      if (!active) return;
      if (error.status === 401) onSessionExpired();
      else setFailure(error.message);
    });
    return () => { active = false; };
  }, [date, refresh, onSessionExpired]);
  const matching = (report?.users ?? []).filter(user =>
    (!activeOnly || user.active) &&
    (user.name + " " + user.email).toLowerCase().includes(search.trim().toLowerCase()));
  const pages = Math.max(1, Math.ceil(matching.length / 25));
  const visible = matching.slice((page - 1) * 25, page * 25);
  function exportReport() {
    download("Статистика-" + report.date, [
      ["Дата", "Имя и фамилия", "Почта", "Зарегистрировался сегодня", "Активен", ...dailyColumns.map(([, title]) => title)],
      ...report.users.map(user => [report.date, user.name, user.email,
        user.registrationDateKnown ? yes(user.registered) : "Дата неизвестна", yes(user.active),
        ...dailyColumns.map(([key]) => user.counts[key])]),
      [report.date, "Всего", "", report.registered, report.active, ...dailyColumns.map(([key]) => report.totals[key])],
    ]);
  }
  return (
    <section className="paper stack dailyReport" aria-labelledby="daily-title">
      <div className="between">
        <h2 id="daily-title">Статистика по дням</h2>
        <button className="primary" disabled={!report} onClick={exportReport}><Download aria-hidden="true" /> Скачать CSV</button>
      </div>
      <div className="dailyControls">
        <label>Дата (МСК)<input type="date" value={date} max={moscowDay()} onChange={event => {
          setDate(event.target.value); setPage(1);
        }} /></label>
        <button disabled={!date} onClick={() => { reload(n => n + 1); setPage(1); }}><RotateCw aria-hidden="true" /> Обновить</button>
      </div>
      {failure && <p role="alert">{failure}</p>}
      {!report && !failure && date && <p role="status">Загружаем статистику…</p>}
      {report && <>
        <div className="dailySummary">
          <div><strong>{report.users.length}</strong><span>Аккаунтов в отчёте</span></div>
          <div><strong>{report.registered}</strong><span>Новых за день</span></div>
          <div><strong>{report.active}</strong><span>Активных за день</span></div>
        </div>
        {report.unknownRegistrations > 0 && <small>У {report.unknownRegistrations} аккаунтов точная дата регистрации неизвестна.</small>}
        <div className="dailyControls">
          <label>Поиск по имени или почте<input type="search" value={search} onChange={event => { setSearch(event.target.value); setPage(1); }} /></label>
          <label className="dailyToggle"><input type="checkbox" checked={activeOnly} onChange={event => {
            setActiveOnly(event.target.checked); setPage(1);
          }} /> Только активные</label>
        </div>
        <small>Числа показывают количество действий за выбранный день. Открытия окошек считаются по уникальным номерам. Прокрутите таблицу вправо для просмотра всех активностей. Отчёт CSV включает всех участников за эту дату.</small>
        <div className="dailyTableScroll" tabIndex={0} role="region" aria-label="Статистика участников по активностям">
          <table className="dailyTable">
            <thead><tr><th scope="col">Участник</th>{dailyColumns.map(([key, title]) => <th scope="col" key={key}>{title}</th>)}</tr></thead>
            <tbody>
              <tr className="dailyTotal"><th scope="row">Всего за день</th>{dailyColumns.map(([key]) => <td key={key}>{report.totals[key]}</td>)}</tr>
              {visible.map(user => <tr key={user.email}><th scope="row">{user.name || user.email}<small>{user.name && user.email}</small></th>
                {dailyColumns.map(([key]) => <td className={user.counts[key] ? "hasCount" : ""} key={key}>{user.counts[key]}</td>)}
              </tr>)}
            </tbody>
          </table>
        </div>
        {!matching.length && <p>Участники не найдены</p>}
        <div className="pager">
          <span>{matching.length.toLocaleString("ru-RU")} участников</span>
          {pages > 1 && <>
            <button disabled={page === 1} onClick={() => setPage(n => n - 1)}>Назад</button>
            <span>{page} из {pages}</span>
            <button disabled={page === pages} onClick={() => setPage(n => n + 1)}>Далее</button>
          </>}
        </div>
      </>}
    </section>
  );
}
function CardGenerationStats({ onSessionExpired }) {
  const [stats, show] = state(null);
  const [stale, markStale] = state(false);
  effect(() => {
    let active = true;
    let loading = false;
    async function update() {
      if (document.hidden || loading) return;
      loading = true;
      try {
        const value = await api("card-generation");
        if (active) {
          show(value);
          markStale(false);
        }
      } catch (error) {
        if (active && error.status === 401) onSessionExpired();
        else if (active) markStale(true);
      } finally {
        loading = false;
      }
    }
    update();
    const timer = setInterval(update, 10000);
    document.addEventListener("visibilitychange", update);
    return () => {
      active = false;
      clearInterval(timer);
      document.removeEventListener("visibilitychange", update);
    };
  }, [onSessionExpired]);
  return (
    <section className="stack" aria-labelledby="card-generation-title">
      <h2 id="card-generation-title">Генерация открыток</h2>
      {stale && <p role="status" className="hint">{stats ? "Не удалось обновить данные. Показан последний срез." : "Не удалось загрузить данные."}</p>}
      {!stats && !stale && <p className="hint" role="status">Загружаем данные…</p>}
      {stats && (
        <>
          <p className="hint">{stats.paused ? "Приём заявок приостановлен." :
            stats.enabled ? "Приём заявок включён." : "Приём заявок выключен."}</p>
          <CardProviderStatus settings={stats} />
          <div className="numbers generationNumbers">
            {[
              [stats.limit ? stats.remaining : "—", "Осталось генераций"],
              [stats.limit || "Не задан", "Лимит кампании"],
              [stats.reserved, "В резерве"],
              [stats.spent, "Списано"],
              [stats.waiting, "В очереди"],
              [stats.running, "В обработке"],
              [stats.ready, "Готово"],
              [stats.failed, "С ошибкой"],
              ...(stats.uncertain ? [[stats.uncertain, "Списание требует сверки"]] : []),
            ].map(([value, name]) => (
              <div key={name} className="paper"><strong>{value}</strong><span>{name}</span></div>
            ))}
          </div>
        </>
      )}
    </section>
  );
}

function CompanyStats({ companies = [], registered }) {
  const format = (n) => n.toLocaleString("ru-RU");
  return (
    <section className="paper chart companyStats" aria-labelledby="company-stats-title">
      <h2 id="company-stats-title">Регистрации по компаниям</h2>
      <p className="hint">Всего зарегистрировано: {format(Number(registered))}</p>
      {companies.length ? companies.map(({ company, count }) => {
        const share = registered ? 100 * count / registered : 0;
        return (
          <div className="metric" key={company}>
            <span>{company}</span>
            <b>{format(count)} · {share.toLocaleString("ru-RU", { maximumFractionDigits: 2 })}%</b>
            <div aria-hidden="true"><i style={{ width: share + "%" }} /></div>
          </div>
        );
      }) : <p className="hint">Пока нет зарегистрированных пользователей</p>}
    </section>
  );
}
function Stats({ rows, data, jump, onSessionExpired }) {
  const [region, select] = state("");
  const [archive, showArchive] = state(false);
  const { metrics, historicalEvents, updatedAt, statsStale } = data;
  const events = archive ? historicalEvents ?? [] : data.events;
  const actualRows = rows.filter((item) => !item.sample);
  const total = (n) => events.filter((x) => x.name === n).reduce((a, x) => a + Number(x.n), 0);
  const panels = [
    ["Типажи теста", "quiz", quizResults.map((result) => result.name), 0,
      "Прохождений — " + total("quiz") + (archive ? "" : " · Участников — " + metrics.quiz_people)],
    [
      "Частоты BRAIN",
      "forecast",
      forecastStations.map(({ letter, frequency }) => letter + " · " + frequency + " FM"),
      0,
      "Открыли — " +
        total("receiver") +
        " · Прогнозов — " + total("forecast") +
        (archive ? "" : " · Участников — " + metrics.listeners) +
        " · Запросили скачивание — " +
        total("forecastSave"),
    ],
    ...(total("forecastCategory")
      ? [["Категории предсказаний · архив", "forecastCategory", [
          "Про работу и команду",
          "Про работу с юмором",
          "Про Новый год и жизнь",
          "Новогодние предсказания с юмором",
        ], 0]]
      : []),
    ...["Стиль", "Эффект", "Фраза"].map((n, i) => [
      "Джингл · " + n,
      "jingle",
      jingle[i].map((x) => x.label),
      i,
      i === 0
        ? "Собрали — " +
          total("jingle") +
          (archive ? "" : " · Участников — " + metrics.makers) +
          " · Запросили скачивание — " +
          total("jingleSave")
        : "",
    ]),
    ["Звуковая карта · Голоса", "map", regions, 0, "Всего — " + total("map")],
  ];
  return (
    <div className="stack">
      <h1>Статистика</h1>
      <p className="hint" role={statsStale ? "status" : undefined}>
        {statsStale && "Обновить статистику не удалось. "}Последний срез {localTime(updatedAt)} МСК
      </p>
      <div className="numbers">
        {[
          [metrics.registered, "Аккаунты", "users"],
          [metrics.active, "Активные за 24 часа"],
          [metrics.logins, "Успешные входы"],
          [metrics.historical_authors, "Авторы архивных событий"],
          ...queues.map((k) => [actualRows.filter((x) => x.kind === k).length, sections[k], k]),
        ].map(([n, label, key]) => key ? (
          <button key={label} onClick={() => jump(key)} className="paper">
            <strong>{n}</strong>
            <span>{label}</span>
          </button>
        ) : (
          <div key={label} className="paper"><strong>{n}</strong><span>{label}</span></div>
        ))}
      </div>
      <CompanyStats companies={data.companies} registered={metrics.registered} />
      <CardGenerationStats onSessionExpired={onSessionExpired} />
      <DailyStats onSessionExpired={onSessionExpired} />
      <div className="pills" aria-label="Источник событий">
        <button aria-pressed={!archive} onClick={() => showArchive(false)}>События аккаунтов</button>
        <button aria-pressed={archive} onClick={() => showArchive(true)}>Архив событий</button>
      </div>
      <div className="chartsGrid">
        {panels.map(([title, event, labels, col, note]) => (
          <section className="paper chart" key={title}>
            <h2>{title}</h2>
            {labels.map((label, i) => {
              const n = events
                .filter((x) => x.name === event && +x.value.split(",")[col] === i)
                .reduce((a, x) => a + Number(x.n), 0);
              const pct = Math.round((100 * n) / (total(event) || 1));
              return (
                <div key={i} className="metric">
                  <span>{label}</span>
                  <b>
                    {n} · {pct}%
                  </b>
                  <div>
                    <i style={{ width: pct + "%" }} />
                  </div>
                </div>
              );
            })}
            {note && <small>{note}</small>}
          </section>
        ))}
      </div>
      <h2>Топ-10 треков по стране и регионам</h2>
      <Leaders country rows={actualRows} region={region} chooseRegion={select} />
    </div>
  );
}
function DocumentUpload({ kind, published, mutate, busy }) {
  const [file, choose] = state(null),
    [error, fail] = state("");
  async function publish(event) {
    event.preventDefault();
    if (!file) return;
    if (!/\.pdf$/i.test(file.name)) return fail("Выберите PDF-файл");
    if (file.size > maxDocumentBytes) return fail("Максимальный размер файла — 10 МБ");
    const form = event.currentTarget;
    if (await mutate("documents/" + kind, file, "Документ опубликован")) {
      form.reset();
      choose(null);
    }
  }
  return (
    <form className="documentUpload" onSubmit={publish}>
      <label>
        {kind === "consent" ? "Согласие на\u00a0обработку персональных данных" : siteDocuments[kind]}
        <input
          type="file"
          accept=".pdf,application/pdf"
          disabled={busy}
          onChange={(e) => {
            choose(e.target.files[0] || null);
            fail("");
          }}
        />
      </label>
      {published ? (
        <a className="publishedDocument" href={documentUrl(kind)} target="_blank" rel="noopener">
          Открыть опубликованный файл «{published}»
        </a>
      ) : <small>Файл пока не опубликован</small>}
      {error && <p role="alert">{error}</p>}
      <div className="actions">
        <button disabled={!file || busy}>{published ? "Заменить PDF" : "Опубликовать PDF"}</button>
      </div>
    </form>
  );
}
function Settings({ data, mutate, busy, toast, onSessionExpired }) {
  const [c, change] = state(data.config),
    [version, rev] = state(data.version);
  function input(k, label, type = "text", hint = "") {
    const props = { value: c[k], onChange: (e) => change({ ...c, [k]: e.target.value }) };
    return (
      <label>
        {label}
        {type === "area" ? <textarea {...props} /> : <input type={type} {...props} />}
        {hint && <small>{hint}</small>}
      </label>
    );
  }
  const checkbox = (k, label) => (
    <label className="check">
      <input type="checkbox" checked={c[k]} onChange={(e) => change({ ...c, [k]: e.target.checked })} />
      {label}
    </label>
  );
  async function submit(e) {
    e.preventDefault();
    if (await mutate("settings", { config: c, version }, "Настройки сохранены")) rev(version + 1);
  }
  async function addCity(e) {
    e.preventDefault();
    const form = e.currentTarget;
    const { name, country } = Object.fromEntries(new FormData(form));
    if (await mutate("foreign-city", { name, country, version }, "Город добавлен")) {
      rev(version + 1);
      form.reset();
    }
  }
  const phase = phaseAt(c);
  return (
    <div className="stack settings">
      <h1>Настройки</h1>
      <section className="paper stack">
        <h2>Финальное окошко №12</h2>
        <p>{data.config.final ? "Окошко открыто для участников" : "Окошко закрыто до открытия вручную."}</p>
        <div className="actions">
          <button className="primary" disabled={busy || data.config.final} onClick={async () => {
            if (!window.confirm("Открыть окошко №12 для всех участников?")) return;
            const result = await mutate("open-final", {}, "Окошко №12 открыто");
            if (result) {
              rev(result.version);
              change(old => ({ ...old, final: true }));
            }
          }}>{data.config.final ? "Окошко №12 открыто" : "Открыть окошко №12"}</button>
        </div>
      </section>
      <CardGenerationSettings api={api} onSessionExpired={onSessionExpired} closed={phaseAt(data.config) === 13} />
      <section className="paper stack">
        <h2>Документы акции</h2>
        <p>Загрузите отдельный PDF для каждого документа. После публикации файлы открываются из формы входа и подвала сайта. Максимальный размер файла — 10 МБ.</p>
        {["consent", "rules"].map((kind) => (
          <DocumentUpload key={kind} kind={kind} published={data.documents?.[kind]} mutate={mutate} busy={busy} />
        ))}
      </section>
      <section className="paper stack">
        <h2>Города других стран</h2>
        <p>Добавленные города появятся в списке при регистрации. В профиле страна будет указана в поле «Регион».</p>
        <form className="stack" onSubmit={addCity}>
          <div className="fields">
            <label>
              Город
              <input name="name" required maxLength={80} />
            </label>
            <label>
              Страна
              <input name="country" required maxLength={80} />
            </label>
          </div>
          <div className="actions">
            <button type="submit" disabled={busy}>Добавить город</button>
          </div>
        </form>
        {!!data.config.foreignCities?.length && (
          <ul>
            {data.config.foreignCities.map(([name, country]) => (
              <li key={JSON.stringify([name, country])}>{name} · {country}</li>
            ))}
          </ul>
        )}
      </section>
      <form onSubmit={submit} className="stack">
        <section className="paper stack">
          <h2>Даты</h2>
          <div className="fields">
            {input("start", "Первое окошко открывается", "date")}
            {input("date", "Дата эфира", "date")}
            {input("time", "Начало эфира по Москве", "time")}
          </div>
          <p>Окошки 1–7 открываются в полночь. Окошки 8–11 сменяют друг друга каждый час с начала эфира.</p>
          {input("header", "Подпись эфира в шапке")}
          {checkbox("preview", "Открыть все окошки сейчас для проверки")}
          <small>
            {phase === 0
              ? "Макет открыт для проверки всех заданий"
              : phase < 0
                ? "До старта"
                : phase === 13
                  ? "Эфир завершён"
                  : "Сейчас открыто окошко №" + phase}
          </small>
        </section>
        <section className="paper stack">
          <h2>Эфир</h2>
          {input("title", "Название передачи")}
          {input("subtitle", "Подпись под названием")}
          {input(
            "stream",
            "Аудиопоток",
            "url",
            "Прямая HTTPS-ссылка. Оставьте поле пустым, чтобы отключить радио.",
          )}
          {input(
            "video",
            "Видео эфира",
            "url",
            "Ссылка для встраивания. При пустом поле используется виджет COMDI из макета.",
          )}
          <label>
            Когда показывать видео
            <select value={c.visibility} onChange={(e) => change({ ...c, visibility: e.target.value })}>
              <option value="always">Всегда</option>
              <option value="live">Только в эфире</option>
              <option value="off">Только заставка</option>
            </select>
          </label>
          {input(
            "ending",
            "Ролик в финальном окошке №12",
            "url",
            "Прямая ссылка на MP4 или встраивание. Пустое поле оставляет демонстрационный ролик.",
          )}
          {checkbox("chat", "Чат включён")}
        </section>
        <section className="paper stack">
          <h2>Вход участников</h2>
          {input(
            "domains",
            "Разрешённые домены почты",
            "area",
            "По одному в строке. Проверяется полное совпадение домена.",
          )}
          {input(
            "allowed",
            "Отдельные адреса для входа",
            "area",
            "Через запятую или с новой строки. Для демонстрационного профиля оставьте anna@example.org.",
          )}
          <h2>Регистрация</h2>
          {input("companies", "Компании", "area", "По одной компании в строке.")}
        </section>
        <div className="stickySave">
          <button disabled={busy} className="primary">
            Сохранить настройки
          </button>
        </div>
      </form>
    </div>
  );
}
createRoot(document.getElementById("root")).render(<Panel />);
