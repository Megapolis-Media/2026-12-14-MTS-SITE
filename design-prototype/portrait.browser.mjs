import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer } from "node:http";
import test from "node:test";
import { chromium } from "playwright-core";
import sharp from "sharp";
import { publicDelivery } from "./editor/delivery.mjs";
import { defaults } from "./editor/shared.mjs";

test("Открытка с удалением фона сохраняется после перезагрузки и смены сервиса без повторной отправки фото",
  (t) => checkResume(t, "portrait"));
test("Готовая открытка сохраняется после смены сервиса и перезагрузки без скачивания и повторной отправки изображения",
  (t) => checkResume(t, "postcard"));

async function checkResume(t, mode) {
  const postcard = mode === "postcard";
  const progress = postcard ? "Создаём открытку с рамкой и надписью…" : "Убираем фон на фото…";
  const deliver = publicDelivery(true);
  const server = createServer((req, res) => {
    res.setHeader("Content-Security-Policy", "frame-src 'none'; media-src 'self' data: blob:");
    deliver(req, res, req.url.split("?")[0]);
  }).listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const origin = "http://127.0.0.1:" + server.address().port;
  const browser = await chromium.launch({
    ...(process.env.CHROME_BIN ? { executablePath: process.env.CHROME_BIN } : { channel: "chrome" }),
    args: ["--mute-audio", "--disable-background-networking"],
  });
  t.after(() => browser.close());
  const page = await browser.newPage({ viewport: { width: 390, height: 844 }, reducedMotion: "reduce" });
  page.setDefaultTimeout(15000);

  // Synthetic colours distinguish the uploaded image from the generated result.
  const source = await sharp({ create: { width: 128, height: 160, channels: 3, background: "#a10063" } }).jpeg().toBuffer();
  const result = postcard
    ? await sharp({ create: { width: 900, height: 1200, channels: 3, background: "#00ff00" } }).jpeg().toBuffer()
    : await sharp({ create: { width: 96, height: 128, channels: 4, background: "#00ff00" } })
      .extend({ top: 16, bottom: 16, left: 16, right: 16, background: "#00000000" }).png().toBuffer();
  const member = { email: "fixture@mts.ru", first: "Мария", last: "Орлова", city: 0, company: "МТС", verified: true };
  const id = "32d6374b-3657-46d3-bc8f-cce51edf2250";
  const submissions = [], entries = [], imageRequests = [], errors = [];
  const mine = [];
  let current = null, switched = false;
  page.on("pageerror", (error) => errors.push(error.message));
  await page.route("**/*", (route) => {
    const request = route.request(), url = new URL(request.url());
    if (url.origin !== origin) return route.abort();
    switch (url.pathname) {
      case "/local/state":
        return route.fulfill({ json: { config: { ...defaults, visibility: "off" }, phase: 6, member,
          mine, chat: [], stories: [], documents: [], stream: { cursor: 0, binding: "test" } } });
      case "/local/telemetry":
      case "/local/event":
        return route.fulfill({ json: { ok: true } });
      case "/local/card-generation":
        if (request.method() === "POST") {
          const data = request.postDataJSON();
          submissions.push(data);
          current = { id, mode, state: "processing", layout: { bg: data.bg, tx: data.tx } };
          return route.fulfill({ status: 202, json: current });
        }
        if (url.searchParams.has("job")) {
          if (url.searchParams.get("job") !== id) return route.fulfill({ status: 404 });
          return route.fulfill({ json: switched ? { ...current, state: "ready", waitMs: 0, generationMs: 3000 } : current });
        }
        return route.fulfill({ json: { enabled: true, provider: switched ? "ideogram" : "comfyui", mode: switched ? "clothing" : mode,
          photoOnly: !switched, current, remaining: 5, paused: false } });
      case "/local/card-generation/image":
        imageRequests.push(url.searchParams.get("job"));
        return route.fulfill({ contentType: postcard ? "image/jpeg" : "image/png", body: result });
      case "/local/entry":
        entries.push(request.postDataJSON());
        mine.push({ id: 48, kind: "cards", status: "pending", hasMedia: true, created: Date.now() });
        current = null;
        return route.fulfill({ json: { id: 48 } });
      case "/local/media/48":
        return route.fulfill({ contentType: "image/jpeg", body: postcard ? result : Buffer.from(entries[0].media.split(",")[1], "base64") });
      default:
        return url.pathname.startsWith("/local/") ? route.abort() : route.continue();
    }
  });

  const door = page.locator("dialog.modal-6");
  async function visit() {
    await page.goto(origin);
    await page.getByRole("button", { name: "Мой профиль" }).waitFor();
    await page.locator(".intro").waitFor({ state: "detached" });
    await page.getByRole("button", { name: /^Окошко 6\./ }).first().click();
    await door.waitFor();
  }
  await visit();
  await door.getByText(postcard ? /готовую открытку с рамкой и выбранным текстом/ : /Мы уберём фон/).waitFor();
  await door.locator('input[type="file"]').setInputFiles({ name: "sample.jpg", mimeType: "image/jpeg", buffer: source });
  await door.getByRole("button", { name: /Заменить фото/ }).getByRole("img", { name: "Превью" }).waitFor();
  await door.getByRole("button", { name: "Зимний лес" }).click();
  const slogan = "Пусть чудеса станут твоей традицией!";
  await door.getByRole("button", { name: slogan }).click();
  const create = door.getByRole("button", { name: "Сделать открытку" });
  assert.equal(await create.isDisabled(), true);
  await door.getByRole("checkbox").check();
  await create.click();
  await door.getByText(progress).waitFor();
  assert.equal(submissions.length, 1);
  const request = submissions[0];
  assert.equal(request.mode, mode);
  assert.equal(request.provider, "comfyui");
  assert.equal(request.consent, true);
  assert.equal("mask" in request, false);
  assert.match(request.photo, /^data:image\/png;base64,/);
  assert.deepEqual([request.bg, request.tx], [1, 1]);
  const input = await sharp(Buffer.from(request.photo.split(",")[1], "base64")).metadata();
  assert.deepEqual([input.format, input.width, input.height], ["png", 128, 160]);

  // Reload while still processing. Only new jobs should use the new provider.
  await page.goto("about:blank");
  switched = true;
  await visit();
  await door.getByText(progress).waitFor();
  await door.getByRole("heading", { name: "Открытка готова!" }).waitFor();
  assert.equal(submissions.length, 1);
  assert.deepEqual(imageRequests, postcard ? [] : [id]);
  assert.equal(entries.length, 1);
  const saved = entries[0];
  assert.equal(saved.kind, "cards");
  assert.equal(saved.generationJob, id);
  assert.equal(saved.text, slogan);
  if (postcard) {
    assert.equal("media" in saved, false);
    assert.equal("photo" in saved, false);
  } else {
    assert.match(saved.media, /^data:image\/jpeg;base64,/);
    const card = sharp(Buffer.from(saved.media.split(",")[1], "base64"));
    const { format, width, height } = await card.metadata();
    assert.deepEqual([format, width, height], ["jpeg", 900, 1200]);
    const [red, green, blue] = await card.extract({ left: 465, top: 600, width: 1, height: 1 }).raw().toBuffer();
    assert.ok(green > 225 && red < 30 && blue < 30, "В открытке должен быть портрет, который вернул сервис");
  }
  const image = door.locator("img.postcard");
  assert.equal(await image.getAttribute("src"), "/local/media/48");
  assert.deepEqual(await image.evaluate(async (img) => {
    await img.decode();
    return [img.naturalWidth, img.naturalHeight];
  }), [900, 1200]);
  assert.deepEqual(errors, []);
}
