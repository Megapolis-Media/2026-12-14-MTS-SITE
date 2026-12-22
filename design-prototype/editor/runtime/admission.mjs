import { busyMessage } from "../shared.mjs";
import { check, digest } from "./common.mjs";

// Separate capacity for large bodies, analytics, login, snapshots and business writes.
// Shed excess work before opening a database transaction or buffering a request body.
export function admission(metrics, passwords = Number(process.env.MTS_PASSWORD_CONCURRENCY ?? 4)) {
  if (!Number.isInteger(passwords) || passwords < 1 || passwords > 8) throw Error("Проверьте MTS_PASSWORD_CONCURRENCY");
  metrics?.set?.("password_slots", passwords);
  const capacity = { uploads: 3, cardUploads: 8, media: 12, events: 8, mailCallbacks: 4,
    accounts: 12, passwords, chat: 12, interactions: 32, commands: 96, editor: 8, reads: 160 };
  const counts = {};
  // Absorb short bursts without occupying PG connections or starting extra password hashes.
  const queues = { passwords: new Set(), accounts: new Set(), commands: new Set() };
  const maxWaiting = { passwords: 120, accounts: 96, commands: 128 };
  const maxWaitMs = { passwords: 5000, accounts: 2000, commands: 300 };
  function busy(lane) {
    metrics?.inc("rejected_" + lane);
    return Object.assign(Error(busyMessage), { http: 503, publicCode: "ADMISSION_BUSY", retryAfter: 3 });
  }
  function reserve(lane, req) {
    const queue = queues[lane];
    const release = () => {
      const next = queue?.values().next().value;
      if (next) next();
      else counts[lane]--;
    };
    counts[lane] ??= 0;
    if (counts[lane] < capacity[lane]) {
      counts[lane]++;
      return release;
    }
    if (!queue || queue.size >= maxWaiting[lane]) throw busy(lane);
    return new Promise((resolve, reject) => {
      const start = performance.now();
      const finish = () => {
        clearTimeout(timer);
        queue.delete(grant);
        metrics?.set?.("waiting_" + lane, queue.size);
        metrics?.observe?.("wait_" + lane + "_seconds", (performance.now() - start) / 1000);
      };
      const grant = () => {
        finish();
        if (req.destroyed || req.socket?.destroyed) {
          release();
          reject(busy(lane));
        } else resolve(release);
      };
      const timer = setTimeout(() => { finish(); reject(busy(lane)); }, maxWaitMs[lane]);
      queue.add(grant);
      metrics?.set?.("waiting_" + lane, queue.size);
    });
  }
  return (req, laneOverride) => {
    if (laneOverride) return reserve(laneOverride, req);
    const path = req.url;
    const lane = /^\/(?:local|admin)\/media\//.test(path) || path.startsWith("/local/card-generation/image?") ? "media"
      : path === "/local/card-generation" && req.method === "POST" ? "cardUploads"
      : path.startsWith("/admin/") ? "editor" : path === "/local/telemetry" ? "events"
      : path === "/local/event" ? "interactions"
      : path === "/callbacks/unisender" ? "mailCallbacks"
      : /^\/local\/account-(?:login|complete|reset|change)$/.test(path) ? "passwords"
      : path.startsWith("/local/account-") || path === "/local/mail-status" ? "accounts" : path === "/local/state" ? "reads"
      : path === "/local/entry" && !(Number(req.headers["content-length"]) <= 80000) ? "uploads" : "commands";
    return reserve(lane, req);
  };
}

export async function lastChatAt(get, author) {
  const row = await get("SELECT data FROM entries WHERE kind='chat' AND author=? ORDER BY id DESC LIMIT 1", author);
  return row ? Number(JSON.parse(row.data).created) || 0 : 0;
}

// Writes hold the per-author lock, including across simultaneous browser sessions.
export async function admitChat(db, author, mode, metrics) {
  if (mode === "paused") {
    metrics?.inc("chat_paused");
    throw Object.assign(Error("Приём сообщений приостановлен. Чат можно читать."), { http: 409, publicCode: "CHAT_PAUSED" });
  }
  if (mode) {
    const wait = Math.ceil((await lastChatAt(db.get, author) + mode * 1000 - Date.now()) / 1000);
    if (wait > 0) {
      metrics?.inc("chat_slow");
      throw Object.assign(Error("Следующее сообщение можно отправить через " + wait + " с."),
        { http: 429, publicCode: "CHAT_SLOW", retryAfter: wait });
    }
  }
  const limit = Number(process.env.MTS_CHAT_PER_SECOND);
  try {
    await db.rate("chat-broadcast", Number.isSafeInteger(limit) && limit > 0 ? limit : 5, 1000);
  } catch (error) {
    if (error.http !== 429) throw error;
    metrics?.inc("chat_busy");
    throw Object.assign(Error(busyMessage), { http: 429, publicCode: "CHAT_BUSY", retryAfter: 1 });
  }
}

const increment = `
if KEYS[2] then
  local pause = redis.call('PTTL', KEYS[2])
  if pause > 0 then return pause end
end
local hits = redis.call('INCR', KEYS[1])
if hits == 1 then redis.call('PEXPIRE', KEYS[1], ARGV[1]) end
if hits > tonumber(ARGV[2]) then return math.max(1, redis.call('PTTL', KEYS[1])) end
return 0`;

// Throttling reported by the provider applies to all workers. A second
// simultaneous 429 must never shorten a longer pause.
const pauseDispatch = `
if redis.call('PTTL', KEYS[1]) < tonumber(ARGV[1]) then
  redis.call('SET', KEYS[1], '1', 'PX', ARGV[1])
end
return redis.call('PTTL', KEYS[1])`;

const reserveMail = `
-- Short throttles can drain into the queue. During a long provider pause
-- leave existing links and personal quotas intact.
local pause = redis.call('PTTL', KEYS[4])
if pause > 30000 then return -pause end
local wait = math.max(0, redis.call('PTTL', KEYS[1]))
for i = 2, 3 do
  if tonumber(redis.call('GET', KEYS[i]) or '0') >= 5 then
    local ttl = redis.call('PTTL', KEYS[i])
    if ttl < 0 then redis.call('PEXPIRE', KEYS[i], 3600000); ttl = 3600000 end
    wait = math.max(wait, ttl)
  end
end
if wait > 0 then return wait end
redis.call('SET', KEYS[1], '1', 'PX', 60000)
for i = 2, 3 do
  if redis.call('INCR', KEYS[i]) == 1 then redis.call('PEXPIRE', KEYS[i], 3600000) end
end
return 0`;

export function limiter(redis, metrics) {
  const name = (key) => "mts:rate:" + digest(key);
  return {
    async mailRate(address, device) {
      try {
        const wait = Number(await redis.eval(reserveMail, 4, name("mail-cooldown/" + address),
          name("mail-address/" + address), name("mail-device/" + device), name("smtp-pause")));
        if (wait < 0) throw Object.assign(Error("Отправка писем временно приостановлена. Попробуйте позже."),
          { http: 503, publicCode: "MAIL_PROVIDER_BUSY", retryAfter: Math.ceil(-wait / 1000) });
        return Math.ceil(wait / 1000);
      } catch (error) {
        if (error.publicCode === "MAIL_PROVIDER_BUSY") throw error;
        metrics?.inc("rate_unavailable");
        check(false, "Временно недоступно. Повторите позже", 503);
      }
    },
    pauseMail: (ms) => redis.eval(pauseDispatch, 1, name("smtp-pause"), ms),
    async rate(key, max, interval) {
      let wait;
      try {
        const keys = key === "smtp" ? [name(key), name("smtp-pause")] : [name(key)];
        wait = Number(await redis.eval(increment, keys.length, ...keys, interval, max));
      } catch {
        metrics?.inc("rate_unavailable");
        check(false, "Временно недоступно. Повторите позже", 503);
      }
      if (wait > 0) throw Object.assign(Error("Слишком много попыток. Попробуйте позже"),
        { http: 429, retryAfter: Math.ceil(wait / 1000), retryAfterMs: wait });
    },
    forget: (key) => redis.del(name(key)),
  };
}
