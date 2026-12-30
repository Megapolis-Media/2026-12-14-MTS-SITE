import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import sharp from "sharp";
import { createComfyProvider } from "./card-comfyui.mjs";
import { processCardGenerations, reserveCardGeneration, packCardGeneration } from "./card-generation.mjs";
import { acknowledgePortraits } from "./card-providers.mjs";

// Called with the isolated runtime test stack, never a real photo service.
export async function testPortraitQueue({ store, admin, guest, removedImages }) {
  const providerPath = "/admin/api/card-provider", jobPath = "/local/card-generation";
  const portrait = { provider: "comfyui" };
  const sql = (statement, ...args) => store.transaction(false, db => db.run(statement, ...args));
  const read = id => store.transaction(true, db => db.get("SELECT * FROM card_generation_jobs WHERE id=?", id));
  await guest.send(providerPath, portrait, 401);
  await admin.send(providerPath, { provider: "other" }, 422);
  await admin.send(providerPath, portrait, 503);
  await sql("INSERT INTO card_provider_health VALUES ('comfyui',true,?)", Date.now());
  const settings = await admin.send(providerPath, portrait);
  assert.equal(settings.healthy, true);
  assert.equal(settings.mode, "portrait");
  assert.equal(settings.enabled, false); // admin-only pilot
  const access = await admin.send(jobPath);
  assert.ok(access.enabled && access.adminTest && access.photoOnly);
  const photo = await sharp({ create: { width: 64, height: 64, channels: 3, background: "#629" } }).png().toBuffer();
  const cutout = await sharp(photo).ensureAlpha().resize(48, 48)
    .extend({ top: 8, bottom: 8, left: 8, right: 8, background: "#00000000" }).png().toBuffer();
  const body = { mode: "portrait", provider: access.provider, photo: "data:image/png;base64," + photo.toString("base64"),
    requestId: randomUUID(), consent: true, bg: 1, tx: 0 };
  await admin.send(jobPath, { ...body, provider: "codex" }, 409);
  await admin.send(jobPath, { ...body, mask: body.photo }, 422);
  await admin.send(jobPath, { ...body, mode: "clothing" }, 409);
  const job = await admin.send(jobPath, body, 202);
  assert.equal((await admin.send(jobPath, body)).id, job.id);
  assert.equal(job.layout.outpaint, false);
  await admin.send(providerPath, { provider: "codex" });
  assert.equal((await admin.send(jobPath)).current.mode, "portrait");
  assert.equal(await processCardGenerations({ store, provider: "codex", render: assert.fail }), 0);

  const calls = [];
  const service = createComfyProvider({ baseUrl: "https://portrait.invalid", token: "fixture",
    request: async (url, { method, body: form }) => {
      assert.equal(new URL(url).pathname, "/v1/jobs/" + job.id + (calls.length === 2 ? "/result" : ""));
      calls.push(method);
      const current = await read(job.id);
      assert.equal(current.provider_id, job.id);
      if (method === "PUT") {
        assert.equal(current.accepted_at, null);
        assert.equal(form.get("mode"), "portrait");
        assert.deepEqual(Buffer.from(await form.get("photo").arrayBuffer()), photo);
        return Response.json({ id: job.id, status: "unknown" }, { status: 202 });
      }
      if (method === "DELETE") {
        assert.equal(current.state, "ready");
        assert.equal(current.source, null);
        return new Response(null, { status: calls.length === 4 ? 503 : 204 });
      }
      assert.ok(Number(current.accepted_at) > 0);
      return url.endsWith("/result") ? new Response(cutout, { headers: { "content-type": "image/png" } })
        : Response.json({ id: job.id, status: "done" });
    } });
  const run = () => processCardGenerations({ store, provider: "comfyui", render: service.render });
  assert.equal(await run(), 1);
  assert.equal((await read(job.id)).state, "processing");
  await assert.rejects(store.transaction(false, db => reserveCardGeneration(db, {
    author: "another-participant", provider: "comfyui", requestId: randomUUID(), limit: 50,
    capacity: { slots: 1 }, source: packCardGeneration(photo),
  })), { publicCode: "CARD_PROVIDER_BUSY" });
  assert.equal(await run(), 0);
  await sql("UPDATE card_generation_jobs SET retry_at=0,started_at=? WHERE id=?", Date.now() - 310000, job.id);
  assert.equal(await run(), 1);
  const ready = await read(job.id);
  assert.equal(ready.state, "ready");
  assert.deepEqual(Buffer.from(ready.result), cutout);
  assert.ok(ready.cleanup_at);
  const now = Date.now();
  await acknowledgePortraits(store, service, undefined, now);
  assert.ok((await read(job.id)).cleanup_at);
  await acknowledgePortraits(store, service, undefined, now + 61000);
  assert.equal((await read(job.id)).cleanup_at, null);
  assert.deepEqual(calls, ["PUT", "GET", "GET", "DELETE", "DELETE"]);
  const jpeg = await sharp(photo).jpeg().toBuffer();
  const saved = await admin.send("/local/entry", { kind: "cards", text: "Тестовый портрет",
    generationJob: job.id, media: "data:image/jpeg;base64," + jpeg.toString("base64") });
  const before = removedImages.length;
  await admin.send("/local/card-delete", { id: saved.id });
  assert.equal(removedImages.length, before);

  // Shutdown after leasing but before the first PUT must allow a status check and
  // a single submission with the existing UUID if the provider reports it missing.
  const retryBody = { ...body, requestId: randomUUID(), retry: true };
  await admin.send(providerPath, portrait);
  const interrupted = await admin.send(jobPath, retryBody, 202);
  const shutdown = new AbortController();
  await processCardGenerations({ store, provider: "comfyui", signal: shutdown.signal, render: async () => {
    shutdown.abort();
    throw shutdown.signal.reason;
  } });
  const resumed = [];
  const recovery = createComfyProvider({ baseUrl: "https://portrait.invalid", token: "fixture",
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
  const author = "test-portrait-participant";
  const submit = (requestId, bytes = photo) => store.transaction(false, db => reserveCardGeneration(db, {
    author, requestId, provider: "comfyui", source: packCardGeneration(bytes), limit: 50,
    layout: { bg: 1, tx: 0 }, retry: true, capacity: { slots: 1 },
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
