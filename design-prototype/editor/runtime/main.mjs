import { once } from "node:events";
import { editorServer } from "../server.mjs";
import { gameRewardValues } from "../game-reward-values.mjs";
import { postgresStore } from "./postgres.mjs";
import { startRelay } from "./relay.mjs";
import { startGateway } from "./gateway.mjs";
import { createMailSender, startWorker, maintain } from "./mail.mjs";
import { startDeliveryReports } from "./mail-delivery-report.mjs";
import { connect, diagnostics } from "./services.mjs";
import { configuredAdmins } from "./auth.mjs";
import { defaultCardConcurrency, pruneCardGenerations, reportCardCleanup, startCardGenerationWorker } from "./card-generation.mjs";
import { configuredCardRoutes, startPortraitMaintenance } from "./card-providers.mjs";
import { createComfyProvider } from "./card-comfyui.mjs";
import { createIdeogramRenderer } from "./ideogram.mjs";
import { cardAccountServer, codexConcurrency, createCardAccountClient, createCardCapacityClient,
  createCardCodexBridge, createCardImageDeleteClient } from "./card-codex.mjs";

async function serve(server, port) {
  server.listen(port, "0.0.0.0");
  await once(server, "listening");
}

async function start() {
  const env = process.env;
  const role = env.MTS_ROLE;
  if (!["api", "gateway", "relay", "worker", "card-worker"].includes(role)) throw Error("Проверьте MTS_ROLE");
  const origin = env.MTS_PUBLIC_ORIGIN;
  if (!origin || new URL(origin).protocol !== "https:" || new URL(origin).origin !== origin) throw Error("Нужен HTTPS origin");
  const accounts = env.MTS_ACCOUNTS === "email";
  if (accounts && role === "api" && Object.keys(gameRewardValues()).length !== 5)
    throw Error("Укажите MTS_GAME_REWARD_GROUPS до запуска эфира");
  const initialAdmins = configuredAdmins(env.MTS_ADMIN_EMAILS);
  if (accounts && ["api", "gateway"].includes(role) && !initialAdmins.size)
    throw Error("Укажите MTS_ADMIN_EMAILS для единого входа администраторов");
  const key = env.MTS_MAIL_KEY;
  if (accounts && ["api", "worker"].includes(role) && !/^[0-9a-f]{64}$/i.test(key ?? "")) throw Error("Проверьте ключ очереди");
  const cardRoutes = configuredCardRoutes(env, accounts);
  const codexProvider = cardRoutes.routes.has("codex");
  const cardBridge = role === "card-worker" && codexProvider ? createCardCodexBridge(env.MTS_CARD_CODEX_BRIDGE_KEY) : null;
  const codexSlots = cardBridge ? codexConcurrency(env.MTS_CARD_CODEX_CONCURRENCY) : 0;
  let cardConcurrency = 0;
  const cardAccount = role === "api" && codexProvider ? createCardAccountClient(env.MTS_CARD_CODEX_CONTROL_KEY) : null;
  const deps = await connect(role, env.MTS_DATABASE_URL, env.MTS_REDIS_URL);
  const store = postgresStore({ ...deps, key });
  let service;
  if (role === "api") {
    const server = editorServer(null, {
      store, metrics: deps.metrics,
      publicOrigin: origin, accounts, initialAdmins, mailWebhookKey: env.MTS_UNISENDER_WEBHOOK_KEY,
      cardAccount,
      cardCapacity: codexProvider ? createCardCapacityClient(env.MTS_CARD_CODEX_CONTROL_KEY) : null,
      deleteCardImage: codexProvider ? createCardImageDeleteClient(env.MTS_CARD_CODEX_CONTROL_KEY) : null,
      cardRoutes,
    });
    service = { server, close: () => new Promise(resolve => server.close(resolve)) };
  } else if (role === "gateway") service = await startGateway({ ...deps, origin, accounts, initialAdmins });
  else if (role === "relay") service = await startRelay(deps);
  else if (role === "card-worker") {
    const workers = [];
    // Validate all configured credentials before leasing the first job.
    const portrait = cardRoutes.routes.has("comfyui") ? createComfyProvider({
      baseUrl: env.MTS_PHOTO_BASE_URL, token: env.MTS_PHOTO_TOKEN,
    }) : null;
    const ideogram = cardRoutes.routes.has("ideogram") ? createIdeogramRenderer(env.MTS_IDEOGRAM_API_KEY) : null;
    if (cardBridge) {
      const control = cardAccountServer(cardBridge, env.MTS_CARD_CODEX_CONTROL_KEY, codexSlots);
      await serve(control, 9092);
      workers.push({ close: () => new Promise(resolve => control.close(resolve)) });
    }
    const startProvider = (provider, render, concurrency) => {
      cardConcurrency += concurrency;
      workers.push(startCardGenerationWorker({ store, provider, render, metrics: deps.metrics, concurrency }));
    };
    if (cardBridge) startProvider("codex", cardBridge.render, codexSlots);
    if (ideogram) startProvider("ideogram", ideogram, defaultCardConcurrency);
    if (portrait) {
      workers.push(startPortraitMaintenance(store, portrait, deps.metrics));
      startProvider("comfyui", portrait.render, 1);
    }
    service = { close: () => Promise.all(workers.map(worker => worker.close())) };
  } else if (accounts) {
    const send = createMailSender(env.MTS_PARTICIPANT_SMTP_URL, env.MTS_PARTICIPANT_MAIL_FROM, origin);
    const worker = await startWorker({ ...deps, key, send });
    const reports = startDeliveryReports({ ...deps, store,
      smtpUrl: env.MTS_PARTICIPANT_SMTP_URL, sender: env.MTS_PARTICIPANT_MAIL_FROM,
      backendId: env.MTS_PARTICIPANT_UNISENDER_BACKEND_ID });
    service = { async close() { await Promise.all([reports.close(), worker.close()]); } };
  } else {
    const job = setInterval(() => maintain(deps.pool, deps.metrics, Date.now())
      .catch(() => deps.metrics.inc("maintenance_errors")), 30000);
    service = { close: () => clearInterval(job) };
  }
  // Expire temporary media even if the outbound image worker is stopped.
  let pruning;
  const expire = () => {
    pruning ??= store.transaction(false, pruneCardGenerations)
      .then((changed) => reportCardCleanup(deps.metrics, changed))
      .catch(() => deps.metrics.inc("card_generation_cleanup_errors"))
      .finally(() => { pruning = undefined; });
  };
  const cardCleanup = role === "worker" ? setInterval(expire, 60000) : undefined;
  if (service.server) await serve(service.server, Number(env.PORT ?? 8080));
  const internal = diagnostics(deps, role, { cardConcurrency, cardBridge, codexSlots });
  await serve(internal, 9091);
  console.log("MTS ready", role);
  let closing = false;
  async function stop() {
    if (closing) return;
    closing = true;
    internal.close();
    clearInterval(cardCleanup);
    await Promise.all([service.close(), pruning]);
    await deps.close();
  }
  for (const signal of ["SIGTERM", "SIGINT"]) process.once(signal, () => {
    stop().catch(() => { process.exitCode = 1; });
  });
}

start().catch((e) => {
  console.error("Runtime startup failed", process.env.MTS_ROLE, e.code ?? e.name);
  process.exit(1);
});
