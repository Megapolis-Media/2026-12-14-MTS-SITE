import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { captions } from "../../content.js";
import { createComfyProvider } from "./card-comfyui.mjs";
import { processCardGenerations, reserveCardGeneration, packCardGeneration } from "./card-generation.mjs";
import { acknowledgePortraits } from "./card-providers.mjs";

// Called with the isolated runtime test stack, never a real photo service.
export async function testPostcardQueue({ store, admin, guest, removedImages }) {
  const providerPath = "/admin/api/card-provider", jobPath = "/local/card-generation";
  const provider = { provider: "comfyui" };
  const sql = (statement, ...args) => store.transaction(false, db => db.run(statement, ...args));
  const read = id => store.transaction(true, db => db.get("SELECT * FROM card_generation_jobs WHERE id=?", id));
  await guest.send(providerPath, provider, 401);
  await admin.send(providerPath, { provider: "other" }, 422);
  await admin.send(providerPath, provider, 503);
  // An older worker can still report readiness for portraits during a rollout.
  await sql("INSERT INTO card_provider_health VALUES ('comfyui',true,?)", Date.now());
  await admin.send(providerPath, provider, 503);
  await sql("INSERT INTO card_provider_health VALUES ('comfyui:postcard',true,?)", Date.now());
  await admin.send(providerPath, provider);
  const settings = await admin.send("/admin/api/card-generation");
  assert.deepEqual(settings.providers, ["codex", "comfyui"]);
  assert.equal(settings.provider, "comfyui");
  assert.equal(settings.healthy, true);
  assert.equal(settings.mode, "postcard");
  assert.equal(settings.enabled, false); // admin-only pilot
  assert.equal(settings.adminEnabled, true);
  assert.equal(settings.adminAfterLive, false);
  assert.deepEqual(settings.processing, { outpaint: true, autoCenter: false });
  const access = await admin.send(jobPath);
  assert.ok(access.enabled && access.adminTest && access.photoOnly);
  assert.equal(access.mode, "postcard");
  assert.equal(access.provider, "comfyui");
  const photo = await sharp({ create: { width: 64, height: 64, channels: 3, background: "#629" } }).png().toBuffer();
  const postcard = await sharp({ create: { width: 900, height: 1200, channels: 3, background: "#58a" } }).jpeg().toBuffer();
  const cutout = await sharp(photo).ensureAlpha().resize(48, 48)
    .extend({ top: 8, bottom: 8, left: 8, right: 8, background: "#00000000" }).png().toBuffer();
  const body = { mode: "postcard", provider: access.provider, photo: "data:image/png;base64," + photo.toString("base64"),
    requestId: randomUUID(), consent: true, bg: 1, tx: 0 };
  await admin.send(jobPath, { ...body, provider: "codex" }, 409);
  await admin.send(jobPath, { ...body, mask: body.photo }, 422);
  await admin.send(jobPath, { ...body, mode: "clothing" }, 409);
  await admin.send(jobPath, { ...body, mode: "portrait" }, 409);
  await admin.send(jobPath, { ...body, mode: undefined }, 409);
  const job = await admin.send(jobPath, body, 202);
  assert.equal((await admin.send(jobPath, body)).id, job.id);
  assert.equal(job.mode, "postcard");
  assert.deepEqual(job.layout, { bg: 1, tx: 0, mode: "postcard", ...settings.processing });
  await admin.send(providerPath, { provider: "codex" });
  assert.equal((await admin.send(jobPath)).current.mode, "postcard");
  assert.equal(await processCardGenerations({ store, provider: "codex", render: assert.fail }), 0);

  const calls = [];
  let uploaded;
  const service = createComfyProvider({ baseUrl: "https://postcard.invalid", token: "fixture",
    request: async (url, { method, body: form }) => {
      assert.equal(new URL(url).pathname, "/v1/jobs/" + job.id + (calls.length === 2 ? "/result" : ""));
      calls.push(method);
      const current = await read(job.id);
      assert.equal(current.provider_id, job.id);
      if (method === "PUT") {
        assert.equal(current.accepted_at, null);
        uploaded = form;
        return Response.json({ id: job.id, status: "unknown" }, { status: 202 });
      }
      if (method === "DELETE") {
        assert.equal(current.state, "ready");
        assert.equal(current.source, null);
        return new Response(null, { status: calls.length === 4 ? 503 : 204 });
      }
      assert.ok(Number(current.accepted_at) > 0);
      return url.endsWith("/result") ? new Response(postcard, { headers: { "content-type": "image/jpeg" } })
        : Response.json({ id: job.id, status: "done" });
    } });
  const run = () => processCardGenerations({ store, provider: "comfyui", render: service.render });
  assert.equal(await run(), 1);
  assert.ok(uploaded);
  const { photo: sentPhoto, ...fields } = Object.fromEntries(uploaded);
  assert.deepEqual(fields, { mode: "postcard", template: "mts-2027-v1", bg: "1", tx: "0", outpaint: "1", autoCenter: "0" });
  assert.deepEqual(Buffer.from(await sentPhoto.arrayBuffer()), photo);
  assert.equal((await read(job.id)).state, "processing");
  await assert.rejects(store.transaction(false, db => reserveCardGeneration(db, {
    author: "another-participant", provider: "comfyui", requestId: randomUUID(), limit: 50,
    layout: job.layout, capacity: { slots: 1 }, source: packCardGeneration(photo),
  })), { publicCode: "CARD_PROVIDER_BUSY" });
  assert.equal(await run(), 0);
  await sql("UPDATE card_generation_jobs SET retry_at=0,started_at=? WHERE id=?", Date.now() - 310000, job.id);
  assert.equal(await run(), 1);
  const ready = await read(job.id);
  assert.equal(ready.state, "ready");
  assert.deepEqual(ready.result, postcard);
  assert.deepEqual(await admin.send(jobPath + "/image?job=" + job.id), { type: "image/jpeg", bytes: postcard });
  assert.ok(ready.cleanup_at);
  const now = Date.now();
  await acknowledgePortraits(store, service, undefined, now);
  assert.ok((await read(job.id)).cleanup_at);
  await acknowledgePortraits(store, service, undefined, now + 61000);
  assert.equal((await read(job.id)).cleanup_at, null);
  assert.deepEqual(calls, ["PUT", "GET", "GET", "DELETE", "DELETE"]);
  const saved = await admin.send("/local/entry", { kind: "cards", generationJob: job.id });
  const entry = await store.transaction(true, db => db.get("SELECT file,mime,data FROM entries WHERE id=?", saved.id));
  assert.equal(entry.mime, "image/jpeg");
  assert.deepEqual(entry.file, postcard);
  assert.equal(JSON.parse(entry.data).text, captions[job.layout.tx]);
  const before = removedImages.length;
  await admin.send("/local/card-delete", { id: saved.id });
  assert.equal(removedImages.length, before);

  // Jobs already produced before the switch have no layout.mode and still hold PNG cutouts.
  const legacy = randomUUID();
  await sql(`INSERT INTO card_generation_jobs (id,author,input_hash,state,created,expires,result,admin_test,layout,provider)
    SELECT ?,author,repeat('0',64),'ready',created,?,?,admin_test,?::jsonb,provider FROM card_generation_jobs WHERE id=?`,
  legacy, Date.now() + 60000, cutout, JSON.stringify({ bg: 1, tx: 0, outpaint: false, autoCenter: false }), job.id);
  assert.equal((await admin.send(jobPath + "?job=" + legacy)).mode, "portrait");
  assert.deepEqual(await admin.send(jobPath + "/image?job=" + legacy), { type: "image/png", bytes: cutout });
  await sql("DELETE FROM card_generation_jobs WHERE id=?", legacy);

  // Shutdown after leasing but before the first PUT must allow a status check and
  // a single submission with the existing UUID if the provider reports it missing.
  const retryBody = { ...body, requestId: randomUUID(), retry: true };
  await admin.send(providerPath, provider);
  const interrupted = await admin.send(jobPath, retryBody, 202);
  const shutdown = new AbortController();
  await processCardGenerations({ store, provider: "comfyui", signal: shutdown.signal, render: async () => {
    shutdown.abort();
    throw shutdown.signal.reason;
  } });
  const resumed = [];
  const recovery = createComfyProvider({ baseUrl: "https://postcard.invalid", token: "fixture",
    pause: async () => {}, request: async (_, { method }) => {
      resumed.push(method);
      return method === "GET" ? new Response(null, { status: 404 }) : Response.json({
        id: interrupted.id, status: "failed", error: { code: "no_foreground" },
      });
    } });
  assert.equal(await processCardGenerations({ store, provider: "comfyui", render: recovery.render }), 1);
  assert.deepEqual(resumed, ["GET", "PUT"]);
  assert.equal((await read(interrupted.id)).charge, "none");
  assert.equal((await admin.send(jobPath, retryBody)).id, interrupted.id);
  await admin.send(providerPath, { provider: "codex" });

  // A stale request arriving after two distinct failures must not consume a third attempt.
  const author = "test-postcard-participant";
  const submit = (requestId, bytes = photo) => store.transaction(false, db => reserveCardGeneration(db, {
    author, requestId, provider: "comfyui", source: packCardGeneration(bytes), limit: 50,
    layout: job.layout, retry: true, capacity: { slots: 1 },
  }));
  const fail = async () => processCardGenerations({ store, provider: "comfyui", render: async () => {
    throw Object.assign(Error("test"), { generationReason: "no_foreground", charge: "none" });
  } });
  const first = randomUUID(), second = randomUUID();
  const a = await submit(first);
  assert.equal(await fail(), 1);
  const b = await submit(second);
  assert.notEqual(a.id, b.id);
  assert.equal(await fail(), 1);
  assert.equal((await submit(first)).id, a.id);
  assert.equal((await submit(second)).id, b.id);
  await assert.rejects(submit(first, cutout), { http: 409 });
  assert.equal(await fail(), 0);
}
