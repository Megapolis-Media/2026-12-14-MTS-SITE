// Same-origin adapter for Support Websites v1. Only this process holds the integration key.
import { createHash, createHmac } from "node:crypto";
import { createServer, get } from "node:http";
import { readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";

const platform = "https://help.megapolis.media/websites/api/v1";
const prefix = "/local/support-api/";
const cookieName = "__Host-support-session";
const value = (headers, key) => (headers.cookie || "").split(/;\s*/).find(x => x.startsWith(key + "="))?.slice(key.length + 1);
const hex = data => createHash("sha256").update(data).digest("hex");
function requireThat(ok, status = 400) {
  if (!ok) throw Object.assign(new Error(), { status });
}
async function json(stream, limit, errorStatus) {
  let n = 0;
  const chunks = [];
  for await (const chunk of stream) {
    n += chunk.length;
    requireThat(n <= limit, errorStatus === 400 ? 413 : errorStatus);
    chunks.push(Buffer.from(chunk));
  }
  if (!n) return {};
  let data;
  try { data = JSON.parse(Buffer.concat(chunks).toString()); } catch { requireThat(false, errorStatus); }
  requireThat(data && typeof data === "object" && !Array.isArray(data), errorStatus);
  return data;
}

// Ask the internal API to validate the participant session. No editor or support cookie crosses this boundary.
export async function accountFromSite(headers, origin, request = get) {
  const member = value(headers, "radioMember");
  if (!member) return null;
  requireThat(/^[a-f0-9]{64}$/.test(member), 401);
  const response = await new Promise((resolve, reject) => {
    request("http://api:8080/local/support-profile", {
      headers: { Host: new URL(origin).host, Cookie: "radioMember=" + member },
      signal: AbortSignal.timeout(3000),
    }, resolve).on("error", reject);
  });
  const result = await json(response, 4096, 502);
  requireThat(response.statusCode === 200 && Object.hasOwn(result, "account"), 503);
  if (result.account === null) return null;
  const { id, name, email } = result.account;
  requireThat(/^[a-f0-9]{64}$/.test(id) && name && email, 502);
  return { id, name, email };
}

const validToken = token => typeof token === "string" && /^[A-Za-z0-9._~-]{20,200}$/.test(token);
const subjects = ["Технический вопрос", "Общий вопрос"];
const requestId = id => typeof id === "string" && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i.test(id);

export function supportServer({ origin, apiKey, resolveAccount, upstreamFetch = fetch }) {
  const site = new URL(origin);
  if (site.protocol !== "https:" || site.origin !== origin || typeof apiKey !== "string" || !/^[!-~]{20,512}$/.test(apiKey)) {
    throw Error("Проверьте origin и серверную настройку поддержки");
  }
  const proofKey = hex(apiKey);
  let active = 0;
  async function platformCall(path, body, token) {
    const response = await upstreamFetch(platform + path, {
      method: body === undefined ? "GET" : "POST", redirect: "error", signal: AbortSignal.timeout(10000),
      headers: {
        Authorization: "Bearer " + apiKey, "X-Support-Origin": origin, Accept: "application/json",
        ...(body !== undefined ? { "Content-Type": "application/json" } : {}),
        ...(token ? { "X-Support-Session": token } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if ([429, 503].includes(response.status)) {
      await response.body?.cancel().catch(() => {});
      requireThat(false, response.status);
    }
    const data = response.body ? await json(response.body, 1048576, 502) : {};
    if (!response.ok) {
      if ([401, 410].includes(response.status) && data.code === "SESSION_INVALID" && path === "/sessions/resume") return null;
      requireThat(false, data.code === "INTEGRATION_UNAUTHORIZED" || response.status === 401 ||
        response.status < 400 || response.status >= 500 ? 502 : response.status);
    }
    return data;
  }

  return createServer({ requestTimeout: 15000, headersTimeout: 10000 }, async (req, res) => {
    res.setHeader("Content-Type", "application/json; charset=utf-8");
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    const send = (payload, status = 200) => {
      res.statusCode = status;
      res.end(JSON.stringify(payload));
    };
    const setSession = token => {
      requireThat(!token || validToken(token), 502);
      res.setHeader("Set-Cookie", cookieName + "=" + token + "; Path=/; Secure; HttpOnly; SameSite=Lax; Max-Age=" +
        (token ? 31536000 : 0));
    };
    active++;
    try {
      requireThat(active <= 48, 503);
      requireThat(req.headers.host === site.host, 403);
      const url = new URL(req.url, origin);
      requireThat(url.origin === origin, 403);
      const post = req.method === "POST";
      requireThat(post || req.method === "GET", 405);
      if (!post && url.pathname === "/.well-known/support-bridge.json") {
        const challenge = url.searchParams.get("challenge") || "";
        requireThat(/^[A-Za-z0-9_-]{8,128}$/.test(challenge));
        return send({ protocol: "support-websites", version: "1.0", origin, challenge,
          capabilities: ["identity", "tickets", "messages", "polling", "guest-recovery"],
          proof: createHmac("sha256", proofKey).update(challenge + "\n" + origin).digest("hex") });
      }
      requireThat(url.pathname.startsWith(prefix), 404);
      const path = url.pathname.slice(prefix.length);
      const ticket = /^tickets\/([1-9]\d{0,14})\/messages$/.exec(path);
      requireThat(path === "session" || path === "tickets" || ticket ||
        (post && ["session/recover", "session/recovery-code", "session/logout", "session/forget"].includes(path)), 404);
      requireThat(!req.headers.origin || req.headers.origin === origin, 403);
      requireThat(!req.headers["sec-fetch-site"] || req.headers["sec-fetch-site"] === "same-origin", 403);
      if (post) {
        requireThat(req.headers.origin === origin, 403);
        requireThat(/^application\/json(?:\s*;|$)/i.test(req.headers["content-type"] || ""), 415);
      }
      const input = post ? await json(req, 32768, 400) : {};
      if (path === "session/logout") { setSession(""); return send({ ok: true }); }
      const user = await resolveAccount(req.headers);
      const old = value(req.headers, cookieName);
      const profile = user && { kind: "account", externalUserId: user.id, name: user.name, email: user.email };
      let session;
      if (path === "session/recover") {
        requireThat(!profile, 409);
        const recoveryCode = String(input.recoveryCode || "").trim().toUpperCase();
        requireThat(/^[A-HJ-NP-Z2-9]{4}$/.test(recoveryCode));
        session = await platformCall("/sessions/recover", { recoveryCode });
        requireThat(session?.visitor?.kind === "guest", 502);
      } else {
        const prev = validToken(old) ? await platformCall("/sessions/resume", { token: old }) : null;
        if (profile) {
          const same = prev?.visitor?.kind === "account" && prev.visitor.externalUserId === profile.externalUserId;
          session = same && prev.visitor.name === profile.name && prev.visitor.email === profile.email
            ? prev : await platformCall("/sessions", profile, same ? prev.visitorToken : undefined);
          requireThat(session?.visitor?.kind === "account" && session.visitor.externalUserId === profile.externalUserId, 502);
        } else {
          const previousGuest = prev?.visitor?.kind === "guest" ? prev : null;
          if (path === "session" && post) {
            const name = typeof input.name === "string" && input.name.trim();
            const email = typeof input.email === "string" && input.email.trim();
            requireThat(name && name.length <= 120 && email && email.length <= 254 && /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email));
            session = await platformCall("/sessions", { kind: "guest", name, email }, previousGuest?.visitorToken);
            requireThat(session?.visitor?.kind === "guest", 502);
          } else session = previousGuest;
        }
      }
      if (!session) {
        if (old) setSession("");
        return send({ code: "NO_SUPPORT_SESSION" }, 401);
      }
      const { visitor, visitorToken } = session;
      requireThat(validToken(visitorToken), 502);
      // A late history response must not recreate a cookie cleared by signing out.
      if (old !== visitorToken || path === "session") setSession(visitorToken);
      if (path === "session" || path === "session/recover") {
        return send({ visitor: { kind: visitor.kind, name: visitor.name, id: visitor.id } });
      }
      if (path === "session/recovery-code" || path === "session/forget") {
        requireThat(visitor.kind === "guest", 409);
        if (path === "session/forget") {
          await platformCall("/sessions/revoke", {}, visitorToken);
          setSession("");
          return send({ ok: true });
        }
        const { recoveryCode, expiresAt } = await platformCall("/sessions/recovery-code", {}, visitorToken);
        return send({ recoveryCode, expiresAt });
      }
      const route = ticket ? "/tickets/" + ticket[1] + "/messages" : "/tickets";
      if (!post) {
        const param = ticket ? "after" : "before";
        const cursor = url.searchParams.get(param);
        requireThat(cursor === null || (ticket ? /^\d{1,15}$/ : /^[1-9]\d{0,14}$/).test(cursor));
        // Ten messages fit in the response budget even at the platform's 12k character limit.
        const query = ticket ? "?after=" + (cursor ?? 0) + "&limit=10" : cursor ? "?before=" + cursor : "";
        const data = await platformCall(route + query, undefined, visitorToken);
        if (ticket) return send({ messages: data.messages, ticket: data.ticket, nextCursor: data.nextCursor, hasMore: data.hasMore });
        return send({ tickets: data.tickets, hasMore: data.hasMore, nextCursor: data.nextCursor });
      }
      const { body, subject, clientMessageId, clientRequestId } = input;
      requireThat(typeof body === "string" && body.trim() && body.length <= 12000);
      requireThat(ticket ? requestId(clientMessageId) : subjects.includes(subject) && requestId(clientRequestId));
      const data = await platformCall(route, ticket ? { body, clientMessageId } : { body, subject, clientRequestId }, visitorToken);
      requireThat(ticket ? data.message?.id : data.ticket?.id, 502);
      return send(ticket ? { message: data.message } : { ticket: data.ticket }, 201);
    } catch (e) {
      const status = Number.isInteger(e.status) && e.status >= 400 && e.status < 600 ? e.status : 502;
      if (status === 429 || status === 503) res.setHeader("Retry-After", "5");
      send({ error: status === 429 ? "Слишком много запросов. Повторите позже." :
        status >= 500 ? "Поддержка временно недоступна." : "Не удалось выполнить запрос поддержки." }, status);
    } finally { active--; }
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const origin = "https://radiomts.ru";
  const apiKey = readFileSync("/run/secrets/support-api-key", "utf8").trim();
  supportServer({ origin, apiKey, resolveAccount: headers => accountFromSite(headers, origin) }).listen(8080, "0.0.0.0");
}
