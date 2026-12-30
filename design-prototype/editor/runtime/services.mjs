import pg from "pg";
import { Redis } from "ioredis";
import { Registry, Gauge, Counter, Histogram, collectDefaultMetrics } from "@prometheus-io/client";
import { createServer } from "node:http";
import { limiter } from "./admission.mjs";

export function instrumentation(role) {
  const registry = new Registry();
  registry.setDefaultLabels({ role });
  collectDefaultMetrics({ register: registry });
  const operations = new Counter({ name: "mts_operation_total", help: "Operation stages and outcomes",
    labelNames: ["operation", "stage", "result"], registers: [registry] });
  const operationTime = new Histogram({ name: "mts_operation_seconds", help: "Operation stage latency in seconds",
    labelNames: ["operation", "stage"], buckets: [.01, .05, .1, .2, .5, 1, 2, 5, 10, 30, 60, 120, 180, 240, 300, 600], registers: [registry] });
  const transferBytes = new Counter({ name: "mts_transfer_bytes_total", help: "HTTP media transfer bytes",
    labelNames: ["operation", "direction"], registers: [registry] });
  const series = new Map();
  function metric(Kind, key) {
    if (!series.has(key)) series.set(key, new Kind({
      name: "mts_" + key, help: key.replaceAll("_", " "), registers: [registry],
      ...(Kind === Histogram ? { buckets: [.005, .01, .025, .05, .1, .2, .3, .5, 1, 2, 5, 10, 30, 60] } : {}),
    }));
    return series.get(key);
  }
  return {
    registry, set: (k, n) => metric(Gauge, k).set(n),
    observe: (k, n) => metric(Histogram, k).observe(n),
    inc: (k, count = 1) => metric(Counter, k + "_total").inc(count),
    bytes: (operation, direction, size) => transferBytes.inc({ operation, direction }, size),
    stage(operation, step, result, durationMs) {
      operations.inc({ operation, stage: step, result });
      if (Number.isFinite(durationMs) && durationMs >= 0 && result !== "started")
        operationTime.observe({ operation, stage: step }, durationMs / 1000);
    },
  };
}

export async function connect(role, databaseUrl, redisUrl) {
  if (!databaseUrl || !redisUrl) throw Error("Нет конфигурации сервисов");
  const metrics = instrumentation(role);
  // PostgreSQL returns int8 as text. Counts, timestamps and cursors have a numeric HTTP contract.
  const pool = new pg.Pool({
    connectionString: databaseUrl, max: { api: 20, gateway: 10, relay: 2, worker: 6, "card-worker": 4 }[role],
    types: { getTypeParser(oid, format) {
      if (oid !== 20 || format === "binary") return pg.types.getTypeParser(oid, format);
      return (text) => {
        const value = Number(text);
        if (!Number.isSafeInteger(value)) throw RangeError("bigint exceeds safe integer");
        return value;
      };
    } },
    application_name: "mts-" + role, connectionTimeoutMillis: 2500,
    statement_timeout: 8000, idle_in_transaction_session_timeout: 10000, lock_timeout: 3000,
  });
  pool.on("error", () => metrics.inc("pg_errors"));
  const redis = new Redis(redisUrl, {
    lazyConnect: true, enableOfflineQueue: false, maxRetriesPerRequest: 1,
    commandTimeout: 1500, connectTimeout: 3000, retryStrategy: (n) => Math.min(5000, n * 250),
  });
  redis.on("error", () => metrics.inc("redis_errors"));
  try {
    await redis.connect();
    const { rows } = await pool.query("SELECT current_user FROM runtime_state WHERE id=1");
    if (rows[0]?.current_user !== "mts_app") throw Error("Нужна роль приложения");
  } catch (error) {
    redis.disconnect();
    await pool.end();
    throw error;
  }
  return { pool, redis, metrics, ...limiter(redis, metrics),
    async close() { redis.disconnect(); await pool.end(); } };
}

function cardDiagnostics(pool, metrics, concurrency, bridge, codexSlots = concurrency) {
  const queue = new Gauge({ name: "mts_card_queue_jobs", help: "Card jobs by queue state and audience",
    labelNames: ["state", "audience"], registers: [metrics.registry] });
  const oldest = new Gauge({ name: "mts_card_queue_oldest_seconds", help: "Age of oldest card job in state",
    labelNames: ["state", "audience"], registers: [metrics.registry] });
  if (Number.isInteger(concurrency)) metrics.set("card_worker_slots", concurrency);
  return async () => {
    const now = Date.now();
    const [stats, capacity] = await Promise.all([
      pool.query(`
        SELECT admin_test,
          count(*) FILTER (WHERE state='queued') AS queued,
          count(*) FILTER (WHERE state='queued' AND retry_at>$1) AS deferred,
          count(*) FILTER (WHERE state='processing') AS processing,
          count(*) FILTER (WHERE state='processing' AND lease_until<=$1) AS expired_lease,
          count(*) FILTER (WHERE state='ready' AND expires>$1) AS ready_unsaved,
          count(*) FILTER (WHERE state='ready' AND expires<=$1) AS expired_image,
          min(created) FILTER (WHERE state='queued') AS queued_at,
          min(started_at) FILTER (WHERE state='processing') AS processing_at,
          min(finished_at) FILTER (WHERE state='ready' AND expires>$1) AS ready_unsaved_at
        FROM card_generation_jobs
        WHERE state IN ('queued','processing')
           OR (state='ready' AND card_entry IS NULL AND result IS NOT NULL)
        GROUP BY admin_test`, [now]),
      bridge ? bridge.call("/capacity", { signal: AbortSignal.timeout(2000) })
        .then((response) => response.ok ? response.json() : null).catch(() => null) : null,
    ]);
    for (const admin of [false, true]) {
      const audience = admin ? "admin" : "participant";
      const row = stats.rows.find((entry) => entry.admin_test === admin) ?? {};
      for (const state of ["queued", "deferred", "processing", "expired_lease", "ready_unsaved", "expired_image"]) {
        queue.set({ audience, state }, Number(row[state] ?? 0));
      }
      for (const state of ["queued", "processing", "ready_unsaved"]) {
        const since = row[state + "_at"];
        oldest.set({ audience, state }, since == null ? 0 : Math.max(0, now - Number(since)) / 1000);
      }
    }
    if (!bridge) return;
    const reachable = Number.isInteger(capacity?.slots) && capacity.slots >= 0 && capacity.slots <= 30;
    metrics.set("card_bridge_up", Number(reachable));
    metrics.set("card_effective_slots", reachable ? Math.min(capacity.slots, codexSlots) : 0);
    for (const field of ["running", "memory_bytes", "memory_limit_bytes"]) {
      const value = reachable ? capacity[field] : null;
      metrics.set("card_bridge_" + field, Number.isSafeInteger(value) && value >= 0 ? value : NaN);
    }
  };
}

export function diagnostics({ pool, redis, metrics }, role, { cardConcurrency, cardBridge, codexSlots } = {}) {
  const updateCards = role === "card-worker" ? cardDiagnostics(pool, metrics, cardConcurrency, cardBridge, codexSlots) : null;
  return createServer(async (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    if (req.url === "/health/live") return res.end("ok");
    if (!["/health/ready", "/metrics"].includes(req.url)) {
      res.writeHead(404);
      return res.end();
    }
    try {
      if (req.url === "/health/ready") {
        await Promise.all([pool.query("SELECT cursor FROM runtime_state WHERE id=1"), redis.ping()]);
        return res.end("ok");
      }
      metrics.set("pool_waiting", pool.waitingCount);
      metrics.set("pool_connections", pool.totalCount);
      metrics.set("redis_ready", Number(redis.status === "ready"));
      if (role === "relay") {
        const { rows: [stats] } = await pool.query("SELECT count(*) n, min(created) oldest FROM event_outbox WHERE seq IS NULL");
        metrics.set("outbox_pending", stats.n);
        metrics.set("outbox_oldest_seconds", stats.oldest ? (Date.now() - stats.oldest) / 1000 : 0);
      }
      if (updateCards) await updateCards();
      res.setHeader("Content-Type", metrics.registry.contentType);
      res.end(await metrics.registry.metrics());
    } catch {
      res.writeHead(503);
      res.end("unavailable");
    }
  });
}
