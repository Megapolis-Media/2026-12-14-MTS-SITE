import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join, resolve } from "node:path";
import { homedir } from "node:os";
import { WebSocketServer } from "ws";
import { body, readBody, check } from "./runtime/common.mjs";
import { configuredAdmins, readAdminSession, readCookie } from "./runtime/auth.mjs";
import { sqliteStore } from "./runtime/sqlite.mjs";
import { participant } from "./runtime/participant.mjs";
import { editor } from "./runtime/editor.mjs";
import { publishChanges } from "./runtime/events.mjs";
import { admission } from "./runtime/admission.mjs";
import { participantMailFonts } from "./participant-code-mail.mjs";
import { accountLinkPath } from "./account-contract.mjs";
import { answerRounds } from "./answer-draw.mjs";
import { createMailSender } from "./runtime/mail.mjs";
import { applyMailDelivery, mailWebhookPath, readMailDelivery } from "./runtime/mail-webhook.mjs";
import { saveMailRequest } from "./runtime/mail-history.mjs";
import { operationFor, operationId, stage } from "./runtime/operations.mjs";
import { adminCardWindowOpen, cardCodexUsage, cardGenerationPath, cardGenerationImagePath, cardRequestLimit, cardWindowOpen, checkCardIntake } from "./runtime/card-generation.mjs";
import { cardRoute, configuredCardRoutes } from "./runtime/card-providers.mjs";
import { cardAccountPath } from "./runtime/card-codex.mjs";
import { adminPreviewPath, phaseAt, queues, siteDocuments, documentUrl, maxDocumentBytes } from "./shared.mjs";
import { publicDelivery, withAdminPreview } from "./delivery.mjs";
const root = fileURLToPath(new URL(".", import.meta.url));
const documentMime = "application/pdf";
const documentRoutes = Object.fromEntries(
  Object.keys(siteDocuments).map((kind) => [documentUrl(kind), kind]),
);
const documentUploadRoutes = Object.fromEntries(
  Object.keys(siteDocuments).map((kind) => ["/admin/api/documents/" + kind, kind]),
);
const publicFiles = {
  "/admin": ["public/index.html", "text/html; charset=utf-8"],
  "/admin/": ["public/index.html", "text/html; charset=utf-8"],
  "/admin/app.js": ["public/app.js", "text/javascript; charset=utf-8"],
  "/admin/style.css": ["style.css", "text/css; charset=utf-8"],
  "/admin/logo.webp": ["../assets/img/kv/mts-logo.webp", "image/webp"],
  "/admin/text.woff2": ["../assets/fonts/MTSText-Regular.woff2", "font/woff2"],
  "/admin/medium.woff2": ["../assets/fonts/MTSText-Medium.woff2", "font/woff2"],
  "/admin/wide.woff2": ["../assets/fonts/MTSWide-Medium.woff2", "font/woff2"],
};

// Preview instances have no relay. Invalidate the local view without putting any data on this channel.
function previewSocket(server, publicOrigin, authorizeAdmin) {
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 128 });
  let revision = 0;
  server.on("upgrade", async (req, socket, head) => {
    socket.on("error", () => socket.destroy());
    const origin = publicOrigin || "http://127.0.0.1:" + server.address().port;
    if (req.headers.origin !== origin || req.headers.host !== new URL(origin).host ||
        !/^\/(local|admin)\/ws\?/.test(req.url)) return socket.destroy();
    if (req.url.startsWith("/admin/ws?") && !await authorizeAdmin(req.headers).catch(() => null))
      return socket.destroy();
    if (socket.destroyed) return;
    sockets.handleUpgrade(req, socket, head, (ws) => {
      ws.on("error", () => ws.terminate());
      ws.on("message", () => ws.close(1008));
      const cursor = new URL(req.url, origin).searchParams.get("cursor");
      ws.send(JSON.stringify(cursor === String(revision)
        ? { type: "batch", cursor: revision, events: [] } : { type: "reset" }));
    });
  });
  return {
    snapshot: () => ({ cursor: revision, binding: "preview" }),
    invalidate() {
      revision++;
      for (const ws of sockets.clients) ws.send('{"type":"reset"}');
    },
  };
}

export function editorServer(folder, { publicOrigin, sendParticipantMail,
  accounts = Boolean(sendParticipantMail), store, metrics, initialAdmins = new Set(), mailWebhookKey,
  cardRoutes = configuredCardRoutes({}, false), cardAccount, cardCapacity,
  deleteCardImage } = {}) {
  if (publicOrigin) {
    const url = new URL(publicOrigin);
    check(url.protocol === "https:" && url.origin === publicOrigin, "Нужен канонический HTTPS-адрес");
  }
  const deliver = publicOrigin && publicDelivery(accounts);
  const database = store ?? sqliteStore(folder, publicOrigin);
  const adminSession = (get, headers, config) =>
    readAdminSession(get, readCookie(headers, "radioMember"), config, initialAdmins);
  const authorizeAdmin = (headers) => database.transaction(true, async ({ get }) => {
    const config = JSON.parse((await get("SELECT data FROM settings WHERE id=1")).data);
    return adminSession(get, headers, config);
  });
  const checkCardUpload = (headers) => database.transaction(true, async ({ get }) => {
    const config = JSON.parse((await get("SELECT data FROM settings WHERE id=1")).data);
    const route = cardRoute(cardRoutes, config);
    if (route.enabled && cardWindowOpen(config) && config.cardIntakePaused !== true) return route.provider;
    if (route.adminEnabled && adminCardWindowOpen(config) && await adminSession(get, headers, config))
      return route.provider;
    checkCardIntake(config);
    check(cardWindowOpen(config), "Создание открыток сейчас закрыто", 409);
    check(route.enabled, "Обработка фото пока недоступна", 503);
  });
  const localSite = () => readFileSync(join(root, "../../RadioMTS-design.html"), "utf8")
    .replace(/<meta name="radio-reward-preview" content="[^"]*">/, "")
    .replace("<head>", '<head><meta name="radio-local" content="1">')
    .replace("<head>", accounts ? '<head><meta name="radio-accounts" content="email">' : "<head>")
    .replace("connect-src data: blob:", "connect-src 'self' data: blob:")
    .replace("media-src data: blob:", "media-src https: data: blob:")
    .replace("frame-src 'self' https://broadcast.comdi.com", "frame-src 'self' https:");
  const admit = admission(metrics);
  const mediaLog = new Map();
  let preview, previousPhase;
  const server = createServer(async (req, res) => {
    const path = req.url,
      resource = path.split("?", 1)[0],
      post = req.method === "POST",
      origin = publicOrigin || "http://127.0.0.1:" + server.address().port;
    const home = resource === "/" || (accounts && resource === accountLinkPath);
    const adminPreview = resource === adminPreviewPath;
    const uploadDocument = post && Object.hasOwn(documentUploadRoutes, path) && documentUploadRoutes[path];
    const cardGenerationSubmit = post && path === cardGenerationPath;
    let mediaOperation = cardGenerationSubmit ? "card_generation_upload"
      : !post && resource === cardGenerationImagePath ? "card_generation_download"
      : !post && resource.startsWith("/local/media/") ? "card_download"
      : !post && resource.startsWith("/admin/media/") ? "editor_media_download"
      : !post && Object.hasOwn(documentRoutes, resource) ? "document_download"
      : uploadDocument ? "document_upload"
      : post && resource === "/local/entry" && !(Number(req.headers["content-length"]) <= 80000) ? "entry_upload"
      : null;
    let operation = operationFor(resource, mediaOperation);
    const requestId = operation ? randomUUID() : null;
    const submittedTrace = req.headers["x-interaction-id"];
    const interactionId = typeof submittedTrace === "string" && operationId.test(submittedTrace) ? submittedTrace : undefined;
    const query = new URLSearchParams(path.split("?")[1]);
    const requestedJob = resource === cardGenerationImagePath || resource === cardGenerationPath ? query.get("job") : null;
    let jobId = requestedJob && operationId.test(requestedJob) ? requestedJob : undefined;
    const requestedCard = /^\/local\/media\/(\d+)$/.exec(resource)?.[1];
    let cardId = requestedCard && Number.isSafeInteger(Number(requestedCard)) ? Number(requestedCard) : undefined;
    let failureCode;
    const start = performance.now();
    let mailRequest, queuedCard;
    const trace = (step, result, detail = {}, log = true) => stage(metrics, operation, step, result, {
      requestId, interactionId, jobId, cardId, durationMs: Math.round(performance.now() - start), ...detail,
    }, log);
    if (requestId) res.setHeader("X-Request-ID", requestId);
    const mailSubmission = post && ["account_register", "account_resend", "account_recover", "account_invite"].includes(operation);
    if (mailSubmission) trace("received", "started");
    const send = (content, type = "application/json; charset=utf-8", code = 200) => {
      if (ArrayBuffer.isView(content)) res.setHeader("Content-Length", content.byteLength);
      res.writeHead(code, { "Content-Type": type });
      res.end(req.method === "HEAD" ? undefined : type.startsWith("application/json") ? JSON.stringify(content) : content);
    };
    const recordMedia = (outcome) => {
      if (!mediaOperation) return;
      const duration = (performance.now() - start) / 1000;
      metrics?.observe("media_" + mediaOperation + "_seconds", duration);
      metrics?.inc("media_" + mediaOperation + "_" + outcome);
      if (outcome === "ok") return;
      const bucket = mediaOperation + "/" + outcome;
      const now = Date.now();
      if (now - (mediaLog.get(bucket) ?? 0) < 60000) return;
      mediaLog.set(bucket, now);
      console.warn(JSON.stringify({ event: "media_transfer_failed", operation: mediaOperation, outcome,
        requestId, interactionId, jobId, cardId, durationMs: Math.round(duration * 1000) }));
    };
    res.once("finish", () => {
      const status = res.statusCode;
      const outcome = status < 400 ? "ok" : "http_" + status;
      recordMedia(outcome);
      const requestSize = mediaOperation && req.complete ? Number(req.headers["content-length"]) : undefined;
      const responseSize = mediaOperation && req.method !== "HEAD" ? Number(res.getHeader("Content-Length")) : undefined;
      const requestBytes = Number.isSafeInteger(requestSize) && requestSize >= 0 ? requestSize : undefined;
      const responseBytes = Number.isSafeInteger(responseSize) && responseSize >= 0 ? responseSize : undefined;
      if (requestBytes) metrics?.bytes?.(mediaOperation, "in", requestBytes);
      if (responseBytes) metrics?.bytes?.(mediaOperation, "out", responseBytes);
      // Count all rejections, but do not amplify a burst with a log line for every attempt.
      const expectedLimit = ["ADMISSION_BUSY", "CHAT_BUSY", "CHAT_SLOW", "CHAT_PAUSED", "MAIL_QUEUE_FULL", "MAIL_PROVIDER_BUSY", "DATABASE_BUSY"].includes(failureCode);
      const log = !expectedLimit && (status >= 500 || mediaOperation !== null || (post && resource !== "/local/state"));
      trace("http", outcome, { status, code: failureCode, requestBytes, responseBytes }, log);
      metrics?.observe(post && resource !== "/local/state" ? "write_seconds" : "read_seconds",
        (performance.now() - start) / 1000);
      metrics?.inc("http_" + Math.floor(res.statusCode / 100) + "xx");
    });
    res.once("close", () => {
      if (!res.writableFinished) {
        recordMedia("aborted");
        trace("http", "aborted");
      }
    });
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("X-Frame-Options", "DENY");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    res.setHeader(
      "Content-Security-Policy",
      home || adminPreview
        ? "frame-ancestors 'none'; base-uri 'none';"
        : "default-src 'self'; base-uri 'none'; object-src 'none'; frame-ancestors 'none'; form-action 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; media-src 'self'",
    );
    try {
      check(req.headers.host === new URL(origin).host, "Запрос не с адреса сайта", 403);
      check(post || req.method === "GET" || req.method === "HEAD", "Метод не поддерживается", 405);
      if (deliver && !post && (home || resource.startsWith("/assets/"))) {
        return deliver(req, res, resource);
      }
      if (!post && path === "/healthz") {
        await database.ready();
        return send({ ok: true });
      }
      if (path === mailWebhookPath) {
        check(mailWebhookKey && store, "Маршрут недоступен", 404);
        if (!post) return send({ ok: true });
        check(req.headers["content-type"]?.split(";")[0] === "application/json", "Нужен JSON", 415);
        const release = admit(req);
        try {
          const events = readMailDelivery(await readBody(req, 1024 * 1024), mailWebhookKey);
          const changes = await database.transaction(false, (db) => applyMailDelivery(db, events));
          for (const change of changes) stage(metrics, "mail_" + change.template, "delivery", change.provider_status, {
            requestId: change.request_id, jobId: change.id, providerJobId: change.provider_job_id,
            reason: change.provider_reason, smtpCode: change.recipient_smtp_code, providerAt: Number(change.provider_at),
            durationMs: Math.max(0, Number(change.provider_at) - Number(change.created)),
          });
          return send({ ok: true });
        } finally { release(); }
      }
      if (!post && Object.hasOwn(participantMailFonts, path)) {
        res.setHeader("Access-Control-Allow-Origin", "*");
        res.setHeader("Cross-Origin-Resource-Policy", "cross-origin");
        res.setHeader("Cache-Control", "public, max-age=86400");
        return send(readFileSync(join(root, participantMailFonts[path])), "font/woff2");
      }
      if (!post && Object.hasOwn(publicFiles, path)) {
        let [file, type] = publicFiles[path];
        return send(readFileSync(join(root, file)), type);
      }
      if (!post && home) return send(localSite(), "text/html; charset=utf-8");
      if (post)
        check(
          req.headers.origin === origin &&
            req.headers["content-type"]?.split(";")[0] === (uploadDocument ? documentMime : "application/json"),
          "Запрос отклонен",
          403,
        );
      const release = await admit(req);
      let releaseChat;
      try {
        const uploadProvider = cardGenerationSubmit ? await checkCardUpload(req.headers) : null;
        if (!post && adminPreview) {
          check(await authorizeAdmin(req.headers), "Войдите на сайт с аккаунтом администратора", 401);
          return send(deliver?.adminPreview ?? withAdminPreview(localSite()), "text/html; charset=utf-8");
        }
        if (path === cardAccountPath) {
          const admin = await authorizeAdmin(req.headers);
          check(admin, "Войдите на сайт с аккаунтом администратора", 401);
          if (!initialAdmins.has(admin.member.email) || !cardAccount) {
            check(!post, "Управление аккаунтом ChatGPT недоступно", 403);
            return send({ enabled: false });
          }
          let action;
          if (post) {
            action = (await body(req, 256)).action;
            check(["connect", "cancel"].includes(action), "Проверьте действие");
          }
          const { profile, ...state } = await cardAccount(admin.hash, action);
          if (!post && profile) state.usage = await database.transaction(true, (db) => cardCodexUsage(db, profile));
          return send(state);
        }
        const cookies = [];
        const queuedMail = [];
        if (!post && Object.hasOwn(documentRoutes, resource)) {
          const kind = documentRoutes[resource];
          const document = await database.transaction(true, (db) =>
            db.get("SELECT file FROM site_documents WHERE kind=?", kind));
          check(document, "Документ пока не опубликован", 404);
          res.setHeader("Content-Disposition", `inline; filename="${kind}.pdf"`);
          return send(document.file, documentMime);
        }
        let b = {};
        if (uploadDocument) {
          check(await authorizeAdmin(req.headers), "Войдите на сайт с аккаунтом администратора", 401);
          // Buffer outside the transaction and recheck the session before publishing.
          const file = await readBody(req, maxDocumentBytes);
          b = { file, filename: req.headers["x-document-name"] };
        } else if (post) {
          b = await body(req, cardGenerationSubmit ? cardRequestLimit : undefined);
          if (path === "/local/entry") {
            if (b.kind === "chat") releaseChat = admit(req, "chat");
            if (b.kind === "cards") {
              mediaOperation = "card_upload";
              if (typeof b.generationJob === "string" && operationId.test(b.generationJob)) jobId = b.generationJob;
            } else if (b.kind === "greetings" && b.media) mediaOperation = "greeting_upload";
            if (queues.includes(b.kind)) operation = mediaOperation ?? "entry_" + b.kind;
            if (b.kind === "answers" && answerRounds.includes(b.round)) operation += "_" + b.round;
          }
          if (path === "/local/card-delete" && Number.isSafeInteger(b.id) && b.id > 0) cardId = b.id;
        }
        const capacity = uploadProvider === "codex" ? await cardCapacity?.() : null;
        const read = !post || ["/local/state", "/local/mail-status", "/local/account-link", "/local/telemetry"].includes(path);
        const result = await database.transaction(read, async (db) => {
          // A pause waits for earlier chat writes. Later ones must see the new mode.
          const settings = await db.get("SELECT * FROM settings WHERE id=1" + (db.pg && releaseChat ? " FOR SHARE" : ""));
          const config = JSON.parse(settings.data);
          const context = {
            settings, config, b, post, root, uploadDocument, publicOrigin, accounts, sendParticipantMail, metrics, initialAdmins,
            cardRoutes, uploadProvider, capacity, deleteCardImage,
            path: post ? path : resource, query,
            key: req.headers["idempotency-key"], requestId, trace, queuedMail,
            trackCard: (details) => { queuedCard = details; },
            deliveryTracking: Boolean(mailWebhookKey),
            trackMail: (details) => {
              mailRequest = { id: requestId, created: Math.round(performance.timeOrigin + start), ...mailRequest, ...details };
            },
            send: (content, type, code = 200) => ({ content, type, code }),
            cookie: (name) => readCookie(req.headers, name),
            setCookie: (name, value, dir, seconds) => cookies.push(
              name + "=" + value + "; Path=" + dir + "; HttpOnly; SameSite=Strict; Max-Age=" + seconds +
              (publicOrigin ? "; Secure" : "")),
            stream: async (binding) => preview ? preview.snapshot() :
              { binding, cursor: Number((await db.get("SELECT cursor FROM runtime_state WHERE id=1")).cursor) },
          };
          const handler = path.startsWith("/local/") ? participant : editor;
          const response = await handler(db, context);
          if (!read && db.pg) await publishChanges(db, context, response);
          if (mailRequest && !mailRequest.failureOnly) await saveMailRequest(db, mailRequest, response.code);
          return response;
        });
        // Neither the acknowledgement nor a session cookie may escape a rolled-back transaction.
        if (result.code < 300) {
          for (const job of queuedMail) trace("queued", "ok", job);
          if (cardGenerationSubmit) {
            jobId = result.content.id;
            if (queuedCard) {
              trace("queued", "ok", queuedCard);
              if (Number.isFinite(queuedCard.forecastMs)) {
                trace("forecast", "ok", { durationMs: queuedCard.forecastMs }, false);
              }
            }
          }
          for (const value of cookies) res.appendHeader("Set-Cookie", value);
          if (preview && !read && !["/local/event", "/local/account-register", "/local/account-recover", "/local/account-resend"].includes(path))
            preview.invalidate();
        }
        if (operation === "card_upload" && (result.code ?? 200) < 300 && Number.isSafeInteger(result.content.id)) {
          cardId = result.content.id;
        }
        if (operation === "entry_chat" && result.code < 300) metrics?.inc(result.replay ? "chat_replay" : "chat_accepted");
        send(result.content, result.type, result.code);
      } finally {
        releaseChat?.();
        if (res.writableEnded && !res.writableFinished && !res.destroyed) res.once("close", release);
        else release();
      }
    } catch (e) {
      const status = e.http || (["55P03", "57014", "53300", "ECONNREFUSED", "40P01"].includes(e.code) ? 503 : 500);
      failureCode = e.publicCode;
      if (e.cardAdmission) trace("admission_rejected", failureCode.toLowerCase(), { ...e.cardAdmission, code: failureCode, status });
      if (mailRequest) {
        await database.transaction(false, async (db) => {
          // Rejected input must not consume the quota for submitting real mail.
          if (status < 500) await db.rate("mail-history-rejected", 3000, 60000);
          await saveMailRequest(db, mailRequest, status, failureCode);
          return { code: 200 };
        }).catch(() => metrics?.inc("mail_history_write_errors"));
      }
      if (res.headersSent || res.destroyed) return;
      if (status === 429 || status === 503) res.setHeader("Retry-After", String(e.retryAfter || 3));
      if (failureCode === "MAIL_QUEUE_FULL") metrics?.inc("mail_queue_full");
      if (status >= 500 && !["ADMISSION_BUSY", "DATABASE_BUSY", "MAIL_QUEUE_FULL", "MAIL_PROVIDER_BUSY"].includes(failureCode)) console.error("API error", status, e.code ?? e.name);
      send({ error: e.http ? e.message : "Не удалось выполнить операцию",
        ...(e.publicCode ? { code: e.publicCode } : {}), ...(e.retryAfter ? { retryAfterSeconds: e.retryAfter } : {}),
      }, undefined, status);
    }
  });
  if (!store) {
    preview = previewSocket(server, publicOrigin, authorizeAdmin);
    const timer = setInterval(() => {
      database.transaction(true, async ({ get }) => {
        const phase = phaseAt(JSON.parse(get("SELECT data FROM settings").data));
        if (previousPhase !== undefined && phase !== previousPhase) preview.invalidate();
        previousPhase = phase;
      }).catch(() => {});
    }, 5000);
    timer.unref();
    server.on("close", () => { clearInterval(timer); database.close(); });
  }
  return server;
}
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  if (process.env.MTS_DATABASE_URL) throw Error("Для PostgreSQL запустите npm run runtime");
  process.umask(0o077);
  const port = Number(process.env.PORT || 48207);
  const folder =
    process.env.RADIO_LOCAL_DIR || join(homedir(), "Library", "Application Support", "RadioMTS-local");
  const publicOrigin = process.env.MTS_PUBLIC_ORIGIN;
  const smtp = process.env.MTS_PARTICIPANT_SMTP_URL;
  const from = process.env.MTS_PARTICIPANT_MAIL_FROM;
  const sendParticipantMail = smtp && from && createMailSender(smtp, from, publicOrigin || "http://127.0.0.1:" + port);
  editorServer(folder, {
    publicOrigin,
    initialAdmins: configuredAdmins(process.env.MTS_ADMIN_EMAILS),
    sendParticipantMail,
  }).listen(port, publicOrigin ? "0.0.0.0" : "127.0.0.1", () =>
    console.log("Кабинет редактора «Радио МТС» запущен"),
  );
}
