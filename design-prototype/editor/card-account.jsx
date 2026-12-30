import { useCallback, useEffect, useRef, useState } from "react";
import { adminPreviewPath } from "./shared.mjs";

const signInUrl = "https://auth.openai.com/codex/device";
const quotaNames = { codex: "Codex", image_gen: "Генерация изображений", imagegen_premium: "Генерация изображений Premium" };
const number = new Intl.NumberFormat("ru-RU", { maximumFractionDigits: 1 });
const resetTime = new Intl.DateTimeFormat("ru-RU", {
  day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", timeZone: "Europe/Moscow",
});
const processingOptions = [
  ["outpaint", "Дорисовывать обрезанные края", "Дополняет одежду, если на фото обрезано плечо или рукав."],
  ["autoCenter", "Автокадрирование по центру", "Помещает весь портрет в центр рамки с сохранением пропорций."],
];
const providerNames = { comfyui: "ComfyUI", codex: "Codex", ideogram: "Ideogram" };
const providerTitle = (id) => providerNames[id] ?? id;

export function CardProviderStatus({ settings }) {
  const { provider, mode, healthy, avgMs, cleanupPending } = settings;
  if (!provider) return null;
  return (
    <dl className="cardSettingsDetails">
      <div>
        <dt>Текущий сервис</dt>
        <dd aria-live="polite">{providerTitle(provider)}</dd>
        <small>{mode === "postcard" ? "Готовая открытка" : "Замена одежды"}</small>
      </div>
      <div>
        <dt>Состояние сервиса</dt>
        <dd role="status">{healthy == null ? "Нет данных" : healthy ? "Доступен" : "Нет связи"}</dd>
      </div>
      <div>
        <dt>Среднее время за 24 часа</dt>
        <dd>{avgMs == null ? "Нет данных" : number.format(avgMs / 1000) + " с"}</dd>
      </div>
      {cleanupPending != null && (provider === "comfyui" || cleanupPending > 0) && (
        <div>
          <dt>Ожидают очистки в ComfyUI</dt>
          <dd>{number.format(cleanupPending)}</dd>
        </div>
      )}
    </dl>
  );
}

function CardProviderPicker({ settings, saving, saveSetting }) {
  const { provider, providers = [] } = settings;
  const [choice, choose] = useState(provider);
  if (!providers.some((id) => id !== provider)) return null;
  const next = providers.includes(choice) ? choice : provider;
  return (
    <div className="stack">
      <label>
        Сервис для новых заявок
        <select value={next} disabled={saving} onChange={(event) => choose(event.target.value)}>
          {!providers.includes(provider) && <option value={provider} disabled>{providerTitle(provider)}</option>}
          {providers.map((id) => (
            <option key={id} value={id}>
              {providerTitle(id)} · {id === "comfyui" ? "готовая открытка" : "замена одежды"}
            </option>
          ))}
        </select>
      </label>
      <div className="between">
        <small>Новый сервис обработает только новые заявки. Уже принятые останутся у прежнего сервиса.</small>
        <button type="button" disabled={saving || next === provider}
          onClick={() => saveSetting("card-provider", { provider: next })}>Сменить сервис</button>
      </div>
    </div>
  );
}

export function CardGenerationSettings({ api, onSessionExpired, closed }) {
  const [settings, showSettings] = useState(null);
  const [unavailable, setUnavailable] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");
  const codex = settings?.provider === "codex" || (settings && !settings.provider && settings.mode === "clothing");

  useEffect(() => {
    if (saving) return;
    let active = true;
    const refresh = () => api("card-generation").then((value) => {
      if (active) {
        showSettings(value);
        setUnavailable(false);
      }
    }).catch((error) => {
      if (!active) return;
      if (error.status === 401) onSessionExpired();
      else setUnavailable(true);
    });
    refresh();
    const timer = setInterval(() => { if (!document.hidden) refresh(); }, 30000);
    return () => { active = false; clearInterval(timer); };
  }, [api, onSessionExpired, saving]);

  async function saveSetting(action, changes) {
    setSaving(true);
    setSaveError("");
    try {
      const state = await api(action, changes);
      showSettings((current) => ({ ...current, ...state }));
    } catch (error) {
      if (error.status === 401) onSessionExpired();
      else setSaveError(error.message || "Не удалось сохранить настройку. Попробуйте ещё раз.");
    } finally { setSaving(false); }
  }

  return (
    <section className="paper stack cardSettings" aria-labelledby="card-settings-title">
      <h2 id="card-settings-title">Генерация открыток</h2>
      {settings ? (
        <>
          <dl className="cardSettingsDetails">
            <div>
              <dt>Приём заявок от участников</dt>
              <dd aria-live="polite">{settings.paused ? "Приостановлен" : settings.enabled ? "Включён" : "Выключен"}</dd>
            </div>
            <div>
              <dt>Лимит кампании</dt>
              <dd>{settings.limit ? settings.limit.toLocaleString("ru-RU") : "Не задан"}</dd>
            </div>
            <div>
              <dt>Обработка и очередь</dt>
              <dd>{settings.running} в работе · {settings.waiting} ждут</dd>
            </div>
          </dl>
          <CardProviderStatus settings={settings} />
          {unavailable && <p role="status">Не удалось обновить состояние сервиса. Показаны последние данные.</p>}
          <label className="check">
            <input type="checkbox" checked={settings.paused === true} disabled={saving}
              onChange={(event) => saveSetting("card-intake", { paused: event.target.checked })} />
            Приостановить создание открыток для пользователей
          </label>
          {closed && settings.provider && settings.provider !== "ideogram" && (
            <label className="check">
              <input type="checkbox" checked={settings.adminAfterLive === true} disabled={saving}
                onChange={(event) => saveSetting("card-admin-generation", { enabled: event.target.checked })} />
              Разрешить генерацию открыток администраторам
            </label>
          )}
          <CardProviderPicker key={settings.provider} settings={settings} saving={saving} saveSetting={saveSetting} />
          {closed && <small>После эфира создание открыток для участников закрыто.</small>}
          {settings.adminEnabled && <a className="link" href={adminPreviewPath + "?door=6"}>Проверить генерацию в окошке №6</a>}
          {closed && settings.adminAfterLive && !settings.adminEnabled && (
            <small role="status">Проверка станет доступна, когда выбранный сервис будет готов.</small>
          )}
        </>
      ) : <p role="status">{unavailable ? "Не удалось получить состояние генерации." : "Проверяем состояние генерации…"}</p>}
      {saving && <small role="status">Сохраняем настройку…</small>}
      {saveError && <p role="alert">{saveError}</p>}
      <section className="stack cardProcessing" aria-labelledby="card-processing-title">
        <h3 id="card-processing-title">Обработка фото</h3>
        {settings?.mode === "postcard" && <p>ComfyUI заменяет одежду, убирает фон и собирает открытку с выбранным фоном и надписью.</p>}
        {processingOptions.filter(([key]) => key !== "outpaint" || codex || settings?.mode === "postcard").map(([key, title, hint]) => (
          <label key={key} className="check cardProcessingOption">
            <input type="checkbox" checked={settings?.processing?.[key] === true} disabled={!settings?.processing || saving}
              aria-labelledby={"card-processing-" + key} aria-describedby={"card-processing-hint-" + key}
              onChange={(event) => saveSetting("card-processing", { [key]: event.target.checked })} />
            <span>
              <span id={"card-processing-" + key}>{title}</span>
              <small id={"card-processing-hint-" + key}>{hint}</small>
            </span>
          </label>
        ))}
      </section>
      {codex && (
        <section className="stack cardAccount" aria-labelledby="card-account-title">
          <h3 id="card-account-title">ChatGPT для открыток</h3>
          <CardAccount api={api} onSessionExpired={onSessionExpired} />
        </section>
      )}
    </section>
  );
}

function CodexUsage({ quota, usage, concurrency }) {
  return (
    <div className="stack">
      <dl className="cardSettingsDetails">
        <div>
          <dt>Параллельных заданий</dt>
          <dd>{Number.isInteger(concurrency) ? concurrency : "—"}</dd>
        </div>
        <div>
          <dt>Токены CLI на открытки за 24 часа</dt>
          <dd>{usage?.tokens == null ? "Нет данных" : number.format(usage.tokens)}</dd>
          {usage?.jobs > 0 && <small>Данные по {usage.measured} из {usage.jobs} заданий этого профиля</small>}
        </div>
        {usage?.p95Ms != null && <div>
          <dt>Время для 95% фото от постановки в очередь</dt>
          <dd>{number.format(usage.p95Ms / 1000)} с</dd>
          <small>По {usage.ready} готовым фото за 24 часа</small>
        </div>}
      </dl>
      <h4>Общие лимиты аккаунта</h4>
      {quota?.windows?.length ? (
        <>
          <dl className="cardSettingsDetails">
            {quota.windows.map(({ limit, window, usedPercent, minutes, resetsAt }) => (
              <div key={limit + "/" + window}>
                <dt>{quotaNames[limit]}{minutes ? " · " + number.format(minutes >= 60 ? minutes / 60 : minutes) +
                  (minutes >= 60 ? " ч" : " мин") : window === "secondary" ? " · второй лимит" : ""}</dt>
                <dd>Занято {number.format(usedPercent)}% · осталось {number.format(100 - usedPercent)}%</dd>
                {resetsAt && <small>Сброс {resetTime.format(new Date(resetsAt * 1000))} МСК</small>}
              </div>
            ))}
          </dl>
          <small>Обновлено {resetTime.format(new Date(quota.checkedAt))} МСК</small>
        </>
      ) : <p>CLI пока не показал данные о лимитах.</p>}
    </div>
  );
}

function CardAccount({ api, onSessionExpired }) {
  const [account, show] = useState(null);
  const [error, fail] = useState("");
  const [busy, setBusy] = useState(false);
  const [copied, markCopied] = useState(false);
  const revision = useRef(0);
  const pendingRequest = useRef(false);

  const load = useCallback(async (action) => {
    if (pendingRequest.current && !action) return;
    const request = ++revision.current;
    pendingRequest.current = true;
    if (action) {
      setBusy(true);
      markCopied(false);
    }
    try {
      const state = await api("card-account", action ? { action } : undefined);
      if (request === revision.current) {
        show(state);
        fail("");
      }
    } catch (failure) {
      if (request !== revision.current) return;
      if (failure.status === 401) onSessionExpired();
      else fail(failure.message || "Не удалось получить состояние подключения.");
    } finally {
      if (request === revision.current) {
        pendingRequest.current = false;
        if (action) setBusy(false);
      }
    }
  }, [api, onSessionExpired]);

  useEffect(() => {
    load();
    return () => {
      revision.current++;
      pendingRequest.current = false;
    };
  }, [load]);
  const waiting = ["starting", "waiting"].includes(account?.pending?.state);
  const connected = Boolean(account?.active);
  useEffect(() => {
    if ((!waiting && !connected) || busy) return;
    const refresh = () => { if (!document.hidden) load(); };
    const timer = setInterval(refresh, waiting ? 3000 : 30000);
    document.addEventListener("visibilitychange", refresh);
    return () => {
      clearInterval(timer);
      document.removeEventListener("visibilitychange", refresh);
    };
  }, [waiting, connected, busy, load]);
  if (account?.enabled === false || (!account && !error)) return null;
  const pending = account?.pending;
  const active = account?.active;

  return (
    <>
      {account && (
        <p role="status">{active ? <>Подключён <strong>{active.email}</strong>{active.planType && " · " + active.planType}</>
          : "Аккаунт пока не подключён."}</p>
      )}
      {active && <CodexUsage quota={account.quota} usage={account.usage} concurrency={account.concurrency} />}
      {error && <p role="alert">{error}</p>}
      {pending?.state === "starting" && <p role="status">Получаем код устройства…</p>}
      {pending?.state === "waiting" && pending.url === signInUrl && pending.code && (
        <div className="stack cardDeviceLogin">
          <p>Откройте страницу OpenAI, войдите в нужный аккаунт и введите код устройства.</p>
          <div className="actions">
            <code aria-label="Код устройства">{pending.code}</code>
            <button type="button" onClick={async () => {
              try {
                await navigator.clipboard.writeText(pending.code);
                markCopied(true);
              } catch {
                fail("Выделите код и скопируйте его вручную.");
              }
            }}>{copied ? "Скопировано" : "Скопировать код"}</button>
            <a href={signInUrl} target="_blank" rel="noopener noreferrer">Открыть вход OpenAI ↗</a>
          </div>
          <small role="status">Ожидаем подтверждения входа.</small>
        </div>
      )}
      {pending?.state === "waiting" && !pending.code && <p role="status">Подключение начато в другой админской сессии.</p>}
      {pending?.state === "failed" && (
        <p role="alert">{pending.error === "login_expired" ? "Срок кода истёк. Запросите новый код."
          : "Подключить аккаунт не удалось. Проверьте, разрешён ли вход по коду устройства в настройках ChatGPT."}</p>
      )}
      <div className="actions">
        {!account ? <button type="button" onClick={() => load()}>Повторить проверку</button>
          : waiting ? <button type="button" disabled={busy} onClick={() => load("cancel")}>Отменить подключение</button>
            : <button type="button" className="primary" disabled={busy} onClick={() => load("connect")}>
              {busy ? "Подключаем…" : active ? "Сменить аккаунт" : "Подключить ChatGPT"}
            </button>}
      </div>
    </>
  );
}
