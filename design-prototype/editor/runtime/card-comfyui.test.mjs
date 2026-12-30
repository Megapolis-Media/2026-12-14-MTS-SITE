import test from "node:test";
import assert from "node:assert/strict";
import sharp from "sharp";
import { createComfyProvider } from "./card-comfyui.mjs";
import { checkComfy } from "./check-comfyui.mjs";
import { cardFileLimit } from "./card-generation.mjs";
import { acknowledgePortraits, cardRoute, configuredCardRoutes, portraitReady } from "./card-providers.mjs";

const baseUrl = "https://portrait.example.invalid:8443";
const token = "test-worker";
const jobId = "00000000-0000-4000-8000-000000000001";
const path = baseUrl + "/v1/jobs/" + jobId;
const raw = { width: 48, height: 32, channels: 4 };
const pixels = Buffer.alloc(raw.width * raw.height * 4, 255);
const photo = await sharp(pixels, { raw }).removeAlpha().png().toBuffer();
const opaque = await sharp(pixels, { raw }).png().toBuffer();
pixels.fill(0, 0, pixels.length / 2);
const portrait = await sharp(pixels, { raw }).png().toBuffer();
const source = { photo, mask: null };
const job = (status, http = 200) => Response.json({ id: jobId, status }, { status: http });
const problem = (status, retry) => new Response(null, { status, headers: retry ? { "Retry-After": retry } : {} });
const png = (data = portrait, headers) => new Response(data, { headers: { "Content-Type": "image/png", ...headers } });
const error = (generationReason, charge = "none") => ({ generationReason, charge });
const uncertain = error("provider_unknown", "uncertain");

test("ComfyUI включается явно, неизвестный провайдер блокирует отправку без переключения", () => {
  const defaults = configuredCardRoutes({}, true);
  assert.deepEqual([...defaults.routes.keys()], ["ideogram"]);
  assert.equal(cardRoute(defaults, { cardProvider: "comfyui" }).enabled, false);
  assert.throws(() => configuredCardRoutes({ MTS_CARD_PROVIDER: "typo" }, true), /MTS_CARD_PROVIDER/);
  assert.throws(() => configuredCardRoutes({ MTS_CARD_PROVIDER: "comfyui" }, true), /MTS_PHOTO_ENABLED/);
  const env = { MTS_CARD_PROVIDER: "comfyui", MTS_PHOTO_ENABLED: "1", MTS_CARD_PROVIDERS: "ideogram,codex" };
  const routes = configuredCardRoutes(env, true);
  assert.deepEqual([...routes.routes.keys()], ["comfyui", "ideogram", "codex"]);
  const pilot = cardRoute(routes, {});
  assert.equal(pilot.mode, "postcard");
  assert.equal(pilot.adminEnabled, true);
  assert.equal(pilot.enabled, false);
  assert.equal(cardRoute(routes, { cardProvider: "codex" }).mode, "clothing");
  const live = { ...env, MTS_CARD_GENERATION_ENABLED: "1", MTS_CARD_GENERATION_LIMIT: "100" };
  assert.equal(cardRoute(configuredCardRoutes(live, true), {}).enabled, true);
  assert.equal(cardRoute(configuredCardRoutes(live, false), {}).enabled, false);
});

test("Недоступный сервис или устаревшие сведения о готовности останавливают приём", async () => {
  const db = { get: async () => ({ healthy: true, checked_at: 1000 }) };
  assert.equal(await portraitReady(db, 1001), true);
  assert.equal(await portraitReady(db, 46000), false);
  assert.equal(await portraitReady({ get: async () => null }, 1001), false);
  assert.equal(await portraitReady({ get: async () => ({ healthy: false, checked_at: 1000 }) }, 1001), false);
});

// No network or real polling delays. Record requests even if the client handles a transport failure.
function fixture(...responses) {
  const calls = [], waits = [], records = [], events = [];
  let time = 1700000000000;
  const provider = createComfyProvider({
    baseUrl, token, now: () => time,
    pause: async ms => { waits.push(ms); time += ms; },
    request: async (url, options) => {
      calls.push({ url, ...options });
      events.push(options.method);
      const response = responses.shift();
      if (response instanceof Error || !response) throw response ?? Error("unexpected request");
      return response;
    },
  });
  const render = (options = {}, input = source) => provider.render(input, {
    jobId, startedAt: time, record: async id => { events.push("record"); records.push(id); }, ...options,
  });
  return { ...provider, render, calls, records, waits, events, start: time, advance(ms) { time += ms; } };
}

test("ComfyUI переносит параметры открытки на сервер и сохраняет готовый JPEG без пересборки", async () => {
  const image = await sharp({ create: { width: 900, height: 1200, channels: 3, background: "#963" } }).jpeg().toBuffer();
  const layout = { mode: "postcard", bg: 2, tx: 1, outpaint: false, autoCenter: true };
  const f = fixture(job("done"), new Response(image, { headers: { "content-type": "image/jpeg" } }));
  const result = await f.render({ layout });
  assert.deepEqual(result, { composed: true, image });
  const { photo: sent, ...params } = Object.fromEntries(f.calls[0].body);
  assert.deepEqual(params, { mode: "postcard", template: "mts-2027-v1", bg: "2", tx: "1", outpaint: "0", autoCenter: "1" });
  assert.deepEqual(Buffer.from(await sent.arrayBuffer()), photo);
  assert.deepEqual(f.calls.map(c => c.method), ["PUT", "GET"]);
});

test("Открытка отклоняет старый PNG, неверные размеры, метаданные и лишние байты", async () => {
  const layout = { mode: "postcard", bg: 0, tx: 2, outpaint: true, autoCenter: false };
  const sourceCard = sharp({ create: { width: 900, height: 1200, channels: 3, background: "#c33" } });
  const jpeg = await sourceCard.clone().jpeg().toBuffer();
  const response = image => new Response(image, { headers: { "content-type": "image/jpeg" } });
  for (const invalid of [png(), response(photo), response(await sharp(photo).jpeg().toBuffer()),
    response(await sourceCard.clone().withMetadata().jpeg().toBuffer()),
    response(Buffer.concat([jpeg, jpeg])), response(jpeg.subarray(0, -3))]) {
    const f = fixture(job("done"), invalid);
    await assert.rejects(f.render({ layout }), { generationReason: "invalid_result" });
    assert.equal(f.calls.length, 2);
  }
  for (const fields of [{ bg: 3 }, { tx: -1 }, { autoCenter: 1 }, { mode: "unknown" }]) {
    const f = fixture();
    await assert.rejects(f.render({ layout: { ...layout, ...fields } }), { generationReason: "provider_rejected" });
    assert.equal(f.calls.length, 0);
  }
});

test("ComfyUI принимает только HTTPS origin и Bearer без пробелов", () => {
  for (const address of ["", "http://example.invalid", "https://user:password@example.invalid",
    baseUrl + "/jobs", baseUrl + "?token=bad", baseUrl + "#fragment"]) {
    assert.throws(() => createComfyProvider({ baseUrl: address, token }), /MTS_PHOTO_BASE_URL/);
  }
  for (const key of ["", "one two", "bad\r\nheader", null]) {
    assert.throws(() => createComfyProvider({ baseUrl, token: key }), /MTS_PHOTO_TOKEN/);
  }
});

test("ComfyUI проверяет готовность, а DELETE вызывается отдельно и допускает повтор", async () => {
  const f = fixture(Response.json({ ok: true }), Response.json({ ok: 1 }), problem(503),
    Response.json({ ok: true, extra: "x".repeat(8192) }), Error("offline"), problem(204), problem(410), problem(409));
  assert.equal(await f.health(), true);
  for (let i = 0; i < 4; i++) assert.equal(await f.health(), false);
  assert.equal((await f.acknowledge(jobId)).ok, true);
  assert.equal((await f.acknowledge(jobId)).ok, true);
  assert.equal((await f.acknowledge(jobId)).ok, false);
  assert.equal((await f.acknowledge("../health")).ok, false);
  assert.equal(f.calls.length, 8);
  for (const [index, call] of f.calls.entries()) {
    assert.equal(call.method, index < 5 ? "GET" : "DELETE");
    assert.equal(call.url, index < 5 ? baseUrl + "/v1/health/postcard" : path);
    assert.equal(call.headers.Authorization, "Bearer " + token);
    assert.equal(call.redirect, "error");
  }
});

test("Предварительная проверка проверяет готовность сборки открытки и не выводит секреты", async () => {
  const env = { MTS_PHOTO_BASE_URL: baseUrl, MTS_PHOTO_TOKEN: token };
  assert.equal((await checkComfy({}, assert.fail)).error, "missing_token");
  assert.equal((await checkComfy({ ...env, NODE_TLS_REJECT_UNAUTHORIZED: "0" }, assert.fail)).error, "tls_disabled");
  assert.equal((await checkComfy({ ...env, MTS_PHOTO_BASE_URL: "http://example.invalid" }, assert.fail)).error,
    "invalid_configuration");
  for (const status of [200, 401, 403, 503]) {
    const result = await checkComfy(env, async (url, options) => {
      assert.equal(url, baseUrl + "/v1/health/postcard");
      assert.equal(options.method, "GET");
      assert.equal(options.redirect, "error");
      assert.equal(options.headers.Authorization, "Bearer " + token);
      return Response.json(status === 200 ? { ok: true } : { message: token }, { status });
    });
    assert.equal(result.ready, status === 200);
    assert.equal(result.status, status);
    assert.ok(!JSON.stringify(result).includes(token));
  }
  const network = await checkComfy(env, async () => { throw Error(token); });
  assert.equal(network.error, "connection_failed");
  assert.ok(!JSON.stringify(network).includes(token));
  assert.equal((await checkComfy(env, async () => Response.json({ ok: false }))).ready, false);
});

test("Фоновые запросы соблюдают Retry-After и сохраняют задержку очистки в БД", async () => {
  const f = fixture(problem(503, 45), Response.json({ ok: true }), problem(429, 120));
  assert.equal(await f.health(), false);
  f.advance(44000);
  assert.equal(await f.health(), false);
  assert.equal(f.calls.length, 1);
  f.advance(1000);
  assert.equal(await f.health(), true);
  const updates = [];
  const store = { transaction: async (_, run) => run({
    all: async () => [{ id: jobId }], run: async (...args) => updates.push(args),
  }) };
  const now = Date.now();
  await acknowledgePortraits(store, f, undefined, now);
  assert.equal(updates.length, 1);
  const [sql, next, id, lease] = updates[0];
  assert.match(sql, /SET cleanup_at=\?/);
  assert.ok(next >= now + 120000);
  assert.equal(id, jobId);
  assert.equal(lease, now + 60000);
  assert.deepEqual(f.events, ["GET", "GET", "DELETE"]);
});

test("ComfyUI отправляет только mode и PNG, фиксирует приём до опроса и возвращает готовую вырезку", async () => {
  const f = fixture(job("queued", 202), job("running"), job("done"), png());
  assert.deepEqual(await f.render(), { composed: true, image: portrait });
  assert.deepEqual(f.events, ["PUT", "record", "GET", "GET", "GET"]);
  assert.deepEqual(f.records, [jobId]);
  assert.deepEqual(f.waits, [2000, 3000]);
  assert.deepEqual(f.calls.map(c => c.url), [path, path, path, path + "/result"]);
  for (const call of f.calls) {
    assert.equal(call.headers.Authorization, "Bearer " + token);
    assert.equal(call.redirect, "error");
    assert.ok(call.signal instanceof AbortSignal);
    if (call.method === "GET") assert.equal(call.body, undefined);
  }
  const { headers, body } = f.calls[0];
  assert.equal(new Headers(headers).has("content-type"), false);
  assert.deepEqual([...body.keys()], ["mode", "photo"]);
  assert.equal(body.get("mode"), "portrait");
  const file = body.get("photo");
  assert.equal(file.name, "photo.png");
  assert.equal(file.type, "image/png");
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), photo);
});

test("Потерянный PUT проверяется через GET, только 404 без подтверждения допускает повтор", async () => {
  const f = fixture(Error("reset"), job("done"), png());
  await f.render();
  assert.deepEqual(f.events, ["PUT", "GET", "record", "GET"]);
  const retry = fixture(problem(502), problem(404), job("done"), png());
  await retry.render();
  assert.deepEqual(retry.events, ["PUT", "GET", "PUT", "record", "GET"]);
  assert.equal(retry.calls[0].url, retry.calls[2].url);
  assert.equal(retry.calls[0].body, retry.calls[2].body);
});

test("Обрыв тела ответа PUT или загрузки PNG восстанавливается чтением того же задания", async () => {
  const interrupted = () => new ReadableStream({ start(controller) { controller.error(Error("reset")); } });
  const lost = new Response(interrupted(), { status: 202, headers: { "Content-Type": "application/json" } });
  const f = fixture(lost, job("done"), png(interrupted()), job("done"), png());
  assert.deepEqual(await f.render(), { composed: true, image: portrait });
  assert.deepEqual(f.events, ["PUT", "GET", "record", "GET", "GET", "GET"]);
  assert.deepEqual(f.calls.map(c => c.url), [path, path, path + "/result", path, path + "/result"]);
});

test("Возобновление начинается с GET, сверка никогда не отправляет изображение", async () => {
  const f = fixture(problem(404), job("done"), png());
  await f.render({ providerId: jobId });
  assert.deepEqual(f.events, ["GET", "PUT", "record", "GET"]);
  const resume = fixture(job("done"), png());
  await resume.render({ providerId: jobId, accepted: true });
  assert.deepEqual(resume.events, ["GET", "GET"]);
  const late = fixture(job("done"), png());
  await late.render({ reconcile: true, startedAt: late.start - 600000 });
  assert.deepEqual(late.events, ["GET", "record", "GET"]);
  for (const opts of [{ accepted: true }, { reconcile: true }]) {
    const lost = fixture(problem(404));
    await assert.rejects(lost.render({ providerId: jobId, ...opts }), uncertain);
    assert.deepEqual(lost.events, ["GET"]);
  }
  const missing = fixture(job("running", 202), problem(404));
  await assert.rejects(missing.render(), uncertain);
  assert.deepEqual(missing.events, ["PUT", "record", "GET"]);
});

test("Неопределённый ответ, чужой UUID или сбой фиксации не разрешают новую отправку", async () => {
  const f = fixture(job("unknown", 202));
  await assert.rejects(f.render(), uncertain);
  assert.deepEqual(f.events, ["PUT", "record"]);
  const wrong = fixture(Response.json({ id: "another", status: "done" }));
  await assert.rejects(wrong.render(), uncertain);
  assert.deepEqual(wrong.events, ["PUT"]);
  const conflict = fixture(job("queued", 202));
  await assert.rejects(conflict.render({ record: async () => { throw Error("database down"); } }), uncertain);
  assert.deepEqual(conflict.events, ["PUT"]);
});

test("Задержка 429/503 учитывает Retry-After и не продлевает срок при перезапуске", async () => {
  const f = fixture(problem(429, 8), job("queued", 202), problem(503, 7), job("done"), png());
  await f.render();
  assert.deepEqual(f.waits, [8000, 3000, 7000]);
  const old = fixture(job("running"));
  await assert.rejects(old.render({ startedAt: old.start - 299000, providerId: jobId }), uncertain);
  assert.deepEqual(old.events, ["GET", "record"]);
  const expired = fixture();
  await assert.rejects(expired.render({ startedAt: expired.start - 300000 }), uncertain);
  assert.deepEqual(expired.calls, []);
  const verify = fixture(...Array.from({ length: 6 }, () => job("running")));
  await assert.rejects(verify.render({ reconcile: true }), uncertain);
  assert.ok(verify.waits.reduce((sum, ms) => sum + ms, 0) <= 15000);
  assert.ok(verify.calls.every(c => c.method === "GET"));
  const stopped = fixture();
  await assert.rejects(stopped.render({ signal: AbortSignal.abort() }), uncertain);
  assert.deepEqual(stopped.calls, []);
});

test("Окончательные отказы PUT отличаются от failed после приёма", async () => {
  for (const [status, reason] of [[401, "provider_down"], [403, "provider_down"], [409, "provider_rejected"],
    [410, "expired"], [413, "provider_rejected"], [422, "provider_rejected"], [429, "provider_busy"], [503, "provider_down"]]) {
    const f = fixture(problem(status, 350));
    await assert.rejects(f.render(), { ...error(reason), ...([409, 410].includes(status) && { idUnavailable: true }) });
    assert.deepEqual(f.events, ["PUT"]);
  }
  for (const code of ["no_foreground", "result_too_large", "secret_unknown_code"]) {
    const f = fixture(Response.json({ id: jobId, status: "failed", error: { code } }));
    await assert.rejects(f.render(), error(code === "secret_unknown_code" ? "provider_rejected" : code));
    assert.deepEqual(f.events, ["PUT", "record"]);
  }
});

test("Некорректный PNG и маска отклоняются до сети", async () => {
  const f = fixture();
  for (const input of [{ photo, mask: photo }, { photo: Buffer.alloc(60) }, { photo: photo.subarray(0, 48) },
    { photo: Buffer.alloc(cardFileLimit + 1) }]) {
    await assert.rejects(f.render({}, input), error("provider_rejected"));
  }
  assert.deepEqual(f.calls, []);
});

test("Портрет должен совпадать по размеру, иметь видимый силуэт, прозрачность и не содержать метаданных", async () => {
  const empty = await sharp(Buffer.alloc(pixels.length), { raw }).png().toBuffer();
  const changed = await sharp(portrait).resize(32, 32).png().toBuffer();
  const tagged = await sharp(portrait).withExif({ IFD0: { Artist: "test" } }).png().toBuffer();
  for (const image of [empty, changed, tagged, photo, opaque, portrait.subarray(0, -12), Buffer.concat([portrait, photo])]) {
    const f = fixture(job("done"), png(image));
    await assert.rejects(f.render(), error(image === empty ? "no_foreground" : "invalid_result"));
    assert.deepEqual(f.events, ["PUT", "record", "GET"]);
  }
});

test("Проверяется длина прочитанного PNG даже без Content-Length", async () => {
  let cancelled = false;
  const stream = new ReadableStream({
    pull(controller) { controller.enqueue(Buffer.alloc(1024 * 1024)); },
    cancel() { cancelled = true; },
  });
  for (const response of [png(stream), png(portrait, { "Content-Length": cardFileLimit + 1 })]) {
    const f = fixture(job("done"), response);
    await assert.rejects(f.render(), error("result_too_large"));
  }
  assert.equal(cancelled, true);
  for (const headers of [{ "Content-Length": "10" }, { "Content-Type": "image/jpeg" }]) {
    const f = fixture(job("done"), png(portrait, headers));
    await assert.rejects(f.render(), error("invalid_result"));
  }
});
