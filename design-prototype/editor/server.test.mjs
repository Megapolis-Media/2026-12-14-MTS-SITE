import test from "node:test";
import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { postgresStore } from "./runtime/postgres.mjs";
import { admission, admitChat } from "./runtime/admission.mjs";
import { editorServer } from "./server.mjs";
import { answerSnapshot, eligibleAnswers } from "./answer-draw.mjs";
import { regions, defaults, videoLayoutStart, chatAccepting, phaseAt, topTracks, csv, queues, maxDocumentBytes } from "./shared.mjs";
import { profileCities } from "./profile-cities.mjs";
import { foldUserSearch, listUsers } from "./runtime/user-search.mjs";
import { moscowDay } from "./daily-report.mjs";
import { chatProfanityError, storyProfanityError } from "../story-text.mjs";
import { warmOrder } from "./warm-rules.mjs";

test("Интервал отсчитывается от принятого сообщения до точной границы, отказ не расходует общий лимит", async t => {
  const started = Date.now();
  t.mock.timers.enable({ apis: ["Date"], now: started });
  let reservations = 0;
  const db = { get: async () => ({ data: JSON.stringify({ created: started }) }), rate: () => reservations++ };
  for (const seconds of [1, 5, 20, 30]) {
    t.mock.timers.setTime(started + seconds * 1000 - 1);
    await assert.rejects(admitChat(db, "author", seconds), { http: 429, retryAfter: 1 });
    t.mock.timers.tick(1);
    await admitChat(db, "author", seconds);
  }
  assert.equal(reservations, 4);
});

test("Вход ждёт свободное место до транзакции, превышение очереди возвращает срок повтора", async () => {
  const reserve = admission(null, 4);
  const req = { url: "/local/account-login" };
  const holders = Array.from({ length: 4 }, () => reserve(req));
  const pending = Array.from({ length: 120 }, () => reserve(req));
  assert.ok(pending.every(p => p instanceof Promise));
  assert.throws(() => reserve(req), { http: 503, retryAfter: 3 });
  holders.forEach(release => release());
  for (const p of pending) (await p)();
  reserve(req)();
});

test("Зависший вход не блокирует следующий запрос после истечения пяти секунд", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  assert.throws(() => admission(null, 9), /MTS_PASSWORD_CONCURRENCY/);
  const reserve = admission(null, 1);
  const req = { url: "/local/account-login" };
  const release = reserve(req);
  const expired = assert.rejects(reserve(req), { http: 503, publicCode: "ADMISSION_BUSY" });
  t.mock.timers.tick(5000);
  await expired;
  const cancelled = assert.rejects(reserve({ ...req, destroyed: true }), { http: 503 });
  const next = reserve(req);
  release();
  await cancelled;
  (await next)();
  reserve(req)();
});

test("Занятый пул PostgreSQL возвращает временный отказ до записи", async () => {
  const calls = [];
  const store = postgresStore({
    pool: { connect: async () => { throw Error("connection timeout"); } },
    metrics: { inc: name => calls.push(name), observe: name => calls.push(name) },
  });
  await assert.rejects(store.transaction(false, () => assert.fail("transaction started")),
    { http: 503, publicCode: "DATABASE_BUSY", retryAfter: 3 });
  assert.deepEqual(calls, ["pool_acquire_failed", "pool_wait_seconds"]);
});

test("Заявка не начинает транзакцию после истечения 300 мс ожидания", async t => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const reserve = admission();
  const req = { url: "/local/entry", headers: { "content-length": "128" } };
  const holders = Array.from({ length: 96 }, () => reserve(req));
  const timeout = assert.rejects(reserve(req), { http: 503, publicCode: "ADMISSION_BUSY" });
  t.mock.timers.tick(300);
  await timeout;
  holders.forEach(release => release());
  reserve(req)();
});

test("Перегрузка чата не занимает места для паролей, игр и модерации", async () => {
  const rejected = [];
  const metrics = { inc: key => rejected.push(key) };
  const reserve = admission(metrics);
  const releases = Array.from({ length: 12 }, () => reserve({}, "chat"));
  assert.throws(() => reserve({}, "chat"), { http: 503, publicCode: "ADMISSION_BUSY", retryAfter: 3 });
  for (const url of ["/local/account-login", "/local/event", "/admin/api/chat-mode"]) reserve({ url })();
  releases.forEach(release => release());
  reserve({}, "chat")();
  await assert.rejects(admitChat({ rate: async () => { throw Object.assign(Error(), { http: 429 }); } },
    "author", 0, metrics), { http: 429, publicCode: "CHAT_BUSY", retryAfter: 1 });
  assert.deepEqual(rejected, ["rejected_chat", "chat_busy"]);
});

const staffEmail = "editor@mts.ru";
const initialAdmins = new Set([staffEmail]);

test("Поиск пользователей по профилю, роли и домену с сортировкой перед пагинацией", async () => {
  const db = new DatabaseSync(":memory:");
  try {
    db.function("user_search_fold", { deterministic: true }, foldUserSearch);
    db.exec(`CREATE TABLE participant_accounts(email TEXT PRIMARY KEY, profile TEXT, consent_at INTEGER);
      CREATE TABLE participant_cities(email TEXT PRIMARY KEY, city INTEGER);
      CREATE TABLE participant_admins(email TEXT PRIMARY KEY, granted_by TEXT)`);
    const insert = db.prepare("INSERT INTO participant_accounts VALUES(?,?,1)");
    function user(email, first, last, company = "МТС", city = 0, cityName) {
      insert.run(email, JSON.stringify({ first, last, company, city, cityName }));
    }
    user("z-exact@mts.ru", "Семён", "Орлов");
    user("b-prefix@mts.ru", "Семёнов", "Белов");
    user("a-contains@mts.ru", "Алиса", "Семёнова");
    user("service@notmts.ru", "Олег", "Ким", "Другое");
    user("manager@mts.ru", "Алёна", "Чжан", "МТС Retail");
    user("archive@mts.ru", "Анна", "Сергеева", "Архив", -1, "Орёл");
    db.prepare("INSERT INTO participant_cities VALUES(?,?)").run("manager@mts.ru", profileCities.length);
    db.prepare("INSERT INTO participant_admins VALUES(?,?)").run("manager@mts.ru", staffEmail);
    const admins = new Set(["z-exact@mts.ru", staffEmail]);
    const search = (q, page = "1") => listUsers({
      get: (sql, ...args) => db.prepare(sql).get(...args),
      all: (sql, ...args) => db.prepare(sql).all(...args),
    }, new URLSearchParams({ q, page }), [["Минск", "Беларусь"]], admins, staffEmail);
    const emails = async (q) => (await search(q)).users.map(({ email }) => email);
    assert.deepEqual(await emails("СЕМЕН"), ["z-exact@mts.ru", "b-prefix@mts.ru", "a-contains@mts.ru"]);
    assert.deepEqual(await emails("мтс минск"), ["manager@mts.ru"]);
    assert.deepEqual(await emails("орел"), ["archive@mts.ru"]);
    assert.deepEqual(await emails("АЛЕНА ЧЖАН"), ["manager@mts.ru"]);
    assert.deepEqual(new Set(await emails("админ @mts.ru")), new Set(["z-exact@mts.ru", "manager@mts.ru"]));
    assert.equal((await search("участник")).total, 4);
    assert.equal((await search("mts.ru")).total, 5);
    assert.equal((await search("алена москва")).total, 0);
    assert.equal((await search("%")).total, 0);
    assert.equal((await search("manager@mts.ru")).users[0].canRevokeAdmin, true);
    for (let i = 0; i < 50; i++) user(`page-${String(i).padStart(2, "0")}@mts.ru`, "Семёнов", "Белов");
    const first = await search("семен");
    const second = await search("семен", "999");
    assert.equal(first.total, 53);
    assert.equal(first.users[0].email, "z-exact@mts.ru");
    assert.equal(first.users.length, 50);
    assert.equal(second.page, 2);
    assert.equal(second.users.length, 3);
    assert.ok(second.users.every(({ email }) => first.users.every((row) => row.email !== email)));
  } finally { db.close(); }
});

function existingStaffSession(dir) {
  const secret = randomBytes(32).toString("hex");
  const profile = JSON.stringify({ email: staffEmail, first: "Мария", last: "Орлова", city: 0, company: "МТС", verified: true });
  const db = new DatabaseSync(join(dir, "radio.sqlite"));
  try {
    db.prepare("INSERT OR IGNORE INTO participant_accounts(email,profile,consent_at) VALUES(?,?,?)")
      .run(staffEmail, profile, Date.now());
    db.prepare("INSERT INTO participant_sessions VALUES(?,?,?)")
      .run(createHash("sha256").update(secret).digest("hex"), profile, Date.now() + 60000);
  } finally { db.close(); }
  return "radioMember=" + secret;
}

test("Публичный сайт и кабинет с общей сессией участника", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "radio-preview-"));
  const origin = "https://mts.test";
  const server = editorServer(dir, { publicOrigin: origin, initialAdmins }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true });
  });
  const local = "http://127.0.0.1:" + server.address().port;
  function request(path, { data, file, filename, cookie, host = "mts.test", from = origin } = {}) {
    const headers = { host };
    if (cookie) headers.cookie = cookie;
    const body = file ?? (data && JSON.stringify(data));
    if (file) Object.assign(headers, {
      origin: from, "content-type": "application/pdf", "content-length": file.length,
      "x-document-name": encodeURIComponent(filename),
    });
    else if (data) Object.assign(headers, { origin: from, "content-type": "application/json" });
    return new Promise((resolve, reject) => {
      const req = httpRequest(local + path, { headers, method: body ? "POST" : "GET" }, (response) => {
        const buffers = [];
        response.on("data", (value) => buffers.push(value));
        response.once("error", reject);
        response.once("end", () => {
          const bytes = Buffer.concat(buffers);
          resolve({ status: response.statusCode, headers: response.headers, bytes,
            json: () => JSON.parse(bytes.toString()) });
        });
      });
      req.once("error", reject);
      req.end(body);
    });
  }
  assert.equal((await request("/healthz")).status, 200);
  const home = await request("/");
  assert.equal(home.status, 200);
  assert.equal(home.headers["www-authenticate"], undefined);
  assert.equal(home.headers["set-cookie"], undefined);
  assert.match(home.headers["cache-control"], /public, max-age=0, s-maxage=60/);
  assert.equal((await request("/?campaign=test")).headers.etag, home.headers.etag);
  assert.equal((await request("/", { host: "other.test" })).status, 403);
  assert.equal((await request("/assets/missing.js")).status, 404);
  const guestState = await request("/local/state");
  assert.equal(guestState.status, 200);
  assert.equal(guestState.headers["cache-control"], "no-store");
  const [guestCookie] = guestState.headers["set-cookie"][0].split(";");
  const stateForGuest = async () => (await request("/local/state", { cookie: guestCookie })).json();
  const likeStory = (story, liked, cookie = guestCookie) =>
    request("/local/story-like", { cookie, data: { story, liked } });
  assert.equal((await request("/local/entry", { data: {} })).status, 403);
  assert.equal((await request("/admin")).status, 200);
  assert.equal((await request("/admin/api/state")).status, 401);
  assert.equal((await request("/admin/api/users", { cookie: guestCookie })).status, 401);
  assert.equal((await request("/admin", { host: "other.test" })).status, 403);
  assert.deepEqual(await (await request("/admin/api/session")).json(), { login: null });
  assert.equal((await request("/admin/api/setup", { data: {} })).status, 404);
  assert.equal((await request("/admin/api/login", { data: {} })).status, 404);
  assert.equal((await request("/admin/preview?door=9")).status, 401);
  const cookie = existingStaffSession(dir);
  assert.deepEqual((await request("/admin/api/session", { cookie })).json(), { login: staffEmail });
  const preview = await request("/admin/preview?door=9", { cookie });
  assert.equal(preview.status, 200);
  assert.equal(preview.headers["cache-control"], "no-store");
  assert.match(preview.bytes.toString(), /name="radio-admin-preview" content="1"/);
  assert.doesNotMatch(home.bytes.toString(), /name="radio-admin-preview"/);
  const result = await request("/admin/api/state", { cookie: cookie.split(";")[0] });
  assert.equal(result.status, 200);
  assert.equal(result.headers["cache-control"], "no-store");
  assert.equal((await request("/admin")).headers["cache-control"], "no-store");
  assert.deepEqual((await result.json()).rows, []);
  await request("/admin/api/statistics").then(response => assert.equal(response.status, 401));
  const statistics = await request("/admin/api/statistics", { cookie: cookie.split(";")[0] });
  assert.equal(statistics.status, 200);
  assert.deepEqual(statistics.json().companies, [{ company: "ПАО «МТС»", count: 1 }]);
  const users = await request("/admin/api/users", { cookie: cookie.split(";")[0] });
  assert.equal(users.status, 200);
  assert.equal(users.headers["cache-control"], "no-store");
  assert.deepEqual(users.json(), { users: [{ email: staffEmail, name: "Мария Орлова", company: "МТС", city: "Москва",
    migrated: false, admin: true, canRevokeAdmin: false }], total: 1, page: 1, pages: 1 });
  assert.equal((await request("/admin/api/users-export", { cookie: guestCookie })).status, 401);
  const exportedUsers = await request("/admin/api/users-export?q=missing&page=2", { cookie: cookie.split(";")[0] });
  assert.equal(exportedUsers.status, 200);
  assert.equal(exportedUsers.headers["cache-control"], "no-store");
  assert.deepEqual(exportedUsers.json(), { rows: [["Мария Орлова", staffEmail, "МТС"]] });
  const rulesUrl = "/documents/rules.pdf";
  const consentUrl = "/documents/consent.pdf";
  const pdf = (version) => Buffer.from(`%PDF-1.7\n% ${version}\n%%EOF\n`);
  const upload = (kind, file, options = {}) => request("/admin/api/documents/" + kind, {
    file, filename: "Правила акции.pdf", cookie: cookie.split(";")[0], ...options,
  });
  assert.deepEqual((await stateForGuest()).documents, []);
  assert.equal((await request(rulesUrl)).status, 404);
  assert.equal((await upload("rules", pdf("v1"), { cookie: guestCookie })).status, 401);
  assert.equal((await upload("rules", pdf("v1"), { from: "https://outside.test" })).status, 403);
  assert.equal((await upload("rules", Buffer.alloc(maxDocumentBytes + 1))).status, 413);
  assert.equal((await upload("rules", Buffer.from("<html>"))).status, 422);
  assert.equal((await upload("rules", pdf("v1"))).status, 200);
  const publishedRules = await request(rulesUrl);
  assert.equal(publishedRules.headers["content-type"], "application/pdf");
  assert.equal(publishedRules.headers["content-disposition"], 'inline; filename="rules.pdf"');
  assert.deepEqual(publishedRules.bytes, pdf("v1"));
  assert.equal((await request(consentUrl)).status, 404);
  assert.equal((await upload("consent", pdf("consent"), { filename: "Согласие.pdf" })).status, 200);
  assert.equal((await upload("rules", pdf("v2"), { filename: "Новые правила.pdf" })).status, 200);
  assert.deepEqual((await request(rulesUrl)).bytes, pdf("v2"));
  assert.deepEqual((await request(consentUrl)).bytes, pdf("consent"));
  assert.deepEqual((await stateForGuest()).documents.sort(), ["consent", "rules"]);
  const documentState = await request("/admin/api/state", { cookie: cookie.split(";")[0] });
  assert.deepEqual(documentState.json().documents, { rules: "Новые правила.pdf", consent: "Согласие.pdf" });
  const db = new DatabaseSync(join(dir, "radio.sqlite"));
  const text = "Мы запустили новый проект вместе с коллегами.";
  const insertStory = db.prepare(
    "INSERT INTO entries(kind,author,status,data) VALUES('stories','participant','pending',?)",
  );
  const { lastInsertRowid: story } = insertStory.run(JSON.stringify({
    name: "Анна Смирнова", city: "Москва", category: "Победа команды", text, email: "private@example.org",
  }));
  const newerText = "Коллеги помогли подготовить еще один выпуск.";
  const { lastInsertRowid: newerStory } = insertStory.run(JSON.stringify({
    name: "Иван Орлов", city: "Казань", category: "Другое", text: newerText,
  }));
  db.close();
  const moderate = (id, status, rev) => request("/admin/api/edit", {
    cookie: cookie.split(";")[0], data: { id, rev, action: "status", status },
  });
  assert.deepEqual((await stateForGuest()).stories, []);
  assert.equal((await likeStory(story, true)).status, 404);
  assert.equal((await moderate(story, "approved", 0)).status, 200);
  const published = ["Анна Смирнова · Москва", text, 0, story, "Победа команды", false];
  assert.deepEqual((await stateForGuest()).stories, [published]);
  assert.equal((await moderate(newerStory, "approved", 0)).status, 200);
  const newerPublished = ["Иван Орлов · Казань", newerText, 0, newerStory, "Другое", false];
  assert.deepEqual((await stateForGuest()).stories, [newerPublished, published]);
  assert.equal((await likeStory(story, true, "")).status, 403);
  assert.equal((await likeStory(story, true)).status, 200);
  assert.equal((await likeStory(story, true)).status, 200);
  assert.deepEqual((await stateForGuest()).stories, [
    ["Анна Смирнова · Москва", text, 1, story, "Победа команды", true],
    newerPublished,
  ]);
  const otherGuest = await request("/local/state");
  assert.equal(otherGuest.json().stories[0][2], 1);
  assert.equal(otherGuest.json().stories[0][5], false);
  assert.ok(!JSON.stringify(otherGuest.json().stories).includes("private@example.org"));
  assert.equal((await likeStory(story, false)).status, 200);
  assert.deepEqual((await stateForGuest()).stories, [newerPublished, published]);
  assert.equal((await moderate(story, "rejected", 1)).status, 200);
  assert.deepEqual((await stateForGuest()).stories, [newerPublished]);
  assert.equal((await likeStory(story, true)).status, 404);
  const rankedDb = new DatabaseSync(join(dir, "radio.sqlite"));
  const addRankedStory = rankedDb.prepare(
    "INSERT INTO entries(kind,author,status,data) VALUES('stories','fixture-author',?,?)",
  );
  const addLike = rankedDb.prepare("INSERT INTO story_likes(story,author) VALUES(?,?)");
  function rankedStory(category, likes, status = "approved", sample = 0) {
    const { lastInsertRowid: id } = addRankedStory.run(status, JSON.stringify({
      name: "Автор Тестовый", email: "private@example.org", category, text, sample,
    }));
    for (let i = 0; i < likes; i++) addLike.run(id, "fixture-voter-" + i);
    return id;
  }
  const firstPlace = rankedStory("Победа команды", 5);
  const thirdPlace = rankedStory("Победа команды", 3);
  const secondPlace = rankedStory("Победа команды", 3);
  const fourthPlace = rankedStory("Победа команды", 2);
  const seventhPlace = rankedStory("Победа команды", 1);
  const sixthPlace = rankedStory("Победа команды", 1);
  const fifthPlace = rankedStory("Победа команды", 1);
  const otherCategory = rankedStory("Другое", 1);
  rankedStory("Победа команды", 10, "rejected");
  rankedStory("Победа команды", 12, "approved", 1);
  rankedDb.close();
  const ranked = (await request("/admin/api/state", { cookie: cookie.split(";")[0] })).json().rows;
  assert.deepEqual(
    ranked.filter((x) => x.storyRank).map((x) => [x.id, x.likes, x.storyRank]),
    [[otherCategory, 1, 1], [fifthPlace, 1, 5], [sixthPlace, 1, 6], [fourthPlace, 2, 4], [secondPlace, 3, 2], [thirdPlace, 3, 3], [firstPlace, 5, 1]],
  );
  assert.equal(ranked.find((x) => x.id === fourthPlace).likes, 2);
  assert.equal(ranked.find((x) => x.id === seventhPlace).storyRank, undefined);
  assert.equal(ranked.find((x) => x.id === firstPlace).email, "private@example.org");
  assert.ok(!JSON.stringify(ranked).includes("fixture-voter-"));
  assert.equal((await request("/admin/api/password", { cookie, data: {} })).status, 404);
  assert.equal((await request("/local/account-logout", { cookie, data: {} })).status, 200);
  assert.equal((await request("/admin/api/state", { cookie: cookie.split(";")[0] })).status, 401);
});

test("Подтвержденные ответы и неизменяемый протокол розыгрыша", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "radio-draw-"));
  const messages = new Map();
  const server = editorServer(dir, {
    initialAdmins: new Set(["anna@mts.ru"]),
    sendParticipantMail: async (email, message) => messages.set(email, message),
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(async () => {
    await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true });
  });
  const base = "http://127.0.0.1:" + server.address().port;
  const cookies = new Map();
  async function send(who, path, data, status = 200) {
    const jar = cookies.get(who) || new Map();
    cookies.set(who, jar);
    const res = await fetch(base + path, {
      method: data ? "POST" : "GET",
      headers: { Origin: base, Cookie: [...jar.values()].join("; "), "Content-Type": "application/json" },
      body: data ? JSON.stringify(data) : undefined,
    });
    const body = await res.json();
    assert.equal(res.status, status, JSON.stringify(body));
    for (const header of res.headers.getSetCookie()) {
      const cookie = header.split(";")[0];
      jar.set(cookie.split("=")[0], cookie);
    }
    return body;
  }
  const entry = { kind: "answers", round: 8, name: "Подмена Имени", email: "wrong@mts.ru", city: "Подмена", text: "Ёлка" };
  await send("anna", "/local/state", {});
  assert.deepEqual(await send("anna", "/local/support-profile"), { account: null });
  await send("anna", "/local/entry", entry, 401);
  await send("anna", "/local/story-like", { story: 1, liked: true }, 401);
  await send("anna", "/local/account-register", { email: "anna@unlisted.mts.ru" }, 403);
  assert.equal(messages.size, 0);
  for (const [first, last, email, response] of [
    ["Анна", "Смирнова", "anna@mts.ru", "Ёлка"],
    ["Иван", "Орлов", "ivan@mts.ru", "елка"],
    ["Сергей", "Громов", "sergei@mts.ru", "снег"],
  ]) {
    await send(first === "Анна" ? "anna" : email, "/local/state", {});
    const who = first === "Анна" ? "anna" : email;
    const minsk = first !== "Иван";
    const city = minsk ? profileCities.findIndex(({ name }) => name === "Минск") : first === "Иван" ? 0 : 1;
    const company = first === "Анна" ? "МТС" : first === "Иван" ? "ПАО «МТС-Банк»" : 'ПАО "МТС Банк"';
    await send(who, "/local/account-register", { first, last, email, company, city, consent: true }, 202);
    await send(who, "/local/account-complete", { token: "invalid", password: "012345" }, 400);
    const { token } = messages.get(email);
    const { member } = await send(who, "/local/account-complete", { token, password: "012345" });
    const { account } = await send(who, "/local/support-profile");
    assert.deepEqual(account, { id: createHash("sha256").update("participant/" + email).digest("hex"),
      name: first + " " + last, email });
    assert.equal(member.city, city ?? null);
    const session = (await send(who, "/local/state", {})).member;
    assert.equal(session.city, city ?? null);
    if (minsk) assert.equal(session.cityName, "Минск");
    await send(who, "/local/entry", { ...entry, text: response });
    await send(who, "/local/entry", { ...entry, text: response }, 422);
  }
  const admin = (route, data, status) => send("anna", "/admin/api/" + route, data, status);
  await send("ivan@mts.ru", "/admin/api/statistics", undefined, 401);
  const companyStats = await admin("statistics");
  assert.deepEqual(companyStats.companies, [
    { company: "ПАО «МТС-Банк»", count: 2 },
    { company: "ПАО «МТС»", count: 1 },
  ]);
  assert.equal(companyStats.metrics.registered, 3);
  await send("guest", "/local/state", {});
  await send("guest", "/local/event", { name: "starsStart" }, 401);
  process.env.MTS_GAME_REWARD_GROUPS = "12,34,56,78,90";
  const starPlayer = "ivan@mts.ru";
  const refusedChat = await send(starPlayer, "/local/entry", { kind: "chat", text: "х у й" }, 422);
  assert.match(refusedChat.error, /недопустимые слова/);
  const { sequence } = await send(starPlayer, "/local/event", { name: "starsStart" });
  assert.equal(sequence.length, 5);
  assert.equal(new Set(sequence).size, 5);
  assert.ok(sequence.every(star => Number.isInteger(star) && star >= 0 && star < 10));
  assert.deepEqual(await send(starPlayer, "/local/event", { name: "starsStart" }), { sequence });
  await send(starPlayer, "/local/event", { name: "starsWin", value: JSON.stringify([...sequence].reverse()) }, 422);
  assert.deepEqual(await send(starPlayer, "/local/event", { name: "starsWin", value: JSON.stringify(sequence) }), { won: true, digits: "12" });
  assert.deepEqual(await send(starPlayer, "/local/event", { name: "starsStart" }), { won: true, digits: "12" });
  assert.equal((await send(starPlayer, "/local/state", {})).starsWon, true);
  await send("guest", "/local/event", { name: "pairsStart" }, 401);
  await send(starPlayer, "/local/event", { name: "pairsStart" }, 409);
  await send(starPlayer, "/admin/api/open-final", {}, 401);
  assert.deepEqual(await admin("open-final", {}), { ok: true, version: 1 });
  assert.equal((await admin("open-final", {})).version, 1);
  const { deck } = await send(starPlayer, "/local/event", { name: "pairsStart" });
  assert.equal(deck.length, 10);
  const pairs = Array.from({ length: 5 }, (_, face) => deck.flatMap((id, index) => id === face ? [index] : []));
  assert.ok(pairs.every(pair => pair.length === 2));
  await send(starPlayer, "/local/event", { name: "pairsWin", matches: [pairs[0], ...pairs.slice(0, 4)] }, 422);
  assert.deepEqual(await send(starPlayer, "/local/event", { name: "pairsWin", matches: pairs }), { won: true, digits: "90" });
  assert.deepEqual(await send(starPlayer, "/local/event", { name: "pairsStart" }), { won: true, digits: "90" });
  assert.equal((await send(starPlayer, "/local/state", {})).pairsWon, true);
  await send("guest", "/local/event", { name: "confettiStart" }, 401);
  const { plan } = await send(starPlayer, "/local/event", { name: "confettiStart" });
  const red = plan.filter(item => item.color === 0);
  assert.ok(red.length >= 12);
  const caught = red.slice(0, 12).map(item => ({ id: item.id, at: item.delay + 100 }));
  await send(starPlayer, "/local/event", { name: "confettiWin", caught: [...caught.slice(0, 11), caught[0]] }, 422);
  const confettiDb = new DatabaseSync(join(dir, "radio.sqlite"));
  try {
    confettiDb.prepare("UPDATE events SET created=? WHERE name='confettiStart' AND author=?")
      .run(Date.now() - 30000, createHash("sha256").update("participant/" + starPlayer).digest("hex"));
  } finally { confettiDb.close(); }
  const tooManyMissed = red.slice(3, 15).map(item => ({ id: item.id, at: item.delay + 100 }));
  await send(starPlayer, "/local/event", { name: "confettiWin", caught: tooManyMissed }, 422);
  assert.deepEqual(await send(starPlayer, "/local/event", { name: "confettiWin", caught }), { won: true, digits: "34" });
  assert.equal((await send(starPlayer, "/local/state", {})).confettiWon, true);
  await send("guest", "/local/event", { name: "warmStart" }, 401);
  const { plan: warmPlan } = await send(starPlayer, "/local/event", { name: "warmStart" });
  assert.equal(warmPlan.length, 3);
  const picks = warmPlan.map(({ target, swaps }) => warmOrder(swaps).indexOf(target));
  await send(starPlayer, "/local/event", { name: "warmWin", picks: [(picks[0] + 1) % 3, ...picks.slice(1)] }, 422);
  assert.deepEqual(await send(starPlayer, "/local/event", { name: "warmWin", picks }), { won: true, digits: "56" });
  assert.deepEqual(await send(starPlayer, "/local/event", { name: "warmStart" }), { won: true, digits: "56" });
  assert.equal((await send(starPlayer, "/local/state", {})).warmWon, true);
  await send("guest", "/local/event", { name: "globeStart" }, 401);
  const { order: globeOrder } = await send(starPlayer, "/local/event", { name: "globeStart", pieces: 20 });
  assert.equal(new Set(globeOrder).size, 20);
  const placements = Array.from({ length: 20 }, (_, i) => i);
  await send(starPlayer, "/local/event", { name: "globeWin", placements: placements.slice(0, 19) }, 422);
  assert.deepEqual(await send(starPlayer, "/local/event", { name: "globeWin", placements }), { won: true, digits: "78" });
  assert.equal((await send(starPlayer, "/local/state", {})).globeWon, true);
  assert.deepEqual((await send(starPlayer, "/local/state", {})).phoneGroups,
    { starsWon: "12", confettiWon: "34", warmWon: "56", globeWon: "78", pairsWon: "90" });
  const legacyPlayer = "sergei@mts.ru";
  assert.deepEqual((await send(legacyPlayer, "/local/state", { email: starPlayer })).phoneGroups, {});
  assert.deepEqual((await send("guest", "/local/state", { email: starPlayer })).phoneGroups, {});
  const { order: legacyOrder } = await send(legacyPlayer, "/local/event", { name: "globeStart" });
  assert.equal(new Set(legacyOrder).size, 24);
  await send(legacyPlayer, "/local/event", { name: "globeWin", placements }, 422);
  const legacyPlacements = Array.from({ length: 24 }, (_, i) => i);
  assert.deepEqual(await send(legacyPlayer, "/local/event", { name: "globeWin", placements: legacyPlacements }), { won: true, digits: "78" });
  assert.deepEqual((await send(legacyPlayer, "/local/state", {})).phoneGroups, { globeWon: "78" });
  const foreignCity = { name: " Алматы ", country: "Казахстан", version: 1 };
  await send("ivan@mts.ru", "/admin/api/foreign-city", foreignCity, 401);
  assert.deepEqual(await admin("session"), { login: "anna@mts.ru" });
  await admin("foreign-city", foreignCity);
  await admin("foreign-city", { ...foreignCity, name: "алматы", version: 2 }, 409);
  await admin("foreign-city", { name: "Ереван", country: "Армения", version: 0 }, 409);
  await admin("foreign-city", { name: "Ереван", country: "Армения", version: 2 });
  await admin("settings", { config: defaults, version: 3 });
  const publicConfig = (await send("new-participant", "/local/state")).config;
  assert.equal(publicConfig.final, true);
  assert.deepEqual(publicConfig.foreignCities, [["Алматы", "Казахстан"], ["Ереван", "Армения"]]);
  const foreignEmail = "new@mts.ru";
  await send("new-participant", "/local/account-register", {
    first: "Ольга", last: "Смирнова", email: foreignEmail, company: "МТС", city: profileCities.length, consent: true,
  }, 202);
  await send("new-participant", "/local/account-complete", { token: messages.get(foreignEmail).token, password: "012345" });
  const foreignMember = (await send("new-participant", "/local/state")).member;
  assert.equal(foreignMember.city, profileCities.length);
  assert.equal(foreignMember.cityName, "Алматы");
  assert.equal((await send("sergei@mts.ru", "/local/state")).member.cityName, "Минск");
  const song = { kind: "tracks", text: "Зимняя песня", region: "Юг", city: "Подмена", cityId: 1 };
  await send("anna", "/local/entry", song, 422);
  await send("guest", "/local/state", {});
  await send("guest", "/local/profile-city", { city: 0 }, 401);
  assert.equal((await send("anna", "/local/profile-city", { city: 0 })).member.cityName, "Москва");
  assert.equal((await send("anna", "/local/state", {})).member.cityName, "Москва");
  const moscowTrack = await send("anna", "/local/entry", song);
  assert.equal((await send("ivan@mts.ru", "/local/profile-city", { city: 1 })).member.cityName, "Санкт-Петербург");
  const northwestTrack = await send("ivan@mts.ru", "/local/entry", song);
  const allRows = (await admin("state")).rows.filter((row) => !row.sample);
  assert.deepEqual(topTracks(allRows, "Москва и МО").find((track) => track.title === song.text).ids, [moscowTrack.id]);
  assert.deepEqual(topTracks(allRows, "Северо-Запад").find((track) => track.title === song.text).ids, [northwestTrack.id]);
  assert.ok(!topTracks(allRows, "Юг").some((track) => track.title === song.text));
  assert.equal(allRows.find((row) => row.id === moscowTrack.id).city, "Москва");
  await send("anna", "/local/entry", { ...song, text: "Вторая композиция" });
  await send("anna", "/local/profile-city", { city: 1 });
  await send("anna", "/local/entry", { ...song, text: "Третья композиция" });
  const limit = await send("anna", "/local/entry", { ...song, text: "Четвертая композиция" }, 422);
  assert.equal(limit.error, "Уже отправлено три трека");
  assert.equal((await send("anna", "/local/state", {})).mine.filter((row) => row.kind === "tracks").length, 3);
  const rows = allRows.filter((row) => row.verified);
  assert.equal(rows.length, 3);
  const candidates = eligibleAnswers(rows, 8, "елка");
  assert.deepEqual(candidates.map(({ first, last, email }) => [first, last, email]), [
    ["Анна", "Смирнова", "anna@mts.ru"], ["Иван", "Орлов", "ivan@mts.ru"],
  ]);
  assert.equal(eligibleAnswers([...rows, { ...rows[2], id: 9999 }], 8, "елка").length, 2);
  await admin("answer-key", { round: 8, correct: "елка" });
  const hash = createHash("sha256").update(answerSnapshot(8, "елка", candidates)).digest("hex");
  await admin("answer-draw", { round: 8, correct: "елка", hash: "stale" }, 409);
  const draw = await admin("answer-draw", { round: 8, correct: "елка", hash });
  assert.equal(draw.count, 2);
  assert.deepEqual(draw.winner, candidates[draw.winnerIndex]);
  await send("guest", "/admin/api/answer-draw/8", undefined, 401);
  assert.deepEqual((await admin("answer-draw/8")).candidates, candidates);
  await admin("answer-draw", { round: 8, correct: "елка", hash }, 409);
  await admin("answer-key", { round: 8, correct: "снег" }, 409);
  await send("anna", "/local/entry", { ...entry, text: "другой ответ" }, 409);
  const submittedStory = await send("anna", "/local/entry", {
    ...entry, kind: "stories", category: "Победа команды", text: "Коллеги вместе подготовили замечательный проект к празднику.",
  });
  const adminStory = (await admin("state")).rows.find((x) => x.id === submittedStory.id);
  assert.equal(adminStory.name, "Анна Смирнова");
  assert.equal(adminStory.email, "anna@mts.ru");
  assert.equal(adminStory.city, "Санкт-Петербург");
  await admin("edit", { id: submittedStory.id, rev: 0, action: "status", status: "approved" });
  await send("ivan@mts.ru", "/local/story-like", { story: submittedStory.id, liked: true });
  await send("ivan@mts.ru", "/local/story-like", { story: submittedStory.id, liked: true });
  const publishedStory = (await send("guest", "/local/state", {})).stories[0];
  assert.deepEqual(publishedStory, [
    "Анна Смирнова · Санкт-Петербург", adminStory.text, 1, submittedStory.id, "Победа команды", false,
  ]);
  const reset = { email: "ivan@mts.ru", confirmed: true };
  await send("guest", "/admin/api/user-reset-advent", reset, 401);
  await send("ivan@mts.ru", "/admin/api/user-reset-advent", reset, 401);
  await admin("user-reset-advent", { ...reset, confirmed: false }, 422);
  const ivan = (path, data, status) => send(reset.email, "/local/" + path, data, status);
  await ivan("event", { name: "quiz", value: "1" });
  await ivan("event", { name: "map", value: "0,1" });
  await ivan("event", { name: "doorOpen", value: "1" });
  await ivan("event", { name: "doorOpen", value: "1" });
  await ivan("event", { name: "doorOpen", value: "12" });
  const chat = await ivan("entry", { kind: "chat", text: "Сообщение для проверки" });
  const ivanStory = await ivan("entry", {
    kind: "stories", category: "Победа команды", text: "Подготовили новогоднюю открытку для коллег всей командой.",
  });
  await admin("edit", { id: ivanStory.id, rev: 0, action: "status", status: "approved" });
  await send("anna", "/local/story-like", { story: ivanStory.id, liked: true });
  const date = moscowDay();
  const reportPath = "/admin/api/daily-report?date=" + date;
  await send("guest", reportPath, undefined, 401);
  await send(reset.email, reportPath, undefined, 401);
  await admin("daily-report?date=2026-02-31", undefined, 422);
  const report = await admin("daily-report?date=" + date);
  const dailyIvan = report.users.find(user => user.email === reset.email);
  assert.equal(dailyIvan.counts.quiz, 1);
  assert.equal(dailyIvan.counts.starsWin, 1);
  assert.equal(dailyIvan.counts.pairsWin, 1);
  assert.equal(dailyIvan.counts.confettiWin, 1);
  assert.equal(dailyIvan.counts.warmWin, 1);
  assert.equal(dailyIvan.counts.globeWin, 1);
  assert.equal(dailyIvan.counts.opened, 2);
  assert.equal(dailyIvan.counts.final, 1);
  assert.equal(dailyIvan.counts.tracks, 1);
  assert.equal(dailyIvan.counts.stories, 1);
  assert.equal(dailyIvan.counts.storyLike, 1);
  assert.equal(dailyIvan.counts.map, 0);
  assert.equal(dailyIvan.counts.answer8, 1);
  assert.equal(dailyIvan.counts.chat, 1);
  assert.equal(report.users.find(user => user.email === foreignEmail).active, false);
  const yesterday = moscowDay(new Date(Date.now() - 86400000));
  const boundary = Date.parse(date + "T00:00:00+03:00");
  const db = new DatabaseSync(join(dir, "radio.sqlite"));
  try {
    db.prepare("UPDATE participant_accounts SET consent_at=?,registered_at=? WHERE email=?")
      .run(boundary - 86400000, boundary - 1, reset.email);
    db.prepare("INSERT INTO events VALUES(?,?,?,?)").run(
      createHash("sha256").update("participant/" + reset.email).digest("hex"), "quiz", "2", boundary - 1);
  } finally { db.close(); }
  const previousReport = await admin("daily-report?date=" + yesterday);
  assert.equal(previousReport.totals.quiz, 1);
  assert.equal(previousReport.users.find(user => user.email === reset.email).registered, true);
  assert.equal((await admin("daily-report?date=" + date)).totals.quiz, 1);
  const cardMedia = "data:image/jpeg;base64," + readFileSync(new URL("../assets/characters.jpg", import.meta.url)).toString("base64");
  const postcard = { kind: "cards", text: "Тестовая открытка", media: cardMedia };
  const resetCards = { email: reset.email, confirmed: true };
  await send("guest", "/admin/api/user-reset-card-limit", resetCards, 401);
  await send(reset.email, "/admin/api/user-reset-card-limit", resetCards, 401);
  await admin("user-reset-card-limit", { ...resetCards, confirmed: false }, 422);
  const firstCards = [];
  for (let i = 0; i < 5; i++) firstCards.push((await ivan("entry", postcard)).id);
  const hideCard = { id: firstCards[0], hidden: true };
  await send("guest", "/local/card-hide", hideCard, 401);
  await send("anna", "/local/card-hide", hideCard, 404);
  await ivan("card-hide", hideCard);
  await ivan("card-hide", hideCard);
  assert.equal((await ivan("state", {})).mine.find(item => item.id === hideCard.id).hidden, true);
  assert.equal((await ivan("card-generation")).remaining, 0);
  await ivan("entry", postcard, 422);
  await ivan("card-hide", { ...hideCard, hidden: false });
  assert.equal((await ivan("state", {})).mine.find(item => item.id === hideCard.id).hidden, false);
  const otherQuota = (await send("anna", "/local/card-generation")).remaining;
  await admin("user-reset-card-limit", resetCards);
  assert.equal((await ivan("card-generation")).remaining, 5);
  assert.equal((await send("anna", "/local/card-generation")).remaining, otherQuota);
  const oldCards = (await ivan("state", {})).mine.filter(item => item.kind === "cards").map(item => item.id);
  assert.deepEqual(oldCards.sort((a, b) => a - b), firstCards);
  for (let i = 0; i < 5; i++) await ivan("entry", postcard);
  assert.equal((await ivan("card-generation")).remaining, 0);
  await ivan("entry", postcard, 422);
  assert.equal((await ivan("state", {})).mine.filter(item => item.kind === "cards").length, 10);
  await admin("user-reset-advent", reset);
  const resetState = await ivan("state", {});
  assert.match(resetState.adventReset, /^[a-f0-9]{64}$/);
  assert.deepEqual(resetState.mine, []);
  assert.equal(resetState.member.email, reset.email);
  assert.equal(resetState.starsWon, false);
  assert.equal(resetState.pairsWon, false);
  assert.equal(resetState.confettiWon, false);
  assert.equal(resetState.warmWon, false);
  assert.equal(resetState.globeWon, false);
  assert.equal(resetState.member.cityName, "Санкт-Петербург");
  assert.ok(resetState.chat.some((item) => item.id === chat.id));
  assert.deepEqual(resetState.stories, [[...publishedStory.slice(0, 2), 0, ...publishedStory.slice(3)]]);
  assert.equal((await admin("state")).rows.some((row) => row.id === ivanStory.id), false);
  assert.deepEqual((await admin("answer-draw/8")).candidates, candidates);
  await ivan("event", { name: "map", value: "0,2" });
  const secondTrack = await ivan("entry", song);
  assert.notEqual(secondTrack.id, northwestTrack.id);
  await send("anna", "/local/account-logout", {});
  assert.deepEqual(await send("anna", "/local/support-profile"), { account: null });
  await send("anna", "/local/entry", { ...entry, round: 9 }, 401);
});

test("Региональный топ, уникальность и выгрузка", () => {
  const r = regions[0],
    row = { kind: "tracks", region: r, status: "pending", author: "a", text: "Трек — Ёлка" };
  const records = [
    row,
    { ...row, text: " елка  " },
    { ...row, author: "b", status: "approved", text: "Трек - елка" },
    { ...row, author: "c", region: regions[1] },
    { ...row, author: "d", status: "rejected" },
  ];
  assert.deepEqual(topTracks(records, r).map(({ title, count }) => [title, count]), [["Ёлка", 2]]);
  assert.equal(topTracks(records, r, true)[0].count, 1);
  assert.equal(topTracks(records)[0].count, 3);
  assert.equal(topTracks(records, regions[2]).length, 0);
  assert.deepEqual(topTracks([
    { ...row, text: "ABBA — Happy New Year" },
    { ...row, text: "Ёлка — До-свидания" },
    { ...row, text: "До-свидания" },
  ], r).map(({ title }) => title), ["До-свидания", "Happy New Year"]);
  assert.equal(csv([["=1+1", 'трек;"джаз"']]), '\ufeff"\'=1+1";"трек;""джаз"""');
});
test("Этапы по московскому времени", () => {
  const c = { ...defaults, preview: false };
  for (const [date, v] of [
    ["15T20:59", -1],
    ["15T21:00", 1],
    ["22T22:00", 7],
    ["23T05:00", 8],
    ["23T05:59", 8],
    ["23T06:00", 9],
    ["23T07:00", 10],
    ["23T08:00", 11],
    ["23T08:30", 11],
    ["23T09:00", 13],
  ]) {
    assert.equal(phaseAt(c, Date.parse("2026-12-" + date + ":00Z")), v);
  }
  assert.equal(phaseAt({ ...c, final: true }, Date.parse("2026-12-23T08:45:00Z")), 11);
});
test("Крупный видеоплеер появляется в 06:00 МСК, до открытия игр эфира", () => {
  const config = { ...defaults, preview: false };
  const start = videoLayoutStart(config);
  assert.equal(start, Date.parse("2026-12-23T06:00:00+03:00"));
  assert.equal(phaseAt(config, start), 7);
  assert.equal(videoLayoutStart({ ...config, preview: true }), Infinity);
  assert.equal(chatAccepting(config, start - 1), false);
  assert.equal(chatAccepting(config, start), true);
  assert.equal(chatAccepting(config, Date.parse("2026-12-23T12:00:00+03:00")), false);
});
test("Сервер кабинета и восемь типов заявок", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "radio-test-"));
  let server, base;
  async function boot() {
    server = editorServer(dir, { initialAdmins }).listen(0, "127.0.0.1");
    await once(server, "listening");
    base = "http://127.0.0.1:" + server.address().port;
  }
  t.after(async () => {
    if (server?.listening) await new Promise((resolve) => server.close(resolve));
    rmSync(dir, { recursive: true });
  });
  await boot();
  const cookie = {};
  async function call(path, who = "admin", data, code = 200, origin = base) {
    const res = await fetch(base + path, {
      method: data ? "POST" : "GET",
      headers: { Origin: origin, Cookie: cookie[who] || "", "Content-Type": "application/json" },
      body: data ? JSON.stringify(data) : undefined,
    });
    assert.equal(res.status, code, path + " " + who);
    const c = res.headers.get("set-cookie");
    if (c) {
      assert.match(c, /HttpOnly; SameSite=Strict/);
      cookie[who] = c.split(";")[0];
    }
    return res.headers.get("Content-Type").startsWith("application/json")
      ? res.json()
      : new Uint8Array(await res.arrayBuffer());
  }
  const endpoint = (action, data, status = 200, who = "admin") =>
    call("/admin/api/" + action, who, data, status);
  const getSession = () => endpoint("session"),
    state = () => endpoint("state");
  assert.deepEqual(await getSession(), { login: null });
  await endpoint("state", undefined, 401);
  cookie.admin = existingStaffSession(dir);
  cookie.second = existingStaffSession(dir);
  await call("/admin/api/settings", "admin", {}, 403, "http://outside.invalid");
  assert.deepEqual(await getSession(), { login: staffEmail });
  const first = await state();
  assert.equal(
    first.rows.some((x) => "hash" in x),
    false,
  );
  for (const r of regions) assert.equal(topTracks(first.rows, r).length, 10);
  const visitor = { name: "Тестовый слушатель", email: "anna@example.org", city: "Тула" };
  const getSite = (who = "listener", email = visitor.email) => call("/local/state", who, { email });
  assert.equal((await getSite()).config.allowed, undefined);
  await getSite("other");
  const create = (kind, info, code = 200, who = "listener") =>
    call(
      "/local/entry",
      who,
      { ...visitor, kind, text: "Проверка работы локального кабинета", ...info },
      code,
    );
  const audio = readFileSync(new URL("../assets/snd/v1.mp3", import.meta.url));
  const jpg = readFileSync(new URL("../assets/characters.jpg", import.meta.url));
  const fixtures = {
    air: { phone: "+7 000 000-00-00", team: "Отдел", category: "История" },
    greetings: {
      to: "Студия",
      consent: false,
      media: "data:audio/mpeg;base64," + audio.toString("base64"),
    },
    stories: { category: "Другое" },
    tracks: { region: "Центр", text: "Группа — Новая песня" },
    cards: { media: "data:image/jpeg;base64," + jpg.toString("base64") },
    answers: { round: 9 },
  };
  for (const kind of queues) await create(kind, fixtures[kind]);
  const data = await state(),
    rows = data.rows.filter((x) => !x.sample);
  assert.equal(rows.length, 8);
  const entry = (kind) => rows.find((x) => x.kind === kind);
  assert.equal((await getSite("other")).mine.length, 0);
  assert.equal((await getSite("listener", "other@mts.ru")).mine.length, 0);
  assert.equal((await getSite()).mine.length, 7);
  assert.equal((await getSite("other")).chat[0].id, entry("chat").id);
  for (const text of ["Какой пиздец", "х у й", "п.и.з.д.е.ц", "супер-пиздец", "п1здец", "бл*ть", "xуй", "pizdec"]) {
    assert.match(chatProfanityError(text), /недопустимые слова/);
    const result = await create("chat", { text }, 422);
    assert.match(result.error, /недопустимые слова/);
  }
  for (const text of ["Привет, коллеги!", "С Новым годом!", "Перестрахуйся, пожалуйста", "2027 год"]) {
    assert.equal(chatProfanityError(text), "");
  }
  assert.equal((await getSite("other")).chat.length, 1);
  assert.equal((await state()).rows.filter(row => row.kind === "chat" && !row.sample).length, 1);

  await create("tracks", { text: "группа - новая песня", region: "Центр" }, 422);
  await create("tracks", { region: "Центр", email: "wrong@example.org" }, 422);
  await create("stories", { edit: entry("stories").id, category: "Победа команды" }, 409, "other");
  await create("stories", { category: "Другое", text: "У меня сегодня просто пиздец на работе" }, 422);
  assert.match(storyProfanityError("Такой х\u200bуй случился"), /недопустимые слова/);
  assert.equal(storyProfanityError("Наши сотрудники подготовили страховую программу."), "");
  await create("stories", { category: "Другое", text: "Слишком коротко" }, 422);
  await create("stories", { category: "Другое", text: "а".repeat(501) }, 422);
  const media = "/admin/media/" + entry("greetings").id;
  await call(media, "guest", undefined, 401);
  assert.equal((await call(media)).length, audio.length);
  await create("cards", { media: "data:image/jpeg;base64,IA==" }, 422);
  const edit = (kind, action, other = {}, code = 200) =>
    endpoint("edit", { id: entry(kind).id, rev: 0, action, ...other }, code);
  await edit("greetings", "status", { status: "aired" }, 422);
  const storyId = entry("stories").id;
  assert.equal(entry("stories").consent, false);
  assert.equal((await getSite()).mine.find((x) => x.id === storyId).consent, false);
  await edit("stories", "selected", {}, 422);
  await create("stories", { edit: storyId, category: "Другое", consent: true });
  assert.equal((await getSite()).mine.find((x) => x.id === storyId).consent, true);
  assert.equal((await state()).rows.find((x) => x.id === storyId).consent, true);
  await edit("stories", "selected", { rev: 1 });
  await edit("stories", "interesting", {}, 409);
  const like = (who, story, liked, status = 200) =>
    call("/local/story-like", who, { story, liked, email: visitor.email }, status);
  await like("other", storyId, true, 404);
  await endpoint("edit", { id: storyId, rev: 2, action: "status", status: "approved" });
  const newer = await create("stories", { category: "Победа команды" });
  await endpoint("edit", { id: newer.id, rev: 0, action: "status", status: "approved" });
  await endpoint("edit", { id: newer.id, rev: 1, action: "selected" }, 422);
  assert.deepEqual((await getSite("other")).stories.map((row) => row[3]), [newer.id, storyId]);
  assert.deepEqual((await getSite("listener")).stories.map((row) => row[3]), [newer.id, storyId]);
  await like("other", storyId, true);
  await like("other", storyId, true);
  let published = (await getSite("other")).stories;
  assert.deepEqual(published.map((row) => row[3]), [storyId, newer.id]);
  assert.deepEqual(published[0].slice(2), [1, storyId, "Другое", true]);
  assert.equal(published[1][4], "Победа команды");
  await getSite("voter");
  assert.equal((await getSite("voter")).stories[0][5], false);
  await like("other", storyId, false);
  published = (await getSite("other")).stories;
  assert.deepEqual(published.map((row) => row[3]), [newer.id, storyId]);
  assert.deepEqual(published[1].slice(2), [0, storyId, "Другое", false]);
  await edit("chat", "status", { status: "rejected" });
  assert.equal((await getSite("other")).chat.length, 0);
  assert.equal((await getSite()).chat.length, 0);
  assert.equal((await state()).rows.find((x) => x.id === entry("chat").id).status, "rejected");
  const rejectedModerator = await endpoint("message", { name: "Студия", text: "Бл*ть" }, 422);
  assert.match(rejectedModerator.error, /недопустимые слова/);
  assert.equal((await getSite("other")).chat.length, 0);
  await endpoint("message", { name: "Студия", text: "Привет из студии" });
  const [moderatorMessage] = (await getSite("other")).chat;
  assert.equal(moderatorMessage.host, true);
  assert.equal(moderatorMessage.name, "Модератор");
  await edit("chat", "block", { blocked: true, rev: 1 });
  assert.equal((await getSite()).chatBlocked, true);
  assert.equal((await getSite()).blocked, false);
  await create("chat", {}, 403);
  await like("listener", storyId, true);
  await edit("chat", "block", { blocked: false, rev: 2 });
  assert.equal((await getSite()).chatBlocked, false);
  await edit("tracks", "track", { region: "Юг", text: "Группа — Другая песня" });
  assert.equal((await getSite()).mine.find((x) => x.kind === "tracks").region, "Юг");
  await edit("air", "block", { blocked: true });
  await create("chat", {}, 403);
  await endpoint("edit", { id: entry("air").id, action: "block", blocked: false, rev: 1 });
  await create("chat", {});
  let version = 0;
  for (const mode of [1, 5, 20, 30]) {
    await endpoint("chat-mode", { version: version++, mode });
    assert.equal((await getSite()).config.chatMode, mode);
    const limited = await create("chat", {}, 429);
    assert.equal(limited.code, "CHAT_SLOW");
    assert.ok(limited.retryAfterSeconds > 0 && limited.retryAfterSeconds <= mode);
  }
  await endpoint("chat-mode", { version: version++, mode: "paused" });
  assert.equal((await create("chat", {}, 409)).code, "CHAT_PAUSED");
  await endpoint("settings", { version: version++, config: { ...defaults, chat: false } });
  await create("chat", {}, 422);
  await endpoint("settings", { version: 0, config: defaults }, 409);
  await endpoint("settings", { version, config: { ...defaults, stream: "http://example.org" } }, 422);
  await call("/local/account-logout", "second", {});
  await endpoint("state", undefined, 401, "second");
  assert.deepEqual(await getSession(), { login: staffEmail });
  await new Promise((resolve) => server.close(resolve));
  await boot();
  assert.equal((await state()).config.chat, false);
  assert.equal((await state()).config.chatMode, "paused");
  assert.equal((await state()).rows.filter((x) => !x.sample).length, 11);
  await endpoint("settings", { version: (await state()).version, config: { ...defaults, preview: false, start: "2000-01-01", date: "2000-01-08", chat: false } });
  const storyVotes = (await getSite("other")).stories;
  await like("other", storyId, true, 409);
  await like("other", storyId, false, 409);
  assert.deepEqual((await getSite("other")).stories, storyVotes);
  await create("cards", {}, 409);
  await call("/local/account-logout", "admin", {});
  await endpoint("state", undefined, 401);
});
