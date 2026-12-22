import { setImmediate as yieldToIO } from "node:timers/promises";
import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import { authenticate } from "./auth.mjs";
import { postgresQueries } from "./postgres.mjs";
import { channel } from "./relay.mjs";

const maxBuffer = 256 * 1024;
const maxClients = 12000;
const maxReplay = 4096;

function project(payload, identity) {
  const { _author, _reader, ...event } = payload;
  if (_author !== undefined) event.mine = _author === identity.author;
  if (_reader !== undefined && _reader !== identity.reader) delete event.liked;
  return event;
}

// Index private events once per DB page instead of scanning them for every socket.
function group(rows) {
  const audiences = new Map();
  for (const row of rows) {
    if (!audiences.has(row.audience)) audiences.set(row.audience, []);
    audiences.get(row.audience).push(row);
  }
  return audiences;
}

// Most live participants see the same page. Serialize that projection once.
// Authors, voters, private recipients and partial replays use individual projections.
function commonPage(rows, cursor, groups) {
  const events = [], personal = new Set();
  for (const { audience, payload } of rows) {
    if (audience !== "public" && audience !== "participants") continue;
    if (payload._author !== undefined) personal.add(payload._author);
    if (payload._reader !== undefined) personal.add(payload._reader);
    events.push(project(payload, {}));
  }
  const bytes = Buffer.from(JSON.stringify({ type: "batch", cursor, events }));
  return {
    bytes, empty: !events.length,
    matches: ({ id, cursor: from }) => from === cursor - rows.length && !id.admin && id.canParticipate &&
      !personal.has(id.author) && !personal.has(id.reader) && !groups.has("user:" + id.author),
  };
}

const expired = (id) => id.expires != null && Number(id.expires) <= Date.now();

export async function startGateway({ pool, redis, origin, accounts, initialAdmins = new Set(), metrics }) {
  const server = createServer((req, res) => res.writeHead(404).end());
  const wss = new WebSocketServer({
    noServer: true, clientTracking: false, maxPayload: 1024, perMessageDeflate: false,
  });
  const clients = new Set();
  // One ping per socket every 15 s, staggered to avoid a simultaneous wave of pongs.
  const buckets = Array.from({ length: 60 }, () => new Set());
  let nextBucket = 0, pingBucket = 0;
  const { get } = postgresQueries(pool);
  const presence = "mts:presence:" + randomUUID();
  let stopped = false, active, requested = false, joining = 0;
  let nextFanout = 0, pendingWake;

  function reset(client) {
    const { ws } = client;
    if (ws.readyState !== WebSocket.OPEN) return;
    metrics?.inc("ws_resets");
    ws.send('{"type":"reset"}');
    ws.close(4001, "snapshot");
  }

  function deliver(client, groups, cursor, common) {
    const { ws, id } = client;
    if (ws.readyState !== WebSocket.OPEN || client.cursor > cursor || (client.cursor === cursor && client.sent)) return;
    const since = (name) => groups.get(name)?.some(row => Number(row.seq) > client.cursor);
    if (expired(id) || since("revalidate") || (id.revocation && since(id.revocation)) ||
        (id.memberHash && since("revoke:" + id.memberHash))) return reset(client);
    if (common?.matches(client)) return transmit(client, cursor, common.bytes, common.empty);
    const visible = groups.get("public") || [];
    const streams = [visible];
    if (id.admin) streams.push(groups.get("admin"));
    else if (id.canParticipate) {
      streams.push(groups.get("participants"));
      if (id.author) streams.push(groups.get("user:" + id.author));
    }
    const rows = streams.filter(Boolean).flat().filter(row => Number(row.seq) > client.cursor);
    const events = rows.sort((a, b) => a.seq - b.seq).map(row => project(row.payload, id));
    transmit(client, cursor, Buffer.from(JSON.stringify({ type: "batch", cursor, events })), !events.length);
  }

  function transmit(client, cursor, bytes, empty) {
    const { ws } = client;
    const now = Date.now();
    client.cursor = cursor;
    if (empty && now - client.sent < 10000) return;
    if (bytes.length > maxBuffer) return reset(client);
    if (bytes.length + ws.bufferedAmount > maxBuffer ||
        (ws.bufferedAmount && now - client.flushed > 15000)) {
      metrics?.inc("ws_slow_clients");
      ws.terminate();
      return;
    }
    if (!ws.bufferedAmount) client.flushed = now;
    client.sent = now;
    ws.send(bytes, { binary: false }, error => {
      if (error) ws.terminate();
      else client.flushed = Date.now();
    });
  }

  async function catchUp() {
    // Freeze the set before reading the watermark. New subscribers trigger another turn.
    const sockets = [...clients].filter(c => c.ws.readyState === WebSocket.OPEN);
    if (!sockets.length) return;
    const { rows: [state] } = await pool.query("SELECT cursor,floor FROM runtime_state WHERE id=1");
    const high = Number(state.cursor);
    let cursor = high, liveCursor;
    for (const client of sockets) {
      if (expired(client.id) || client.cursor < Number(state.floor) || client.cursor > high ||
          high - client.cursor > maxReplay) reset(client);
      else {
        cursor = Math.min(cursor, client.cursor);
        // A subscriber awaiting its first batch can replay events already handled by this gateway.
        if (client.sent) liveCursor = Math.max(liveCursor ?? client.cursor, client.cursor);
      }
    }
    if (cursor === high) {
      const empty = new Map();
      for (const client of sockets) if (!client.sent) deliver(client, empty, high);
      return;
    }
    while (!stopped && cursor < high) {
      // Keep old history out of the live page. A returning socket must not force
      // thousands of up-to-date clients to rebuild the identical batch individually.
      const until = liveCursor !== undefined && cursor < liveCursor ? liveCursor : high;
      const { rows } = await pool.query(
        "SELECT seq,audience,payload,created FROM event_outbox WHERE seq>$1 AND seq<=$2 ORDER BY seq LIMIT 1024",
        [cursor, until],
      );
      if (!rows.length || Number(rows.at(-1).seq) !== cursor + rows.length) {
        for (const client of sockets) if (client.cursor < high) reset(client);
        return;
      }
      cursor += rows.length;
      const groups = group(rows);
      const common = commonPage(rows, cursor, groups);
      // After a broadcast, let new events accumulate briefly before the next database read.
      if (!common.empty && sockets.length >= 2000 && liveCursor !== undefined && cursor > liveCursor)
        nextFanout = performance.now() + 450;
      for (let i = 0; i < sockets.length; i++) {
        if (i && i % 512 === 0) {
          await yieldToIO();
          if (stopped) return;
        }
        deliver(sockets[i], groups, cursor, common);
      }
      if (metrics && liveCursor !== undefined) {
        const processedAt = Date.now();
        for (const row of rows) {
          if (Number(row.seq) > liveCursor)
            metrics.observe("delivery_seconds", Math.max(0, processedAt - Number(row.created)) / 1000);
        }
      }
    }
  }

  function wake() {
    if (stopped) return;
    if (active) {
      requested = true;
      return;
    }
    const delay = nextFanout - performance.now();
    if (delay > 0) {
      pendingWake ??= setTimeout(() => { pendingWake = null; wake(); }, Math.ceil(delay));
      return;
    }
    requested = false;
    active = catchUp().catch(() => metrics?.inc("ws_read_errors")).finally(() => {
      active = null;
      if (requested) wake();
    });
  }

  server.on("upgrade", async (req, socket, head) => {
    const reject = (status) => {
      const busy = status.startsWith("503");
      if (busy) metrics?.inc("ws_rejected");
      socket.end("HTTP/1.1 " + status + (busy ? "\r\nRetry-After: 3" : "") + "\r\nConnection: close\r\n\r\n");
    };
    socket.on("error", () => socket.destroy());
    if (stopped || joining >= 256 || clients.size + joining >= maxClients) return reject("503 Busy");
    joining++;
    const timeout = setTimeout(() => socket.destroy(), 5000);
    try {
      if (req.headers.origin !== origin || req.headers.host !== new URL(origin).host ||
          req.method !== "GET" || req.url.length > 1024) return reject("403 Forbidden");
      const url = new URL(req.url, origin);
      const admin = url.pathname === "/admin/ws";
      const from = url.searchParams.get("cursor");
      const binding = url.searchParams.get("binding");
      if (url.origin !== origin || (!admin && url.pathname !== "/local/ws") ||
          !binding || !/^[0-9]+$/.test(from) || !Number.isSafeInteger(Number(from))) return reject("400 Bad Request");
      const id = await authenticate(get, req.headers, admin, accounts, initialAdmins);
      if (!id || id.binding !== binding || expired(id) || (id.admin && Number(from) > id.cursor))
        return reject("403 Forbidden");
      if (stopped || socket.destroyed) return socket.destroy();
      wss.handleUpgrade(req, socket, head, ws => {
        const client = { ws, id, cursor: Number(from), alive: true, sent: 0 };
        const bucket = buckets[nextBucket++ % buckets.length];
        bucket.add(client);
        clients.add(client);
        metrics?.set("ws_connections", clients.size);
        ws.on("error", () => ws.terminate());
        ws.on("pong", () => { client.alive = true; });
        // Commands use the authenticated, idempotent HTTP transaction path.
        ws.on("message", () => ws.close(1008, "read-only"));
        ws.once("close", () => {
          bucket.delete(client);
          clients.delete(client);
          metrics?.set("ws_connections", clients.size);
        });
        wake();
      });
    } catch {
      metrics?.inc("ws_auth_errors");
      reject("503 Unavailable");
    } finally {
      joining--;
      clearTimeout(timeout);
    }
  });

  const sub = redis.duplicate({ lazyConnect: true, autoResubscribe: false, enableOfflineQueue: false });
  sub.on("error", () => metrics?.inc("ws_redis_errors"));
  sub.on("ready", () => {
    sub.subscribe(channel).catch(() => metrics?.inc("ws_redis_errors"));
    wake();
  });
  sub.on("message", wake);
  sub.connect().catch(() => metrics?.inc("ws_redis_errors"));
  const fallback = setInterval(wake, 1000);
  const heartbeat = setInterval(() => {
    for (const client of buckets[pingBucket]) {
      if (client.ws.readyState !== WebSocket.OPEN) continue;
      if (!client.alive) client.ws.terminate();
      else if (expired(client.id)) reset(client);
      else {
        client.alive = false;
        client.ws.ping();
      }
    }
    pingBucket = (pingBucket + 1) % buckets.length;
  }, 250);
  const lease = setInterval(() => {
    // A per-gateway lease expires even when the process crashes.
    if (redis.status === "ready") {
      redis.set(presence, clients.size, "EX", 45).catch(() => metrics?.inc("ws_redis_errors"));
    }
  }, 15000);
  return {
    server,
    async close() {
      stopped = true;
      clearTimeout(pendingWake);
      clearInterval(fallback);
      clearInterval(heartbeat);
      clearInterval(lease);
      sub.disconnect();
      for (const client of clients) client.ws.terminate();
      wss.close();
      if (server.listening) server.close();
      await active;
    },
  };
}
