import { createHash, randomUUID } from "node:crypto";
import { cardIntakePausedMessage, phaseAt } from "../shared.mjs";
import { check } from "./common.mjs";
import { stage } from "./operations.mjs";
import { mergeCardClothing, removeCardBackdrop } from "./card-image.mjs";

const operation = "card_generation";
const admissionLock = "card-generation/admission";
export const cardIntakeLock = "card-generation/intake";
export const defaultCardConcurrency = 4;
const queueCapacity = 100;
const mediaCapacity = 256;
const maxForecastMs = 5 * 60 * 1000;
const initialGenerationMs = 55000;
const deliveryBufferMs = 5000;
const resultLifetime = 60 * 60 * 1000;
const queueLifetime = 4 * 60 * 60 * 1000;
const leaseLifetime = 6 * 60 * 1000;
const portraitLeaseMs = 60000;
const portraitDeadlineMs = 5 * 60000;
const portraitRecoveryMs = 20 * 60000;
export const cardFileLimit = 3 * 1024 * 1024;
const cardResultLimit = 6 * 1024 * 1024;
export const cardPhotoLimit = 5;
export const cardRequestLimit = Math.ceil(cardFileLimit * 4 / 3) + 1024;
export const cardGenerationPath = "/local/card-generation";
export const cardGenerationImagePath = cardGenerationPath + "/image";
const reasons = new Set(["expired", "provider_timeout", "provider_rejected", "provider_busy",
  "insufficient_funds", "unsafe_image", "invalid_result", "mask_mismatch", "account_required",
  "quality_rejected", "quality_check_unavailable", "provider_unknown", "provider_down", "no_foreground", "result_too_large"]);
const uuid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i;

export function checkCardIntake(config) {
  if (config.cardIntakePaused === true) {
    throw Object.assign(Error(cardIntakePausedMessage), { http: 409, publicCode: "CARD_INTAKE_PAUSED" });
  }
}

export function cardProcessingSettings(options) {
  return { outpaint: options?.outpaint !== false, autoCenter: options?.autoCenter === true };
}

export async function admitParticipantCard(db, adminTest = false) {
  // Read after acquiring the lock so settings updates and new cards are ordered.
  await db.lock(cardIntakeLock, true);
  const { data } = await db.get("SELECT data FROM settings WHERE id=1");
  const config = JSON.parse(data);
  if (!adminTest) checkCardIntake(config);
  return config;
}

export function cardWindowOpen(config, now = Date.now()) {
  const phase = phaseAt(config, now);
  return config.preview || (phase >= 6 && phase < 13);
}

// Only for verified administrators. This never changes the participant window.
export function adminCardWindowOpen(config, now = Date.now()) {
  return phaseAt(config, now) !== 13 || config.cardAdminAfterLive === true;
}

function generationLimit(value) {
  const limit = Number(value ?? 0);
  if (!Number.isSafeInteger(limit) || limit < 0 || limit > 100000) throw Error("Проверьте MTS_CARD_GENERATION_LIMIT");
  return limit;
}

export function cardGenerationPolicy(env, accounts) {
  const codex = env.MTS_CARD_PROVIDER === "codex";
  const limit = generationLimit(env.MTS_CARD_GENERATION_LIMIT);
  return {
    limit: codex && limit === 0 ? null : limit,
    enabled: accounts && (codex || (limit > 0 && env.MTS_CARD_GENERATION_ENABLED === "1")),
  };
}

function png(data, limit = cardFileLimit) {
  if (!Buffer.isBuffer(data) || data.length < 33 || data.length > limit ||
      data.subarray(0, 8).toString("hex") !== "89504e470d0a1a0a" ||
      data.subarray(12, 16).toString("ascii") !== "IHDR") return null;
  const width = data.readUInt32BE(16);
  const height = data.readUInt32BE(20);
  return width >= 32 && height >= 32 && width <= 2048 && height <= 2048 ? { width, height } : null;
}

export function packCardGeneration(photo, mask = null) {
  const size = png(photo);
  check(size, "Нужно фото в PNG до 3 МБ", 422);
  if (mask !== null) {
    const maskSize = png(mask);
    check(maskSize && size.width === maskSize.width && size.height === maskSize.height &&
      photo.length + mask.length <= cardFileLimit, "Нужны фото и маска одного размера, вместе до 3 МБ", 422);
  }
  const header = Buffer.alloc(4);
  header.writeUInt32BE(photo.length);
  return Buffer.concat(mask === null ? [header, photo] : [header, photo, mask]);
}

export function cardGenerationInput(body, photoOnly = false) {
  const decode = (value) => {
    check(typeof value === "string" && value.length <= cardRequestLimit &&
      /^data:image\/png;base64,[A-Za-z0-9+/]+={0,2}$/.test(value), "Нужны обработанное фото и маска в PNG", 422);
    return Buffer.from(value.slice(22), "base64");
  };
  check(body?.consent === true, "Подтверди согласие на обработку фото", 422);
  const mask = body.mask === undefined && photoOnly ? null : decode(body.mask);
  return packCardGeneration(decode(body.photo), mask);
}

function unpackCardGeneration(source) {
  const end = source.readUInt32BE(0) + 4;
  return { photo: source.subarray(4, end), mask: end < source.length ? source.subarray(end) : null };
}

async function counts(db) {
  if (!db.pg) return { waiting: 0, running: 0, reserved: 0, spent: 0, uncertain: 0, ready: 0, failed: 0, stored: 0 };
  const row = await db.get(`SELECT
    COUNT(*) FILTER (WHERE state='queued') AS waiting,
    COUNT(*) FILTER (WHERE state='processing') AS running,
    COUNT(*) FILTER (WHERE NOT admin_test AND state IN ('queued','processing')) AS reserved,
    COUNT(*) FILTER (WHERE NOT admin_test AND charge='spent') AS spent,
    COUNT(*) FILTER (WHERE NOT admin_test AND charge='uncertain') AS uncertain,
    COUNT(*) FILTER (WHERE state='ready') AS ready,
    COUNT(*) FILTER (WHERE state='failed') AS failed,
    COUNT(*) FILTER (WHERE result IS NOT NULL) AS stored
    FROM card_generation_jobs`);
  return Object.fromEntries(Object.entries(row).map(([field, value]) => [field, Number(value)]));
}

export async function cardGenerationStats(db, limit, provider) {
  const { waiting, running, reserved, spent, uncertain, ready, failed } = await counts(db);
  const recent = db.pg ? await db.get(`SELECT
    (SELECT AVG(finished_at-started_at) FROM card_generation_jobs
      WHERE state='ready' AND provider=? AND finished_at>=?) AS avg_ms,
    (SELECT COUNT(*) FROM card_generation_jobs WHERE cleanup_at IS NOT NULL) AS pending`,
  provider, Date.now() - 86400000) : null;
  return { limit, remaining: limit === null ? null : Math.max(0, limit - spent - uncertain - reserved),
    avgMs: recent?.avg_ms == null ? null : Math.round(Number(recent.avg_ms)), cleanupPending: Number(recent?.pending ?? 0),
    reserved, waiting, running, spent, uncertain, ready, failed };
}

export async function cardCodexUsage(db, profile, now = Date.now()) {
  if (!db.pg || typeof profile !== "string" || !uuid.test(profile)) return null;
  const { jobs, measured, tokens, ready, p95 } = await db.get(`SELECT count(*) AS jobs,
    count(codex_tokens) AS measured, sum(codex_tokens) AS tokens,
    count(*) FILTER (WHERE state='ready') AS ready,
    percentile_disc(0.95) WITHIN GROUP (ORDER BY finished_at-created) FILTER (WHERE state='ready') AS p95
    FROM card_generation_jobs WHERE codex_profile=? AND finished_at>=?`, profile, now - 86400000);
  return { jobs: Number(jobs), measured: Number(measured), tokens: tokens == null ? null : Number(tokens),
    ready: Number(ready), p95Ms: p95 == null ? null : Number(p95) };
}

async function estimateGenerationMs(db, profile, now, provider) {
  const portrait = provider === "comfyui";
  if (!portrait && (typeof profile !== "string" || !uuid.test(profile))) return { serviceMs: initialGenerationMs, samples: 0, observed: false };
  const { samples, p95 } = await db.get(`SELECT count(*) AS samples,
    percentile_disc(0.95) WITHIN GROUP (ORDER BY duration) AS p95 FROM (
      SELECT finished_at-started_at AS duration FROM card_generation_jobs
      WHERE ${portrait ? "provider=?" : "codex_profile=?"} AND state='ready' AND started_at IS NOT NULL AND finished_at>=?
      ORDER BY finished_at DESC LIMIT 50
    ) recent`, portrait ? provider : profile, now - 30 * 60 * 1000);
  const observed = Number(samples) >= 5 && Number(p95) > 0;
  return { serviceMs: observed ? Number(p95) : initialGenerationMs, samples: Number(samples), observed };
}

const selected = "id,state,reason,expires,created,started_at,finished_at,admin_test,charge,layout,card_entry,provider";
async function view(db, row, now = Date.now()) {
  const expiresAt = Number(row.expires);
  const expired = row.reason === "expired" || (["ready", "queued"].includes(row.state) && expiresAt <= now);
  const state = expired ? "expired" : row.state;
  const created = Number(row.created);
  const started = row.started_at == null ? null : Number(row.started_at);
  const finished = row.finished_at == null ? null : Number(row.finished_at);
  const position = state === "queued" ? 1 + Number((await db.get(`SELECT count(*) n FROM card_generation_jobs
    WHERE state='queued' AND provider=? AND expires>? AND (created,id)<(?,?)`, row.provider, now, created, row.id)).n) : null;
  const savedCard = row.card_entry == null ? null : await db.get("SELECT data FROM entries WHERE id=? AND kind='cards'", row.card_entry);
  return {
    id: row.id, state, mode: row.provider === "comfyui" ? (row.layout?.mode ?? "portrait") : "clothing",
    reason: expired ? "expired" : row.reason, expiresAt, position, adminTest: row.admin_test,
    waitMs: started != null ? Math.max(0, started - created) : state === "queued" ? Math.max(0, now - created) : null,
    generationMs: started != null && (state === "processing" || finished != null)
      ? Math.max(0, (finished ?? now) - started) : null,
    retryable: row.state === "failed" && row.charge === "none", layout: row.layout,
    cardId: row.card_entry == null ? null : Number(row.card_entry),
    ...(savedCard && JSON.parse(savedCard.data).hidden ? { cardHidden: true } : {}),
  };
}

export async function cardLimitResetAt(db, author) {
  const { reset } = await db.get("SELECT max(created) AS reset FROM events WHERE author=? AND name='cardLimitReset'", author);
  return Number(reset) || 0;
}

export async function cardEntriesRemaining(db, author, reset) {
  reset ??= await cardLimitResetAt(db, author);
  const created = db.pg
    ? "COALESCE(data::jsonb->>'generationCreated',data::jsonb->>'created')::bigint"
    : "COALESCE(json_extract(data,'$.generationCreated'),json_extract(data,'$.created'))";
  const { n } = reset
    ? await db.get(`SELECT count(*) AS n FROM entries WHERE kind='cards' AND author=? AND ${created}>?`, author, reset)
    : await db.get("SELECT count(*) AS n FROM entries WHERE kind='cards' AND author=?", author);
  return Math.max(0, cardPhotoLimit - Number(n));
}

export async function cardPhotosRemaining(db, author, reset) {
  reset ??= await cardLimitResetAt(db, author);
  const { n } = await db.get("SELECT count(*) AS n FROM card_generation_jobs WHERE author=? AND NOT admin_test AND charge<>'none' AND created>?", author, reset);
  return Math.max(0, cardPhotoLimit - Number(n));
}

export async function currentCardGeneration(db, author, adminTest, now = Date.now()) {
  const row = await db.get(`SELECT ${selected} FROM card_generation_jobs
    WHERE author=? AND admin_test=? AND card_entry IS NULL AND (state='processing' OR (state IN ('queued','ready') AND expires>?))
    ORDER BY created DESC,id DESC LIMIT 1`, author, adminTest, now);
  return row ? view(db, row, now) : null;
}

export async function reserveCardGeneration(db, {
  author, source, limit, adminTest = false, requestId, layout = {}, retry = false, capacity, now = Date.now(), provider = "codex",
}) {
  const portrait = provider === "comfyui";
  check(db.pg && (adminTest || limit === null || limit > 0), "Обработка фото пока недоступна", 503);
  if (adminTest || portrait) check(typeof requestId === "string" && uuid.test(requestId), "Нужен идентификатор задания", 422);
  const reset = adminTest ? 0 : await cardLimitResetAt(db, author);
  now = Math.max(now, reset + 1);
  const identity = adminTest ? "test/" + requestId : "card/" + layout.bg + "/" + layout.tx + (reset ? "/reset/" + reset : "");
  const prefix = !portrait ? "" : layout.mode === "postcard"
    ? `postcard/mts-2027-v1/${layout.bg}/${layout.tx}/${layout.outpaint}/${layout.autoCenter}/`
    : `portrait/${layout.bg}/${layout.tx}/`;
  const inputHash = createHash("sha256").update(prefix + identity + "/").update(source).digest("hex");
  await db.lock(admissionLock);
  if (portrait) {
    const receipt = await db.get("SELECT job_id,input_hash FROM card_portrait_requests WHERE author=? AND request_id=?",
      author, requestId);
    if (receipt) {
      check(receipt.input_hash === inputHash, "Данные повторного запроса отличаются", 409);
      return cardGenerationStatus(db, author, receipt.job_id);
    }
  }
  const remember = async id => {
    if (portrait) await db.run(`INSERT INTO card_portrait_requests(author,request_id,input_hash,job_id)
      VALUES(?,?,?,?)`, author, requestId, inputHash, id);
  };
  const previous = await db.get(`SELECT ${selected} FROM card_generation_jobs WHERE author=? AND input_hash=?`, author, inputHash);
  if (previous && !(retry && previous.state === "failed" && previous.charge === "none")) {
    await remember(previous.id);
    return view(db, previous, now);
  }
  const mode = adminTest ? "admin" : "participant";
  const admission = { audience: mode };
  const requireCapacity = (allowed, message, http, publicCode, retryAfter) => {
    if (!allowed) throw Object.assign(Error(message), { http, publicCode, retryAfter, cardAdmission: admission });
  };
  const active = await db.get("SELECT 1 FROM card_generation_jobs WHERE author=? AND state IN ('queued','processing') LIMIT 1", author);
  requireCapacity(!active, "Предыдущее фото ещё обрабатывается", 409, "CARD_REQUEST_ACTIVE");
  if (!adminTest) requireCapacity(await cardPhotosRemaining(db, author, reset) > 0, "Твои 5 генераций уже использованы", 429, "CARD_PHOTO_LIMIT");
  const { waiting, running, reserved, spent, uncertain, stored } = await counts(db);
  Object.assign(admission, { waiting, running, stored });
  if (!adminTest && limit !== null)
    requireCapacity(limit > spent + uncertain + reserved, "Лимит генераций закончился", 429, "CARD_CAMPAIGN_LIMIT");
  requireCapacity(waiting < queueCapacity && waiting + running + stored < mediaCapacity,
    "В очереди пока нет места. Попробуй чуть позже.", 429, "CARD_QUEUE_FULL");
  if (capacity) {
    admission.slots = capacity.slots;
    requireCapacity(capacity.slots > 0, "Обработка фото временно недоступна. Попробуй чуть позже.", 503, "CARD_PROVIDER_DOWN");
    if (portrait) {
      const unresolved = await db.get(`SELECT 1 FROM card_generation_jobs WHERE provider='comfyui'
        AND state='processing' AND (reason='provider_unknown' OR started_at<=?) LIMIT 1`, now - portraitDeadlineMs);
      requireCapacity(!unresolved, "Проверяем результат предыдущего задания. Попробуй позже.",
        503, "CARD_PROVIDER_BUSY", 15);
    }
    const estimate = await estimateGenerationMs(db, capacity.profile, now, provider);
    const ahead = Number((await db.get("SELECT count(*) n FROM card_generation_jobs WHERE provider=? AND state IN ('queued','processing')", provider)).n);
    const waves = Math.ceil((ahead + 1) / capacity.slots);
    const forecastMs = waves * estimate.serviceMs + deliveryBufferMs;
    Object.assign(admission, estimate, { forecastMs });
    requireCapacity(forecastMs <= maxForecastMs, "По текущей нагрузке открытка займёт больше пяти минут. Попробуй чуть позже.",
      429, "CARD_WAIT_LIMIT", Math.min(60, Math.ceil(estimate.serviceMs / 1000)));
  }
  // A deliberate retry after a confirmed failure needs a new external UUID.
  // Keep the failed job addressable while freeing the input's unique key.
  if (previous) await db.run("UPDATE card_generation_jobs SET input_hash=? WHERE id=?",
    createHash("sha256").update("retired/" + previous.id).digest("hex"), previous.id);
  const row = await db.get(`INSERT INTO card_generation_jobs
    (id,author,input_hash,state,created,expires,source,admin_test,layout,provider)
    VALUES (?,?,?,'queued',?,?,?,?,?::jsonb,?) RETURNING ${selected}`,
  randomUUID(), author, inputHash, now, now + queueLifetime, source, adminTest, JSON.stringify(layout), provider);
  await remember(row.id);
  return { ...await view(db, row, now), queued: true, admission };
}

export async function cardGenerationStatus(db, author, id) {
  check(db.pg && uuid.test(id), "Задание недоступно", 404);
  const row = await db.get(`SELECT ${selected} FROM card_generation_jobs WHERE id=? AND author=?`, id, author);
  check(row, "Задание недоступно", 404);
  return view(db, row);
}

export async function cardGenerationImage(db, author, id, now = Date.now()) {
  check(db.pg && uuid.test(id), "Изображение недоступно", 404);
  const row = await db.get(`SELECT result, (provider='comfyui' AND layout->>'mode'='postcard') AS postcard
    FROM card_generation_jobs WHERE id=? AND author=? AND expires>? AND state='ready'`,
    id, author, now);
  check(row?.result, "Изображение недоступно", 404);
  return row;
}

export async function cardGenerationForSave(db, author, id, admin, now = Date.now()) {
  check(db.pg && typeof id === "string" && uuid.test(id), "Открытка недоступна", 404);
  const row = await db.get(`SELECT card_entry,created,expires,state,layout,(result IS NOT NULL) AS has_result,
    CASE WHEN provider='comfyui' AND layout->>'mode'='postcard' THEN result END AS postcard FROM card_generation_jobs
    WHERE id=? AND author=? AND (NOT admin_test OR ?)`, id, author, admin);
  check(row?.card_entry || row?.state === "ready" && row.has_result && Number(row.expires) > now,
    "Срок хранения фото истёк. Создай открытку заново.", 410);
  return row;
}

export async function pruneCardGenerations(db, now = Date.now()) {
  const queued = await db.run(`UPDATE card_generation_jobs SET state='failed', reason='expired', source=NULL, finished_at=?
    WHERE state='queued' AND expires<=?`, now, now);
  const leases = await db.run(`UPDATE card_generation_jobs SET state='failed',
    reason=CASE WHEN provider='comfyui' THEN 'provider_unknown' ELSE 'provider_timeout' END, charge='uncertain',
    source=NULL, lease_until=NULL, lease_id=NULL, finished_at=?
    WHERE state='processing' AND lease_until<=? AND (provider_id IS NULL OR expires<=?)`, now, now, now);
  const images = await db.run("UPDATE card_generation_jobs SET result=NULL WHERE result IS NOT NULL AND expires<=?", now);
  return { expired_queue: queued.changes, expired_lease: leases.changes, expired_image: images.changes };
}

export function reportCardCleanup(metrics, changed) {
  for (const [result, count] of Object.entries(changed)) {
    if (!count) continue;
    metrics?.inc("card_cleanup_" + result, count);
    console.log(JSON.stringify({ event: "card_cleanup", result, count }));
  }
}

async function leaseJobs(store, concurrency, now, provider) {
  return store.transaction(false, async (db) => {
    await db.lock(admissionLock);
    const cleaned = await pruneCardGenerations(db, now);
    const active = await db.get(`SELECT count(*) AS n FROM card_generation_jobs
      WHERE provider=? AND state='processing' AND (lease_until>? OR retry_at>?)`, provider, now, now);
    const slots = Math.max(0, (provider === "comfyui" ? 1 : concurrency) - Number(active.n));
    if (!slots) return { jobs: [], cleaned };
    const jobs = await db.all(`WITH next AS (
      SELECT id,provider_id AS previous_id FROM card_generation_jobs
      WHERE provider=? AND (retry_at IS NULL OR retry_at<=?) AND
        (state='queued' OR (state='processing' AND provider_id IS NOT NULL AND lease_until<=?))
      ORDER BY (state='processing') DESC,created,id LIMIT ? FOR UPDATE SKIP LOCKED
    )
    UPDATE card_generation_jobs j SET state='processing', lease_id=?, lease_until=?, started_at=COALESCE(j.started_at,?),
      retry_at=NULL, provider_id=CASE WHEN j.provider='comfyui' THEN j.id::text ELSE j.provider_id END
    FROM next WHERE j.id=next.id RETURNING j.id,j.lease_id,j.source,next.previous_id AS provider_id,
      j.accepted_at,j.created,j.started_at,j.admin_test,j.layout`,
    provider, now, now, slots, randomUUID(), now + (provider === "comfyui" ? portraitLeaseMs : leaseLifetime), now);
    return { jobs, cleaned };
  });
}

export const generationError = (reason, charge = "none") => Object.assign(Error(reason), { generationReason: reason, charge });

// A worker can stop before its first PUT. Renew a short lease while it is alive
// so another worker can check the UUID within the original five-minute window.
async function renderPortrait(store, job, render, source, options) {
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  const renew = setInterval(async () => {
    try {
      const result = await store.transaction(false, db => db.run(`UPDATE card_generation_jobs SET lease_until=?
        WHERE id=? AND lease_id=? AND lease_until>?`, Date.now() + portraitLeaseMs, job.id, job.lease_id, Date.now()));
      if (!result.changes) controller.abort();
    } catch { controller.abort(); }
  }, portraitLeaseMs / 3);
  try {
    return await render(source, { ...options, signal });
  } finally {
    clearInterval(renew);
    if (signal.aborted) {
      await store.transaction(false, db => db.run(
        "UPDATE card_generation_jobs SET lease_until=? WHERE id=? AND lease_id=?", Date.now(), job.id, job.lease_id));
    }
  }
}

export async function processCardGenerations({ store, render, metrics, concurrency = defaultCardConcurrency, signal, provider = "codex" }) {
  if (signal?.aborted) return 0;
  const portrait = provider === "comfyui";
  const { jobs, cleaned } = await leaseJobs(store, concurrency, Date.now(), provider);
  reportCardCleanup(metrics, cleaned);
  await Promise.all(jobs.map(async (job) => {
    const started = Number(job.started_at);
    const report = (step, outcome, details) => stage(metrics, operation, step, outcome,
      { jobId: job.id, audience: job.admin_test ? "admin" : "participant", ...details });
    if (!job.provider_id) report("queue", "dequeued", { durationMs: started - Number(job.created) });
    else report("queue", "resumed", { providerId: job.provider_id });
    const record = async (providerId, profile = null) => {
      await store.transaction(false, async (db) => {
        const { changes } = await db.run(`UPDATE card_generation_jobs SET provider_id=?,codex_profile=?,
          accepted_at=COALESCE(accepted_at,?) WHERE id=? AND lease_id=?`,
          providerId, typeof profile === "string" && uuid.test(profile) ? profile : null, Date.now(), job.id, job.lease_id);
        if (!changes) throw generationError("provider_timeout", "uncertain");
      });
      report("provider", "accepted", { providerId, durationMs: Date.now() - started });
    };
    let result, reason = null, charge, tokens = null;
    const recordTokens = (value) => {
      if (Number.isSafeInteger(value) && value >= 0 && value <= 1000000000) tokens = value;
    };
    try {
      const source = job.source && unpackCardGeneration(job.source);
      const compose = source && (async (edited, trimRegion) => {
        if (!png(edited)) throw generationError("invalid_result", "spent");
        const mergeStarted = performance.now();
        const output = source.mask ? mergeCardClothing(source, edited, trimRegion) : removeCardBackdrop(edited);
        const image = await output.catch((error) => {
          const reason = ["CARD_MASK_MISMATCH", "CARD_BACKDROP_INVALID"].includes(error?.code) ? "mask_mismatch" : "invalid_result";
          report("merge", "failed", { reason, missingPercent: error?.missingPercent,
            durationMs: Math.round(performance.now() - mergeStarted) });
          throw generationError(reason, "spent");
        });
        if (!png(image, cardResultLimit)) throw generationError("invalid_result", "spent");
        report("merge", "ok", { durationMs: Math.round(performance.now() - mergeStarted), resultBytes: image.length });
        return image;
      });
      const options = {
        jobId: job.id, providerId: job.provider_id, record, recordTokens, report, signal, compose,
        layout: job.layout,
        startedAt: started, accepted: job.accepted_at != null,
        reconcile: portrait && Date.now() >= started + portraitDeadlineMs,
        allowOutpaint: !portrait && cardProcessingSettings(job.layout).outpaint,
      };
      const rendered = portrait ? await renderPortrait(store, job, render, source, options) : await render(source, options);
      const composed = rendered?.composed === true;
      result = composed ? rendered.image : rendered;
      if (compose && !composed) result = await compose(result);
      if (portrait && job.layout?.mode === "postcard") {
        if (!composed || !Buffer.isBuffer(result) || result.length < 16 || result.length > cardFileLimit ||
            result.readUIntBE(0, 3) !== 0xffd8ff) throw generationError("invalid_result", "spent");
      } else if (!png(result, composed || compose ? cardResultLimit : cardFileLimit)) throw generationError("invalid_result", "spent");
      charge = "spent";
    } catch (error) {
      if (signal?.aborted) return;
      if (portrait && (error?.generationReason === "provider_unknown" || !error?.generationReason)) {
        // Resolve ambiguous deliveries by polling the original UUID. No more PUTs
        // after the initial deadline. Retain the source only for a bounded recovery.
        const now = Date.now();
        if (now < started + portraitRecoveryMs) {
          await store.transaction(false, db => db.run(`UPDATE card_generation_jobs SET
            lease_until=?, retry_at=?, reason='provider_unknown', expires=LEAST(expires,?) WHERE id=? AND lease_id=?`,
          now, now + 15000, started + portraitRecoveryMs, job.id, job.lease_id));
          report("reconcile", "deferred", { reason: "provider_unknown" });
          return;
        }
      }
      if (error?.requeue && !job.provider_id && !portrait) {
        const retryAt = Date.now() + 5000 + Math.floor(Math.random() * 5000);
        const updated = await store.transaction(false, (db) => db.run(`UPDATE card_generation_jobs SET
          state='queued', started_at=NULL, lease_until=NULL, lease_id=NULL, retry_at=?
          WHERE id=? AND lease_id=? AND provider_id IS NULL`, retryAt, job.id, job.lease_id));
        if (updated.changes) report("queue", "deferred", { reason: "provider_busy", retryAt });
        return;
      }
      reason = reasons.has(error?.generationReason) ? error.generationReason : portrait ? "provider_unknown" : "provider_timeout";
      charge = error?.charge ?? "uncertain";
      result = null;
    }
    const finished = Date.now();
    const saved = await store.transaction(false, async (db) => {
      const updated = await db.run(`UPDATE card_generation_jobs SET state=?, reason=?, charge=?, result=?,
        source=NULL, lease_id=NULL, lease_until=NULL, expires=?, finished_at=?, codex_tokens=COALESCE(?,codex_tokens),
        cleanup_at=?
        WHERE id=? AND lease_id=?`,
      result ? "ready" : "failed", reason, charge, result ?? null, finished + resultLifetime, finished, tokens,
      portrait && result ? finished : null, job.id, job.lease_id);
      return updated.changes > 0;
    });
    if (saved) {
      report("generation", result ? "ok" : "failed", { reason, charge, tokens, durationMs: finished - started });
      report("time_to_result", result ? "ok" : "failed", { durationMs: finished - Number(job.created) });
    } else report("generation", "lease_lost", {});
  }));
  return jobs.length;
}

export function startCardGenerationWorker(options) {
  const controller = new AbortController();
  // Keep independent batches in flight. PostgreSQL enforces the limit across processes.
  const batches = new Set();
  const tick = () => {
    if (batches.size >= (options.concurrency ?? defaultCardConcurrency)) return;
    const batch = processCardGenerations({ ...options, signal: controller.signal })
      .catch((error) => {
        options.metrics?.inc("card_generation_worker_errors");
        const code = /^[0-9A-Z_]{1,32}$/.test(error?.code ?? "") ? error.code : "WORKER_ERROR";
        console.error(JSON.stringify({ event: "card_generation_worker_error", code }));
      })
      .finally(() => batches.delete(batch));
    batches.add(batch);
  };
  const timer = setInterval(tick, 1000);
  tick();
  return {
    async close() {
      clearInterval(timer);
      controller.abort();
      await Promise.allSettled(batches);
    },
  };
}
