import { useEffect, useId, useRef, useState } from "react";
import { accountLinkPath, accountPasswordPattern, accountTokenPattern } from "./account-contract.mjs";
import { accountRequest, mailStatus } from "./participant";

const pendingStorage = "radiomts.account.mail";
const emptyProfile = { first: "", last: "", email: "", company: "", city: -1 };

export function readAccountLink() {
  if (location.pathname !== accountLinkPath) return null;
  const tokens = new URLSearchParams(location.hash.slice(1)).getAll("token");
  history.replaceState(null, "", "/");
  return { token: tokens.length === 1 && accountTokenPattern.test(tokens[0]) ? tokens[0] : null };
}

function readWait() {
  try {
    const saved = JSON.parse(sessionStorage.getItem(pendingStorage));
    if (saved && ["register", "recover"].includes(saved.kind) && Number.isFinite(saved.until) &&
      Number.isFinite(saved.started) && Date.now() - saved.started < 900000) return saved;
  } catch {}
  return null;
}

function saveWait(pending) {
  try {
    if (pending) sessionStorage.setItem(pendingStorage, JSON.stringify(pending));
    else sessionStorage.removeItem(pendingStorage);
  } catch {}
}

function useSeconds(until) {
  const [now, update] = useState(Date.now);
  useEffect(() => {
    update(Date.now());
    if (until <= Date.now()) return;
    const timer = setInterval(() => {
      update(Date.now());
      if (Date.now() >= until) clearInterval(timer);
    }, 500);
    return () => clearInterval(timer);
  }, [until]);
  return Math.max(0, Math.ceil((until - now) / 1000));
}

function useRegistrationStatus(pending) {
  const [reply, setReply] = useState(null);
  const job = pending?.job;
  useEffect(() => {
    if (!job) return;
    let active = true;
    let timer;
    let attempts = 0;
    let confirmed = false;
    const controller = new AbortController();
    const poll = async () => {
      let data;
      try { data = await mailStatus(job, controller.signal); } catch {}
      if (!active) return;
      if (data && data.status !== "queued") {
        setReply({ job, status: data.status });
        if (!["sent", "soft_bounced"].includes(data.status)) return;
        confirmed = true;
      }
      if (++attempts >= 16) {
        if (!confirmed) setReply({ job, status: "unknown" });
      } else timer = setTimeout(poll, 1000 * (confirmed ? 8 : data?.nextCheckAfterSeconds || 4));
    };
    timer = setTimeout(poll, 1800);
    return () => { active = false; clearTimeout(timer); controller.abort(); };
  }, [job]);
  return (reply?.job === job && reply?.status) || pending?.status;
}

function PasswordInput({ title = "Пароль из 6 цифр", value, change, existing = false, "aria-describedby": describedBy, ...props }) {
  const hint = useId();
  const [caret, setCaret] = useState(0);
  const digitsOnly = (text) => text.replace(/[^0-9]/g, "");
  const syncCaret = (input) => setCaret(Math.min(input.selectionStart ?? value.length, 5));

  function update(input, next, position) {
    input.value = next;
    input.setSelectionRange(position, position);
    change(next);
    setCaret(Math.min(position, 5));
  }

  return (
    <label className="line">
      <span>{title}</span>
      <span className="passwordDigits">
        {Array.from({ length: 6 }, (_, index) => (
          <span key={index} aria-hidden="true" className={index === caret ? "currentDigit" : ""}>
            {index < value.length ? "•" : ""}
          </span>
        ))}
        <input type="password" inputMode="numeric" autoComplete={existing ? "current-password" : "new-password"}
          required pattern="[0-9]{6}" maxLength={6} value={value}
          onFocus={(event) => syncCaret(event.currentTarget)}
          onSelect={(event) => syncCaret(event.currentTarget)}
          onChange={(event) => {
            const input = event.currentTarget;
            const next = digitsOnly(input.value).slice(0, 6);
            if (next === input.value) {
              change(next);
              syncCaret(input);
            } else {
              update(input, next, digitsOnly(input.value.slice(0, input.selectionStart)).length);
            }
          }}
          onPaste={(event) => {
            event.preventDefault();
            const input = event.currentTarget;
            const start = input.selectionStart ?? value.length;
            const end = input.selectionEnd ?? start;
            const pasted = digitsOnly(event.clipboardData.getData("text")).slice(0, 6 - value.length + end - start);
            if (pasted) update(input, value.slice(0, start) + pasted + value.slice(end), start + pasted.length);
          }}
          onClick={(event) => {
            if (event.detail > 1) return;
            const input = event.currentTarget;
            const rect = input.getBoundingClientRect();
            const index = Math.min(value.length, Math.max(0, Math.floor(6 * (event.clientX - rect.left) / rect.width)));
            input.setSelectionRange(index, Math.min(index + 1, value.length));
            syncCaret(input);
          }}
          aria-label={title} aria-describedby={[hint, describedBy].filter(Boolean).join(" ")} {...props} />
      </span>
      <small id={hint}>Используй только цифры от 0 до 9</small>
    </label>
  );
}

const waitText = {
  queued: "Готовим письмо со ссылкой.",
  sent: "Почтовый сервис принял письмо. Проверь рабочую почту и папку «Спам».",
  delivered: "Почтовый сервер принял письмо. Открой письмо и нажми «Подтвердить почту».",
  soft_bounced: "Доставка задерживается. Почтовый сервис повторит попытку.",
  undelivered: "Почтовый сервер отклонил письмо. Передай номер письма в поддержку.",
  address_rejected: "Почтовый сервис отклонил адрес. Проверь его или передай номер письма в поддержку.",
  failed: "Не удалось отправить письмо. Попробуй ещё раз.",
  unknown: "Пока не удалось подтвердить отправку. Проверь рабочую почту. Если письма нет, запроси новое письмо.",
  expired: "Срок отправки истёк. Запроси новое письмо.",
  cancelled: "Это письмо больше не актуально. Используй ссылку из последнего письма или запроси новое.",
  accepted: "Если регистрация ещё не завершена, мы отправим письмо со ссылкой.",
};
const recoveryMessage = "Если аккаунт уже создан, мы отправим письмо для восстановления. Если ты впервые на сайте, зарегистрируйся.";

export function AccountGate({ link, dismissLink, onLogin, openHelp, Btn, Line, ErrorText, Fields, Terms }) {
  const [pending, setPending] = useState(() => link ? null : readWait());
  const [view, setView] = useState(() => link ? "link" : pending ? "waiting" : "login");
  const [form, setForm] = useState(emptyProfile);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [acceptedTerms, setAcceptedTerms] = useState(false);
  const [deadline, setDeadline] = useState(() => pending?.until || 0);
  const [busy, setBusy] = useState(Boolean(link?.token));
  const [error, setError] = useState(link && !link.token ? "Ссылка неполная. Открой её ещё раз из письма." : "");
  const [action, setAction] = useState(null);
  const [registrationConflict, setRegistrationConflict] = useState(false);
  const [inspection, recheck] = useState(0);
  const seconds = useSeconds(deadline);
  const status = useRegistrationStatus(view === "waiting" ? pending : null);
  const waitingForRecovery = view === "waiting" && pending?.kind === "recover";
  const passwordVisible = view === "login" || view === "link" && action && action.purpose !== "quick";
  const invitationEmail = view === "link" && action?.invitationEmail;
  const heading = useRef();
  const onLoginRef = useRef(onLogin);
  onLoginRef.current = onLogin;

  useEffect(() => {
    heading.current?.focus({ preventScroll: true });
  }, [view]);

  useEffect(() => {
    if (!link?.token || view !== "link") return;
    const controller = new AbortController();
    const signal = controller.signal;
    setBusy(true);
    setError("");
    setAcceptedTerms(false);
    const inspect = () => accountRequest("link", { token: link.token }, signal).then(async (reply) => {
      if (signal.aborted) return;
      setAction(reply);
      if (reply.purpose === "quick" && !reply.switchAccount) {
        const { member } = await accountRequest("quick", { token: link.token }, signal);
        if (!signal.aborted) {
          saveWait(null);
          onLoginRef.current(member, "Вход выполнен");
        }
      }
    }).catch((failure) => {
      if (signal.aborted) return;
      if (failure.code === "AUTH_SWITCH_ACCOUNT") {
        setAction((previous) => previous && { ...previous, switchAccount: true });
        return;
      }
      if (failure.code === "AUTH_LINK_INVALID") setAction(null);
      setError(failure.message);
    }).finally(() => { if (!signal.aborted) setBusy(false); });
    if (document.prerendering) document.addEventListener("prerenderingchange", inspect, { once: true, signal });
    else inspect();
    return () => controller.abort();
  }, [link, view, inspection]);

  function navigate(next, clearWait = true) {
    if (clearWait) {
      saveWait(null);
      setPending(null);
      setDeadline(0);
    }
    setError("");
    setRegistrationConflict(false);
    setPassword("");
    setView(next);
  }
  function editForm(update) {
    setForm((old) => ({ ...old, ...update }));
    setError("");
    setRegistrationConflict(false);
  }
  function failure(problem) {
    setError(problem.message);
    setRegistrationConflict(problem.code === "EMAIL_ALREADY_REGISTERED");
    if (problem.retryAfterSeconds) setDeadline(Date.now() + problem.retryAfterSeconds * 1000);
  }
  async function request(operation, data) {
    if (busy || seconds) return;
    setError("");
    setRegistrationConflict(false);
    setBusy(true);
    try {
      const result = await accountRequest(operation, data);
      const started = Date.now();
      const next = {
        kind: operation === "recover" ? "recover" : "register",
        until: started + result.retryAfterSeconds * 1000, started, status: result.status,
        ...(result.job ? { job: result.job } : {}),
      };
      saveWait(next);
      setPending(next);
      setEmail(data.email);
      setDeadline(next.until);
      setPassword("");
      setView("waiting");
    } catch (problem) {
      failure(problem);
    } finally { setBusy(false); }
  }

  function registrationData(email = form.email) {
    if (!form.first.trim() || !form.last.trim() || !email.trim()) return setError("Заполни имя, фамилию и почту");
    const company = form.company === "Другая компания" ? form.other?.trim() : form.company?.trim();
    if (!company) return setError("Укажи компанию");
    if (form.city < 0) return setError("Выбери город из списка");
    if (!form.consent) return setError("Подтверди согласие и правила акции");
    return { ...form, email, company };
  }

  async function finishLink() {
    if (busy || !link?.token || !action) return;
    const profile = invitationEmail ? registrationData(invitationEmail) : null;
    if (invitationEmail && !profile) return;
    setBusy(true);
    setError("");
    try {
      const options = { token: link.token, switchAccount: action.switchAccount, password };
      if (profile) Object.assign(options, profile, { consentVersion: action.consentVersion });
      else if (action.purpose === "register" && action.consentChanged)
        Object.assign(options, { consent: acceptedTerms, consentVersion: action.consentVersion });
      const operation = { register: "complete", quick: "quick", reset: "reset" }[action.purpose];
      const result = await accountRequest(operation, options);
      saveWait(null);
      if (result.member) onLogin(result.member, action.purpose === "register" ? "Почта подтверждена" : "Вход выполнен");
      else {
        setPending(null);
        setPassword("");
        setView("updated");
      }
    } catch (problem) {
      failure(problem);
      if (problem.code === "AUTH_CONSENT_CHANGED" && invitationEmail)
        setForm((previous) => ({ ...previous, consent: false }));
      if (problem.code === "AUTH_CONSENT_CHANGED" || problem.code === "AUTH_SWITCH_ACCOUNT") recheck((n) => n + 1);
      if (problem.code === "AUTH_LINK_INVALID") setAction(null);
    } finally { setBusy(false); }
  }
  async function submit(event) {
    event.preventDefault();
    if (busy) return;
    if (view === "link") return finishLink();
    if (view === "register") {
      const profile = registrationData();
      if (profile) return request("register", profile);
      return;
    }
    if (view === "recover" || view === "resend") return request(view, { email });
    setError("");
    setBusy(true);
    try {
      const { member } = await accountRequest("login", { email, password });
      saveWait(null);
      onLogin(member, "Вход выполнен");
    } catch (problem) { failure(problem); }
    finally { setBusy(false); }
  }

  const backToLogin = () => link ? dismissLink() : navigate("login");
  const title = { login: "Вход", register: "Регистрация", recover: "Восстановление доступа",
    resend: "Новое письмо", waiting: waitingForRecovery ? "Запрос на восстановление" : "Проверь рабочую почту",
    updated: "Пароль изменён",
    link: action?.purpose === "register" ? "Заверши регистрацию"
      : action?.purpose === "reset" ? "Новый пароль" : action?.purpose === "quick" ? "Быстрый вход" : "Подтверждение по почте",
  }[view];

  return (
    <form className="stack loginForm accountForm" onSubmit={submit} aria-busy={busy}>
      <h3 ref={heading} tabIndex={-1}>{title}</h3>
      {(view === "register" || invitationEmail) &&
        <fieldset className="stack accountFields" disabled={busy}>
          <Fields data={form} update={editForm} confirmedEmail={invitationEmail} />
        </fieldset>}
      {["login", "recover", "resend"].includes(view) && (
        <Line title="Рабочая почта">
          <input type="email" autoComplete="email" placeholder="name@mts.ru" maxLength={160} required disabled={busy}
            value={email} onChange={(e) => { setEmail(e.target.value); setError(""); }} />
        </Line>
      )}
      {passwordVisible && (
        <PasswordInput title={view === "login" ? "Пароль из 6 цифр" : action?.purpose === "register"
          ? "Придумай пароль из 6 цифр" : "Новый пароль из 6 цифр"}
          value={password} change={(value) => { setPassword(value); setError(""); }}
          existing={view === "login"} disabled={busy} aria-describedby={error ? "account-error" : undefined} />
      )}
      {view === "link" && <>
        {busy && !action && <p role="status">Проверяем ссылку…</p>}
        {action?.purpose !== "reset" && action?.switchAccount &&
          <p>В этом браузере уже открыт другой аккаунт. Продолжить вход по ссылке из письма?</p>}
        {action?.consentChanged && <Terms checked={acceptedTerms} change={setAcceptedTerms} />}
        {action && <Btn type="submit"
          disabled={busy || (passwordVisible && !accountPasswordPattern.test(password)) ||
            (action.consentChanged && !acceptedTerms) || (invitationEmail && !form.consent)}>
          {action.purpose === "register" ? "Создать аккаунт" : action.purpose === "reset" ? "Сохранить новый пароль" : "Войти в этот аккаунт"}
        </Btn>}
        {!busy && !action && <Btn soft onClick={backToLogin}>Запросить новое письмо</Btn>}
        {!busy && error && link?.token && !action && <Btn soft onClick={() => recheck((n) => n + 1)}>Проверить ссылку снова</Btn>}
        {action?.purpose !== "reset" && action?.switchAccount && <Btn soft disabled={busy} onClick={backToLogin}>Остаться в текущем аккаунте</Btn>}
      </>}
      {view === "waiting" && <>
        <p role={["failed", "expired", "undelivered", "address_rejected"].includes(status) ? "alert" : "status"}>
          {waitingForRecovery ? recoveryMessage : waitText[status] || waitText.queued}
        </p>
        {pending.job && ["failed", "undelivered", "unknown", "soft_bounced", "address_rejected"].includes(status) && (
          <small>Номер письма <span style={{ overflowWrap: "anywhere" }}>{pending.job}</span></small>
        )}
        <div className="row loginActions">
          <Btn soft disabled={busy || seconds > 0} onClick={() => {
            const operation = pending.kind === "recover" ? "recover" : "resend";
            if (email) request(operation, { email });
            else navigate(operation, false);
          }}>{seconds > 0 ? `Повтор через\u00a0${seconds}\u00a0с` : "Отправить письмо ещё раз"}</Btn>
          <Btn soft disabled={busy} onClick={() => navigate(pending.kind === "recover" ? "recover" : "register")}>Другая почта</Btn>
        </div>
      </>}
      {view === "updated" && <><p role="status">Пароль изменён. Прежние сеансы завершены. Войди с новым паролем.</p>
        <Btn onClick={backToLogin}>Войти</Btn></>}
      <ErrorText id="account-error" text={error} />
      {["login", "recover", "resend", "register"].includes(view) && <Btn type="submit"
        disabled={busy || (view === "login" ? !accountPasswordPattern.test(password)
          : seconds > 0 || view === "register" && !form.consent)}>
        {view === "login" ? "Войти" : seconds > 0 ? `Повтор через\u00a0${seconds}\u00a0с`
          : view === "register" ? "Подтвердить почту" : "Отправить письмо"}
      </Btn>}
      {!["link", "updated"].includes(view) && (
        <div className="row loginActions">
          {view === "login"
            ? <Btn soft disabled={busy} onClick={() => navigate("recover")}>Не помню пароль</Btn>
            : <Btn soft disabled={busy} onClick={() => { if (form.email) setEmail(form.email); navigate("login"); }}>Ко входу</Btn>}
          {(view === "login" || view === "recover" || waitingForRecovery) &&
            <Btn variant="alternate" disabled={busy} onClick={() => { editForm({ email }); navigate("register"); }}>Зарегистрироваться</Btn>}
          {registrationConflict && <Btn soft onClick={() => { setEmail(form.email); navigate("recover"); }}>Восстановить доступ</Btn>}
        </div>
      )}
      <small className="loginHelp">
        Не получается войти?{" "}
        <button type="button" className="link" disabled={busy} onClick={openHelp}>Техническая поддержка</button>
      </small>
    </form>
  );
}

export function PasswordChangeForm({ Btn, ErrorText, onSuccess }) {
  const [current, setCurrent] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function submit(event) {
    event.preventDefault();
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      await accountRequest("change", { currentPassword: current, password });
      onSuccess();
    } catch (problem) { setError(problem.message); }
    finally { setBusy(false); }
  }
  return (
    <form className="stack loginForm accountForm" onSubmit={submit} aria-busy={busy}>
      <PasswordInput title="Текущий пароль из 6 цифр" existing value={current} change={setCurrent} disabled={busy} />
      <PasswordInput title="Новый пароль из 6 цифр" value={password} change={setPassword} disabled={busy} />
      <p>После смены пароля другие сеансы завершатся.</p>
      <ErrorText text={error} />
      <Btn type="submit" disabled={busy || !accountPasswordPattern.test(current) || !accountPasswordPattern.test(password)}>
        Сменить пароль
      </Btn>
    </form>
  );
}
