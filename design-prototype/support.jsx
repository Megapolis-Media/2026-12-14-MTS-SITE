// Loaded by the existing dialog only after the visitor opens technical support.
import { busyMessage } from "./editor/shared.mjs";
import { startInteraction } from "./telemetry";

const statuses = { NEW: "Ожидает ответа", IN_PROGRESS: "В работе", CLOSED: "Закрыто" };
const topics = ["Общий вопрос", "Технический вопрос"];
const failure = "Не удалось связаться с поддержкой. Попробуй ещё раз.";
const label = t => (t.ticketId || "№ " + t.id) + " · " + t.subject;

async function request(path, signal, data) {
  const trace = data && (path === "tickets" || /^tickets\/\d+\/messages$/.test(path))
    ? startInteraction(path === "tickets" ? "support_request" : "support_reply") : null;
  const headers = data ? { "Content-Type": "application/json" } : {};
  if (trace?.id) headers["X-Interaction-ID"] = trace.id;
  try {
    const r = await fetch("/local/support-api/" + path, {
      method: data ? "POST" : "GET", signal: AbortSignal.any([signal, AbortSignal.timeout(24000)]), headers,
      body: data ? JSON.stringify(data) : undefined, credentials: "same-origin", redirect: "error", cache: "no-store",
    });
    // The host proxy can return an HTML 429 or 502.
    const result = r.ok ? await r.json() : await r.json().catch(() => ({}));
    if (r.status === 401 && result.code === "NO_SUPPORT_SESSION" && path === "session" && !data) return {};
    if (!r.ok) throw Object.assign(new Error(), { status: r.status });
    trace?.finish();
    return result;
  } catch (error) {
    trace?.finish(signal.aborted ? "cancelled" : "failed");
    throw error;
  }
}

export function createSupport({ h, state, ref, effect, Line, Btn, ErrorText }) {
  function Thread({ ticket, update, reload }) {
    const [messages, setMessages] = state([]);
    const [error, fail] = state("");
    const [busy, sending] = state(false);
    const [body, edit] = state("");
    const log = ref(null), retry = ref(null), follow = ref(true), lifetime = ref(null);
    const closed = ticket.status === "CLOSED";
    function add(list) {
      setMessages(previous => [...new Map([...previous, ...list].map(m => [m.id, m])).values()].sort((a, b) => a.id - b.id));
    }
    effect(() => {
      if (follow.current && log.current) log.current.scrollTop = log.current.scrollHeight;
    }, [messages]);
    effect(() => {
      const controller = new AbortController();
      lifetime.current = controller;
      let after = 0, timer, failures = 0;
      async function poll() {
        let delay = document.hidden ? 30000 : 5000;
        try {
          const page = await request("tickets/" + ticket.id + "/messages?after=" + after, controller.signal);
          if (controller.signal.aborted) return;
          failures = 0;
          add(page.messages);
          if (page.ticket) update(page.ticket);
          if (page.messages.length) after = page.nextCursor ?? page.messages.at(-1).id;
          if (page.hasMore) delay = 0;
          else if ((page.ticket || ticket).status === "CLOSED") return;
          fail(prev => prev === "Проверяем соединение…" ? "" : prev);
        } catch (e) {
          if (controller.signal.aborted) return;
          if ([401, 410].includes(e.status)) return reload();
          if ([403, 404].includes(e.status)) return fail("Это обращение больше недоступно.");
          fail("Проверяем соединение…");
          delay = Math.min(delay * 2 ** ++failures, 120000);
        }
        timer = setTimeout(poll, delay * (1 + Math.random() * 0.2));
      }
      poll();
      return () => { controller.abort(); clearTimeout(timer); };
    }, [ticket.id]);

    async function reply(event) {
      event.preventDefault();
      const text = body.trim();
      if (!text || busy) return;
      if (retry.current?.body !== text) retry.current = { body: text, clientMessageId: crypto.randomUUID() };
      sending(true);
      fail("");
      try {
        const { message } = await request("tickets/" + ticket.id + "/messages", lifetime.current.signal, retry.current);
        if (!message?.id) throw Error();
        follow.current = true;
        add([message]);
        retry.current = null;
        edit("");
      } catch (e) { fail([429, 503].includes(e.status) ? busyMessage : "Ответ не отправлен. Повтори попытку."); }
      finally { sending(false); }
    }

    return <div className="stack">
      <strong role="status">{statuses[ticket.status]}</strong>
      <div className="supportMessages" ref={log} role="log" tabIndex={0} aria-label="Переписка"
        onScroll={e => { const el = e.currentTarget; follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 36; }}>
        {messages.map(m => <article key={m.id} className={m.authorType === "visitor" ? "fromMe" : ""}>
          <small>{m.authorType === "visitor" ? "Ты" : m.authorType === "agent" ? "Поддержка" : "Система"}</small>
          <p>{m.body}</p>
        </article>)}
      </div>
      <ErrorText text={error} />
      {!closed && <form className="stack" onSubmit={reply}>
        <Line title="Твой ответ"><textarea value={body} onChange={e => edit(e.target.value)}
          disabled={busy} data-dirty={!!body} required maxLength={1000} placeholder="Напиши сообщение" /></Line>
        <Btn type="submit" disabled={busy || !body.trim()}>{busy ? "Отправляем…" : "Отправить"}</Btn>
      </form>}
    </div>;
  }

  return function Support() {
    const [view, show] = state("loading"), [error, fail] = state(""), [attempt, retry] = state(0);
    const [visitor, identify] = state(null), [history, list] = state([]), [selected, select] = state(null);
    const [busy, working] = state(false), [older, cursor] = state(null), [recovery, setRecovery] = state(null);
    const lifetime = ref(null), ticketDraft = ref(null);
    const current = history.find(t => t.id === selected);
    const guest = visitor?.kind !== "account";
    const api = (path, data) => request(path, lifetime.current.signal, data);
    function open(id) { select(id); show(id ? "thread" : "new"); fail(""); setRecovery(null); }
    function reload() { retry(n => n + 1); }
    function update(ticket) { list(items => items.map(t => t.id === ticket.id ? ticket : t)); }

    effect(() => {
      const c = new AbortController();
      lifetime.current = c;
      show("loading"); list([]); identify(null); cursor(null); fail(""); setRecovery(null);
      async function load() {
        const { visitor } = await request("session", c.signal);
        if (c.signal.aborted) return;
        if (!visitor) return open(null);
        const page = await request("tickets", c.signal);
        if (c.signal.aborted) return;
        identify(visitor); list(page.tickets); cursor(page.hasMore ? page.nextCursor : null);
        open(page.tickets[0]?.id);
      }
      load().catch(() => { if (!c.signal.aborted) show("error"); });
      return () => c.abort();
    }, [attempt]);

    async function run(action) {
      if (busy) return;
      working(true); fail("");
      try { await action(); }
      catch (e) {
        fail([429, 503].includes(e.status) ? busyMessage :
          e.status === 401 && view === "recover" ? "Код неверный или истёк. Проверь его и попробуй ещё раз." :
          e.status === 400 || e.status === 422 ? "Проверь введённые данные." : failure);
      } finally { working(false); }
    }
    async function getCode() {
      const result = await api("session/recovery-code", {});
      if (!/^[A-HJ-NP-Z2-9]{4}$/.test(result.recoveryCode)) throw Error();
      const expires = new Date(result.expiresAt);
      setRecovery({ code: result.recoveryCode, until: Number.isFinite(expires.getTime())
        ? expires.toLocaleString("ru-RU", { dateStyle: "short", timeStyle: "short" }) : "" });
    }
    function create(e) {
      e.preventDefault();
      const form = new FormData(e.currentTarget);
      const body = form.get("body").trim();
      const subject = form.get("topic");
      if (!body) return fail("Опиши, что случилось.");
      if (!topics.includes(subject)) return fail("Выбери тему обращения.");
      const name = form.get("name")?.trim(), email = form.get("email")?.trim();
      const fingerprint = JSON.stringify([subject, body, name, email]);
      if (ticketDraft.current?.fingerprint !== fingerprint) ticketDraft.current = { fingerprint, id: crypto.randomUUID() };
      run(async () => {
        if (guest) {
          const result = await api("session", { name, email });
          identify(result.visitor);
        }
        const { ticket } = await api("tickets", { body, subject, clientRequestId: ticketDraft.current.id });
        if (!ticket?.id) throw Error();
        ticketDraft.current = null;
        list(items => [ticket, ...items.filter(t => t.id !== ticket.id)]);
        open(ticket.id);
        if (guest && !history.length) {
          try { await getCode(); } catch { fail("Обращение принято. Запроси код восстановления ещё раз."); }
        }
      });
    }
    function recover(e) {
      e.preventDefault();
      const code = new FormData(e.currentTarget).get("code").trim().toUpperCase();
      if (!/^[A-HJ-NP-Z2-9]{4}$/.test(code)) return fail("Проверь код из четырёх символов.");
      run(async () => { await api("session/recover", { recoveryCode: code }); ticketDraft.current = null; reload(); });
    }

    if (view === "loading") return <p role="status">Загружаем обращения…</p>;
    if (view === "error") return <div className="stack">
      <ErrorText text={failure} /><Btn onClick={reload}>Повторить загрузку</Btn>
    </div>;
    return <div className="stack supportForm">
      {!!history.length && <Line title="Твои обращения">
        <select value={selected || ""} disabled={busy} onChange={e => open(Number(e.target.value) || null)}>
          <option value="">Новое обращение</option>
          {history.map(t => <option key={t.id} value={t.id}>{label(t)}</option>)}
        </select>
      </Line>}
      {!!older && <button className="link" disabled={busy} onClick={() => run(async () => {
        const page = await api("tickets?before=" + older);
        list(items => [...items, ...page.tickets.filter(t => !items.some(x => x.id === t.id))]);
        cursor(page.hasMore ? page.nextCursor : null);
      })}>Показать ещё</button>}
      {view === "new" && <form className="stack" onSubmit={create}>
        {guest && <Line title="Имя"><input name="name" autoComplete="name" required maxLength={120} placeholder="Введи имя" /></Line>}
        {guest && <Line title="Рабочая почта"><input name="email" type="email" required autoComplete="email" maxLength={254} placeholder="Введи рабочую почту" /></Line>}
        <Line title="Тема"><select name="topic">{topics.map(topic => <option key={topic}>{topic}</option>)}</select></Line>
        <Line title="Что случилось?"><textarea name="body" required maxLength={1000} placeholder="Опиши проблему"
          onChange={e => { e.target.dataset.dirty = String(!!e.target.value); }} /></Line>
        <Btn type="submit" disabled={busy}>{busy ? "Отправляем…" : "Отправить"}</Btn>
      </form>}
      {current && <Thread key={current.id} ticket={current} update={update} reload={reload} />}
      {view === "recover" && <form className="stack" onSubmit={recover}>
        <Line title="Код восстановления"><input name="code" autoComplete="off" maxLength={4} required /></Line>
        <Btn type="submit" disabled={busy}>Восстановить переписку</Btn>
        <Btn soft onClick={() => open(null)}>Назад</Btn>
      </form>}
      <ErrorText text={error} />
      {guest && view !== "recover" && <div className="stack">
        {recovery && <p role="status">Код восстановления переписки&nbsp;— <strong>{recovery.code}</strong>.
          {recovery.until && " Действует до\u00a0" + recovery.until + "."} Сохрани его в надёжном месте.</p>}
        {current && !recovery && <button className="link" disabled={busy} onClick={() => run(getCode)}>Получить код восстановления</button>}
        {!current && <button className="link" disabled={busy} onClick={() => { fail(""); show("recover"); }}>Восстановить переписку по коду</button>}
        {visitor && <button className="link" disabled={busy} onClick={() => {
          if (window.confirm("Выйти из чата на этом устройстве? Чтобы вернуться к переписке, понадобится код восстановления.")) {
            run(async () => { await api("session/logout", {}); ticketDraft.current = null; reload(); });
          }
        }}>Выйти из чата на этом устройстве</button>}
      </div>}
    </div>;
  };
}
