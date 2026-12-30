import { setTimeout as sleep } from "node:timers/promises";
import sharp from "sharp";
import { cardFileLimit, generationError } from "./card-generation.mjs";

const uuid = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
const states = new Set(["queued", "running", "done", "failed", "unknown"]);
const failures = new Set(["no_foreground", "result_too_large", "invalid_result",
  "unsafe_image", "provider_timeout", "provider_busy", "provider_down"]);
const unknown = () => generationError("provider_unknown", "uncertain");
const invalid = () => generationError("invalid_result");
const pngOptions = { limitInputPixels: 2048 ** 2, failOn: "warning" };
const imageChunks = new Set(["IHDR", "PLTE", "IDAT", "IEND", "sRGB", "gAMA", "cHRM", "pHYs", "sBIT"]);

// Reject APNG and trailing payloads. The portrait endpoint must strip workflow,
// prompt, EXIF and other application data before returning the PNG.
function dimensions(file, portrait = false) {
  if (!Buffer.isBuffer(file) || file.length < 45 || file.length > cardFileLimit ||
      file.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a" ||
      file.readUInt32BE(8) !== 13 || file.toString("latin1", 12, 16) !== "IHDR") throw invalid();
  const width = file.readUInt32BE(16), height = file.readUInt32BE(20);
  if (width < 32 || height < 32 || width > 2048 || height > 2048 ||
      (portrait && file[25] !== 6)) throw invalid(); // truecolour with alpha
  for (let pos = 8; pos + 12 <= file.length;) {
    const type = file.toString("latin1", pos + 4, pos + 8);
    if (type === "acTL" || type === "fcTL" || type === "fdAT" ||
        (portrait && !imageChunks.has(type))) throw invalid();
    const length = file.readUInt32BE(pos);
    pos += 12 + length;
    if (type === "IEND") {
      if (length || pos !== file.length) throw invalid();
      return { width, height };
    }
  }
  throw invalid();
}

async function validatePortrait(image, photo) {
  const { width, height } = dimensions(image, true);
  const original = dimensions(photo);
  if (width !== original.width || height !== original.height) throw invalid();
  const decoder = sharp(image, pngOptions);
  const meta = await decoder.metadata().catch(() => null);
  if (!meta || meta.format !== "png" || !meta.hasAlpha || meta.channels !== 4 ||
      meta.width !== width || meta.height !== height || meta.pages > 1) throw invalid();
  const alpha = await decoder.extractChannel("alpha").raw().toBuffer().catch(() => null);
  if (alpha?.length !== width * height) throw invalid();
  let visible = 0, transparent = 0;
  for (const a of alpha) {
    if (a >= 128) visible++;
    if (a < 8) transparent++;
  }
  if (visible < alpha.length * 0.01) throw generationError("no_foreground");
  if (transparent < Math.max(4, (width + height) / 8)) throw invalid();
  return { composed: true, image };
}

// A finished postcard must not carry EXIF, comments, a second image or workflow data.
async function validatePostcard(image) {
  if (image.length < 16 || image.readUInt16BE(0) !== 0xffd8) throw invalid();
  let pos = 2, ended = false;
  while (pos < image.length) {
    if (image[pos++] !== 0xff) throw invalid();
    while (image[pos] === 0xff) pos++;
    const marker = image[pos++];
    if (marker === 0xd9) { ended = true; break; }
    if (pos + 2 > image.length) throw invalid();
    const length = image.readUInt16BE(pos);
    if (length < 2 || pos + length > image.length) throw invalid();
    if (marker === 0xe0) {
      if (length !== 16 || image.toString("latin1", pos + 2, pos + 7) !== "JFIF\0") throw invalid();
    } else if (![0xc0, 0xc2, 0xc4, 0xdb, 0xdd, 0xda].includes(marker)) throw invalid();
    pos += length;
    if (marker === 0xda) {
      while (pos < image.length) {
        pos = image.indexOf(0xff, pos);
        if (pos < 0) throw invalid();
        const code = image[pos + 1];
        if (code !== 0 && !(code >= 0xd0 && code <= 0xd7)) break;
        pos += 2;
      }
    }
  }
  if (!ended || pos !== image.length) throw invalid();
  const decoder = sharp(image, { limitInputPixels: 900 * 1200, failOn: "warning" });
  const meta = await decoder.metadata().catch(() => null);
  if (meta?.format !== "jpeg" || meta.width !== 900 || meta.height !== 1200 || meta.channels !== 3) throw invalid();
  await decoder.raw().toBuffer().catch(() => { throw invalid(); });
  return { composed: true, image };
}

async function uploadBody(source, layout) {
  try {
    if (source?.mask != null) throw invalid();
    dimensions(source?.photo);
    await sharp(source.photo, pngOptions).raw().toBuffer();
  } catch {
    throw generationError("provider_rejected");
  }
  const body = new FormData();
  if (layout?.mode === "postcard") {
    if (![layout.bg, layout.tx].every(n => Number.isInteger(n) && n >= 0 && n <= 2) ||
        typeof layout.outpaint !== "boolean" || typeof layout.autoCenter !== "boolean") throw generationError("provider_rejected");
    body.set("mode", "postcard");
    body.set("template", "mts-2027-v1");
    body.set("bg", String(layout.bg));
    body.set("tx", String(layout.tx));
    body.set("outpaint", layout.outpaint ? "1" : "0");
    body.set("autoCenter", layout.autoCenter ? "1" : "0");
  } else {
    // Legacy requests, queued before the postcard rollout, retain their original contract.
    body.set("mode", "portrait");
  }
  body.set("photo", new Blob([source.photo], { type: "image/png" }), "photo.png");
  return body;
}

async function read(response, type, limit) {
  const tooLarge = () => type.startsWith("image/") ? generationError("result_too_large") : invalid();
  const length = response.headers.get("content-length");
  try {
    if (!response.body || response.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== type) {
      throw invalid();
    }
    if (length !== null && !/^\d+$/.test(length)) throw invalid();
    if (Number(length) > limit) throw tooLarge();
    let size = 0;
    const parts = [];
    for await (const chunk of response.body) {
      size += chunk.length;
      if (size > limit) throw tooLarge();
      parts.push(chunk);
    }
    if (length !== null && !response.headers.get("content-encoding") && size !== Number(length)) throw invalid();
    return Buffer.concat(parts, size);
  } finally {
    await response.body?.cancel().catch(() => {});
  }
}

const json = async response => JSON.parse((await read(response, "application/json", 8192)).toString("utf8"));

function retryDelay(response) {
  if (response.status !== 429 && response.status !== 503) return 0;
  const seconds = response.headers.get("retry-after");
  if (!seconds || !/^\d+$/.test(seconds)) return 0;
  return Math.min(Number(seconds), 86400) * 1000;
}

export function createComfyProvider({ baseUrl, token, request = fetch, now = Date.now, pause = sleep }) {
  let url;
  try { url = new URL(baseUrl); } catch { /* Do not include a malformed URL in logs. */ }
  if (url?.protocol !== "https:" || url.username || url.password || url.href !== url.origin + "/") {
    throw Error("Проверьте MTS_PHOTO_BASE_URL");
  }
  if (typeof token !== "string" || !/^[A-Za-z0-9._~+/-]+=*$/.test(token)) throw Error("Проверьте MTS_PHOTO_TOKEN");
  const call = async (path, method, signal, ms, body) => {
    const timeout = AbortSignal.timeout(ms);
    const stop = signal ? AbortSignal.any([signal, timeout]) : timeout;
    stop.throwIfAborted();
    return request(url.origin + path, { method, body, redirect: "error", signal: stop,
      headers: { Authorization: "Bearer " + token, "Accept-Encoding": "identity" } });
  };

  let nextHealthAt = 0;
  async function health(signal) {
    if (now() < nextHealthAt) return false;
    try {
      const response = await call("/v1/health/postcard", "GET", signal, 3000);
      if (response.status === 200) {
        const status = await json(response);
        return status?.ok === true && Object.keys(status).length === 1;
      }
      nextHealthAt = now() + retryDelay(response);
      await response.body?.cancel();
    } catch { /* Unavailable, including malformed responses. */ }
    return false;
  }

  // This is invoked separately, only once the database has committed the portrait.
  async function acknowledge(jobId, signal) {
    if (!uuid.test(jobId)) return { ok: false };
    try {
      const response = await call("/v1/jobs/" + jobId, "DELETE", signal, 6000);
      await response.body?.cancel();
      if (response.status === 204 || response.status === 410) return { ok: true };
      return { ok: false, retryAfterMs: retryDelay(response) };
    } catch { return { ok: false }; }
  }

  async function render(source, { jobId, providerId, startedAt = now(), accepted = false, record,
    reconcile = false, signal, report, layout }) {
    if (!uuid.test(jobId) || (providerId != null && providerId !== jobId)) throw unknown();
    if (layout?.mode != null && !["postcard", "portrait"].includes(layout.mode)) throw generationError("provider_rejected");
    const postcard = layout?.mode === "postcard";
    const path = "/v1/jobs/" + jobId;
    const start = now();
    const end = reconcile ? start + 15000 : Math.min(start, Number(startedAt)) + 300000;
    if (!Number.isFinite(end) || end <= start) throw unknown();
    const deadline = AbortSignal.timeout(end - start);
    const stop = signal ? AbortSignal.any([signal, deadline]) : deadline;
    const canSubmit = () => !accepted && !reconcile;
    let step = providerId == null && canSubmit() ? "submit" : "status";
    let body;
    let delay = 2000;
    while (!stop.aborted && now() < end) {
      if (step === "submit") body ??= await uploadBody(source, layout);
      if (stop.aborted || now() >= end) throw unknown();
      const requestStart = now();
      let response = await call(step === "result" ? path + "/result" : path,
        step === "submit" ? "PUT" : "GET", stop, 15000, step === "submit" ? body : undefined).catch(() => null);
      let job;
      if (step !== "result" && (response?.status === 200 || (step === "submit" && response?.status === 202))) {
        try {
          job = await json(response);
        } catch (error) {
          if (error.generationReason || error instanceof SyntaxError) throw unknown();
          // The connection dropped after the response headers arrived.
          response = null;
        }
      }
      const status = response?.status;
      const ok = status === 200 || (step === "submit" && status === 202);
      report?.("comfy_" + step, ok ? "ok" : "failed", { status, durationMs: now() - requestStart });
      let wait = delay;
      let rejected;
      if (ok && step === "result") {
        try {
          const image = await read(response, postcard ? "image/jpeg" : "image/png", cardFileLimit);
          const result = postcard ? await validatePostcard(image) : await validatePortrait(image, source.photo);
          if (stop.aborted || now() >= end) throw unknown();
          return result;
        } catch (error) {
          if (error.generationReason) throw error;
          // A lost download is safe to retry; never send the photo again.
          step = "status";
        }
      } else if (ok) {
        if (!job || job.id !== jobId || !states.has(job.status)) throw unknown();
        if (!accepted) {
          try { await record(jobId); } catch { throw unknown(); }
          accepted = true;
        }
        if (job.status === "unknown") throw unknown();
        if (job.status === "failed") {
          const code = job.error?.code;
          throw generationError(failures.has(code) ? code : "provider_rejected");
        }
        if (job.status === "done") {
          step = "result";
          continue;
        }
        step = "status";
      } else {
        await response?.body?.cancel().catch(() => {});
        if (status === 410 || (status === 409 && step === "submit")) {
          throw Object.assign(generationError(status === 410 ? "expired" : "provider_rejected"), { idUnavailable: true });
        }
        if (status === 404 && step !== "submit") {
          if (!canSubmit()) throw unknown();
          step = "submit";
        } else if (status === 429 || status === 503) {
          wait = Math.max(wait, retryDelay(response));
          if (step === "submit") rejected = status === 429 ? "provider_busy" : "provider_down";
        } else if (status >= 400 && status < 500 && !(step === "result" && status === 409)) {
          if (step !== "submit") throw unknown();
          throw generationError(status === 413 || status === 422 ? "provider_rejected" : "provider_down");
        } else {
          // A PUT may have reached the server even if its response was lost.
          // Only an explicit missing status before acceptance permits a second PUT.
          step = "status";
        }
      }
      if (wait >= end - now()) throw rejected ? generationError(rejected) : unknown();
      try { await pause(wait, undefined, { signal: stop }); } catch { throw unknown(); }
      delay = Math.min(delay + 1000, 5000);
    }
    throw unknown();
  }

  return { render, health, acknowledge };
}
