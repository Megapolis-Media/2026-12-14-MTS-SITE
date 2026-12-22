import test from "node:test";
import assert from "node:assert/strict";
import { createHash, createHmac, randomBytes, randomUUID } from "node:crypto";
import { ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { once } from "node:events";
import { accountFromSite, supportServer } from "./support.mjs";

const origin = "https://radiomts.ru";
const bridge = "/.well-known/support-bridge.json";
const cookieName = "__Host-support-session";
const account = { id: "member-2", name: "Участник", email: "member@example.invalid" };
const guest = { kind: "guest", name: "Гость", email: "guest@example.invalid" };
const verified = { kind: "account", externalUserId: account.id, name: account.name, email: account.email };
const session = (visitor) => ({ visitor, visitorToken: randomBytes(32).toString("hex") });

// Exercise the HTTP handler in memory. No listening socket, platform registration or real requests.
function fixture(t, respond) {
  const apiKey = randomBytes(32).toString("hex");
  const calls = [];
  const network = t.mock.method(globalThis, "fetch", async () => { throw Error("Сеть отключена в тесте"); });
  t.after(() => assert.equal(network.mock.callCount(), 0));
  const server = supportServer({
    origin, apiKey,
    resolveAccount: async (headers) => headers.cookie?.split(/;\s*/).includes("radioMember=verified") ? account : null,
    upstreamFetch: async (url, options) => {
      const target = new URL(url);
      const headers = new Headers(options.headers);
      const call = {
        path: target.pathname + target.search,
        method: options.method ?? "GET",
        body: options.body === undefined ? undefined : JSON.parse(options.body),
        token: headers.get("x-support-session"),
      };
      calls.push(call);
      // Assert outside the bridge's try/catch so that a transport error cannot mask a bad request.
      t.after(() => {
        assert.equal(target.origin, "https://help.megapolis.media");
        assert.match(target.pathname, /^\/websites\/api\/v1\//);
        assert.equal(target.username + target.password, "");
        assert.equal(options.redirect, "error");
        assert.equal(headers.get("authorization"), "Bearer " + apiKey);
        assert.equal(headers.get("x-support-origin"), origin);
        assert.equal(headers.has("cookie"), false);
        assert.ok(!JSON.stringify([url, call.body]).includes(apiKey));
      });
      return respond(call, apiKey);
    },
  });
  async function request(route, { body, cookie, headers = {} } = {}) {
    const data = body === undefined ? null : Buffer.from(JSON.stringify(body));
    const req = Object.assign(Readable.from(data ? [data] : []), {
      method: data ? "POST" : "GET",
      url: route.startsWith("/.") ? route : "/local/support-api" + route,
      socket: { remoteAddress: "127.0.0.1" },
      headers: {
        host: "radiomts.ru",
        ...(data && { origin, "content-type": "application/json", "content-length": String(data.length) }),
        ...(cookie && { cookie }),
        ...headers,
      },
    });
    const res = new ServerResponse(req);
    // Preserve headers even when the handler passes all of them directly to writeHead().
    res.writeHead = (status, fields = {}) => {
      res.statusCode = status;
      for (const [name, value] of Object.entries(fields)) res.setHeader(name, value);
      return res;
    };
    const chunks = [];
    res.write = (part) => { chunks.push(Buffer.from(part)); return true; };
    res.end = (part) => {
      if (part != null) res.write(part);
      res.emit("finish");
      return res;
    };
    const done = once(res, "finish", { signal: AbortSignal.timeout(3000) });
    server.emit("request", req, res);
    await done;
    const text = Buffer.concat(chunks).toString();
    const responseHeaders = res.getHeaders();
    assert.ok(!JSON.stringify([text, responseHeaders]).includes(apiKey));
    assert.ok(!text.includes("visitorToken"));
    assert.match(responseHeaders["cache-control"] ?? "", /no-store/);
    const cookies = [responseHeaders["set-cookie"] ?? []].flat();
    return { status: res.statusCode, json: text ? JSON.parse(text) : null, cookies, retry: responseHeaders["retry-after"] };
  }
  return { request, calls, apiKey };
}

test("Поддержка указывает срок повтора при перегрузке", async t => {
  let code;
  const { request } = fixture(t, () => new Response("busy", { status: code }));
  for (code of [429, 503]) {
    const res = await request("/tickets", { cookie: cookieName + "=" + session(guest).visitorToken });
    assert.equal(res.status, code);
    assert.equal(res.retry, "5");
  }
});

test("Подписывается только корректный challenge на настроенном origin", async (t) => {
  const { request, calls, apiKey } = fixture(t);
  const challenge = "demo_test-2026";
  const { json, status } = await request(bridge + "?challenge=" + challenge);
  assert.equal(status, 200);
  const key = createHash("sha256").update(apiKey).digest("hex");
  assert.equal(json.proof, createHmac("sha256", key).update(challenge + "\n" + origin).digest("hex"));
  assert.equal(json.origin, origin);
  assert.equal(json.challenge, challenge);
  assert.equal(json.version, "1.0");
  assert.equal(json.protocol, "support-websites");
  assert.ok(json.capabilities.includes("guest-recovery"));
  for (const invalid of ["short", "not%20valid", "x".repeat(129)]) {
    assert.equal((await request(bridge + "?challenge=" + invalid)).status, 400);
  }
  assert.equal(calls.length, 0);
});

test("Неверный Origin и формат запроса отклоняются до вызова платформы", async (t) => {
  const { request, calls } = fixture(t);
  for (const site of [undefined, "https://www.radiomts.ru", "https://other.invalid"]) {
    assert.equal((await request("/session", { body: guest, headers: { origin: site } })).status, 403);
  }
  assert.equal((await request("/session", { body: guest, headers: { "content-type": "text/plain" } })).status, 415);
  assert.equal((await request("/session")).status, 401);
  assert.equal((await request("/session", { headers: { "sec-fetch-site": "cross-site" } })).status, 403);
  for (const n of [19, 201]) {
    const invalid = await request("/session", { cookie: cookieName + "=" + "x".repeat(n) });
    assert.equal(invalid.status, 401);
    assert.match(invalid.cookies[0], /Max-Age=0/);
  }
  assert.equal(calls.length, 0);
});

test("Внутренний API получает только cookie участника и каноническое имя узла", async () => {
  const member = randomBytes(32).toString("hex");
  const verified = { ...account, id: randomBytes(32).toString("hex") };
  const headers = { host: "other.invalid", cookie: cookieName + "=untrusted; radioMember=" + member + "; radioEditor=private" };
  function get(url, options, done) {
    assert.equal(url, "http://api:8080/local/support-profile");
    assert.deepEqual(options.headers, { Host: "radiomts.ru", Cookie: "radioMember=" + member });
    const response = Readable.from([Buffer.from(JSON.stringify({ account: verified }))]);
    response.statusCode = 200;
    done(response);
    return response;
  }
  assert.equal(await accountFromSite({}, origin, get), null);
  assert.deepEqual(await accountFromSite(headers, origin, get), verified);
});

test("Восстановление гостя, создание заявки и переписка привязаны к одной сессии", async (t) => {
  const current = session(guest);
  const ticket = { id: 21, status: "NEW", subject: "Технический вопрос" };
  const message = { id: 22, body: "Тест", authorType: "visitor" };
  const { request, calls } = fixture(t, ({ path, method }) => {
    if (path.endsWith("/sessions/recover") || path.endsWith("/sessions/resume")) return Response.json(current);
    if (path.endsWith("/tickets")) return Response.json({ ticket, messages: [message] });
    if (path.endsWith("/messages") && method === "POST") return Response.json({ message });
    return Response.json({ ticket, messages: [message], hasMore: true, nextCursor: 22 });
  });
  const recovered = await request("/session/recover", { body: { recoveryCode: "ab23" } });
  assert.equal(recovered.status, 200);
  assert.deepEqual(calls[0].body, { recoveryCode: "AB23" });
  const cookie = recovered.cookies[0].split(";")[0];
  const payload = { body: "Тест", subject: ticket.subject, clientRequestId: randomUUID() };
  for (let i = 0; i < 2; i++) {
    const created = await request("/tickets", { cookie, body: { ...payload, visitorId: 7, token: "bad" } });
    assert.equal(created.status, 201);
    assert.deepEqual(created.json, { ticket });
    assert.deepEqual(calls.at(-1).body, payload);
    assert.equal(calls.at(-1).token, current.visitorToken);
  }
  const page = await request("/tickets/21/messages?after=20", { cookie });
  assert.equal(calls.at(-1).path, "/websites/api/v1/tickets/21/messages?after=20&limit=10");
  assert.deepEqual(page.json, { ticket, messages: [message], hasMore: true, nextCursor: 22 });
  assert.deepEqual(page.cookies, []);
  const reply = { body: "Тест", clientMessageId: randomUUID() };
  const result = await request("/tickets/21/messages", { cookie, body: { ...reply, authorType: "agent" } });
  assert.deepEqual(result.json, { message });
  assert.deepEqual(calls.at(-1).body, reply);
  assert.equal(calls.at(-1).token, current.visitorToken);
  const logout = await request("/session/logout", { cookie, body: {} });
  assert.match(logout.cookies[0], /Max-Age=0/);
  assert.ok(calls.every(call => !call.path.endsWith("/revoke")));
});

test("Гость не задаёт учётную запись, платформа получает только данные гостя", async (t) => {
  const current = session(guest);
  const { request, calls } = fixture(t, () => Response.json(current));
  const result = await request("/session", { body: { ...guest, kind: "account", externalUserId: account.id } });
  assert.equal(result.status, 200);
  assert.deepEqual(result.json, { visitor: { name: guest.name, kind: "guest" } });
  assert.ok(!JSON.stringify(result.json).includes(current.visitorToken));
  const [cookie] = result.cookies;
  assert.ok(cookie.startsWith(cookieName + "=" + current.visitorToken + ";"));
  for (const flag of [/;\s*Path=\/(?:;|$)/i, /;\s*HttpOnly/i, /;\s*Secure/i, /;\s*SameSite=Lax/i]) assert.match(cookie, flag);
  assert.doesNotMatch(cookie, /;\s*Domain=/i);
  assert.deepEqual(calls, [{ path: "/websites/api/v1/sessions", method: "POST", body: guest, token: null }]);
  assert.equal((await request("/session", { cookie: cookie.split(";")[0] })).status, 200);
  assert.deepEqual(calls[1], {
    path: "/websites/api/v1/sessions/resume", method: "POST", body: { token: current.visitorToken }, token: null,
  });
});

test("Профиль берётся из сессии МТС, история другого аккаунта и гостя не наследуется", async (t) => {
  const current = session(verified);
  const previous = [session(guest), session({ ...verified, externalUserId: "member-1", name: "Другой" })];
  const { request, calls } = fixture(t, ({ path, token, body }) => {
    if (path.endsWith("/sessions/resume")) {
      return Response.json(previous.find((s) => s.visitorToken === body.token));
    }
    if (path.endsWith("/sessions")) return Response.json(current);
    if (path.endsWith("/tickets")) return Response.json({ tickets: [{ id: token === current.visitorToken ? 2 : 1 }] });
    throw Error("Неожиданный маршрут");
  });
  for (const old of previous) {
    calls.length = 0;
    const cookie = cookieName + "=" + old.visitorToken + "; radioMember=verified";
    const result = await request("/session", { cookie, body: { ...guest, id: "member-1", externalUserId: "member-1" } });
    assert.equal(result.status, 200);
    assert.equal(result.json.visitor.name, account.name);
    assert.ok(!("email" in result.json.visitor));
    assert.deepEqual(calls.at(-1), { path: "/websites/api/v1/sessions", method: "POST", body: verified, token: null });
    assert.ok(result.cookies.some((item) => item.startsWith(cookieName + "=" + current.visitorToken + ";")));
    const history = await request("/tickets", { cookie });
    assert.equal(history.status, 200);
    assert.deepEqual(history.json.tickets, [{ id: 2 }]);
    assert.equal(calls.at(-1).token, current.visitorToken);
    assert.ok(!calls.some((call) => call.token === old.visitorToken));
  }
  calls.length = 0;
  const loggedOut = await request("/tickets", { cookie: cookieName + "=" + previous[1].visitorToken });
  assert.equal(loggedOut.status, 401);
  assert.ok(!calls.some((call) => call.path.endsWith("/tickets")));
});

test("Ошибка ключа интеграции не раскрывает секрет и не удаляет гостевую сессию", async (t) => {
  const { request, calls } = fixture(t, (_, key) => Response.json({
    code: "INTEGRATION_UNAUTHORIZED", error: "Synthetic " + key,
  }, { status: 401 }));
  const result = await request("/session", { cookie: cookieName + "=" + session(guest).visitorToken });
  assert.equal(calls.length, 1);
  assert.equal(result.status, 502);
  assert.equal(result.cookies.length, 0);
});
