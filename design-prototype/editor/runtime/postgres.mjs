import { busyMessage } from "../shared.mjs";
import { check, digest } from "./common.mjs";
import { assertMailCapacity, enqueueMail, mailStatus } from "./mail.mjs";

export function postgresQueries(client) {
  // Common parameter syntax for the two stores. Only static statements use this adapter.
  const query = (sql, params) => {
    let n = 0;
    return client.query(sql.replaceAll("?", () => "$" + ++n), params);
  };
  return {
    get: async (sql, ...args) => (await query(sql, args)).rows[0],
    all: async (sql, ...args) => (await query(sql, args)).rows,
    run: async (sql, ...args) => ({ changes: (await query(sql, args)).rowCount }),
    async insert({ kind, author, status, file = null, mime = null, ...data }) {
      const result = await client.query(
        "INSERT INTO entries(kind,author,status,data,file,mime) VALUES($1,$2,$3,$4,$5,$6) RETURNING id",
        [kind, author, status, JSON.stringify(data), file, mime]);
      return result.rows[0].id;
    },
    lock: (name, shared = false) => client.query(
      "SELECT pg_advisory_xact_lock" + (shared ? "_shared" : "") + "(hashtextextended($1,0))", [name]),
    sampleExpr: (column) => "COALESCE((" + column + "::jsonb->>'sample')::boolean,false)=false",
    roundExpr: "(data::jsonb->>'round')::integer",
    forUpdate: " FOR UPDATE",
    sessionEmail: "lower(profile::jsonb->>'email')",
  };
}

export function postgresStore({ pool, key, rate, mailRate, forget, redis, metrics }) {
  return {
    ready: () => pool.query("SELECT cursor FROM runtime_state WHERE id=1"),
    async transaction(read, fn) {
      const start = performance.now();
      let client;
      try {
        client = await pool.connect();
      } catch (cause) {
        metrics?.inc("pool_acquire_failed");
        throw Object.assign(Error(busyMessage, { cause }), { http: 503, publicCode: "DATABASE_BUSY", retryAfter: 3 });
      } finally {
        metrics?.observe("pool_wait_seconds", (performance.now() - start) / 1000);
      }
      let broken = false;
      try {
        await client.query(read ? "BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY" : "BEGIN");
        const ops = postgresQueries(client);
        let receipt, mailReserved = false;
        const result = await fn({
          ...ops, pg: true, rate, mailRate, forget,
          async statistics(load) {
            // Only aggregate counts can be shared. Sessions and participant snapshots always read PG.
            if (redis.status !== "ready") return load();
            const cached = await redis.get("mts:statistics:v3").catch(() => null);
            if (cached) return JSON.parse(cached);
            const value = await load();
            redis.set("mts:statistics:v3", JSON.stringify(value), "EX", 5).catch(() => metrics?.inc("cache_errors"));
            return value;
          },
          async assertMailCapacity() {
            await assertMailCapacity(client);
            mailReserved = true;
          },
          enqueue(job) {
            const reserved = mailReserved;
            mailReserved = false;
            return enqueueMail(client, job, key, reserved);
          },
          discardMail: (email, purposes) => client.query(`UPDATE mail_jobs SET state='expired',reason='replaced',payload=NULL
            WHERE state='queued' AND template IN ('register','recovery') AND code_hash IN (
              SELECT hash FROM participant_auth_actions WHERE email=$1 AND purpose=ANY($2::text[])
            )`, [email, purposes]),
          status: (visitor, id) => mailStatus(client, visitor, id),
          async previous(principal, path, id, body) {
            if (!id) return;
            check(/^[A-Za-z0-9_-]{12,96}$/.test(id), "Неверный идентификатор команды");
            const args = [principal, path, id];
            const hash = digest(JSON.stringify(body));
            await ops.lock("receipt/" + args.join("/"));
            const old = await ops.get("SELECT result,body_hash FROM receipts WHERE principal=? AND route=? AND key=?", ...args);
            if (old) {
              check(old.body_hash === hash, "Повтор команды с другими данными", 409);
              return { ...old.result, replay: true };
            }
            receipt = [...args, hash];
          },
          emit: (audience, event) => ops.run("INSERT INTO event_outbox(audience,payload,created) VALUES(?,?,?)",
            audience, JSON.stringify(event), Date.now()),
        });
        if (receipt && result.code < 300) {
          await ops.run("INSERT INTO receipts(principal,route,key,body_hash,result,created) VALUES(?,?,?,?,?,?)",
            ...receipt, JSON.stringify(result), Date.now());
        }
        await client.query("COMMIT");
        return result;
      } catch (error) {
        try { await client.query("ROLLBACK"); } catch { broken = true; }
        throw error;
      } finally {
        client.release(broken);
      }
    },
  };
}
