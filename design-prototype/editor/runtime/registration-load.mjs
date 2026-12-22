// Opt-in capacity test. Only the ephemeral services in deploy/runtime/test.yaml
// and an HTTP server started here on loopback are used. No mail transport.
import test from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { setTimeout as sleep } from "node:timers/promises";
import pg from "pg";
import { editorServer } from "../server.mjs";
import { migrate } from "./migrate.mjs";
import { connect } from "./services.mjs";
import { postgresStore } from "./postgres.mjs";
import { startWorker } from "./mail.mjs";

const secret = () => randomBytes(32).toString("hex");

test("Регистрация, подтверждение и одновременный вход", { timeout: 420000 }, async t => {
  const password = process.env.MTS_TEST_PASSWORD;
  assert.ok(password, "Запускать только через deploy/runtime/test.yaml");
  const peak = process.env.MTS_PEAK_MINUTE === "1";
  const count = peak ? 3000 : process.env.MTS_FULL_LOAD === "1" ? 10000 : 100;
  const interval = peak ? 20 : 30;
  const cleanups = [];
  t.after(async () => { for (const close of cleanups.reverse()) await close(); });
  const owner = new pg.Pool({ database: "mts_test", host: "testdb", user: "postgres", password, max: 2 });
  cleanups.push(() => owner.end());
  assert.equal((await owner.query("SELECT to_regclass('public.settings') AS existing")).rows[0].existing, null,
    "Для каждого запуска нужен отдельный пустой проект Compose");
  const appPassword = secret(), key = secret();
  await migrate(owner, { appPassword });
  const url = "postgresql://mts_app:" + appPassword + "@testdb/mts_test";
  const api = await connect("api", url, "redis://testredis");
  cleanups.push(() => api.close());
  const mail = await connect("worker", url, "redis://testredis");
  cleanups.push(() => mail.close());
  const server = editorServer(null, { accounts: true, store: postgresStore({ ...api, key }), metrics: api.metrics });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanups.push(() => new Promise(resolve => server.close(resolve)));
  const origin = "http://127.0.0.1:" + server.address().port;
  const users = Array.from({ length: count }, (_, i) => ({
    email: "fixture" + i + "@mts.ru", cookie: "radioVisitor=" + secret(),
  }));
  const byEmail = new Map(users.map(user => [user.email, user]));
  const timings = { register: [], mail: [], complete: [], login: [] };
  const errors = new Map();
  const fail = code => errors.set(code, (errors.get(code) || 0) + 1);
  // Keep the five-minute run's output bounded. Assertions use HTTP and database results.
  t.mock.method(console, "log", () => {});
  async function post(user, route, data) {
    const start = performance.now();
    try {
      const response = await fetch(origin + "/local/account-" + route, {
        method: "POST", body: JSON.stringify(data), signal: AbortSignal.timeout(10000),
        headers: { origin, cookie: user.cookie, "Content-Type": "application/json", "Idempotency-Key": randomUUID() },
      });
      const body = await response.json();
      if (!response.ok) return fail(route + "/" + (body.code || response.status));
      if (route === "register" ? !body.job : body.member?.email !== user.email) return fail(route + "/identity");
      timings[route].push(performance.now() - start);
    } catch (error) {
      fail(route + "/" + error.name);
    }
  }
  const completions = [];
  const worker = await startWorker({ ...mail, key, async send(email, message) {
    const user = byEmail.get(email);
    if (!user || user.sent) return fail("mail/recipient");
    user.sent = true;
    await sleep(peak ? 500 : 100);
    timings.mail.push(performance.now() - user.started);
    completions.push(post(user, "complete", { token: message.token, password: "012345" }));
  } });
  cleanups.push(() => worker.close());
  const start = performance.now(), pending = [];
  for (const [i, user] of users.entries()) {
    await sleep(Math.max(0, start + i * interval - performance.now()));
    user.started = performance.now();
    pending.push(post(user, "register", { email: user.email, first: "Тест", last: "Автор",
      city: 0, company: "МТС", consent: true }));
  }
  await Promise.all(pending);
  const deadline = performance.now() + 60000;
  while (performance.now() < deadline && timings.mail.length < timings.register.length) await sleep(100);
  await Promise.all(completions);
  await Promise.all(users.slice(0, 100).map(user => post(user, "login", { email: user.email, password: "012345" })));
  for (const [stage, samples] of Object.entries(timings)) {
    samples.sort((a, b) => a - b);
    const percentile = p => Math.ceil(samples[Math.ceil(samples.length * p) - 1]);
    t.diagnostic(JSON.stringify({ stage, count: samples.length, p95ms: percentile(.95), p99ms: percentile(.99) }));
  }
  assert.deepEqual(Object.fromEntries(errors), {});
  assert.equal(timings.register.length, count);
  assert.equal(timings.mail.length, count);
  assert.ok(timings.mail[Math.ceil(count * .95) - 1] <= 60000, "p95 приёма писем превышает минуту");
  assert.equal(timings.complete.length, count);
  assert.equal(timings.login.length, 100);
  assert.equal((await api.pool.query("SELECT count(*) n FROM participant_accounts")).rows[0].n, count);
  assert.equal((await api.pool.query("SELECT count(*) n FROM mail_jobs WHERE state='sent'")).rows[0].n, count);
});
