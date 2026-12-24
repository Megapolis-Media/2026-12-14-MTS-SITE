// Optional smoke test using an installed Chrome. All participant requests stop at a local fixture.
import assert from "node:assert/strict";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { createServer } from "node:http";
import test from "node:test";
import { chromium } from "playwright-core";
import { publicDelivery } from "./editor/delivery.mjs";
import { defaults } from "./editor/shared.mjs";
import { gameRewardValues, rewardGroupsForWins } from "./editor/game-reward-values.mjs";
import { profileCities } from "./editor/profile-cities.mjs";

const { critical } = JSON.parse(readFileSync(new URL("./dist/manifest.json", import.meta.url)));
const allowed = new Set(["/", ...critical.map((file) => "/" + file)]);

test("Ссылка из письма открывает форму нового пароля без ввода кода", async (t) => {
  const { origin } = await fixture(t, true);
  const browser = await chromium.launch({
    ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : { channel: "chrome" }),
    args: ["--disable-background-networking"],
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: "reduce" });
  const token = "A".repeat(43);
  const member = { email: "fixture@mts.ru", first: "Мария", last: "Орлова", city: 0, company: "МТС", verified: true };
  let active = null;
  const mutations = [];
  await page.route("**/*", async (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    switch (url.pathname) {
      case "/local/state":
        return route.fulfill({ json: { config: defaults, phase: 0, member: active, chat: [],
          mine: [], stories: [], documents: [], stream: { cursor: 0, binding: "test" } } });
      case "/local/account-link":
        assert.deepEqual(route.request().postDataJSON(), { token });
        return route.fulfill({ json: { purpose: "register", consentVersion: "v1", consentChanged: false } });
      case "/local/account-complete":
        mutations.push(route.request().postDataJSON());
        active = member;
        return route.fulfill({ json: { member } });
      case "/local/event":
        return route.fulfill({ json: { ok: true } });
      default:
        return url.pathname.startsWith("/local/") ? route.abort() : route.continue();
    }
  });
  const response = await page.goto(origin + "/auth/link#token=" + token);
  assert.equal(response.status(), 200);
  assert.match(response.headers()["cache-control"], /no-store/);
  const password = page.getByLabel("Придумай пароль из 6 цифр");
  await password.waitFor();
  assert.equal(page.url(), origin + "/");
  assert.deepEqual(mutations, []);
  assert.equal(await page.getByLabel("Код входа").count(), 0);
  const create = page.getByRole("button", { name: "Создать аккаунт", exact: true });
  assert.equal(await create.isDisabled(), true);
  assert.equal(await page.locator(".passwordDigits > span").count(), 6);
  await password.fill("abcdef");
  assert.equal(await password.inputValue(), "");
  assert.equal(await create.isDisabled(), true);
  await password.fill("012");
  await password.press("Backspace");
  assert.equal(await password.inputValue(), "01");
  await password.selectText();
  await password.evaluate(input => {
    const clipboardData = new DataTransfer();
    clipboardData.setData("text/plain", "012 345");
    input.dispatchEvent(new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData }));
  });
  assert.equal(await password.inputValue(), "012345");
  assert.equal(await page.locator(".passwordDigits > span").allTextContents().then(cells => cells.join("")), "••••••");
  await password.fill("012345");
  assert.equal(await create.isEnabled(), true);
  await page.getByRole("button", { name: "Создать аккаунт", exact: true }).click();
  await page.locator("dialog").waitFor({ state: "detached" });
  assert.deepEqual(mutations, [{ token, password: "012345" }]);
});

test("Регистрация доступна после запроса восстановления и его ограничения", async (t) => {
  const { origin } = await fixture(t, true);
  const browser = await chromium.launch({
    ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : { channel: "chrome" }),
    args: ["--disable-background-networking"],
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: "reduce" });
  page.setDefaultTimeout(7500);
  const email = "first-time@mts.ru";
  let recoveryRequests = 0;
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/local/account-recover") {
      assert.deepEqual(route.request().postDataJSON(), { email });
      if (++recoveryRequests === 1) return route.fulfill({ status: 429,
        json: { code: "AUTH_MAIL_RATE_LIMITED", error: "Новое письмо пока нельзя запросить.", retryAfterSeconds: 60 } });
      return route.fulfill({ status: 202, json: { status: "accepted", retryAfterSeconds: 60 } });
    }
    if (url.pathname === "/local/state") return route.fulfill({ json: { config: defaults, phase: 0,
      member: null, chat: [], mine: [], stories: [], documents: [], stream: { cursor: 0, binding: "test" } } });
    return url.pathname.startsWith("/local/") ? route.abort() : route.continue();
  });
  await page.goto(origin);
  const form = page.locator(".accountForm");
  const recover = form.getByRole("button", { name: "Не помню пароль", exact: true });
  const register = form.getByRole("button", { name: "Зарегистрироваться", exact: true });
  const submitRecovery = form.getByRole("button", { name: "Отправить письмо", exact: true });
  const signupEmail = form.locator(".accountFields input[type=email]");
  await form.locator("input[type=email]").fill(email);
  await recover.click();
  assert.equal(await register.isVisible(), true);
  await submitRecovery.click();
  await form.getByText("Новое письмо пока нельзя запросить.", { exact: true }).waitFor();
  await register.click();
  assert.equal(await signupEmail.inputValue(), email);
  await form.getByRole("button", { name: "Ко входу", exact: true }).click();
  await recover.click();
  await submitRecovery.click();
  await form.getByRole("heading", { name: "Запрос на восстановление", exact: true }).waitFor();
  await form.getByText("Если аккаунт уже создан, мы отправим письмо для восстановления. Если ты впервые на сайте, зарегистрируйся.",
    { exact: true }).waitFor();
  await register.click();
  assert.equal(await signupEmail.inputValue(), email);
  assert.equal(recoveryRequests, 2);
});

test("Ссылка из письма администратора открывает анкету с подтверждённым адресом", async (t) => {
  const { origin } = await fixture(t, true);
  const browser = await chromium.launch({
    ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : { channel: "chrome" }),
    args: ["--disable-background-networking"],
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: "reduce" });
  page.setDefaultTimeout(7500);
  const token = "B".repeat(43), email = "invited@mts.ru", requests = [];
  const city = profileCities.findIndex(({ name }) => name === "Москва");
  assert.ok(city >= 0);
  let member = null;
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    switch (url.pathname) {
      case "/local/state":
        return route.fulfill({ json: { config: { ...defaults, companies: "МТС" }, phase: 0, member,
          chat: [], mine: [], stories: [], documents: [], stream: { cursor: 0, binding: "test" } } });
      case "/local/account-link":
        assert.deepEqual(route.request().postDataJSON(), { token });
        return route.fulfill({ json: { purpose: "register", invitationEmail: email, consentVersion: "v1", consentChanged: false } });
      case "/local/account-complete": {
        const request = route.request().postDataJSON();
        requests.push(request);
        member = { email, first: request.first, last: request.last, city, company: request.company, verified: true };
        return route.fulfill({ json: { member } });
      }
      case "/local/event":
        return route.fulfill({ json: { ok: true } });
      default:
        return url.pathname.startsWith("/local/") ? route.abort() : route.continue();
    }
  });

  await page.goto(origin + "/auth/link#token=" + token);
  const confirmedEmail = page.locator(".accountFields input[type=email]");
  await confirmedEmail.waitFor();
  assert.equal(await confirmedEmail.inputValue(), email);
  assert.equal(await confirmedEmail.evaluate(input => input.readOnly), true);
  assert.equal(requests.length, 0);
  await page.getByLabel("Имя", { exact: true }).fill("Мария");
  await page.getByLabel("Фамилия", { exact: true }).fill("Орлова");
  await page.getByRole("combobox", { name: "Компания" }).fill("МТС");
  await page.getByRole("option", { name: "МТС" }).click();
  await page.getByRole("combobox", { name: "Город" }).fill("Москва");
  await page.getByRole("option", { name: /^Москва/ }).first().click();
  const complete = page.getByRole("button", { name: "Создать аккаунт", exact: true });
  await page.getByLabel("Придумай пароль из 6 цифр").fill("012345");
  assert.equal(await complete.isDisabled(), true);
  await page.locator(".terms input[type=checkbox]").check();
  await complete.click();
  await page.locator("dialog").waitFor({ state: "detached" });
  assert.deepEqual(requests, [{ token, password: "012345", first: "Мария", last: "Орлова", email,
    company: "МТС", city, consent: true, consentVersion: "v1" }]);
});

for (const width of [390, 1440]) {
  test("Поддержка " + width + "px, гость, повтор и ответ без настоящей заявки", async (t) => {
    const { origin, transfers } = await fixture(t, width === 390);
    const browser = await chromium.launch({
      ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : { channel: "chrome" }),
      args: ["--mute-audio", "--disable-background-networking"],
    });
    t.after(() => browser.close());
    const page = await browser.newPage({ viewport: { width, height: 844 } });
    const errors = [], attempts = [];
    let called = 0;
    page.setDefaultTimeout(7500);
    page.on("pageerror", e => errors.push(e.name));
    const subject = width === 390 ? "Технический вопрос" : "Общий вопрос";
    const ticket = { id: 12, ticketId: "T-12", subject, status: "NEW" };
    await page.route("**/*", route => {
      const req = route.request(), url = new URL(req.url());
      if (url.origin !== origin) return route.abort();
      if (!url.pathname.startsWith("/local/support-api/")) return route.continue();
      called++;
      const reply = (json, status = 200) => route.fulfill({ json, status });
      const path = url.pathname.substring("/local/support-api/".length);
      if (path === "session") return req.method() === "GET" ? reply({ code: "NO_SUPPORT_SESSION" }, 401)
        : reply({ visitor: { kind: "guest", name: "Тест" } });
      if (path === "tickets") {
        attempts.push(req.postDataJSON());
        return attempts.length === 1 ? reply({}, 503) : reply({ ticket }, 201);
      }
      if (path === "session/recovery-code") return reply({ recoveryCode: "A2CD" });
      if (path === "tickets/12/messages") return req.method() === "POST"
        ? reply({ message: { id: 4, body: req.postDataJSON().body, authorType: "visitor" } }, 201)
        : reply({ ticket, messages: [{ id: 3, body: "Тестовый ответ", authorType: "agent" }] });
      return reply({}, 404);
    });
    await page.goto(origin, { waitUntil: "domcontentloaded" });
    await page.locator(".intro").waitFor({ state: "detached" });
    assert.equal(called, 0);
    assert.ok(transfers.every(x => allowed.has(x.path)));
    await page.getByRole("button", { name: "Техническая поддержка", exact: true }).first().click();
    const form = page.locator(".supportForm");
    const topic = form.locator('select[name="topic"]');
    await topic.waitFor();
    assert.deepEqual(await topic.locator("option").allTextContents(), ["Общий вопрос", "Технический вопрос"]);
    for (const selector of ['input[name="name"]', 'input[name="email"]', "textarea"]) {
      const field = form.locator(selector);
      assert.equal(await field.inputValue(), "");
      assert.ok(await field.getAttribute("placeholder"));
    }
    await topic.selectOption(subject);
    await form.locator('input[name="name"]').fill("Тест");
    await form.locator('input[name="email"]').fill("test@example.invalid");
    await form.locator("textarea").fill("Проверка");
    const submit = form.getByRole("button", { name: "Отправить", exact: true });
    await submit.click();
    await form.getByRole("alert").waitFor();
    assert.equal(await form.locator("textarea").inputValue(), "Проверка");
    await submit.click();
    await form.getByText("Тестовый ответ").waitFor();
    await form.getByText("A2CD").waitFor();
    assert.equal(attempts.length, 2);
    assert.equal(attempts[0].clientRequestId, attempts[1].clientRequestId);
    assert.equal(attempts[1].subject, ticket.subject);
    assert.equal(attempts[1].body, "Проверка");
    await form.locator("textarea").fill("Спасибо");
    await submit.click();
    await form.getByText("Спасибо").waitFor();
    assert.ok(await form.evaluate(el => el.scrollWidth <= el.clientWidth + 1));
    assert.deepEqual(errors, []);
    if (process.env.MTS_TEST_SCREENSHOTS === "1") {
      await page.screenshot({path: "../work/migration-vps/support-" + width + ".png"});
    }
  });
}

test("Чат сохраняет текст при перегрузке и меняет режим без перезагрузки", async t => {
  const { origin } = await fixture(t, true);
  const browser = await chromium.launch({
    ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : { channel: "chrome" }),
    args: ["--mute-audio", "--disable-background-networking"],
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: "reduce" });
  page.setDefaultTimeout(8000);
  let stream, requests = 0, cursor = 0;
  const push = event => stream.send(JSON.stringify({ type: "batch", cursor: ++cursor, events: [event] }));
  await page.routeWebSocket("**/local/ws?*", socket => { stream = socket; });
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/local/state") return route.fulfill({ json: {
      config: defaults, phase: 8, member: { email: "fixture@mts.ru", first: "Мария", last: "Орлова", city: 0, verified: true },
      mine: [], chat: [], stories: [], documents: [], stream: { cursor: 0, binding: "test" },
    } });
    if (url.pathname === "/local/entry") {
      requests++;
      return requests === 1
        ? route.fulfill({ status: 429, json: { code: "CHAT_BUSY", error: "Много запросов", retryAfterSeconds: 1 } })
        : route.fulfill({ json: { id: 1, created: Date.now() } });
    }
    return url.pathname.startsWith("/local/") ? route.fulfill({ json: {} }) : route.continue();
  });
  await page.goto(origin);
  await page.locator(".intro").waitFor({ state: "detached" });
  const input = page.locator(".chatForm input").first();
  const button = page.locator(".chatForm button").first();
  await input.fill("Привет");
  await button.click();
  await page.getByText(/Много запросов/).first().waitFor();
  assert.equal(await input.inputValue(), "Привет");
  assert.ok(await button.isDisabled());
  await page.locator(".chatHint").first().waitFor({ state: "hidden" });
  push({ type: "chatMode", mode: 20 });
  await page.getByText(/Медленный режим/).first().waitFor();
  await button.click();
  await page.getByText(/Можно отправить через/).first().waitFor();
  assert.equal(await input.inputValue(), "");
  await input.fill("Ещё сообщение");
  assert.ok(await button.isDisabled());
  push({ type: "chatMode", mode: "paused" });
  await page.locator(".pauseNote").first().waitFor();
  push({ type: "chat", id: 2, name: "Модератор", text: "Скоро продолжим", host: true, created: Date.now() });
  await page.getByText("Скоро продолжим").first().waitFor();
  push({ type: "chatMode", mode: 0 });
  await input.waitFor();
  assert.equal(await input.inputValue(), "Ещё сообщение");
  assert.ok(await button.isEnabled());
  assert.equal(requests, 2);
});

async function fixture(t, login) {
  const deliver = publicDelivery(login);
  const transfers = [];
  const server = createServer((req, res) => {
    const path = req.url.split("?")[0];
    res.setHeader("Cache-Control", "no-store");
    if (path.startsWith("/local/")) {
      // A hanging session check for the form, a hard outage for public playback.
      if (login) return;
      res.writeHead(503, { "Content-Type": "application/json" });
      return res.end("{}");
    }
    res.once("finish", () => transfers.push({ path, bytes: Number(res.getHeader("Content-Length") ?? 0) }));
    // A real player request will raise a CSP event instead of contacting the media provider.
    res.setHeader("Content-Security-Policy", "frame-src 'none'; media-src 'self' data: blob:");
    deliver(req, res, path);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => {
    server.close();
    server.closeAllConnections();
  });
  return { origin: "http://127.0.0.1:" + server.address().port, transfers };
}

test("Окошки эфира открывают игры и показывают финальный номер, карта воспроизводит региональные треки, а сохранённые открытки доступны в профиле", async (t) => {
  const { origin } = await fixture(t, true);
  const browser = await chromium.launch({
    ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : { channel: "chrome" }),
    args: ["--mute-audio", "--disable-background-networking"],
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: "reduce" });
  page.setDefaultTimeout(9000);
  await page.addInitScript(() => {
    window.audioStarts = [];
    HTMLMediaElement.prototype.play = function () {
      window.audioStarts.push(this.src);
      return Promise.resolve();
    };
  });
  const errors = [], votes = [], answers = [], gameRequests = [];
  page.on("pageerror", error => errors.push(error.message));
  const city = profileCities.findIndex(({ name }) => name === "Москва");
  assert.ok(city >= 0);
  const member = { email: "fixture@mts.ru", first: "Мария", last: "Орлова", city, company: "МТС", verified: true };
  const cards = [{ id: 42, kind: "cards", status: "pending", hasMedia: true, created: Date.now() }];
  const generated = [];
  const cardJob = "39172730-5f6b-47b6-abeb-03442620fcda";
  const fixtureCardImage = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aSWQAAAAASUVORK5CYII=", "base64");
  const sequence = [0, 1, 2, 3, 4];
  const warmPlan = Array.from({ length: 3 }, () => ({ target: 0, swaps: [[0, 1], [0, 1], [0, 1], [0, 1]] }));
  const globeOrder = Array.from({ length: 20 }, (_, i) => i);
  const ending = origin + "/fixture.mp4";
  const pairDeck = [0, 1, 2, 3, 4, 0, 1, 2, 3, 4];
  const pairMatches = Array.from({ length: 5 }, (_, i) => [i, i + 5]);
  let phase = 7, mapVote = null, starsWon = false, confettiWon = false, globeWon = false, pairsWon = false, cardLimitReset = 0, cardAI = true;
  let cardIntakePaused = false, finalOpen = false;
  await page.route("**/*", route => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    switch (url.pathname) {
      case "/local/state":
        return route.fulfill({ json: { config: { ...defaults, ending, cardIntakePaused, final: finalOpen }, phase, member,
          mine: [...cards, ...answers], chat: [], stories: [], documents: [], stream: { cursor: 0, binding: "test" },
          mapVote, starsWon, confettiWon, globeWon, pairsWon, cardLimitReset, blocked: false, chatBlocked: false,
          phoneGroups: rewardGroupsForWins(new Set([starsWon && "starsWin", confettiWon && "confettiWin", globeWon && "globeWin", pairsWon && "pairsWin"].filter(Boolean)), gameRewardValues("12,34,56,78,90")) } });
      case "/local/event": {
        const event = request.postDataJSON();
        if (event.name === "starsStart") { gameRequests.push(event.name); return route.fulfill({ json: { sequence } }); }
        if (event.name === "warmStart") return route.fulfill({ json: { plan: warmPlan } });
        if (event.name === "globeStart") {
          assert.equal(event.pieces, globeOrder.length);
          gameRequests.push(event.name);
          return route.fulfill({ json: { order: globeOrder } });
        }
        if (event.name === "globeWin") {
          assert.deepEqual(event.placements, globeOrder);
          gameRequests.push(event.name);
          globeWon = true;
          return route.fulfill({ json: { won: true, digits: "78" } });
        }
        if (event.name === "pairsStart") {
          gameRequests.push(event.name);
          return route.fulfill({ json: pairsWon ? { won: true, digits: "90" } : { deck: pairDeck } });
        }
        if (event.name === "pairsWin") {
          assert.deepEqual(event.matches, pairMatches);
          gameRequests.push(event.name);
          pairsWon = true;
          return route.fulfill({ json: { won: true, digits: "90" } });
        }
        if (event.name === "starsWin") {
          assert.deepEqual(JSON.parse(event.value), sequence);
          gameRequests.push(event.name);
          starsWon = true;
          return route.fulfill({ json: { won: true, digits: "12" } });
        }
        return route.fulfill({ json: { ok: true } });
      }
      case "/local/map-vote": {
        const { city, fx } = request.postDataJSON();
        votes.push({ city, fx });
        mapVote = { city, region: 7, fx };
        return route.fulfill({ json: { vote: mapVote } });
      }
      case "/local/map-results":
        return route.fulfill({ json: { totals: [{ region: 7, fx: 0, count: 1 }] } });
      case "/local/entry": {
        const { text, kind, round, generationJob } = request.postDataJSON();
        if (kind === "cards") {
          assert.equal(generationJob, cardJob);
          cards.unshift({ id: 48, kind, status: "pending", hasMedia: true, created: Date.now() });
          return route.fulfill({ json: { id: 48 } });
        }
        assert.equal(kind, "answers");
        answers.push({ id: 43, kind, round, text, status: "pending", created: Date.now() });
        return route.fulfill({ json: { id: 43 } });
      }
      case "/local/media/42":
      case "/local/media/48":
      case "/local/card-generation/image":
        return route.fulfill({ status: 200, contentType: "image/png", body: fixtureCardImage });
      case "/local/card-generation":
        if (request.method() === "POST") {
          const { consent, mask, photo } = request.postDataJSON();
          assert.equal(consent, true);
          assert.equal(mask, undefined);
          assert.match(photo, /^data:image\/png;base64,/);
          generated.push(cardJob);
          return route.fulfill({ json: { id: cardJob, state: "ready", waitMs: 0, generationMs: 1000 } });
        }
        return route.fulfill({ json: { enabled: cardAI && !cardIntakePaused, photoOnly: true,
          paused: cardIntakePaused, remaining: 5, current: null } });
      case "/local/card-hide": {
        const { id, hidden } = request.postDataJSON();
        const card = cards.find(item => item.id === id);
        assert.ok(card);
        assert.match(request.headers()["idempotency-key"], /^[a-f0-9-]{36}$/);
        card.hidden = hidden;
        return route.fulfill({ json: { ok: true } });
      }
      case "/fixture.mp4":
        return route.fulfill({ status: 204 });
      default:
        return url.pathname.startsWith("/local/") ? route.abort() : route.continue();
    }
  });
  async function visit(nextPhase) {
    phase = nextPhase;
    await page.goto(origin);
    await page.getByRole("button", { name: "Мой профиль" }).waitFor();
    await page.locator(".intro").waitFor({ state: "detached" });
  }
  async function openDoor(id) {
    await page.getByRole("button", { name: new RegExp("^Окошко " + id + "\\.") }).first().click();
    const door = page.locator("dialog.modal-" + id);
    await door.waitFor();
    return door;
  }
  await visit(7);
  const map = await openDoor(7);
  const tracks = map.locator(".regions7 > div > button");
  assert.equal(await tracks.count(), 8);
  await tracks.first().hover();
  assert.deepEqual(await page.evaluate(() => window.audioStarts), []);
  for (const track of await tracks.all()) await track.click();
  const played = await page.evaluate(() => window.audioStarts);
  assert.equal(played.length, 8);
  assert.equal(new Set(played).size, 8);
  assert.equal(await map.getByRole("button", { name: "Голосование и итоги" }).count(), 0);
  assert.deepEqual(votes, []);

  await visit(8);
  const stars = await openDoor(8);
  await stars.getByRole("button", { name: "Начать игру" }).click();
  await stars.getByRole("heading", { name: "Теперь твой ход" }).waitFor();
  for (const index of sequence) await stars.getByRole("button", { name: `Звезда ${index + 1}`, exact: true }).click();
  await stars.locator(".starGameNumber").waitFor();
  assert.equal(await stars.locator(".starGameNumber").innerText().then(x => x.replace(/\s/g, "")), "+712••••••••");
  await stars.getByRole("button", { name: "Сыграть ещё раз" }).waitFor();
  assert.deepEqual(gameRequests, ["starsStart", "starsWin"]);
  assert.equal(await stars.getByText("Ответ в эфире", { exact: true }).count(), 0);
  assert.deepEqual(answers, []);

  for (const [phase, selector] of [[9, ".confettiGame"], [10, ".warmGame"], [11, ".globeGame"]]) {
    await visit(phase);
    const door = await openDoor(phase);
    await door.locator(selector).waitFor();
    await door.getByRole("button", { name: "Начать игру" }).waitFor();
    assert.equal(await door.getByText("Ответ в эфире", { exact: true }).count(), 0);
    if (phase === 10) {
      await door.getByRole("button", { name: "Начать игру" }).click();
      await door.getByRole("heading", { name: "Где снежинка?" }).waitFor();
      await door.getByRole("button", { name: "Варежка 1", exact: true }).click();
      await door.locator(".warmMark.correct svg").waitFor();
    }
    if (phase === 11) {
      await door.getByRole("button", { name: "Начать игру" }).click();
      await door.getByRole("heading", { name: "Запомни город" }).waitFor();
      await door.getByRole("heading", { name: "Собери город" }).waitFor();
      for (const id of globeOrder) {
        await door.getByRole("button", { name: `Деталь ${id + 1}`, exact: true }).click();
        await door.getByRole("button", { name: `Ряд ${Math.floor(id / 5) + 1}, место ${id % 5 + 1}`, exact: true }).press("Enter");
      }
      await door.locator(".starGameNumber").waitFor();
      await door.getByRole("button", { name: "Сыграть ещё раз" }).waitFor();
      assert.deepEqual(gameRequests, ["starsStart", "starsWin", "globeStart", "globeWin"]);
      assert.deepEqual(answers, []);
    }
  }
  // A participant who completed only window 9 sees only its two digits.
  starsWon = false;
  globeWon = false;
  confettiWon = true;
  await visit(11);
  const confettiResult = await openDoor(9);
  await confettiResult.getByRole("button", { name: "Посмотреть цифры" }).click();
  assert.equal(await confettiResult.locator(".starGameNumber").innerText().then(x => x.replace(/\s/g, "")), "+7••34••••••");
  starsWon = true;
  await visit(11);
  const twoResults = await openDoor(9);
  await twoResults.getByRole("button", { name: "Посмотреть цифры" }).click();
  assert.equal(await twoResults.locator(".starGameNumber").innerText().then(x => x.replace(/\s/g, "")), "+71234••••••");
  confettiWon = false;
  globeWon = true;
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await visit(13);
  assert.match(await page.getByRole("button", { name: /^Окошко 12\./ }).first().getAttribute("class"), /locked/);
  finalOpen = true;
  await visit(13);
  const final = await openDoor(12);
  await final.locator(".pairGameTile").first().waitFor();
  assert.equal(await final.locator(".pairGameTile").count(), 10);
  assert.equal(await final.locator("video").count(), 0);
  assert.equal(await final.getByRole("button", { name: "Финальное видео", exact: true }).count(), 0);
  assert.equal(await final.getByRole("button", { name: "Смотреть эфир" }).count(), 0);
  await final.getByRole("button", { name: "Начать игру" }).click();
  for (const [a, b] of pairMatches) {
    await final.locator(".pairGameTile").nth(a).click();
    await final.locator(".pairGameTile").nth(b).click();
    if (a < pairMatches.length - 1) await final.locator(".pairGameTile.found").nth((a + 1) * 2 - 1).waitFor();
  }
  await final.locator(".starGameNumber").waitFor();
  await final.locator(".starGameNumber").evaluate(el => {
    const board = el.closest(".pairGameBoard").getBoundingClientRect();
    const digits = el.getBoundingClientRect();
    if (digits.bottom > board.bottom || digits.top < board.top) throw Error(`Номер обрезан: ${digits.bottom} > ${board.bottom}`);
  });
  assert.equal(await final.locator(".starGameNumber").innerText().then(s => s.replace(/\s/g, "")), "+712••••7890");
  await final.getByRole("button", { name: "Сыграть ещё раз" }).waitFor();
  assert.deepEqual(gameRequests, ["starsStart", "starsWin", "globeStart", "globeWin", "pairsStart", "pairsWin"]);
  assert.equal(await final.locator(".pairGameTile").count(), 0);
  await visit(13);
  const completed = await openDoor(12);
  assert.equal(await completed.getByText("Цифры сохранены", { exact: true }).count(), 0);
  await completed.getByRole("button", { name: "Посмотреть цифры" }).click();
  await completed.locator(".starGameNumber").waitFor();
  await completed.getByRole("button", { name: "Сыграть ещё раз" }).click();
  await completed.locator(".pairGameTile").first().waitFor();
  assert.equal(await completed.locator(".starGameNumber").count(), 0);

  await visit(5);
  await page.getByRole("button", { name: "Мой профиль" }).click();
  const profile = page.locator("dialog.modal-profile");
  await profile.getByRole("heading", { name: "Твои открытки" }).waitFor();
  await profile.getByRole("button", { name: "Посмотреть открытку 1" }).click();
  assert.equal(await profile.getByRole("img", { name: "Твоя открытка" }).getAttribute("src"), "/local/media/42");
  await profile.getByRole("button", { name: "К открыткам", exact: true }).click();
  await profile.getByRole("button", { name: "Скрыть открытку 1", exact: true }).click();
  await profile.getByRole("button", { name: /Скрытые открытки/ }).waitFor();
  assert.equal(await profile.getByRole("button", { name: "Посмотреть открытку 1" }).count(), 0);
  await visit(6);
  const hiddenHistory = await openDoor(6);
  await hiddenHistory.getByRole("button", { name: "Сделать открытку" }).waitFor();
  assert.equal(await hiddenHistory.getByRole("button", { name: "Посмотреть открытку 1" }).count(), 0);
  await hiddenHistory.getByRole("button", { name: /Скрытые открытки/ }).click();
  await hiddenHistory.getByRole("button", { name: "Посмотреть открытку 1" }).click();
  const restore = hiddenHistory.getByRole("button", { name: "Восстановить открытку" });
  await restore.click();
  await restore.waitFor({ state: "detached" });
  await hiddenHistory.getByRole("button", { name: "К открыткам", exact: true }).click();
  await hiddenHistory.getByRole("button", { name: "Посмотреть открытку 1" }).waitFor();
  assert.equal(await hiddenHistory.getByRole("heading", { name: "Открытка готова!" }).count(), 0);
  await hiddenHistory.getByRole("button", { name: "Скрыть открытку 1", exact: true }).click();
  await hiddenHistory.getByRole("button", { name: /Скрытые открытки/ }).click();
  await hiddenHistory.getByRole("button", { name: "Восстановить открытку 1", exact: true }).click();
  await hiddenHistory.getByRole("button", { name: "К открыткам", exact: true }).click();
  await hiddenHistory.getByRole("button", { name: "Посмотреть открытку 1" }).waitFor();

  await visit(6);
  await page.getByRole("button", { name: "Мой профиль" }).click();
  await profile.getByRole("button", { name: "Посмотреть открытку 1" }).waitFor();

  cardLimitReset = cards[0].created + 1;
  for (let id = 43; id <= 47; id++) cards.push({ ...cards[0], id });
  await visit(6);
  const gallery = await openDoor(6);
  await gallery.getByRole("heading", { name: "Мои открытки · 6", exact: true }).waitFor();
  await gallery.getByText(/^Осталось 5 из/).waitFor();
  assert.equal(await gallery.getByRole("button", { name: /^Посмотреть открытку / }).count(), 6);

  cardAI = false;
  await visit(6);
  const unavailableDoor = await openDoor(6);
  await unavailableDoor.getByText("Обработка фото временно недоступна. Попробуй немного позже.", { exact: true }).waitFor();
  assert.equal(await unavailableDoor.getByRole("button", { name: "Сделать открытку" }).count(), 0);
  assert.equal(generated.length, 0);

  cardAI = true;
  await visit(6);
  const editor = await openDoor(6);
  assert.equal(await editor.getByRole("button", { name: "Использовать демофото" }).count(), 0);
  const [photoPicker] = await Promise.all([
    page.waitForEvent("filechooser"),
    editor.getByRole("button", { name: /^Загрузить фото/ }).press("Enter"),
  ]);
  await photoPicker.setFiles({ name: "portrait.jpg", mimeType: "image/jpeg",
    buffer: readFileSync(new URL("./assets/img/quiz/chief-wizard.jpg", import.meta.url)) });
  await editor.getByRole("button", { name: /Заменить фото/ }).waitFor();
  await editor.getByRole("checkbox").check();
  await editor.getByRole("button", { name: "Сделать открытку" }).click();
  await editor.getByRole("heading", { name: "Открытка готова!" }).waitFor();
  assert.deepEqual(generated, [cardJob]);
  await editor.getByRole("button", { name: "Скрыть открытку", exact: true }).click();
  await editor.getByRole("button", { name: /Загрузить фото/ }).waitFor();
  assert.equal(await editor.getByRole("checkbox").isChecked(), false);
  assert.equal(cards.find(card => card.id === 48).hidden, true);
  await editor.getByText(/^Осталось 4 из/).waitFor();

  cardIntakePaused = true;
  await visit(6);
  const pausedDoor = await openDoor(6);
  await pausedDoor.getByText("Сейчас заявок на открытки слишком много. Вернись немного позже.", { exact: true }).waitFor();
  assert.equal(await pausedDoor.getByRole("button", { name: "Сделать открытку" }).count(), 0);
  await pausedDoor.getByRole("button", { name: "Посмотреть открытку 1", exact: true }).click();
  await pausedDoor.getByRole("button", { name: "Сохранить", exact: true }).waitFor();

  cardIntakePaused = false;
  await visit(6);
  await (await openDoor(6)).getByRole("button", { name: "Сделать открытку" }).waitFor();

  member.admin = true;
  await visit(6);
  await (await openDoor(6)).getByRole("button", { name: "Использовать демофото" }).waitFor();
  assert.deepEqual(errors, []);
});

for (const [mode, width, height] of [["calendar", 1440, 960], ["calendar", 390, 844], ["email", 390, 844]]) {
  test(mode + " " + width + "px, холодный и повторный старт без API", async (t) => {
    const login = mode === "email";
    const { origin, transfers } = await fixture(t, login);
    const browser = await chromium.launch({
      ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : { channel: "chrome" }),
      args: ["--mute-audio", "--disable-background-networking"],
    });
    t.after(() => browser.close());
    const page = await browser.newPage({
      viewport: { width, height },
      reducedMotion: width > 800 ? "no-preference" : "reduce",
    });
    page.setDefaultTimeout(7500);
    const errors = [];
    page.on("pageerror", (e) => errors.push(e.message));
    await page.addInitScript(() => {
      window.blocked = [];
      document.addEventListener("securitypolicyviolation", (e) => window.blocked.push(e.effectiveDirective));
    });
    for (const visit of ["cold", "warm"]) {
      transfers.length = 0;
      await page.goto(origin + "/?" + visit);
      await page.locator(login ? '.loginForm input[type="email"]' : ".cinema iframe.comdiPlayer").waitFor();
      await page.locator(".intro").waitFor({ state: "detached" });
      const ready = await page.evaluate(() => performance.now());
      await page.evaluate(async () => {
        await document.fonts.ready;
        await Promise.all([...document.images].map((image) => image.decode()));
      });
      // The email fixture deliberately leaves the session request open.
      if (!login) {
        await page.waitForFunction(() => window.blocked.includes("frame-src"));
        await page.waitForLoadState("networkidle");
      }
      assert.deepEqual(errors, []);
      assert.deepEqual(await page.evaluate(() => [...new Set(window.blocked)]), login ? [] : ["frame-src"]);
      assert.equal(await page.locator("iframe, video, audio").count(), login ? 0 : 1);
      assert.equal(await page.getByRole("button", { name: "Подключить видеоэфир" }).count(), 0);
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      for (const { path } of transfers) assert.ok(allowed.has(path), path);
      const bytes = transfers.reduce((sum, item) => sum + item.bytes, 0);
      t.diagnostic(visit + " " + bytes + " bytes, " + Math.round(ready) + " ms to controls (loopback)");
      assert.ok(bytes > 0 && bytes <= 360 * 1024);
      if (visit === "warm") assert.ok(transfers.every((item) => item.path === "/" || item.bytes === 0));
      if (visit === "cold" && process.env.MTS_TEST_SCREENSHOTS === "1") {
        await page.screenshot({ path: "../work/migration-vps/delivery-" + mode + "-" + width + ".png" });
      }
    }
    if (login) {
      await page.getByRole("button", { name: "Зарегистрироваться", exact: true }).click();
      const field = page.locator('.loginForm input[type="email"]');
      await field.fill("test@example.invalid");
      assert.equal(await field.inputValue(), "test@example.invalid");
      const city = page.getByRole("combobox", { name: "Город", exact: true });
      await city.fill("Казань");
      await page.getByRole("option", { name: /^Казань/ }).click();
      assert.equal(await city.inputValue(), "Казань");
      for (const query of ["Орел", "Орёл"]) {
        await city.fill("");
        await city.fill(query);
        await page.getByRole("option", { name: /^Орёл\s/ }).click();
        assert.equal(await city.inputValue(), "Орёл");
      }
      await city.fill("Мин");
      await page.getByRole("option", { name: "Минск Республика Беларусь", exact: true }).click();
      assert.equal(await city.inputValue(), "Минск");
      const terms = page.locator(".loginForm .terms");
      assert.deepEqual(await terms.getByRole("link").allTextContents(), [
        "согласие на\u00a0обработку персональных данных", "правила акции",
      ]);
      const alignment = await terms.evaluate((element) => {
        const label = element.querySelector("span");
        const text = label.getBoundingClientRect();
        const firstLinkLine = label.querySelector("a").getClientRects()[0];
        const checkbox = element.querySelector("input").getBoundingClientRect();
        return { checkboxTop: checkbox.top, textTop: text.top, textLeft: text.left, linkLeft: firstLinkLine.left };
      });
      assert.equal(alignment.checkboxTop, alignment.textTop);
      assert.ok(alignment.linkLeft > alignment.textLeft);
      const consent = terms.getByRole("checkbox");
      const requestLink = page.getByRole("button", { name: "Подтвердить почту", exact: true });
      assert.equal(await requestLink.isEnabled(), false);
      await consent.check();
      assert.equal(await requestLink.isEnabled(), true);
      await consent.uncheck();
      assert.equal(await requestLink.isEnabled(), false);
      assert.equal(await page.getByRole("textbox", { name: "Код входа" }).count(), 0);
      // A city typed in full is a valid selection even without another click.
      await page.getByLabel("Имя", { exact: true }).fill("Тест");
      await page.getByLabel("Фамилия", { exact: true }).fill("Участник");
      await page.getByRole("combobox", { name: "Компания", exact: true }).fill("МТС");
      await city.fill("Казань");
      await city.press("Tab");
      await page.getByText("Город выбран", { exact: true }).waitFor();
      await consent.check();
      let registration;
      await page.route("**/local/account-register", async (route) => {
        registration = route.request().postDataJSON();
        await route.fulfill({ status: 202, json: { status: "accepted", retryAfterSeconds: 30 } });
      });
      await requestLink.click();
      await page.getByRole("heading", { name: "Проверь рабочую почту", exact: true }).waitFor();
      assert.equal(registration.city, profileCities.findIndex(({ name }) => name === "Казань"));
      assert.equal(registration.company, "МТС");
    } else {
      await page.getByRole("button", { name: "Слушать эфир" }).click();
      await page.waitForFunction(() => window.blocked.includes("media-src"));
      if (width > 800) {
        await page.locator(".board").getByRole("button", { name: /^Окошко 7\./ }).click();
        await page.waitForFunction(() => document.querySelectorAll(".atlas path[d]").length === 8);
        await page.getByRole("button", { name: "Закрыть", exact: true }).click();
        await page.locator(".board").getByRole("button", { name: /^Окошко 5\./ }).click();
        for (const layer of [0, 1, 2]) await page.locator(".layer-" + layer + " button").first().click();
        await page.getByRole("button", { name: "Собрать джингл" }).click();
        await page.locator('audio[src^="blob:"]').waitFor();
        assert.equal(new Set(transfers.filter((r) => r.path.endsWith(".mp3")).map((r) => r.path)).size, 3);
      }
    }
    assert.deepEqual(errors, []);
  });
}

test("В 06:00 МСК экран эфира перестраивается без перезагрузки и радио отключается", async (t) => {
  const { origin } = await fixture(t, true);
  const browser = await chromium.launch({
    ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : { channel: "chrome" }),
    args: ["--mute-audio", "--disable-background-networking"],
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
  page.setDefaultTimeout(20000);
  await page.addInitScript(() => {
    window.radioStarts = 0;
    window.radioStops = 0;
    window.Audio = class {
      play() {
        window.radioStarts++;
        if (document.querySelector("iframe.comdiPlayer")) window.concurrentPlayback = true;
        this.onplaying?.();
        return Promise.resolve();
      }
      pause() { window.radioStops++; }
      removeAttribute() {}
      load() {}
    };
  });
  const member = { email: "fixture@mts.ru", first: "Мария", last: "Орлова", city: 0, company: "МТС", verified: true };
  const anchor = Date.now();
  const before = Date.parse("2026-12-23T05:59:46+03:00");
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    switch (url.pathname) {
      case "/local/state":
        return route.fulfill({ json: {
          config: { ...defaults, preview: false, final: false, visibility: "always", video: "https://broadcast.comdi.com/fixture" },
          phase: 7, serverNow: before + Date.now() - anchor, member, chat: [], mine: [], stories: [], documents: [],
          stream: { cursor: 0, binding: "test" },
        } });
      case "/local/event":
        return route.fulfill({ json: { ok: true } });
      default:
        return url.pathname.startsWith("/local/") ? route.abort() : route.continue();
    }
  });
  await page.goto(origin);
  const initialRadio = page.getByRole("button", { name: "Слушать эфир" });
  await initialRadio.waitFor();
  assert.equal(await page.locator(".layout.videoFirst").count(), 0);
  assert.equal(await page.locator(".chatForm").count(), 0);
  await initialRadio.click();
  await page.getByRole("button", { name: "Пауза", exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.radioStarts), 1);
  assert.equal(await page.locator("iframe.comdiPlayer").count(), 0);
  await page.locator(".layout.videoFirst").waitFor();
  await page.locator(".chatForm").waitFor();
  await page.locator("iframe.comdiPlayer").waitFor({ state: "attached" });
  const radioButton = page.getByRole("button", { name: "Слушать эфир" });
  assert.equal(await radioButton.isEnabled(), true);
  assert.equal(await page.evaluate(() => window.radioStarts), 1);
  assert.ok(await page.evaluate(() => window.radioStops) >= 1);
  await radioButton.click();
  await page.getByRole("button", { name: "Пауза", exact: true }).waitFor();
  assert.equal(await page.evaluate(() => window.radioStarts), 2);
  assert.equal(await page.locator("iframe.comdiPlayer").count(), 0);
  await page.getByRole("button", { name: "Вернуться к видео" }).click();
  await page.locator("iframe.comdiPlayer").waitFor({ state: "attached" });
  assert.equal(await page.evaluate(() => window.radioStarts), 2);
  assert.equal(await page.evaluate(() => Boolean(window.concurrentPlayback)), false);
  for (const width of [1440, 768, 390]) {
    await page.setViewportSize({ width, height: 900 });
    const bounds = await page.evaluate(() => {
      const rect = (selector) => document.querySelector(selector).getBoundingClientRect().toJSON();
      return { video: rect(".broadcastVideo"), chat: rect(".broadcastChat"), calendar: rect(".broadcastCalendar"),
        radio: rect(window.innerWidth > 760 ? "header .broadcastRadio" : ".mobileBroadcastRadio"), scrollWidth: document.documentElement.scrollWidth };
    });
    assert.ok(bounds.scrollWidth <= width + 1, `Горизонтальная прокрутка при ${width}px`);
    assert.ok(bounds.calendar.top >= Math.max(bounds.video.bottom, bounds.chat.bottom) - 1);
    if (width > 760) {
      assert.ok(Math.abs(bounds.radio.width - bounds.chat.width) < 2);
      assert.ok(Math.abs(bounds.video.height - bounds.chat.height) < 2);
      assert.ok(bounds.video.right < bounds.chat.left);
    } else {
      assert.ok(bounds.radio.top >= bounds.video.bottom);
      assert.ok(bounds.chat.top >= bounds.radio.bottom);
    }
    assert.equal(await radioButton.isEnabled(), true);
  }
});

test("После эфира видны призы всех победителей, а готовые открытки можно скачать без новой генерации", async (t) => {
  const { origin } = await fixture(t, true);
  const browser = await chromium.launch({
    ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : { channel: "chrome" }),
    args: ["--disable-background-networking"],
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 }, reducedMotion: "reduce" });
  const member = { email: "fixture@mts.ru", first: "Мария", last: "Орлова", city: 0, company: "МТС", verified: true };
  const categories = ["Личное достижение", "Победа команды", "Забавная история", "Люди, которым хочется сказать спасибо", "Другое"];
  const stories = categories.flatMap((category, c) => Array.from({ length: 7 }, (_, i) => [
    `Автор ${c + 1}-${i + 1} · Москва`, `История ${c + 1}-${i + 1}`, i + 1, c * 7 + i + 1, category, false,
  ]));
  const { default: sharp } = await import("sharp");
  const postcard = await sharp({ create: { width: 4, height: 4, channels: 3, background: "#ffffff" } }).jpeg().toBuffer();
  const mine = [{ id: 42, kind: "cards", status: "approved", hasMedia: true, created: Date.now() }];
  let voteRequests = 0;
  let generationRequests = 0;
  await page.route("**/*", (route) => {
    const url = new URL(route.request().url());
    if (url.origin !== origin) return route.abort();
    if (url.pathname === "/local/state") return route.fulfill({ json: {
      config: { ...defaults, preview: false, visibility: "off" }, phase: 13, serverNow: Date.now(), member,
      chat: [], mine, stories, documents: [], stream: { cursor: 0, binding: "test" },
    } });
    if (url.pathname === "/local/event") return route.fulfill({ json: { ok: true } });
    if (url.pathname === "/local/media/42") return route.fulfill({ contentType: "image/jpeg", body: postcard });
    if (url.pathname === "/local/card-generation" && route.request().method() === "POST") generationRequests++;
    if (url.pathname === "/local/story-like") voteRequests++;
    return url.pathname.startsWith("/local/") ? route.abort() : route.continue();
  });
  await page.goto(origin);
  await page.locator('.board button[aria-label^="Окошко 4."]').click();
  const openWinners = page.getByRole("button", { name: "Победители конкурса", exact: true });
  await openWinners.waitFor();
  const allStories = page.getByRole("button", { name: "Все истории", exact: true });
  assert.equal(await allStories.getAttribute("aria-pressed"), "true");
  await page.getByRole("button", { name: "Другое", exact: true }).click();
  assert.equal(await page.locator(".storyLikeCount").count(), 7);
  await allStories.click();
  assert.equal(await page.locator(".storyLikeCount").count(), 35);
  assert.equal(await page.locator("button.like").count(), 0);
  await openWinners.click();
  assert.equal(await openWinners.getAttribute("aria-pressed"), "true");
  assert.equal(await allStories.isVisible(), true);
  const winners = page.locator(".storyWinners .storyCard");
  assert.equal(await winners.count(), 30);
  const prizes = await page.locator(".storyWinners .winnerPrize").allTextContents();
  const standardPrizes = ["Жилетка", "Жилетка", "Плед + свеча", "Шапка + шопер", "Набор елочных игрушек"];
  assert.deepEqual(prizes, [
    ...standardPrizes, "Гном",
    ...standardPrizes, "Чай «Букет императрицы»",
    ...standardPrizes.slice(0, 4), "Имаджинариум", "Гном",
    ...standardPrizes, "Чай «Букет императрицы»",
    "Жилетка", "Плед + свеча", "Шапка + шопер", "Имаджинариум", "Пряничный домик + кружка", "Гном",
  ]);
  assert.match(await winners.first().innerText(), /Автор 1-7 · Москва/);
  assert.match(await winners.first().innerText(), /История 1-7/);
  assert.equal(await page.locator(".winnerRank").filter({ hasText: "6 место" }).count(), 5);
  assert.equal(await page.locator("button.like").count(), 0);
  assert.equal(voteRequests, 0);
  await page.getByRole("button", { name: "Все истории", exact: true }).click();
  assert.equal(await page.locator(".storyLikeCount").count(), 35);
  await page.getByRole("button", { name: "Закрыть", exact: true }).click();
  await page.locator('.board button[aria-label^="Окошко 6."]').click();
  await page.getByText("Создание открыток завершено", { exact: true }).waitFor();
  assert.equal(await page.locator('dialog input[type="file"]').count(), 0);
  const [download] = await Promise.all([
    page.waitForEvent("download"),
    page.getByRole("button", { name: "Скачать", exact: true }).click(),
  ]);
  assert.equal(download.suggestedFilename(), "Открытка-1.jpg");
  assert.deepEqual(readFileSync(await download.path()), postcard);
  assert.equal(generationRequests, 0);
});
