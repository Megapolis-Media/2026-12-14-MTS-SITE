import { readFileSync } from "node:fs";
import { participantMail, participantMailBanner } from "../participant-code-mail.mjs";
import { createCipheriv, createDecipheriv, randomBytes, randomUUID } from "node:crypto";
import nodemailer from "nodemailer";
import parseAddresses from "nodemailer/lib/addressparser/index.js";
import { createUniSenderTransport, isRecipientFailure, uniSenderJobId } from "./unisender.mjs";

const limit = (name, fallback, max) => {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isSafeInteger(value) || value < 1 || value > max) throw Error("Проверьте " + name);
  return value;
};
const concurrency = () => limit("MTS_MAIL_CONCURRENCY", 16, 64);
const queueLimit = () => limit("MTS_MAIL_QUEUE_LIMIT", 2000, 100000);
const httpError = (http, message) => Object.assign(Error(message), { http });
const diagnosticsLifetime = 7 * 86400000;

function mailTrace(metrics, job, stage, result, durationMs, fields = {}) {
  metrics.stage?.("mail_" + job.template, stage, result, durationMs);
  console.log(JSON.stringify({ event: "mail_trace", at: new Date().toISOString(), requestId: job.request_id, jobId: job.id,
    template: job.template, attempt: job.attempts, stage, result, durationMs, ...fields }));
}

function secret(key) {
  if (typeof key !== "string" || !/^[0-9a-f]{64}$/i.test(key)) throw Error("Нужен ключ шифрования очереди почты");
  return Buffer.from(key, "hex");
}

// Bind encrypted contents to a single job, including its original recipient session and deadline.
const aad = (job) => Buffer.from([job.id, job.visitor, job.code_hash, job.expires, job.template].join("/"));
function encrypt(key, job, email, message) {
  const iv = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", secret(key), iv);
  cipher.setAAD(aad(job));
  return Buffer.concat([iv, cipher.update(JSON.stringify([email, message])), cipher.final(), cipher.getAuthTag()]);
}
function decrypt(key, job) {
  const data = job.payload;
  const cipher = createDecipheriv("aes-256-gcm", secret(key), data.subarray(0, 12));
  cipher.setAAD(aad(job));
  cipher.setAuthTag(data.subarray(-16));
  return JSON.parse(Buffer.concat([cipher.update(data.subarray(12, -16)), cipher.final()]).toString());
}

// Serialize admission only. Workers never hold this lock while delivering.
export async function assertMailCapacity(client) {
  await client.query("SELECT pg_advisory_xact_lock(hashtext('mts:mail:admission'))");
  const depth = await client.query("SELECT count(*) n FROM mail_jobs WHERE state IN ('queued','sending')");
  if (Number(depth.rows[0].n) >= queueLimit()) throw Object.assign(
    httpError(503, "Очередь писем заполнена. Попробуйте позже"), { publicCode: "MAIL_QUEUE_FULL", retryAfter: 10 });
}

// Called in the same transaction that issues the links or commits the new password.
export async function enqueueMail(client, { visitor, proof, email, message, expires, requestId }, key, reserved = false) {
  const created = Date.now();
  if (expires <= created) throw httpError(409, "Запросите новое письмо");
  const job = { id: randomUUID(), visitor, code_hash: proof, expires, template: message.template };
  const payload = encrypt(key, job, email, message);
  if (!reserved) await assertMailCapacity(client);
  await client.query(`INSERT INTO mail_jobs (id,visitor,code_hash,payload,state,created,expires,due,template,request_id)
    VALUES ($1,$2,$3,$4,'queued',$5,$6,$5,$7,$8)`, [job.id, visitor, proof, payload, created, expires, job.template, requestId]);
  return job.id;
}

export async function mailStatus(client, visitor, id) {
  const unknown = () => httpError(404, "Заявка на отправку письма не найдена");
  if (typeof id !== "string" || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(id)) throw unknown();
  const { rows } = await client.query(
    "SELECT state,reason,expires,provider_status,provider_reason FROM mail_jobs WHERE id=$1 AND visitor=$2 AND template='register'", [id, visitor],
  );
  if (!rows[0]) throw unknown();
  const { state, reason, expires, provider_status: delivery } = rows[0];
  if (reason === "replaced") return { status: "cancelled" };
  if (delivery === "hard_bounced") return { status: "undelivered" };
  if (delivery === "delivered" || delivery === "soft_bounced") return { status: delivery };
  if (delivery === "sent") return { status: "sent" };
  if (delivery === "accepted" && state === "failed" && reason === "unconfirmed") return { status: "sent" };
  if (state === "failed" && isRecipientFailure(rows[0].provider_reason)) return { status: "address_rejected" };
  if (state === "failed" && reason === "unconfirmed") return { status: "unknown" };
  if (state === "sending" || state === "queued")
    return { status: Number(expires) <= Date.now() ? "expired" : "queued", nextCheckAfterSeconds: 2 };
  return { status: state };
}

export function createMailSender(smtpUrl, from, origin) {
  let url;
  try { url = new URL(smtpUrl); } catch { throw Error("Проверьте настройки SMTP"); }
  if (!["smtp:", "smtps:"].includes(url.protocol) || !from) throw Error("Проверьте настройки SMTP");
  // URL options must never enable SMTP debug logging, disable TLS or requeue outside the worker.
  url.search = "";
  const backendId = process.env.MTS_PARTICIPANT_UNISENDER_BACKEND_ID;
  const transport = backendId ? createUniSenderTransport(url, backendId, parseAddresses(from)) : nodemailer.createTransport({
    url: url.href, pool: true, maxConnections: concurrency(), maxRequeues: 0,
    requireTLS: true, connectionTimeout: 10000, greetingTimeout: 10000, socketTimeout: 15000,
    disableFileAccess: true, disableUrlAccess: true,
  });
  const domain = String(from).match(/@([a-z0-9.-]+)>?$/i)?.[1] || "radio.invalid";
  const headers = url.hostname === "smtp.go2.unisender.ru"
    ? { "X-UNISENDER-GO": JSON.stringify({ track_links: 0, track_read: 0 }) } : undefined;
  const banner = readFileSync(participantMailBanner);
  const send = async (email, message, jobId, signal, trace = () => {}) => {
    const prepareStart = performance.now();
    let letter;
    try {
      letter = participantMail(message, origin);
      // Keep file and URL access disabled in the SMTP transport.
      letter.attachments = letter.attachments.map(({ path, ...item }) => ({ ...item, content: banner }));
    } catch (error) {
      trace("configured", "failed", Math.round(performance.now() - prepareStart));
      throw Object.assign(Error("Не удалось собрать письмо", { cause: error }), { mailFailure: "configuration" });
    }
    trace("configured", "ok", Math.round(performance.now() - prepareStart), {
      transport: backendId ? "unisender_api" : "smtp", backendId: backendId ? Number(backendId) : undefined, senderDomain: domain,
    });
    trace("submission", "started", 0);
    const result = await transport.sendMail({
      from, to: { address: email, name: "" }, messageId: "<" + jobId + "@" + domain + ">", signal, headers,
      ...letter,
    });
    if (!result.accepted?.length) throw Error("Письмо не принято");
    const smtpJobId = url.hostname === "smtp.go2.unisender.ru" && typeof result.response === "string"
      ? /\bid=([a-z0-9-]+)\b/i.exec(result.response)?.[1] : null;
    return result.provider ?? { http: null, code: null, jobId: smtpJobId && uniSenderJobId.test(smtpJobId) ? smtpJobId : null };
  };
  send.close = () => transport.close?.();
  return send;
}

// Retry only explicit temporary rejections or failures before submission.
function failure(error) {
  if (error.mailFailure) return error.mailFailure;
  const code = Number(error.responseCode);
  if (code >= 400 && code < 500) return "transient";
  if (code >= 500 && code < 600) return "rejected";
  if (error.command === "CONN" || ["ECONNREFUSED", "EDNS", "EAI_AGAIN", "ENOTFOUND"].includes(error.code ?? error.cause?.code)) return "transient";
  return "unconfirmed";
}

export async function maintain(pool, metrics, now) {
  // A crash between SMTP acceptance and final UPDATE has an uncertain outcome.
  // Leave the job ID for reconciliation instead of blindly resending the email.
  const unconfirmed = await pool.query(`UPDATE mail_jobs SET state='failed', reason='unconfirmed', payload=NULL,finished_at=$1
    WHERE state='sending' AND due<=$1 RETURNING id, request_id, template, attempts, created`, [now]);
  const expired = await pool.query(`UPDATE mail_jobs SET state='expired', reason='timeout', payload=NULL,finished_at=$1
    WHERE state='queued' AND expires<=$1 RETURNING id, request_id, template, attempts, created`, [now]);
  for (const [result, { rows }] of [["unconfirmed", unconfirmed], ["expired", expired]]) {
    for (const job of rows) mailTrace(metrics, job, "worker_result", result, now - Number(job.created));
  }
  const { rows } = await pool.query(`SELECT count(*) n, min(created) oldest FROM mail_jobs
    WHERE state IN ('queued','sending')`);
  metrics.set("mail_depth", Number(rows[0].n));
  metrics.set("mail_oldest_seconds", rows[0].oldest ? Math.max(0, now - Number(rows[0].oldest)) / 1000 : 0);
  const cutoff = now - 86400000;
  for (const [table, condition, before] of [
    ["participant_codes", "expires", now], ["participant_sessions", "expires", now], ["participant_auth_actions", "expires", now],
    ["sessions", "expires", now], ["receipts", "created", cutoff],
    ["mail_jobs", "payload IS NULL AND created", now - diagnosticsLifetime],
  ]) {
    await pool.query(`DELETE FROM ${table} WHERE ctid IN
      (SELECT ctid FROM ${table} WHERE ${condition} < $1 LIMIT 500 FOR UPDATE SKIP LOCKED)`, [before]);
  }
}

export async function startWorker({ pool, key, send, rate, pauseMail, metrics }) {
  secret(key);
  const slots = concurrency(), perSecond = limit("MTS_MAIL_PER_SECOND", 40, 1000);
  const active = new Set();
  let stopped = false, running, cleanupAt = 0, resumeAt = 0;

  function pause(ms) {
    resumeAt = Math.max(resumeAt, Date.now() + ms);
    metrics.set("mail_resume_timestamp_seconds", resumeAt / 1000);
  }

  async function deliver(job) {
    const expires = Number(job.expires);
    let preparedAt = null;
    const trace = (stage, result, durationMs, fields) => {
      if (stage === "configured" && result === "ok") preparedAt = Date.now();
      mailTrace(metrics, job, stage, result, durationMs, fields);
    };
    trace("claimed", "ok", Math.max(0, Date.now() - Number(job.created)));
    async function finish(state, reason = null, delay = 0, provider = {}) {
      const now = Date.now();
      const updated = await pool.query(`WITH updated AS (UPDATE mail_jobs SET state=$2, reason=$3, due=$4,
        attempts=attempts-$5, payload=CASE WHEN $2='queued' THEN payload ELSE NULL END,
        provider_job_id=COALESCE(provider_job_id,$7), provider_http=COALESCE($8,provider_http),
        provider_code=CASE WHEN $8::integer IS NULL THEN provider_code ELSE $9 END,
        provider_reason=CASE WHEN provider_at IS NOT NULL OR $8::integer IS NULL THEN provider_reason ELSE $10 END,
        provider_status=COALESCE(provider_status, CASE WHEN $2='sent' AND $7::text IS NOT NULL THEN 'accepted' END),
        finished_at=CASE WHEN $2='queued' THEN NULL ELSE $11::bigint END,
        recipient_smtp_code=COALESCE($12,recipient_smtp_code)
        WHERE id=$1 AND state='sending' AND attempts=$6 RETURNING id
      ), prepared AS (
        INSERT INTO mail_request_events(request_id,source,status,at,attempt)
        SELECT r.id,'worker','prepared',$13::bigint,$6
        FROM updated JOIN mail_requests r ON r.job_id=updated.id
        WHERE $13::bigint IS NOT NULL AND r.template='register'
        ON CONFLICT DO NOTHING
      )
      SELECT id FROM updated`,
      [job.id, state, reason, now + delay, Number(reason === "throttled"), job.attempts,
        provider.jobId, provider.http, provider.code, provider.reason, now, provider.smtpCode, preparedAt]);
      if (!updated.rowCount) {
        trace("worker_result", "claim_expired", now - Number(job.created));
        return false;
      }
      metrics.inc("mail_" + (state === "queued" ? reason : state));
      trace("worker_result", state, now - Number(job.created), {
        reason, providerJobId: provider.jobId, providerReason: provider.reason,
        providerHttp: provider.http, providerCode: provider.code, smtpCode: provider.smtpCode,
      });
      return true;
    }
    if (job.template === "legacy") return finish("expired", "replaced");
    if (job.template !== "changed") {
      const current = await pool.query("SELECT 1 FROM participant_auth_actions WHERE hash=$1 AND expires>$2",
        [job.code_hash, Date.now()]);
      if (!current.rowCount) return finish("expired", "replaced");
    }
    let email, message;
    try {
      [email, message] = decrypt(key, job);
      if (message.template !== job.template) return finish("failed", "decryption");
    } catch {
      return finish("failed", "decryption");
    }
    try {
      await rate("smtp", perSecond, 1000);
    } catch (error) {
      if (error.http !== 429) metrics.inc("mail_rate_errors");
      const delay = error.retryAfterMs ?? 1000;
      pause(delay);
      return finish("queued", "throttled", delay);
    }
    const remaining = expires - Date.now();
    if (remaining <= 0) return finish("expired", "timeout");
    const submissionStart = performance.now();
    let provider;
    try {
      const signal = AbortSignal.timeout(Math.min(remaining, 30000));
      provider = await send(email, message, job.id, signal, trace);
    } catch (error) {
      const reason = failure(error);
      const smtpCode = Number.isInteger(error.responseCode) && error.responseCode >= 400 && error.responseCode < 600
        ? error.responseCode : undefined;
      const receipt = error.provider ?? { smtpCode };
      trace("submission", reason, Math.round(performance.now() - submissionStart), {
        providerReason: receipt.reason, providerHttp: receipt.http, providerCode: receipt.code, smtpCode,
      });
      const delay = Math.max(error.retryAfterMs || 0, 1000 * 4 ** (job.attempts - 1)) + Math.floor(Math.random() * 500);
      if (receipt.http === 429 || smtpCode === 421 || receipt.reason === "provider_quota") {
        if (receipt.reason === "provider_quota") metrics.inc("mail_provider_quota");
        metrics.inc("mail_provider_throttled");
        pause(delay);
        try { await pauseMail(delay); }
        catch { metrics.inc("mail_rate_errors"); }
      }
      if (reason === "transient" && job.attempts < 4 && Date.now() + delay < expires) {
        return finish("queued", "retry", delay, receipt);
      }
      return finish("failed", reason, 0, receipt);
    }
    trace("submission", "accepted", Math.round(performance.now() - submissionStart), {
      providerJobId: provider?.jobId, providerHttp: provider?.http,
    });
    if (await finish("sent", null, 0, provider)) metrics.observe("mail_seconds", (Date.now() - Number(job.created)) / 1000);
  }

  async function pump() {
    const now = Date.now();
    if (cleanupAt <= now) {
      await maintain(pool, metrics, now);
      cleanupAt = now + 5000;
    }
    if (stopped || active.size >= slots || resumeAt > now) return;
    // Spread the per-second quota across ticks. Redis still enforces the shared ceiling.
    const batch = Math.min(slots - active.size, Math.ceil(perSecond / 10));
    // The single claim statement commits before any external call.
    const { rows } = await pool.query(`UPDATE mail_jobs SET state='sending', attempts=attempts+1, due=$1::bigint+60000
      WHERE id IN (SELECT id FROM mail_jobs WHERE state='queued' AND due<=$1 AND expires>$1
        ORDER BY due,created LIMIT $2 FOR UPDATE SKIP LOCKED) RETURNING *`, [now, batch]);
    for (const job of rows) {
      const task = deliver(job).catch(() => {
        metrics.inc("mail_worker_errors");
        mailTrace(metrics, job, "worker_result", "internal_error", Date.now() - Number(job.created));
      }).finally(() => active.delete(task));
      active.add(task);
    }
  }

  function run() {
    if (!stopped) running ??= pump().finally(() => { running = undefined; });
    return running;
  }
  const timer = setInterval(() => run()?.catch(() => metrics.inc("mail_worker_errors")), 100);
  timer.unref();
  return {
    async tick() { await run(); await Promise.all(active); },
    async close() {
      stopped = true;
      clearInterval(timer);
      await running;
      await Promise.all(active);
      send.close?.();
    },
  };
}
