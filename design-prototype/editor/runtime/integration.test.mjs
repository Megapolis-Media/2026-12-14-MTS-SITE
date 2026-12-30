import test from "node:test";
import assert from "node:assert/strict";
import { once } from "node:events";
import { request } from "node:http";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import sharp from "sharp";
import { WebSocket } from "ws";
import { editorServer } from "../server.mjs";
import { updateSnapshot, rankStories } from "../stream.js";
import { topics } from "../../content.js";
import { sqliteStore } from "./sqlite.mjs";
import { postgresStore } from "./postgres.mjs";
import { migrate } from "./migrate.mjs";
import { connect, diagnostics } from "./services.mjs";
import { startWorker } from "./mail.mjs";
import { startRelay } from "./relay.mjs";
import { startGateway } from "./gateway.mjs";
import { applyMailDelivery } from "./mail-webhook.mjs";
import { parseDeliveryReport } from "./mail-delivery-report.mjs";
import { participantMail } from "../participant-code-mail.mjs";
import { moscowDay } from "../daily-report.mjs";
import { configuredCardRoutes } from "./card-providers.mjs";
import { testPostcardQueue } from "./portrait.integration.mjs";
import { cardWindowOpen, packCardGeneration, processCardGenerations, reserveCardGeneration } from "./card-generation.mjs";

const origin = "https://mts.test";
const host = "mts.test";
const secret = () => randomBytes(32).toString("hex");
async function until(predicate, description) {
  for (let i = 0; i < 100; i++) {
    if (await predicate()) return;
    await sleep(50);
  }
  assert.fail(description);
}
async function listen(server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
}

function client(port, jar = {}) {
  const cookies = () => Object.entries(jar).map(([k, v]) => k + "=" + v).join("; ");
  async function send(path, data, expected = 200, key = randomUUID()) {
    const headers = { host, origin, cookie: cookies(), "idempotency-key": key, "content-type": "application/json" };
    if (Buffer.isBuffer(data)) Object.assign(headers, { "content-type": "application/pdf", "x-document-name": "rules.pdf" });
    const req = request({ host: "127.0.0.1", port, path, headers, method: data ? "POST" : "GET" });
    req.end(Buffer.isBuffer(data) ? data : data && JSON.stringify(data));
    const [response] = await once(req, "response");
    const chunks = [];
    for await (const chunk of response) chunks.push(chunk);
    for (const value of response.headers["set-cookie"] ?? []) {
      const [k, v] = value.split(";")[0].split("=");
      jar[k] = v;
    }
    assert.ok([expected].flat().includes(response.statusCode), path + " expected " + expected + " received " + response.statusCode);
    if (response.statusCode === 429 && path === "/local/entry") {
      assert.equal(Number(response.headers["retry-after"]), JSON.parse(Buffer.concat(chunks).toString()).retryAfterSeconds);
    }
    const type = response.headers["content-type"];
    if (type === "application/pdf") return Buffer.concat(chunks);
    if (type === "image/jpeg" || type === "image/png") return { type, bytes: Buffer.concat(chunks) };
    return JSON.parse(Buffer.concat(chunks).toString());
  }
  return { send, cookies, state: () => send("/local/state", {}) };
}

async function subscribe(port, visitor, stream, route = "local", from = origin) {
  const socket = new WebSocket("ws://127.0.0.1:" + port + "/" + route + "/ws?" + new URLSearchParams(stream),
    { headers: { host, cookie: visitor.cookies() }, origin: from });
  const messages = [];
  socket.on("message", (bytes) => messages.push(JSON.parse(bytes)));
  await once(socket, "open");
  await until(() => messages.length, "WS initial batch");
  return { socket, messages, events: () => messages.flatMap(m => m.events ?? []) };
}

async function testPostLiveCardGeneration({ admin, participant, guest, store, photoRequest, edited }) {
  const toggle = "/admin/api/card-admin-generation";
  const intake = "/admin/api/card-intake";
  const job = "/local/card-generation";
  const upload = () => ({ ...photoRequest, requestId: randomUUID() });
  const checkAccess = async (enabled, paused) => {
    const stats = await admin.send("/admin/api/card-generation");
    assert.equal(stats.adminAfterLive, enabled);
    assert.equal(stats.adminEnabled, enabled);
    assert.equal(stats.paused, paused);
    assert.equal(stats.enabled, false);
    const access = await admin.send(job);
    assert.equal(access.adminTest, true);
    assert.equal(access.enabled, enabled);
    const publicAccess = await participant.send(job);
    assert.equal(publicAccess.adminTest, false);
    assert.equal(publicAccess.enabled, false);
  };
  assert.equal((await participant.state()).phase, 13);
  await guest.send(toggle, { enabled: true }, 401);
  await participant.send(toggle, { enabled: true }, 401);
  await admin.send(toggle, { enabled: "true" }, 422);
  await checkAccess(false, false);
  await admin.send(job, upload(), 409);

  const enableKey = randomUUID();
  await admin.send(toggle, { enabled: true }, 200, enableKey);
  await checkAccess(true, false);
  await participant.send(job, upload(), 409);
  await admin.send(intake, { paused: true });
  await checkAccess(true, true);
  assert.equal((await participant.send(job, upload(), 409)).code, "CARD_INTAKE_PAUSED");
  assert.equal((await admin.send(job, upload(), 202)).adminTest, true);
  assert.equal(await processCardGenerations({ store, concurrency: 1, render: async () => edited }), 1);

  await admin.send(intake, { paused: false });
  await admin.send(toggle, { enabled: false });
  await admin.send(toggle, { enabled: true }, 200, enableKey); // replay must not reopen access
  await checkAccess(false, false);
  await admin.send(job, upload(), 409);
}

test("SQLite → PostgreSQL, очередь, авторизация, публикация, replay и отзыв", { timeout: 45000 }, async (t) => {
  const password = process.env.MTS_TEST_PASSWORD;
  assert.ok(password, "Запускать только через deploy/runtime/test.yaml");
  const owner = new pg.Pool({ database: "mts_test", host: "testdb", user: "postgres", password, max: 2 });
  const appPassword = secret(), key = secret(), mailWebhookKey = secret();
  const dir = mkdtempSync(join(tmpdir(), "mts-import-"));
  const cleanups = [() => owner.end(), () => rmSync(dir, { recursive: true })];
  t.after(async () => { for (const stop of cleanups.reverse()) await stop(); });
  const source = sqliteStore(dir, origin);
  const bytes = randomBytes(1024);
  const pdf = Buffer.from("%PDF-1.7\n% test\n%%EOF");
  const legacySession = secret();
  const legacy = { email: "legacy@mts.ru", first: "Мария", last: "Орлова", city: 1, cityName: "Санкт-Петербург",
    company: "МТС", verified: true };
  const legacyAuthor = createHash("sha256").update("participant/" + legacy.email).digest("hex");
  const midnight = Date.parse(moscowDay() + "T00:00:00+03:00");
  const day = (offset) => moscowDay(new Date(midnight + offset * 86400000));
  await source.transaction(false, async ({ insert, run }) => {
    run("INSERT INTO site_documents(kind,name,file) VALUES(?,?,?)", "consent", "consent.pdf", pdf);
    run("INSERT INTO participant_cities(email,city) VALUES(?,?)", "first@mts.ru", 1);
    run("INSERT INTO participant_sessions VALUES(?,?,?)", createHash("sha256").update(legacySession).digest("hex"),
      JSON.stringify(legacy), Date.now() + 3600000);
    run("INSERT INTO map_votes(author,city,region,fx,created) VALUES(?,?,?,?,?)", legacyAuthor, 1, 1, 5, midnight - 1);
    insert({ kind: "cards", status: "pending", author: "fixture", file: bytes, mime: "image/jpeg" });
  });
  source.close();
  const sqlitePath = join(dir, "radio.sqlite");
  const { imported, version } = await migrate(owner, { appPassword, sqlitePath });
  assert.equal(version, "012.sql");
  assert.equal(imported.entries, 1);
  assert.equal(imported.map_votes, 1);
  await assert.rejects(migrate(owner, { appPassword, sqlitePath }));
  await migrate(owner, { appPassword });
  const url = "postgresql://mts_app:" + appPassword + "@testdb/mts_test";
  const deps = await connect("api", url, "redis://testredis");
  cleanups.push(() => deps.close());
  const { pool, redis } = deps;
  await assert.rejects(pool.query("CREATE TABLE forbidden (id int)"), { code: "42501" });
  assert.deepEqual((await pool.query("SELECT file FROM entries")).rows[0].file, bytes);
  const store = postgresStore({ ...deps, key });
  await assert.rejects(store.transaction(false, async (db) => {
    await db.emit("public", { type: "rollback" });
    await db.run("INSERT INTO blocks VALUES(?)", "rollback");
    throw Error("rollback");
  }));
  assert.equal((await pool.query("SELECT 1 FROM blocks")).rowCount, 0);
  assert.equal((await pool.query("SELECT 1 FROM event_outbox")).rowCount, 0);
  t.diagnostic("Проверены байты вложения, повторная миграция, запрет DDL и откат записи с outbox");
  const initialAdmins = new Set([legacy.email, "second@mts.ru"]);
  const accountCalls = [];
  const cardAccount = async (owner, action) => {
    accountCalls.push([owner, action]);
    return { enabled: true, active: null, pending: action === "connect" ? { state: "starting" } : null };
  };
  const removedImages = [];
  const cardRoutes = configuredCardRoutes({
    MTS_PHOTO_ENABLED: "1",
    MTS_CARD_PROVIDER: "codex", MTS_CARD_GENERATION_ENABLED: "0", MTS_CARD_GENERATION_LIMIT: "0",
  }, true);
  const api = editorServer(null, { publicOrigin: origin, accounts: true, store, initialAdmins,
    mailWebhookKey, metrics: deps.metrics, cardAccount, cardRoutes,
    deleteCardImage: async (jobId) => { removedImages.push(jobId); } });
  const port = await listen(api);
  cleanups.push(() => api.close());
  const admin = client(port), a = client(port), other = client(port), guest = client(port);
  const originalAdmin = client(port, { radioMember: legacySession });
  assert.deepEqual(await originalAdmin.send("/admin/api/session"), { login: legacy.email });
  assert.deepEqual(await originalAdmin.send("/admin/api/card-generation"), {
    providers: ["codex", "comfyui"], provider: "codex", mode: "clothing", healthy: null, avgMs: null, cleanupPending: 0,
    limit: null, remaining: null, reserved: 0, waiting: 0, running: 0, spent: 0, uncertain: 0, ready: 0, failed: 0,
    paused: false, enabled: Boolean(cardWindowOpen((await originalAdmin.state()).config)), adminEnabled: true,
    adminAfterLive: false, processing: { outpaint: true, autoCenter: false },
  });
  await guest.send("/admin/api/card-generation", undefined, 401);
  await guest.send("/admin/api/card-account", { action: "connect" }, 401);
  await originalAdmin.send("/admin/api/card-account", { action: "password" }, 422);
  assert.deepEqual(await originalAdmin.send("/admin/api/card-account", { action: "connect" }),
    { enabled: true, active: null, pending: { state: "starting" } });
  assert.deepEqual(accountCalls, [[createHash("sha256").update(legacySession).digest("hex"), "connect"]]);
  const photo = await sharp({ create: { width: 32, height: 32, channels: 3, background: "#203060" } }).png().toBuffer();
  const maskPixels = Buffer.from(Array.from({ length: 1024 }, (_, i) => i % 32 < 16 ? 255 : 0));
  const mask = await sharp(maskPixels, { raw: { width: 32, height: 32, channels: 1 } }).png().toBuffer();
  const edited = await sharp({ create: { width: 32, height: 32, channels: 3, background: "#a52020" } }).png().toBuffer();
  const dataUrl = (bytes) => "data:image/png;base64," + bytes.toString("base64");
  const photoRequest = { photo: dataUrl(photo), mask: dataUrl(mask), consent: true, bg: 1, tx: 2 };
  const originalRequest = { photo: photoRequest.photo, consent: true, bg: 1, tx: 2 };
  const onWhite = await sharp({ create: { width: 48, height: 48, channels: 3, background: "#ffffff" } })
    .composite([{ input: edited, left: 8, top: 8 }]).png().toBuffer();
  await guest.send("/local/card-generation", undefined, 401);
  assert.equal((await originalAdmin.send("/local/card-generation")).adminTest, true);
  assert.equal((await originalAdmin.send("/local/card-generation")).photoOnly, true);
  const jpg = await sharp(edited).jpeg().toBuffer();
  const testCards = [];
  for (let i = 0; i < 6; i++) {
    const originalOnly = i === 5;
    const body = { ...(originalOnly ? originalRequest : photoRequest), requestId: randomUUID() };
    const queued = await originalAdmin.send("/local/card-generation", body, 202);
    assert.equal(queued.position, 1);
    assert.deepEqual(queued.layout, { bg: 1, tx: 2, outpaint: true, autoCenter: false });
    if (i === 0) {
      assert.equal((await originalAdmin.send("/local/card-generation", body, 200)).id, queued.id);
      await deps.forget("card-generation/" + legacyAuthor);
    }
    assert.equal(await processCardGenerations({ store, concurrency: 1, render: async (source, job) => {
      assert.deepEqual(source.photo, photo);
      assert.deepEqual(source.mask, originalOnly ? null : mask);
      await job.record(job.jobId);
      return originalOnly ? onWhite : edited;
    } }), 1);
    const ready = await originalAdmin.send("/local/card-generation?job=" + queued.id);
    assert.equal(ready.state, "ready");
    assert.ok(ready.waitMs >= 0 && ready.generationMs >= 0);
    if (i === 0) {
      const { result, source } = (await pool.query("SELECT result,source FROM card_generation_jobs WHERE id=$1", [queued.id])).rows[0];
      assert.equal(source, null);
      const pixels = await sharp(result).ensureAlpha().raw().toBuffer();
      assert.deepEqual([...pixels.subarray(0, 4)], [32, 48, 96, 255]);
      assert.deepEqual([...pixels.subarray(31 * 4, 32 * 4)], [165, 32, 32, 255]);
    }
    if (originalOnly) {
      const { result } = (await pool.query("SELECT result FROM card_generation_jobs WHERE id=$1", [queued.id])).rows[0];
      const pixels = await sharp(result).raw().toBuffer();
      assert.equal(pixels[3], 0);
      assert.deepEqual([...pixels.subarray((8 * 48 + 8) * 4, (8 * 48 + 9) * 4)], [165, 32, 32, 255]);
    }
    const bodyForSave = { kind: "cards", text: "Тестовая открытка", generationJob: queued.id,
      media: "data:image/jpeg;base64," + jpg.toString("base64") };
    const saved = await originalAdmin.send("/local/entry", bodyForSave);
    assert.deepEqual(await originalAdmin.send("/local/entry", bodyForSave), saved);
    testCards.push({ id: saved.id, jobId: queued.id, bodyForSave });
  }
  assert.equal((await originalAdmin.send("/local/card-generation")).cards.length, 6);
  const [firstCard] = testCards;
  await guest.send("/local/card-delete", { id: firstCard.id }, 401);
  await originalAdmin.send("/local/card-delete", { id: firstCard.id });
  await originalAdmin.send("/local/card-delete", { id: firstCard.id });
  assert.deepEqual(removedImages, [firstCard.jobId]);
  assert.equal((await pool.query("SELECT id FROM entries WHERE id=$1", [firstCard.id])).rowCount, 0);
  assert.deepEqual((await pool.query("SELECT card_entry,result,source FROM card_generation_jobs WHERE id=$1",
    [firstCard.jobId])).rows[0], { card_entry: null, result: null, source: null });
  assert.equal((await originalAdmin.send("/local/card-generation")).cards.length, 5);
  await originalAdmin.send("/local/entry", firstCard.bodyForSave, 410);
  const cardStats = await originalAdmin.send("/admin/api/card-generation");
  assert.equal(cardStats.spent, 0);
  assert.equal(cardStats.ready, 6);
  await deps.forget("card-generation/" + legacyAuthor);
  await testPostcardQueue({ store, admin: originalAdmin, guest, removedImages });
  await deps.forget("card-generation/" + legacyAuthor);
  t.diagnostic("Проверены готовая открытка ComfyUI, прежние портреты, смена провайдера, восстановление и очистка");
  const rollbackQueueTest = Error("rollback queue test");
  await assert.rejects(store.transaction(false, async (db) => {
    const source = packCardGeneration(photo, mask);
    const requestId = randomUUID();
    const enqueue = (index, slots) => reserveCardGeneration(db, {
      author: "queue-test/" + index, requestId, adminTest: true, source, capacity: { slots },
    });
    await assert.rejects(enqueue(1, 0), { http: 503 });
    const first = await enqueue(1, 1);
    for (let i = 2; i <= 5; i++) await enqueue(i, 1);
    await assert.rejects(enqueue(6, 1), { http: 429, message: /больше пяти минут/ });
    for (let i = 6; i <= 100; i++) await enqueue(i, 30);
    await assert.rejects(enqueue(101, 30), { http: 429, message: /В очереди пока нет места/ });
    assert.equal((await enqueue(1, 0)).id, first.id);
    throw rollbackQueueTest;
  }), (error) => error === rollbackQueueTest);
  assert.deepEqual(await guest.send("/documents/consent.pdf"), pdf);
  await guest.send("/admin/api/documents/rules", pdf, 401);
  const messages = new Map();
  let providerCalls = 0;
  const worker = await startWorker({ ...deps, key, send: async (email, message, jobId, signal, trace) => {
    if (email === "limited@mts.ru" && ++providerCalls === 1) throw Object.assign(Error("Busy"), {
      mailFailure: "transient", provider: { http: 429, reason: "rate_limit" }, retryAfterMs: 2000,
    });
    if (email === "smtp-rejected@mts.ru") throw Object.assign(new Error("Fixture delivery rejection"), { responseCode: 550 });
    if (email === "suppressed@mts.ru") throw Object.assign(Error("Fixture suppression"), {
      mailFailure: "rejected", provider: { http: 400, code: 204, reason: "permanent_unavailable" },
    });
    if (email === "invited@mts.ru") trace("configured", "ok", 1);
    messages.set(email, message);
    return { jobId: "provider-" + jobId, http: 200, code: null };
  } });
  cleanups.push(() => worker.close());
  async function register(person, email, city, consentAt) {
    await person.state();
    const form = { email, first: "Тест", last: "Автор", company: "МТС", city, consent: true };
    const key = randomUUID();
    const job = await person.send("/local/account-register", form, 202, key);
    assert.deepEqual(await person.send("/local/account-register", form, 202, key), job);
    await until(() => messages.has(email), "mock mail");
    await until(async () => (await person.send("/local/mail-status", { job: job.job })).status === "sent", "mail status");
    await guest.state();
    await guest.send("/local/mail-status", { job: job.job }, 404);
    const message = messages.get(email);
    const letter = participantMail(message, origin);
    assert.match(letter.text, /#token=/);
    assert.match(letter.html, /Подтвердить почту/);
    const token = message.token;
    assert.equal((await guest.send("/local/account-link", { token })).purpose, "register");
    assert.equal((await guest.state()).member, null);
    if (consentAt !== undefined) {
      const pending = await pool.query(`UPDATE participant_auth_actions
        SET data=jsonb_set(data::jsonb,'{at}',to_jsonb($1::bigint))::text
        WHERE email=$2 AND purpose='register'`, [consentAt, email]);
      assert.equal(pending.rowCount, 1);
    }
    const { member } = await person.send("/local/account-complete", { token, password: "012345" });
    assert.equal(member.verified, true);
    await person.send("/local/account-complete", { token, password: "012345" }, 400);
    return job.job;
  }
  const firstMail = await register(a, "first@mts.ru", 0, midnight - 1);
  await register(other, "second@mts.ru", 0);
  await admin.state();
  assert.equal((await admin.send("/local/account-login", { email: "second@mts.ru", password: "012345" })).member.admin, true);
  const cardAuthor = createHash("sha256").update("participant/first@mts.ru").digest("hex");
  const initialCardSettings = await admin.send("/admin/api/state");
  const scheduled = { ...initialCardSettings.config, start: day(-4), date: day(3), preview: false };
  await admin.send("/admin/api/settings", { config: scheduled, version: initialCardSettings.version });
  assert.equal((await a.state()).phase, 5);
  await admin.send("/admin/api/card-admin-generation", { enabled: true });
  assert.equal((await admin.send("/local/card-generation")).enabled, true);
  assert.equal((await a.send("/local/card-generation")).enabled, false);
  await a.send("/local/card-generation", photoRequest, 409);
  await admin.send("/admin/api/card-admin-generation", { enabled: false });
  await admin.send("/admin/api/settings", {
    config: { ...scheduled, start: day(-5) }, version: initialCardSettings.version + 1,
  });
  assert.equal((await a.state()).phase, 6);
  assert.equal((await a.send("/local/card-generation")).enabled, true);
  assert.equal((await admin.send("/admin/api/card-generation")).enabled, true);
  const participantJob = await a.send("/local/card-generation", photoRequest, 202);
  assert.deepEqual(participantJob.layout, { bg: 1, tx: 2, outpaint: true, autoCenter: false });
  const processingPath = "/admin/api/card-processing";
  await a.send(processingPath, { outpaint: false }, 401);
  await admin.send(processingPath, { autoCenter: "true" }, 422);
  assert.deepEqual(await admin.send(processingPath, { outpaint: false }), { processing: { outpaint: false, autoCenter: false } });
  assert.deepEqual(await admin.send(processingPath, { autoCenter: true }), { processing: { outpaint: false, autoCenter: true } });
  assert.deepEqual(await admin.send(processingPath, { outpaint: true }), { processing: { outpaint: true, autoCenter: true } });
  await admin.send(processingPath, { outpaint: false });
  const intakePath = "/admin/api/card-intake";
  const pauseKey = randomUUID();
  const pauseSettingsVersion = (await admin.send("/admin/api/state")).version;
  await a.send(intakePath, { paused: true }, 401);
  assert.deepEqual(await admin.send(intakePath, { paused: true }, 200, pauseKey), { paused: true, enabled: false });
  const pausedState = await a.send("/local/card-generation");
  assert.equal(pausedState.paused, true);
  assert.equal(pausedState.current?.id, participantJob.id);
  assert.equal((await a.state()).config.cardIntakePaused, true);
  assert.equal((await a.send("/local/card-generation", photoRequest, 409)).code, "CARD_INTAKE_PAUSED");
  const card = { kind: "cards", text: "Тестовая открытка", media: "data:image/jpeg;base64," + jpg.toString("base64") };
  assert.equal((await a.send("/local/entry", card, 409)).code, "CARD_INTAKE_PAUSED");
  const { config: savedConfig, version: duringPauseVersion } = await admin.send("/admin/api/state");
  assert.equal(duringPauseVersion, pauseSettingsVersion);
  delete savedConfig.cardIntakePaused;
  delete savedConfig.cardProcessing;
  await admin.send("/admin/api/settings", { config: savedConfig, version: pauseSettingsVersion });
  assert.equal((await a.state()).config.cardIntakePaused, true);
  assert.deepEqual((await admin.send("/admin/api/card-generation")).processing, { outpaint: false, autoCenter: true });
  const adminJob = await admin.send("/local/card-generation", { ...photoRequest, requestId: randomUUID() }, 202);
  assert.equal(adminJob.adminTest, true);
  assert.deepEqual(adminJob.layout, { bg: 1, tx: 2, outpaint: false, autoCenter: true });
  await Promise.all([admin.send(processingPath, { outpaint: true }), originalAdmin.send(processingPath, { autoCenter: false })]);
  assert.deepEqual((await admin.send("/admin/api/card-generation")).processing, { outpaint: true, autoCenter: false });
  assert.deepEqual((await admin.send("/local/card-generation?job=" + adminJob.id)).layout, adminJob.layout);
  const resetPath = "/admin/api/user-reset-card-limit";
  const resetCards = { email: "first@mts.ru", confirmed: true };
  await a.send(resetPath, resetCards, 401);
  await admin.send(resetPath, resetCards, 409);
  const renderedSettings = new Map();
  assert.equal(await processCardGenerations({ store, concurrency: 2, render: async (_, { jobId, allowOutpaint }) => {
    renderedSettings.set(jobId, allowOutpaint);
    return edited;
  } }), 2);
  assert.equal(renderedSettings.get(participantJob.id), true);
  assert.equal(renderedSettings.get(adminJob.id), false);
  assert.equal((await a.send("/local/card-generation")).remaining, 4);
  const resetKey = randomUUID();
  await admin.send(resetPath, resetCards, 200, resetKey);
  await admin.send(resetPath, resetCards, 200, resetKey);
  const resetState = await a.send("/local/card-generation");
  assert.equal(resetState.remaining, 5);
  assert.equal(resetState.current?.id, participantJob.id);
  const restored = await a.send("/local/entry", {
    kind: "cards", text: "Открытка до сброса", generationJob: participantJob.id,
    media: "data:image/jpeg;base64," + jpg.toString("base64"),
  });
  assert.equal((await a.send("/local/card-generation")).remaining, 5);
  assert.ok((await a.state()).mine.some(item => item.kind === "cards" && item.id === restored.id));
  assert.equal((await admin.send("/admin/api/card-generation")).spent, 1);
  assert.equal((await pool.query("SELECT 1 FROM events WHERE author=$1 AND name='cardLimitReset'", [cardAuthor])).rowCount, 1);
  const hidePath = "/local/card-hide", hiddenCard = { id: restored.id, hidden: true };
  await other.send(hidePath, hiddenCard, 404);
  const hideKey = randomUUID();
  await a.send(hidePath, hiddenCard, 200, hideKey);
  assert.equal((await a.send("/local/card-generation?job=" + participantJob.id)).cardHidden, true);
  await a.send(hidePath, { ...hiddenCard, hidden: false });
  await a.send(hidePath, hiddenCard, 200, hideKey);
  assert.equal((await a.state()).mine.find(item => item.id === restored.id).hidden, false);
  assert.equal((await a.send("/local/card-generation?job=" + participantJob.id)).cardHidden, undefined);
  await a.send(hidePath, { ...hiddenCard, hidden: false }, 409, hideKey);
  assert.deepEqual(await admin.send(intakePath, { paused: false }), { paused: false, enabled: true });
  await admin.send(intakePath, { paused: true }, 200, pauseKey);
  assert.equal((await a.state()).config.cardIntakePaused, false);
  assert.equal((await a.send("/local/card-generation")).enabled, true);
  await a.send("/local/entry", card, 409);
  const resumedJob = await a.send("/local/card-generation", originalRequest, 202);
  assert.equal(await processCardGenerations({ store, concurrency: 1, render: async () => onWhite }), 1);
  await a.send("/local/entry", { ...card, generationJob: resumedJob.id });
  const cardSettingsAfterResume = await admin.send("/admin/api/state");
  await admin.send("/admin/api/settings", { config: initialCardSettings.config, version: cardSettingsAfterResume.version });
  await a.send("/admin/api/users", undefined, 401);
  await a.send("/admin/api/user-role", { email: "first@mts.ru", action: "grant" }, 401);
  assert.deepEqual(await admin.send("/admin/api/users"), { total: 3, page: 1, pages: 1, users: [
    { email: "first@mts.ru", name: "Тест Автор", company: "МТС", city: "Санкт-Петербург", migrated: false, admin: false, canRevokeAdmin: false },
    { email: legacy.email, name: "Мария Орлова", company: "МТС", city: "Санкт-Петербург", migrated: true, admin: true, canRevokeAdmin: false },
    { email: "second@mts.ru", name: "Тест Автор", company: "МТС", city: "Москва", migrated: false, admin: true, canRevokeAdmin: false },
  ] });
  assert.equal((await admin.send("/admin/api/users?q=LEGACY%40MTS.RU")).users[0]?.email, legacy.email);
  assert.equal((await admin.send("/admin/api/users?q=%25")).total, 0);
  const findUsers = async (q) => (await admin.send("/admin/api/users?" + new URLSearchParams({ q }))).users.map(({ email }) => email);
  assert.deepEqual(await findUsers("МТС Москва администратор"), ["second@mts.ru"]);
  assert.deepEqual(await findUsers("ОРЛОВА петербург"), [legacy.email]);
  assert.deepEqual(await findUsers("мария"), [legacy.email]);
  assert.deepEqual(await findUsers("участник @mts.ru"), ["first@mts.ru"]);
  assert.equal((await findUsers("mts.ru")).length, 3);
  await a.send("/admin/api/mail", undefined, 401);
  await a.send("/admin/api/mail-addresses", undefined, 401);
  await a.send("/admin/api/mail-address?email=first%40mts.ru", undefined, 401);
  const signedDelivery = (status, at = Date.now()) => {
    const body = { auth: mailWebhookKey, events_by_user: [{ events: [{ event_name: "transactional_email_status", event_data: {
      job_id: "provider-" + firstMail, status, event_time: new Date(at).toISOString().slice(0, 19).replace("T", " "),
      delivery_info: { destination_response: "250 2.0.0 accepted", delivery_status: "ok_delivered" },
    } }] }] };
    body.auth = createHash("md5").update(JSON.stringify(body)).digest("hex");
    return body;
  };
  await guest.send("/callbacks/unisender", { ...signedDelivery("delivered"), auth: "0".repeat(32) }, 403);
  const delivered = signedDelivery("delivered");
  await guest.send("/callbacks/unisender", delivered);
  await guest.send("/callbacks/unisender", delivered);
  await guest.send("/callbacks/unisender", signedDelivery("sent"));
  const mail = (await admin.send("/admin/api/mail?id=" + firstMail)).jobs[0];
  assert.equal(mail.provider_job_id, "provider-" + firstMail);
  assert.equal(mail.provider_status, "delivered");
  assert.equal(mail.recipient_smtp_code, 250);
  assert.ok(mail.request_id);
  assert.doesNotMatch(JSON.stringify(mail), /@mts|payload|token/);
  assert.equal((await a.send("/local/mail-status", { job: firstMail })).status, "delivered");

  const completeAddresses = await admin.send("/admin/api/mail-addresses?sort=email");
  assert.deepEqual(completeAddresses.addresses.map(({ email, status }) => [email, status]), [
    ["first@mts.ru", "delivered"], [legacy.email, "no_history"], ["second@mts.ru", "accepted"],
  ]);
  assert.equal((await admin.send("/admin/api/mail-addresses?status=success")).total, 1);
  const firstHistory = await admin.send("/admin/api/mail-address?email=FIRST%40MTS.RU");
  assert.equal(firstHistory.total, 1, "idempotent registration leaves one request");
  assert.equal(firstHistory.registered, true);
  const firstRequest = firstHistory.requests[0];
  assert.equal(firstRequest.job.id, firstMail);
  assert.equal(firstRequest.job.provider_job_id, "provider-" + firstMail);
  assert.deepEqual(firstRequest.timeline.filter(step => step.source === "provider").map(step => step.status).sort(),
    ["delivered", "sent"]);
  assert.doesNotMatch(JSON.stringify(firstHistory), /payload|code_hash|visitor|#token|password/);

  await guest.send("/local/account-register", { email: "refused@fixture.invalid" }, 403);
  const refusedAddress = await admin.send("/admin/api/mail-addresses?status=problem&q=refused");
  assert.deepEqual(refusedAddress.addresses, [{ email: "refused@fixture.invalid", status: "rejected", category: "problem" }]);
  const refusedRequest = (await admin.send("/admin/api/mail-address?email=refused%40fixture.invalid")).requests[0];
  assert.equal(refusedRequest.job, null);
  assert.equal(refusedRequest.reason, "AUTH_ADDRESS_NOT_ALLOWED");
  assert.equal(refusedRequest.http_status, 403);

  // Queue cleanup must leave the audit trail and allow a later provider receipt.
  await pool.query("DELETE FROM mail_jobs WHERE id=$1", [firstMail]);
  await guest.send("/callbacks/unisender", signedDelivery("hard_bounced", Date.now() + 2000));
  const archived = (await admin.send("/admin/api/mail-address?email=first%40mts.ru")).requests[0];
  assert.equal(archived.status, "hard_bounced");
  assert.equal(archived.job.id, firstMail);
  assert.deepEqual(archived.timeline.filter(step => step.source === "provider").map(step => step.status).sort(),
    ["delivered", "hard_bounced", "sent"]);

  const initialSettings = await admin.send("/admin/api/state");
  const voting = { ...initialSettings.config, start: day(-6), date: day(1), time: "08:00", preview: false };
  await admin.send("/admin/api/settings", { config: voting, version: initialSettings.version });
  await guest.send("/local/map-vote", { city: 0, fx: 1 }, 401);
  const savedVote = await a.send("/local/map-vote", { city: 0, fx: 1 });
  assert.deepEqual(savedVote, { vote: { city: 0, region: 7, fx: 1 } });
  assert.deepEqual(await a.send("/local/map-vote", { city: 1, fx: 2 }), savedVote);
  assert.deepEqual((await a.state()).mapVote, savedVote.vote);
  assert.equal((await other.state()).mapVote, null);
  const { totals } = await other.send("/local/map-results");
  assert.deepEqual(totals.sort((left, right) => left.region - right.region), [
    { region: 1, fx: 5, count: 1 }, { region: 7, fx: 1, count: 1 },
  ]);
  const stats = await admin.send("/admin/api/statistics");
  assert.equal(stats.metrics.registered, 3);
  assert.deepEqual(stats.companies, [{ company: "ПАО «МТС»", count: 3 }]);
  await a.send("/admin/api/statistics", undefined, 401);
  assert.equal(stats.metrics.logins, 1);
  assert.ok(stats.events.some((event) => event.name === "map" && event.n === 1));
  await a.send("/admin/api/daily-report?date=" + day(0), undefined, 401);
  const todayReport = await admin.send("/admin/api/daily-report?date=" + day(0));
  const firstActivity = todayReport.users.find((item) => item.email === "first@mts.ru");
  assert.equal(firstActivity.registered, true);
  assert.equal(firstActivity.counts.map, 1);
  assert.equal(todayReport.registered, 2);
  assert.equal(todayReport.unknownRegistrations, 1);
  assert.equal(todayReport.totals.login, 1);
  assert.equal(todayReport.totals.map, 1);
  const yesterdayReport = await admin.send("/admin/api/daily-report?date=" + day(-1));
  assert.equal(yesterdayReport.users.some((item) => item.email === "first@mts.ru"), false);
  assert.equal(yesterdayReport.registered, 0);
  assert.equal(yesterdayReport.totals.map, 1);
  await admin.send("/admin/api/settings", { config: { ...voting, start: day(-8), date: day(-1) }, version: initialSettings.version + 1 });
  await other.send("/local/map-vote", { city: 0, fx: 2 }, 409);
  await testPostLiveCardGeneration({ admin, participant: a, guest, store, photoRequest, edited });
  await admin.send("/admin/api/settings", { config: initialSettings.config, version: initialSettings.version + 2 });
  await a.send("/local/telemetry", { operation: "card_generate", result: "failed", id: randomUUID(), durationMs: 120 });
  await a.send("/local/telemetry", { operation: "arbitrary", result: "failed", id: randomUUID(), durationMs: 120 }, 422);
  const grantFirst = { email: "first@mts.ru", action: "grant" };
  const grantKey = randomUUID();
  await originalAdmin.send("/admin/api/user-role", grantFirst, 200, grantKey);
  await originalAdmin.send("/admin/api/user-role", grantFirst, 200, grantKey);
  await admin.send("/admin/api/user-role", grantFirst, 409);
  await admin.send("/admin/api/user-role", { ...grantFirst, action: "revoke" }, 403);
  await a.send("/admin/api/user-role", { email: legacy.email, action: "revoke" }, 403);
  assert.equal((await a.state()).member.admin, true);
  assert.equal((await originalAdmin.send("/admin/api/users?q=first")).users[0].canRevokeAdmin, true);
  await a.send("/local/account-code", { email: "first@mts.ru" }, 410);
  assert.equal((await a.state()).member.city, 1);
  assert.equal((await other.state()).member.cityName, "Москва");
  const cityKey = randomUUID();
  await a.send("/local/profile-city", { city: 0 }, 200, cityKey);
  await a.send("/local/profile-city", { city: 1 }, 409, cityKey);
  assert.equal((await a.state()).member.city, 0);
  assert.equal((await pool.query("SELECT 1 FROM mail_jobs WHERE payload IS NOT NULL")).rowCount, 0);

  const oldBrowser = client(port, { radioMember: legacySession });
  const recoveryBrowser = client(port), newBrowser = client(port);
  assert.equal((await oldBrowser.state()).member.first, legacy.first);
  await recoveryBrowser.state();
  await recoveryBrowser.send("/local/account-login", { email: legacy.email, password: "012345" }, 401);
  const recovery = await recoveryBrowser.send("/local/account-recover", { email: legacy.email }, 202);
  assert.deepEqual(await recoveryBrowser.send("/local/account-recover", { email: "nobody@mts.ru" }, 202), recovery);
  await until(() => messages.get(legacy.email)?.template === "recovery", "mock recovery mail");
  const { token, quickToken } = messages.get(legacy.email);
  const recoveryLetter = participantMail(messages.get(legacy.email), origin);
  assert.match(recoveryLetter.text, /Войти без\s+пароля/);
  assert.match(recoveryLetter.html, /Сменить пароль/);
  assert.doesNotMatch(recoveryLetter.text, /одноразовый код|код для\s+входа/i);
  assert.notEqual(token, quickToken);
  assert.equal((await a.send("/local/account-link", { token: quickToken })).switchAccount, true);
  await a.send("/local/account-quick", { token: quickToken }, 409);
  await newBrowser.send("/local/account-quick", { token: quickToken });
  assert.equal((await newBrowser.state()).member.email, legacy.email);
  assert.equal((await oldBrowser.state()).member.email, legacy.email);
  await newBrowser.send("/local/account-quick", { token: quickToken }, 400);
  await recoveryBrowser.send("/local/account-reset", { token, password: "012345" });
  await originalAdmin.send("/admin/api/state", undefined, 401);
  assert.equal((await oldBrowser.state()).member, null);
  assert.equal((await newBrowser.state()).member, null);
  assert.equal((await recoveryBrowser.state()).member, null);
  await until(() => messages.get(legacy.email)?.template === "changed", "mock password notice");
  const notice = participantMail(messages.get(legacy.email), origin);
  assert.doesNotMatch(notice.text, /#token=/);
  await oldBrowser.send("/local/account-login", { email: legacy.email, password: "012345" });
  await newBrowser.send("/local/account-login", { email: legacy.email, password: "012345" });
  await newBrowser.send("/local/account-change", { currentPassword: "012345", password: "101234" });
  assert.equal((await oldBrowser.state()).member, null);
  assert.equal((await newBrowser.state()).member.email, legacy.email);
  await oldBrowser.send("/local/account-login", { email: legacy.email, password: "012345" }, 401);
  await oldBrowser.send("/local/account-login", { email: legacy.email, password: "101234" });
  assert.equal((await oldBrowser.state()).member.city, legacy.city);
  const rejected = client(port);
  await rejected.state();
  const rejectedJob = await rejected.send("/local/account-register", {
    email: "smtp-rejected@mts.ru", first: "Тест", last: "Отказ", company: "МТС", city: 0, consent: true,
  }, 202);
  await until(async () => (await rejected.send("/local/mail-status", { job: rejectedJob.job })).status === "failed", "SMTP failure");
  assert.equal((await rejected.state()).member, null);
  const suppressed = client(port);
  await suppressed.state();
  const suppressedJob = await suppressed.send("/local/account-register", {
    email: "suppressed@mts.ru", first: "Тест", last: "Запрет", company: "МТС", city: 0, consent: true,
  }, 202);
  await until(async () => (await suppressed.send("/local/mail-status", { job: suppressedJob.job })).status === "address_rejected",
    "recipient suppression");
  const failure = (await admin.send("/admin/api/mail?id=" + suppressedJob.job)).jobs[0];
  assert.equal(failure.provider_reason, "permanent_unavailable");
  assert.equal(failure.provider_code, 204);
  assert.equal(failure.attempts, 1);
  const deliveryAges = [];
  const gateway = await startGateway({ ...deps, origin, accounts: true, initialAdmins, metrics: {
    ...deps.metrics,
    observe(name, value) {
      if (name === "delivery_seconds") deliveryAges.push(value);
      deps.metrics.observe(name, value);
    },
  } });
  const wsPort = await listen(gateway.server);
  cleanups.push(() => gateway.close());
  // Suppress Pub/Sub to prove that delivery survives the loss of a Redis wakeup.
  const relay = await startRelay({ ...deps, redis: { status: "offline" } });
  cleanups.push(() => relay.close());
  await relay.tick();
  const initial = (await a.state()).stream;
  await assert.rejects(subscribe(wsPort, a, initial, "local", "https://unrelated.invalid"), /403/);
  await assert.rejects(subscribe(wsPort, other, initial), /403/);
  const first = await subscribe(wsPort, a, initial);
  const spectator = await subscribe(wsPort, guest, (await guest.state()).stream);
  const second = await subscribe(wsPort, other, (await other.state()).stream);
  const studio = await subscribe(wsPort, admin, (await admin.send("/admin/api/state")).stream, "admin");
  const firstAdminStream = (await a.send("/admin/api/state")).stream;
  const firstAdminSocket = await subscribe(wsPort, a, firstAdminStream, "admin");
  const replayStream = { ...(await guest.state()).stream, cursor: spectator.messages.at(-1).cursor };
  const sampleCount = deliveryAges.length;
  await pool.query("INSERT INTO event_outbox(audience,payload,created) VALUES('public',$1,$2)",
    [{ type: "latency-fixture" }, Date.now() - 65000]);
  await relay.tick();
  await until(() => spectator.events().some(e => e.type === "latency-fixture"), "late live event");
  assert.equal(deliveryAges.length, sampleCount + 1);
  assert.ok(deliveryAges.at(-1) >= 65);
  const replay = await subscribe(wsPort, guest, replayStream);
  assert.ok(replay.events().some(e => e.type === "latency-fixture"));
  assert.equal(deliveryAges.length, sampleCount + 1, "replayed history must not affect live delivery latency");
  const replayClosed = once(replay.socket, "close");
  replay.socket.close();
  await replayClosed;
  const chat = { kind: "chat", text: "Сообщение для проверки" };
  const id = randomUUID();
  let chatVersion = (await admin.send("/admin/api/state")).version;
  const setChatMode = async mode => {
    const saved = await admin.send("/admin/api/chat-mode", { version: chatVersion, mode });
    chatVersion = saved.version;
  };
  await guest.send("/admin/api/chat-mode", { version: chatVersion, mode: "paused" }, 401);
  await admin.send("/admin/api/chat-mode", { version: chatVersion, mode: 10 }, 422);
  await setChatMode(30);
  await admin.send("/admin/api/chat-mode", { version: chatVersion - 1, mode: 0 }, 409);
  const post = () => a.send("/local/entry", chat, 200, id);
  const results = await Promise.all([post(), post()]);
  assert.equal(results[0].id, results[1].id);
  assert.ok(Number.isSafeInteger(results[0].id) && results[0].id > 0);
  await a.send("/local/entry", { ...chat, text: "Другой текст" }, 409, id);
  const slow = await a.send("/local/entry", chat, 429);
  assert.equal(slow.code, "CHAT_SLOW");
  assert.ok(slow.retryAfterSeconds > 0 && slow.retryAfterSeconds <= 30);
  await until(() => studio.events().some(e => e.type === "update"), "editor notification");
  assert.equal((await pool.query("SELECT 1 FROM entries WHERE kind='chat'")).rowCount, 1);
  await until(() => second.events().some(e => e.type === "chat"), "chat delivery without redis");
  assert.equal((await other.state()).chat[0].id, results[0].id);
  assert.equal(second.events().find(e => e.type === "chat").mine, false);
  assert.equal(first.events().find(e => e.type === "chat").mine, true);
  assert.equal(spectator.events().some(e => e.type === "chat"), false);
  assert.doesNotMatch(JSON.stringify(second.messages), /@mts|_author|_reader|Автор/);
  await setChatMode("paused");
  await until(() => second.events().some(e => e.type === "chatMode" && e.mode === "paused"), "live pause");
  assert.equal((await other.send("/local/entry", chat, 409)).code, "CHAT_PAUSED");
  assert.equal((await post()).id, results[0].id);
  assert.equal((await other.state()).chat.length, 1);
  const cursor = second.messages.at(-1).cursor;
  second.socket.close();
  await once(second.socket, "close");
  await admin.send("/admin/api/message", { name: "Студия", text: "Пропущенное" });
  await relay.tick();
  // A reconnect may land on a different worker with no in-memory state.
  const standby = await startGateway({ ...deps, origin, accounts: true, initialAdmins });
  const alternatePort = await listen(standby.server);
  cleanups.push(() => standby.close());
  const next = await subscribe(alternatePort, other, { ...(await other.state()).stream, cursor });
  assert.deepEqual(next.events().filter(e => e.type === "chat").map(e => e.text), ["Пропущенное"]);
  assert.equal(next.events().find(e => e.type === "chat").name, "Модератор");
  await setChatMode(30);
  const simultaneous = await Promise.all(["Первая вкладка", "Вторая вкладка"].map(text =>
    other.send("/local/entry", { ...chat, text }, [200, 429])));
  assert.equal(simultaneous.filter(item => item.code === "CHAT_SLOW").length, 1);
  assert.equal(simultaneous.filter(item => item.id).length, 1);
  await setChatMode(0);
  await admin.send("/admin/api/edit", { id: results[0].id, action: "status", status: "rejected", rev: 0 });
  await until(() => next.events().some(e => e.type === "hideChat" && e.id === results[0].id), "chat deletion");
  assert.ok(!(await a.state()).chat.some(item => item.id === results[0].id));
  await admin.send("/admin/api/edit", { id: results[0].id, action: "block", blocked: true, rev: 1 });
  await until(() => first.events().some(e => e.type === "chatBlocked" && e.blocked), "chat block");
  await a.send("/local/entry", chat, 403);
  const invalid = await subscribe(wsPort, other, { ...(await other.state()).stream, cursor: 999999 });
  assert.equal(invalid.messages[0].type, "reset");
  const answer = { kind: "answers", text: "Тест", round: 8 };
  const beforeAnswer = await a.state();
  const accepted = await a.send("/local/entry", answer);
  await a.send("/local/entry", answer, 422);
  await until(() => first.events().some(e => e.type === "mine"), "personal event");
  assert.equal(next.events().some(e => e.type === "mine"), false);
  const own = first.events().find(e => e.answer?.id === accepted.id);
  assert.ok(own);
  assert.equal(updateSnapshot(beforeAnswer, [own, own]), false);
  assert.deepEqual(beforeAnswer.mine.filter(item => item.id === accepted.id),
    (await a.state()).mine.filter(item => item.id === accepted.id));
  assert.doesNotMatch(JSON.stringify(own), /@mts|_author|email|first|last/);
  const story = await a.send("/local/entry", { kind: "stories", category: topics[0],
    text: "Команда помогла завершить большой проект в срок." });
  await admin.send("/admin/api/edit", { id: story.id, action: "status", status: "approved", rev: 0 });
  assert.equal((await a.state()).mine.find(row => row.id === story.id).consent, false);
  await admin.send("/admin/api/edit", { id: story.id, action: "selected", rev: 1 }, 422);
  await other.send("/local/story-like", { story: story.id, liked: true });
  await until(() => next.events().some(e => e.type === "likes"), "story rating");
  assert.equal(next.events().find(e => e.type === "likes").liked, true);
  assert.equal(first.events().find(e => e.type === "likes").liked, undefined);
  assert.equal((await other.state()).stories[0][2], 1);
  assert.equal((await a.state()).stories[0][5], false);
  await until(() => spectator.events().some(e => e.type === "story"), "public story");
  assert.equal(spectator.events().find(e => e.type === "story").byline, (await guest.state()).stories[0][0]);
  const before = await other.state();
  updateSnapshot(before, [{ type: "hideStory", id: story.id }]);
  assert.equal(before.stories.length, 0);
  updateSnapshot(before, [spectator.events().find(e => e.type === "story")]);
  assert.equal(before.stories[0][5], true);
  const pdfKey = randomUUID();
  const termsBrowser = client(port);
  await termsBrowser.state();
  const termsEmail = "terms-fixture@mts.ru";
  await termsBrowser.send("/local/account-register", { email: termsEmail, first: "Тест",
    last: "Условия", company: "МТС", city: 0, consent: true }, 202);
  await until(() => messages.has(termsEmail), "initial terms");
  await admin.send("/admin/api/documents/rules", pdf, 200, pdfKey);
  await admin.send("/admin/api/documents/rules", pdf, 200, pdfKey);
  assert.equal((await pool.query("SELECT 1 FROM log WHERE action='document-rules'")).rowCount, 1);
  await until(() => spectator.events().some(e => e.type === "documents" && e.documents.includes("rules")), "PDF");
  assert.deepEqual(await guest.send("/documents/rules.pdf"), pdf);
  const termsToken = messages.get(termsEmail).token;
  const terms = await termsBrowser.send("/local/account-link", { token: termsToken });
  assert.equal(terms.consentChanged, true);
  const stale = await termsBrowser.send("/local/account-complete", { token: termsToken, password: "012345" }, 409);
  assert.equal(stale.code, "AUTH_CONSENT_CHANGED");
  await termsBrowser.send("/local/account-complete", {
    token: termsToken, password: "012345", consent: true, consentVersion: terms.consentVersion,
  });
  await a.send("/admin/api/user-role", { email: termsEmail, action: "grant" });
  assert.equal((await termsBrowser.state()).member.admin, true);
  const termsAdminStream = (await termsBrowser.send("/admin/api/state")).stream;
  const termsAdminSocket = await subscribe(wsPort, termsBrowser, termsAdminStream, "admin");
  await admin.send("/admin/api/user-role", { email: termsEmail, action: "revoke" }, 403);
  await a.send("/admin/api/user-role", { email: termsEmail, action: "revoke" });
  await until(() => termsAdminSocket.messages.some(m => m.type === "reset"), "delegated administrator revoked");
  assert.deepEqual(await termsBrowser.send("/admin/api/session"), { login: null });
  assert.equal((await termsBrowser.state()).member.admin, false);
  await oldBrowser.send("/admin/api/user-role", { ...grantFirst, action: "revoke" });
  await until(() => firstAdminSocket.messages.some(m => m.type === "reset"), "administrator websocket revoked");
  await assert.rejects(subscribe(wsPort, a, firstAdminStream, "admin"), /403/);
  await a.send("/admin/api/state", undefined, 401);
  assert.equal((await a.state()).member.admin, false);
  const changed = await admin.send("/admin/api/rows?ids=" + story.id);
  assert.equal(changed.rows[0].rev, 1);
  assert.equal(changed.rows[0].storyRank, 1);
  assert.equal(changed.rows[0].likes, 1);
  await pool.query("INSERT INTO entries(kind,author,status,data) SELECT 'cards','fixture','pending','{}' FROM generate_series(1,250)");
  const newer = await pool.query("INSERT INTO entries(kind,author,status,data) SELECT kind,author,status,data FROM entries WHERE id=$1 RETURNING id", [story.id]);
  await pool.query("INSERT INTO story_likes(story,author) VALUES($1,'another')", [newer.rows[0].id]);
  const page = await admin.send("/admin/api/state");
  assert.equal(page.rows.length, 250);
  assert.equal(page.rows[0].storyRank, 1);
  const tail = await admin.send("/admin/api/state?before=" + page.next);
  assert.equal(tail.rows.find(r => r.id === story.id).storyRank, 2);
  const reordered = rankStories([...page.rows, ...tail.rows].map(row => row.id === story.id ? { ...row, likes: 2 } : row));
  assert.equal(reordered.find(row => row.id === story.id).storyRank, 1);
  assert.equal(reordered[0].storyRank, 2);
  assert.ok(tail.rows.every(row => row.id < page.next) && tail.rows.some(row => row.id === 1));
  await a.send("/local/account-logout", {});
  await until(() => first.messages.some(m => m.type === "reset"), "session revoked");
  await assert.rejects(subscribe(wsPort, a, initial), /403/);
  await deps.rate("test", 1, 20000);
  await assert.rejects(deps.rate("test", 1, 20000), error =>
    error.http === 429 && error.retryAfter > 0 && error.retryAfter <= 20 &&
    error.retryAfter === Math.ceil(error.retryAfterMs / 1000));
  assert.equal(await redis.ping(), "PONG");
  const health = diagnostics(deps, "api");
  const base = "http://127.0.0.1:" + await listen(health);
  cleanups.push(() => health.close());
  assert.equal((await fetch(base + "/health/ready")).status, 200);
  const output = await (await fetch(base + "/metrics")).text();
  assert.match(output, /mts_write_seconds_count/);
  for (const [name, count] of Object.entries({ chat_accepted: 2, chat_replay: 2, chat_slow: 2, chat_paused: 1 })) {
    const line = output.split("\n").find(row => row.startsWith("mts_" + name + "_total{"));
    assert.equal(Number(line?.split(" ").at(-1)), count, name);
  }
  const operationTotal = (name, stage, result) => output.split("\n").find((line) => line.startsWith("mts_operation_total{") &&
    line.includes(`operation="${name}"`) && line.includes(`stage="${stage}"`) && line.includes(`result="${result}"`));
  assert.match(operationTotal("card_generate", "browser", "failed") ?? "", / 1$/);
  assert.match(operationTotal("mail_register", "delivery", "delivered") ?? "", / 1$/);
  assert.doesNotMatch(output, /operation="arbitrary"/);
  assert.doesNotMatch(output, /@mts|radioMember|radioVisitor/);

  assert.equal(page.registrationInvites, true);
  const invitePath = "/admin/api/account-invite";
  const invitedEmail = "invited@mts.ru";
  const inviteBody = { email: invitedEmail };
  const registrations = "/admin/api/registration-requests";
  const inviteSearch = registrations + "?q=" + encodeURIComponent(invitedEmail);
  const inviteDetails = "/admin/api/registration-history?email=" + encodeURIComponent(invitedEmail);
  const inviteKey = randomUUID();
  await guest.send(invitePath, inviteBody, 401);
  await guest.send(registrations, undefined, 401);
  await guest.send(inviteDetails, undefined, 401);
  await admin.send(invitePath, { email: "outside@fixture.invalid" }, 403);
  await admin.send(invitePath, { email: "first@mts.ru" }, 409);
  const invitation = await admin.send(invitePath, inviteBody, 202, inviteKey);
  assert.equal(invitation.status, "queued");
  assert.deepEqual(await admin.send(invitePath, inviteBody, 202, inviteKey), invitation);
  await until(() => messages.has(invitedEmail), "registration invitation mail");
  await until(async () => (await admin.send(inviteSearch)).addresses[0]?.status === "accepted", "provider acceptance");
  assert.equal((await admin.send(inviteSearch + "&status=pending")).total, 0);
  const providerId = "provider-" + invitation.job;
  const at = new Date(Date.now() + 2000).toISOString().slice(0, 19).replace("T", " ");
  const report = parseDeliveryReport([
    "event_time,job_id,from_email,status,delivery_status,destination_response",
    [at, providerId, "radio@radiomts.ru", "sent", "ok_sent", ""].join(","),
    [at, providerId, "radio@radiomts.ru", "delivered", "ok_delivered", "250 2.0.0 accepted"].join(","),
  ].join("\n"), "radio@radiomts.ru");
  await store.transaction(false, db => applyMailDelivery(db, report.data));
  await store.transaction(false, db => applyMailDelivery(db, report.data));
  assert.equal((await admin.send(inviteSearch + "&status=pending")).addresses[0].status, "awaiting_confirmation");
  const track = await admin.send(inviteDetails);
  assert.ok(track.activeExpires > Date.now());
  assert.deepEqual(track.requests[0].timeline.map(event => event.status).sort(), ["delivered", "prepared", "sent", "sent"]);
  assert.doesNotMatch(JSON.stringify(track), /payload|code_hash|#token|password/);
  const invitedMessage = messages.get(invitedEmail);
  assert.equal(invitedMessage.invitation, true);
  const invitedLetter = participantMail(invitedMessage, origin);
  assert.match(invitedLetter.html, /Подтвердить почту/);
  assert.match(invitedLetter.html, /скопируй ссылку/);
  assert.match(invitedLetter.text, /заполни анкету/);

  const invited = client(port);
  await invited.state();
  const inviteToken = invitedMessage.token;
  const linkData = await invited.send("/local/account-link", { token: inviteToken });
  assert.equal(linkData.purpose, "register");
  assert.equal(linkData.invitationEmail, invitedEmail);
  assert.equal(linkData.consentChanged, false);
  assert.equal((await invited.state()).member, null);
  assert.deepEqual(await invited.send("/local/account-resend", inviteBody, 202),
    { status: "accepted", retryAfterSeconds: 60 });
  assert.equal((await admin.send(inviteSearch)).addresses[0].status, "awaiting_confirmation");
  assert.equal((await invited.send("/local/account-link", { token: inviteToken })).invitationEmail, invitedEmail);
  await invited.send("/local/account-complete", { token: inviteToken, password: "012345" }, 422);
  const form = {
    token: inviteToken, email: "other-address@mts.ru", first: "Тест", last: "Приглашение",
    company: "МТС", city: 0, password: "012345", consent: true, consentVersion: linkData.consentVersion,
  };
  const staleInviteConsent = await invited.send("/local/account-complete", { ...form, consentVersion: "stale" }, 409);
  assert.equal(staleInviteConsent.code, "AUTH_CONSENT_CHANGED");
  assert.equal((await pool.query("SELECT 1 FROM participant_accounts WHERE email=$1", [invitedEmail])).rowCount, 0);
  const account = (await invited.send("/local/account-complete", form)).member;
  assert.equal(account.email, invitedEmail);
  assert.equal(account.verified, true);
  assert.equal(account.admin, false);
  await invited.send(invitePath, { email: "other-address@mts.ru" }, 401);
  await invited.send("/local/account-link", { token: inviteToken }, 400);
  const inviteHistory = await admin.send("/admin/api/mail-address?email=" + encodeURIComponent(invitedEmail));
  const sentInvites = inviteHistory.requests.filter(({ operation }) => operation === "invite");
  assert.equal(sentInvites.length, 1);
  assert.equal(sentInvites[0].job.id, invitation.job);
  assert.equal(inviteHistory.registered, true);
  assert.equal((await admin.send(inviteSearch)).total, 0);
  assert.equal((await admin.send("/admin/api/users?q=" + encodeURIComponent(invitedEmail))).users[0].email, invitedEmail);
  assert.doesNotMatch(JSON.stringify(inviteHistory), /payload|code_hash|#token|password/);

  const ordinary = client(port);
  await ordinary.state();
  const ordinaryEmail = "pending-ordinary@mts.ru";
  await ordinary.send("/local/account-register", {
    email: ordinaryEmail, first: "Тест", last: "Регистрация", company: "МТС", city: 0, consent: true,
  }, 202);
  await until(() => messages.has(ordinaryEmail), "ordinary registration mail");
  const pendingInvite = await admin.send(invitePath, { email: ordinaryEmail }, 409);
  assert.equal(pendingInvite.code, "AUTH_REGISTRATION_PENDING");
  const ordinaryLink = await ordinary.send("/local/account-link", { token: messages.get(ordinaryEmail).token });
  assert.equal(ordinaryLink.purpose, "register");
  assert.equal(ordinaryLink.invitationEmail, undefined);
  await ordinary.send("/local/account-login", { email: "never-registered@mts.ru", password: "012345" }, 401);
  const problems = await admin.send(registrations + "?status=problem");
  assert.equal(problems.addresses.find(row => row.email === "never-registered@mts.ru").status, "login_failed");
  assert.equal(problems.addresses.find(row => row.email === "outside@fixture.invalid").status, "rejected");

  const firstTime = client(port);
  await firstTime.state();
  const firstTimeEmail = "register-after-recovery@mts.ru";
  for (const email of [firstTimeEmail, ...Array.from({ length: 4 }, (_, n) => `recovery-only-${n}@mts.ru`)]) {
    const reply = await firstTime.send("/local/account-recover", { email }, 202);
    assert.deepEqual(reply, { status: "accepted", retryAfterSeconds: 60 });
  }
  const recoveryLimit = await firstTime.send("/local/account-recover", { email: "recovery-over-limit@mts.ru" }, 429);
  assert.equal(recoveryLimit.code, "AUTH_MAIL_RATE_LIMITED");
  const firstTimeForm = { email: firstTimeEmail, first: "Тест", last: "Регистрация", company: "МТС", city: 0, consent: true };
  const firstTimeRequest = await firstTime.send("/local/account-register", firstTimeForm, 202);
  assert.equal(firstTimeRequest.status, "queued");
  assert.ok(firstTimeRequest.job);
  await until(() => messages.get(firstTimeEmail)?.template === "register", "registration after recovery limit");
  const registrationLimit = await firstTime.send("/local/account-register", firstTimeForm, 429);
  assert.equal(registrationLimit.code, "AUTH_MAIL_RATE_LIMITED");

  const limited = client(port);
  await limited.state();
  const registration = { email: "limited@mts.ru", first: "Тест", last: "Автор", company: "МТС", city: 0, consent: true };
  const waiting = await limited.send("/local/account-register", registration, 202);
  await until(async () => (await pool.query("SELECT reason FROM mail_jobs WHERE id=$1", [waiting.job])).rows[0].reason === "retry",
    "provider cooldown");
  assert.ok(await deps.pauseMail(50) > 1000);
  await assert.rejects(deps.rate("smtp", 100, 1000), { http: 429 });
  await deps.rate("independent", 1, 1000);
  const retrying = client(port);
  await retrying.state();
  const nextForm = { ...registration, email: "retry-after-full@mts.ru" };
  const oldLimit = process.env.MTS_MAIL_QUEUE_LIMIT;
  try {
    process.env.MTS_MAIL_QUEUE_LIMIT = "1";
    const full = await retrying.send("/local/account-register", nextForm, 503);
    assert.equal(full.code, "MAIL_QUEUE_FULL");
    assert.equal(full.retryAfterSeconds, 10);
  } finally {
    if (oldLimit == null) delete process.env.MTS_MAIL_QUEUE_LIMIT;
    else process.env.MTS_MAIL_QUEUE_LIMIT = oldLimit;
  }
  await until(() => messages.has(registration.email), "mail after cooldown");
  assert.equal(providerCalls, 2);
  // A rejected request must not have spent the one-minute address/device quota.
  await retrying.send("/local/account-register", nextForm, 202);
  await until(() => messages.has(nextForm.email), "registration after queue full");
  await deps.pauseMail(300000);
  const duringPause = await retrying.send("/local/account-register", { ...nextForm, email: "paused@mts.ru" }, 503);
  assert.equal(duringPause.code, "MAIL_PROVIDER_BUSY");
  assert.ok(duringPause.retryAfterSeconds > 290 && duringPause.retryAfterSeconds <= 300);
  assert.equal((await pool.query("SELECT 1 FROM participant_auth_actions WHERE email='paused@mts.ru'")).rowCount, 0);
  t.diagnostic("Проверены общая пауза отправки после 429, повтор и независимость других лимитов");
});
