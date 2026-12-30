import { admitChat, lastChatAt } from "./admission.mjs";
import { accountAction, accountPaths } from "./account.mjs";
import { profileCities, profileCityAt } from "../profile-cities.mjs";
import { chatBlockKey, regions, queues, keyFor, phaseAt, chatAccepting } from "../shared.mjs";
import { mapRegionOf, regionOf } from "../../map-geography.mjs";
import { backgrounds, captions, topics } from "../../content.js";
import { chatProfanityError, storyTextError } from "../../story-text.mjs";
import { answerRounds } from "../answer-draw.mjs";
import { binding, hasAdminRole, participantAuthor, readMemberSession, writeMemberCookie } from "./auth.mjs";
import { check, string, list, token, digest, unpack, mediaOf } from "./common.mjs";
import { isBrowserMeasurement, stage } from "./operations.mjs";
import { randomInt } from "node:crypto";
import { gameRewardValues, rewardGroupsForWins } from "../game-reward-values.mjs";
import { newStarSequence } from "../star-game.mjs";
import { newPairDeck, validPairSolution } from "../pairs-game.mjs";
import { newConfettiPlan, validConfettiSolution } from "../confetti-rules.mjs";
import { newWarmPlan, validWarmSolution } from "../warm-rules.mjs";
import { globePieceCount, legacyGlobePieceCount, newGlobeOrder, validGlobeSolution } from "../globe-rules.mjs";
import { cardRoute, portraitReady } from "./card-providers.mjs";
import { cardGenerationPath, cardGenerationImagePath, cardGenerationInput, reserveCardGeneration,
  cardGenerationStatus, cardGenerationImage, cardLimitResetAt, cardEntriesRemaining, cardPhotosRemaining, currentCardGeneration,
  cardGenerationForSave, admitParticipantCard, adminCardWindowOpen, cardProcessingSettings, cardWindowOpen } from "./card-generation.mjs";

export async function participant(db, context) {
  const { get, all, run, insert, rate } = db;
  const { path, post, b, send, publicOrigin, accounts, cookie, setCookie, config, key, initialAdmins } = context;
  const cityAt = (index) => profileCityAt(index, config.foreignCities);
  if (publicOrigin && (path === "/local/check-email" ||
    (path === "/local/entry" && !accounts))) {
    return send({ error: "Регистрация и приём заявок пока закрыты" }, undefined, 403);
  }
  const visitor = cookie("radioVisitor");
  const id = /^[a-f0-9]{64}$/.test(visitor) ? visitor : token();
  const visitorHash = digest(id);
  if (id !== visitor) setCookie("radioVisitor", id, "/local", 86400 * 30);
  const memberSecret = cookie("radioMember");
  const memberHash = digest(memberSecret);
  const session = accounts && await readMemberSession(get, memberSecret, config);
  const member = session?.member ?? null;
  async function withProfileCity(member) {
    const saved = await get("SELECT city FROM participant_cities WHERE email=?", member.email);
    const city = saved && cityAt(saved.city);
    return city ? { ...member, city: saved.city, cityName: city.name } : member;
  }
  async function memberView(member) {
    return { ...await withProfileCity(member), admin: await hasAdminRole(get, member.email, initialAdmins) };
  }
  async function saveProfileCity(email, city) {
    await run("INSERT INTO participant_cities(email,city) VALUES(?,?) ON CONFLICT(email) DO UPDATE SET city=excluded.city",
      email, city);
    await db.emit?.("user:" + participantAuthor(email), { type: "mine" });
  }
  if (!post && path === "/local/support-profile") {
    return send({ account: member?.verified ? {
      id: participantAuthor(member.email), name: [member.first, member.last].join(" ").trim(), email: member.email,
    } : null });
  }
  if (accountPaths.has(path)) {
    check(post, "Метод не поддерживается", 405);
    return accountAction(db, context, {
      visitorHash, hasVisitor: id === visitor, member, memberHash, cityAt, saveProfileCity, memberView,
    });
  }
  if (path === "/local/account-code" || path === "/local/account-verify")
    return send({ error: "Обнови страницу, чтобы войти по почте и паролю" }, undefined, 410);
  const profile = member?.email ?? string(b.email ?? "anna@example.org", 160, 3).toLowerCase();
  const author = member ? participantAuthor(profile) : digest("visitor/" + id + "/" + profile);
  if (post && path === "/local/card-hide") {
    check(member?.verified, "Войди по рабочей почте", 401);
    check(Number.isSafeInteger(b.id) && b.id > 0 && b.id <= 2147483647 && typeof b.hidden === "boolean", "Открытка недоступна", 404);
    await db.lock("author/" + author);
    if (db.pg) {
      check(key, "Нужен идентификатор команды");
      const previous = await db.previous(author, path, key, b);
      if (previous) return previous;
    }
    const card = await get("SELECT data FROM entries WHERE id=? AND author=? AND kind='cards'" + db.forUpdate, b.id, author);
    check(card, "Открытка недоступна", 404);
    const data = JSON.parse(card.data);
    if (Boolean(data.hidden) !== b.hidden) {
      data.hidden = b.hidden;
      await run("UPDATE entries SET data=?,rev=rev+1 WHERE id=?", JSON.stringify(data), b.id);
      await db.emit?.("user:" + author, { type: "mine" });
      await db.emit?.("admin", { type: "update", id: b.id });
    }
    return send({ ok: true });
  }
  if (post && path === "/local/card-delete") {
    check(member?.verified && db.pg, "Войди с аккаунтом администратора", 401);
    await db.lock("admin-roles", true);
    check(await hasAdminRole(get, profile, initialAdmins), "Удаление доступно администратору", 403);
    check(Number.isSafeInteger(b.id) && b.id > 0 && b.id <= 2147483647, "Открытка недоступна", 404);
    await db.lock("author/" + author);
    const card = await get("SELECT id FROM entries WHERE id=? AND author=? AND kind='cards'", b.id, author);
    if (!card) return send({ ok: true });
    const job = await get(`SELECT provider_id FROM card_generation_jobs
      WHERE card_entry=? AND author=? AND provider='codex' AND provider_id=id::text`, b.id, author);
    if (job) {
      check(context.deleteCardImage, "Не удалось удалить временный файл открытки. Попробуй ещё раз.", 503);
      await context.deleteCardImage(job.provider_id);
    }
    await run(`UPDATE card_generation_jobs SET result=NULL,source=NULL,expires=GREATEST(created+1,?)
      WHERE card_entry=? AND author=?`, Date.now(), b.id, author);
    await run("DELETE FROM entries WHERE id=? AND author=? AND kind='cards'", b.id, author);
    await db.emit("user:" + author, { type: "mine" });
    await db.emit("admin", { type: "update", id: b.id });
    return send({ ok: true });
  }
  if ([cardGenerationPath, cardGenerationImagePath].includes(path)) {
    check(member?.verified, "Войди по рабочей почте, чтобы создать открытку", 401);
    if (!post && (context.query.has("job") || path === cardGenerationImagePath)) {
      const job = context.query.get("job");
      if (path === cardGenerationImagePath) {
        const { result, postcard } = await cardGenerationImage(db, author, job);
        return send(result, postcard ? "image/jpeg" : "image/png");
      }
      return send(await cardGenerationStatus(db, author, job));
    }
    check(path === cardGenerationPath, "Метод не поддерживается", 405);
    if (post && db.pg) await db.lock("admin-roles", true);
    const adminTest = db.pg && await hasAdminRole(get, member.email, initialAdmins);
    const enabledFor = (settings, route) => db.pg &&
      (adminTest && route.adminEnabled && adminCardWindowOpen(settings) || cardWindowOpen(settings) && route.enabled);
    if (!post) {
      const route = cardRoute(context.cardRoutes, config);
      const online = route.provider !== "comfyui" || db.pg && await portraitReady(db);
      const paused = !adminTest && config.cardIntakePaused === true;
      const current = db.pg ? await currentCardGeneration(db, author, Boolean(adminTest)) : null;
      const reset = adminTest ? 0 : await cardLimitResetAt(db, author);
      const remaining = adminTest ? null : Math.min(await cardEntriesRemaining(db, author, reset),
        db.pg ? await cardPhotosRemaining(db, author, reset) : Infinity);
      const cards = adminTest && (await all(`SELECT id,data FROM entries
        WHERE author=? AND kind='cards' AND mime='image/jpeg' AND file IS NOT NULL ORDER BY id DESC`, author))
        .map(row => { const { created, hidden } = JSON.parse(row.data); return { id: row.id, created, hidden: Boolean(hidden) }; });
      return send({ enabled: Boolean(enabledFor(config, route) && online) && !paused, mode: route.mode, provider: route.provider,
        photoOnly: route.photoOnly, paused, adminTest: Boolean(adminTest), remaining, current,
        ...(cards ? { cards } : {}) });
    }
    await db.lock("author/" + author);
    const currentConfig = await admitParticipantCard(db, adminTest);
    if (!adminTest || !adminCardWindowOpen(currentConfig))
      check(cardWindowOpen(currentConfig), "Создание открыток сейчас закрыто", 409);
    const route = cardRoute(context.cardRoutes, currentConfig);
    const comfy = route.provider === "comfyui";
    // Older clients only support the single configured clothing service.
    const legacy = b.provider === undefined && !comfy &&
      !(context.cardRoutes.routes.has("codex") && context.cardRoutes.routes.has("ideogram"));
    check(route.provider === context.uploadProvider && (legacy || b.provider === route.provider) &&
      (b.mode ?? "clothing") === route.mode,
      "Способ обработки изменился. Проверь настройки и подтверди отправку ещё раз.", 409);
    check(enabledFor(currentConfig, route), "Обработка фото пока недоступна", 503);
    if (comfy) check(b.mask === undefined, "Для ComfyUI нужно одно фото без маски");
    await rate("card-generation/" + author, 6, 60000);
    const source = cardGenerationInput(b, route.photoOnly);
    check(!await get("SELECT 1 FROM blocks WHERE author=?", author), "Отправка материалов недоступна", 403);
    if (!adminTest) check(await cardEntriesRemaining(db, author) > 0, "Исчерпан лимит открыток", 429);
    const { bg = 0, tx = 0 } = b;
    check(Number.isInteger(bg) && bg >= 0 && bg < backgrounds.length &&
      Number.isInteger(tx) && tx >= 0 && tx < captions.length, "Выбери фон и текст открытки", 422);
    const { admission, ...job } = await reserveCardGeneration(db, {
      author, source, provider: route.provider, limit: route.limit, adminTest: Boolean(adminTest), requestId: b.requestId,
      layout: { bg, tx, ...cardProcessingSettings(currentConfig.cardProcessing), ...(comfy && { mode: "postcard" }) },
      retry: b.retry === true, capacity: comfy ? { slots: await portraitReady(db) ? 1 : 0 } : context.capacity,
    });
    if (job.queued) context.trackCard?.({ jobId: job.id, ...admission });
    return send(job, undefined, job.queued ? 202 : 200);
  }
  if (!post && path.startsWith("/local/media/")) {
    check(member?.verified, "Войди по рабочей почте, чтобы скачать открытку", 401);
    const value = path.slice("/local/media/".length);
    const card = Number(value);
    check(/^\d+$/.test(value) && Number.isSafeInteger(card), "Открытка недоступна", 404);
    const row = await get("SELECT file FROM entries WHERE id=? AND author=? AND kind='cards' AND mime='image/jpeg'", card, author);
    check(row?.file, "Открытка недоступна", 404);
    return send(row.file, "image/jpeg");
  }
  const visitorStoryReader = publicOrigin ? digest("story-reader/" + id) : author;
  const storyReader = member ? digest("story-like/" + profile) : visitorStoryReader;
  function validEmail() {
    check(
      /^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(profile) &&
        (!config.domains.trim() ||
          list(config.domains).includes(profile.split("@")[1]) ||
          list(config.allowed).includes(profile)),
      "Адрес отсутствует в списке разрешённых",
    );
  }
  if (post && path === "/local/entry" && b.kind === "answers") await db.lock("round/" + b.round, true);
  if (post && path === "/local/entry" && b.kind === "cards" && db.pg && member) await db.lock("admin-roles", true);
  if (post && ["/local/entry", "/local/profile-city", "/local/story-like", "/local/event", "/local/map-vote"].includes(path)) {
    await db.lock("author/" + author);
  }
  const blocked = !!(await get("SELECT 1 FROM blocks WHERE author=?", author));
  const postingChat = post && path === "/local/entry" && b.kind === "chat";
  const chatBlocked = (path === "/local/state" || postingChat) &&
    !!(await get("SELECT 1 FROM blocks WHERE author=?", chatBlockKey(author)));
  if (post && path === "/local/check-email") {
    validEmail();
    return send({ ok: true });
  }
  if (!post && path === "/local/map-results") {
    check(member?.verified, "Войдите с подтверждённой почтой", 401);
    check(phaseAt(config) >= 7 || config.preview, "Звуковая карта пока закрыта", 409);
    await rate("map-results/" + author, 30, 60000);
    const totals = await all("SELECT region,fx,COUNT(*) AS count FROM map_votes GROUP BY region,fx");
    return send({ totals: totals.map((row) => ({ ...row, count: Number(row.count) })) });
  }
  if (path === "/local/state") {
    const { domains, allowed, cardProvider, cardAdminAfterLive, ...visible } = config;
    const canParticipate = !accounts || Boolean(member);
    const chat = config.chat && canParticipate
      ? (await all(
           "SELECT id,kind,author,status,data FROM entries WHERE kind='chat' AND status='approved' ORDER BY id DESC LIMIT 100",
        ))
          .reverse()
          .map(unpack)
          .filter((x) => !x.sample)
          .map((x) => ({
            id: x.id,
            text: x.text,
            host: !!x.host,
            name: x.host ? x.name : x.name.split(" ")[0],
            mine: x.author === author,
            status: x.status,
            created: x.created,
          }))
      : [];
    const mine = publicOrigin && !member ? [] : (await all(
      "SELECT id,kind,status,data,author,(kind='cards' AND file IS NOT NULL AND mime='image/jpeg') AS has_media FROM entries WHERE author=? AND kind!='chat' ORDER BY id DESC",
      author,
    ))
      .map((row) => {
        const { id, kind, status, text, region, category, round, created, consent, generationCreated, hidden } = unpack(row);
        return {
          id,
          kind,
          status,
          text,
          region,
          category,
          round,
          created,
          ...(kind === "stories" ? { consent: consent === true } : {}),
          ...(kind === "cards" ? { hasMedia: Boolean(row.has_media), generationCreated, hidden: Boolean(hidden) } : {}),
        };
      });
    const stories = (await all(
      `SELECT e.id,e.data,COUNT(l.author) AS likes,
        MAX(CASE WHEN l.author IN (?,?) THEN 1 ELSE 0 END) AS liked
        FROM entries e LEFT JOIN story_likes l ON l.story=e.id
        WHERE e.kind='stories' AND e.status='approved'
          AND ${db.sampleExpr("e.data")}
        GROUP BY e.id ORDER BY likes DESC,e.id DESC`,
      storyReader, visitorStoryReader,
    )).map((row) => {
      const story = unpack(row);
      const byline = [story.name, story.city].filter(Boolean).join(" · ");
      return [byline, story.text, Number(row.likes), story.id, story.category, !!row.liked];
    });
    const documents = (await all("SELECT kind FROM site_documents")).map((row) => row.kind);
    const viewer = member ? await memberView(member) : null;
    const adventReset = member && (await get(
      "SELECT value FROM events WHERE author=? AND name='adventReset' LIMIT 1", author,
    ))?.value;
    const cardLimitReset = member ? await cardLimitResetAt(db, author) : 0;
    if (viewer?.admin) {
      // Upgrade existing participant sessions whose cookie was scoped to /local.
      writeMemberCookie(setCookie, memberSecret, Math.max(0, Math.ceil((session.expires - Date.now()) / 1000)));
    }
    const mapVote = member ? await get("SELECT city,region,fx FROM map_votes WHERE author=?", author) ?? null : null;
    const wins = new Set((canParticipate ? await all(`SELECT DISTINCT name FROM events WHERE author=?
      AND name IN ('starsWin','confettiWin','warmWin','globeWin','pairsWin')`, author) : []).map(row => row.name));
    const chatSentAt = config.chat && canParticipate ? await lastChatAt(get, author) : 0;
    const serverNow = Date.now();
    return send({ config: visible, chatSentAt, serverNow, phase: phaseAt(config, serverNow), chat, blocked, chatBlocked, mine, stories, documents, adventReset, cardLimitReset, mapVote,
      phoneGroups: rewardGroupsForWins(wins),
      starsWon: wins.has("starsWin"), confettiWon: wins.has("confettiWin"), warmWon: wins.has("warmWin"),
      globeWon: wins.has("globeWin"), pairsWon: wins.has("pairsWin"),
      member: viewer,
      stream: await context.stream(binding(id, member ? memberHash : "")) });
  }
  check(post && id === visitor, "Обновите страницу участника", 403);
  if (path === "/local/telemetry") {
    check(member?.verified, "Войдите с подтверждённой почтой", 401);
    check(isBrowserMeasurement(b), "Некорректное измерение");
    await rate("telemetry/" + author, 120, 60000);
    const cardTrace = ["card_mask", "card_ready", "card_download"].includes(b.operation);
    stage(context.metrics, b.operation, "browser", b.result,
      { interactionId: b.id, durationMs: b.durationMs }, b.result !== "ok" || cardTrace);
    return send({ ok: true });
  }
  if (path === "/local/profile-city") {
    check(member, "Войдите с подтверждённой почтой", 401);
    check(cityAt(b.city), "Выберите город из списка");
    if (db.pg) {
      check(key, "Нужен идентификатор команды");
      const previous = await db.previous(author, path, key, b);
      if (previous) return previous;
    }
    await rate("profile-city/" + author, 30, 60000);
    await saveProfileCity(member.email, b.city);
    return send({ member: await memberView(member) });
  }
  if (accounts) check(member, "Войдите с подтверждённой почтой", 401);
  check(!blocked, "Редактор ограничил доступ к отправке", 403);
  if (postingChat) check(!chatBlocked, "Модератор ограничил отправку сообщений в чат", 403);
  if (db.pg && ["/local/entry", "/local/story-like", "/local/event", "/local/map-vote"].includes(path)) {
    check(key, "Нужен идентификатор команды");
    const previous = await db.previous(path === "/local/story-like" ? storyReader : author, path, key, b);
    if (previous) return previous;
  }
  if (path === "/local/map-vote") {
    check(member?.verified, "Войдите с подтверждённой почтой", 401);
    const saved = await get("SELECT city,region,fx FROM map_votes WHERE author=?", author);
    if (saved) return send({ vote: saved });
    check(config.preview || phaseAt(config) === 7, "Голосование уже закрыто или ещё не началось", 409);
    const city = cityAt(b.city);
    const region = city && mapRegionOf([city.name, city.region?.fullname, city.region?.district]);
    check(region != null && Number.isSafeInteger(b.fx) && b.fx >= 0 && b.fx < 15, "Выберите город и звук из списка");
    await rate("map-vote/" + author, 20, 60000);
    await run("INSERT INTO map_votes(author,city,region,fx,created) VALUES(?,?,?,?,?)", author, b.city, region, b.fx, Date.now());
    await db.emit?.("user:" + author, { type: "mine" });
    return send({ vote: { city: b.city, region, fx: b.fx } });
  }
  if (path === "/local/story-like") {
    check(config.preview || phaseAt(config) < 13, "Голосование завершено", 409);
    check(Number.isSafeInteger(b.story) && typeof b.liked === "boolean");
    await db.lock("story/" + b.story);
    await rate("story-likes/" + storyReader, 120, 60000);
    if (!publicOrigin) validEmail();
    check(
      await get(`SELECT 1 FROM entries WHERE id=? AND kind='stories' AND status='approved'
        AND ${db.sampleExpr("data")}${db.forUpdate}`, b.story),
      "История недоступна для оценки",
      404,
    );
    if (b.liked) {
      if (storyReader !== visitorStoryReader) {
        await run("DELETE FROM story_likes WHERE story=? AND author=?", b.story, visitorStoryReader);
      }
      const added = await run("INSERT INTO story_likes(story,author) VALUES(?,?) ON CONFLICT DO NOTHING", b.story, storyReader);
      if (added.changes && member)
        await run("INSERT INTO events VALUES(?,?,?,?)", author, "storyLike", String(b.story), Date.now());
    } else {
      await run("DELETE FROM story_likes WHERE story=? AND author IN (?,?)", b.story, storyReader, visitorStoryReader);
    }
    await db.emit?.("public", { type: "likes", id: b.story, _reader: storyReader, liked: b.liked,
      count: Number((await get("SELECT count(*) AS n FROM story_likes WHERE story=?", b.story)).n) });
    return send({ ok: true });
  }
  await rate((path === "/local/event" ? "events/" : "participant/") + author, 200, 60000);
  if (path === "/local/event") {
    if (b.name === "globeStart" || b.name === "globeWin") {
      if (await get("SELECT 1 FROM events WHERE author=? AND name='globeWin'", author))
        return send({ won: true, digits: gameRewardValues().globeWon });
      check(config.preview || phaseAt(config) === 11, "Игра сейчас закрыта", 409);
      if (b.name === "globeStart") {
        const count = b.pieces === globePieceCount ? globePieceCount : legacyGlobePieceCount;
        const order = newGlobeOrder(randomInt, count);
        await run("DELETE FROM events WHERE author=? AND name='globeStart'", author);
        await run("INSERT INTO events VALUES(?,?,?,?)", author, "globeStart", JSON.stringify(order), Date.now());
        return send({ order });
      }
      const saved = await get("SELECT value FROM events WHERE author=? AND name='globeStart'", author);
      const order = saved && JSON.parse(saved.value);
      check(Array.isArray(order) && validGlobeSolution(b.placements, order.length),
        "Результат не подтверждён. Попробуй ещё раз.", 422);
      await run("INSERT INTO events VALUES(?,?,?,?)", author, "globeWin", "", Date.now());
      await db.emit?.("user:" + author, { type: "mine" });
      return send({ won: true, digits: gameRewardValues().globeWon });
    }
    if (b.name === "warmStart" || b.name === "warmWin") {
      if (await get("SELECT 1 FROM events WHERE author=? AND name='warmWin'", author))
        return send({ won: true, digits: gameRewardValues().warmWon });
      check(config.preview || phaseAt(config) === 10, "Игра сейчас закрыта", 409);
      if (b.name === "warmStart") {
        const plan = newWarmPlan(randomInt);
        await run("DELETE FROM events WHERE author=? AND name='warmStart'", author);
        await run("INSERT INTO events VALUES(?,?,?,?)", author, "warmStart", JSON.stringify(plan), Date.now());
        return send({ plan });
      }
      const saved = await get("SELECT value FROM events WHERE author=? AND name='warmStart'", author);
      check(saved && validWarmSolution(JSON.parse(saved.value), b.picks), "Результат не подтверждён. Попробуй ещё раз.", 422);
      await run("INSERT INTO events VALUES(?,?,?,?)", author, "warmWin", "", Date.now());
      await db.emit?.("user:" + author, { type: "mine" });
      return send({ won: true, digits: gameRewardValues().warmWon });
    }
    if (b.name === "confettiStart" || b.name === "confettiWin") {
      if (await get("SELECT 1 FROM events WHERE author=? AND name='confettiWin'", author))
        return send({ won: true, digits: gameRewardValues().confettiWon });
      check(config.preview || phaseAt(config) === 9, "Игра сейчас закрыта", 409);
      if (b.name === "confettiStart") {
        const plan = newConfettiPlan(randomInt);
        await run("DELETE FROM events WHERE author=? AND name='confettiStart'", author);
        await run("INSERT INTO events VALUES(?,?,?,?)", author, "confettiStart", JSON.stringify(plan), Date.now());
        return send({ plan });
      }
      const saved = await get("SELECT value,created FROM events WHERE author=? AND name='confettiStart'", author);
      check(saved && validConfettiSolution(JSON.parse(saved.value), b.caught), "Результат не подтверждён. Попробуй ещё раз.", 422);
      check(Date.now() - Number(saved.created) >= Math.max(...b.caught.map(p => p.at)), "Время игры не совпало", 422);
      await run("INSERT INTO events VALUES(?,?,?,?)", author, "confettiWin", "", Date.now());
      await db.emit?.("user:" + author, { type: "mine" });
      return send({ won: true, digits: gameRewardValues().confettiWon });
    }
    if (b.name === "pairsStart" || b.name === "pairsWin") {
      check(config.final === true, "Финальная игра пока закрыта", 409);
      if (await get("SELECT 1 FROM events WHERE author=? AND name='pairsWin'", author))
        return send({ won: true, digits: gameRewardValues().pairsWon });
      if (b.name === "pairsStart") {
        const deck = newPairDeck(randomInt);
        await run("DELETE FROM events WHERE author=? AND name='pairsStart'", author);
        await run("INSERT INTO events VALUES(?,?,?,?)", author, "pairsStart", JSON.stringify(deck), Date.now());
        return send({ deck });
      }
      const saved = await get("SELECT value FROM events WHERE author=? AND name='pairsStart'", author);
      check(saved && validPairSolution(JSON.parse(saved.value), b.matches), "Пары не совпали. Начни игру заново.", 422);
      await run("INSERT INTO events VALUES(?,?,?,?)", author, "pairsWin", "", Date.now());
      await db.emit?.("user:" + author, { type: "mine" });
      return send({ won: true, digits: gameRewardValues().pairsWon });
    }
    if (b.name === "starsStart" || b.name === "starsWin") {
      if (await get("SELECT 1 FROM events WHERE author=? AND name='starsWin'", author))
        return send({ won: true, digits: gameRewardValues().starsWon });
      check(config.preview || phaseAt(config) === 8, "Игра сейчас закрыта", 409);
      const saved = await get("SELECT value FROM events WHERE author=? AND name='starsStart'", author);
      if (b.name === "starsStart") {
        const sequence = saved ? JSON.parse(saved.value) : newStarSequence(randomInt);
        if (!saved) await run("INSERT INTO events VALUES(?,?,?,?)", author, "starsStart", JSON.stringify(sequence), Date.now());
        return send({ sequence });
      }
      check(saved && string(b.value, 20) === saved.value, "Последовательность не совпала. Попробуй ещё раз.", 422);
      await run("INSERT INTO events VALUES(?,?,?,?)", author, "starsWin", "", Date.now());
      await db.emit?.("user:" + author, { type: "mine" });
      return send({ won: true, digits: gameRewardValues().starsWon });
    }
    if (publicOrigin && b.name === "map") return send({ error: "Обновите страницу карты" }, undefined, 410);
    check(
      [
        "visit",
        "quiz",
        "forecast",
        "forecastCategory",
        "forecastSave",
        "receiver",
        "jingle",
        "jingleSave",
        "map",
        "doorOpen",
      ].includes(b.name),
    );
    const value = string(b.value ?? "", 60);
    const events = {
      visit: /^$/,
      quiz: /^[0-3]$/,
      forecast: /^[0-4]$/,
      forecastCategory: /^[0-3]$/,
      forecastSave: /^$/,
      receiver: /^$/,
      jingle: /^[0-8],[0-6],[0-7]$/,
      jingleSave: /^$/,
      map: /^[0-7],(?:[0-9]|1[0-4])$/,
      doorOpen: /^(?:[1-9]|1[0-2])$/,
    };
    check(events[b.name].test(value));
    if (b.name === "map" && await get("SELECT 1 FROM events WHERE author=? AND name='map'", author))
      return send({ ok: true });
    await run("INSERT INTO events VALUES(?,?,?,?)", author, b.name, value, Date.now());
    return send({ ok: true });
  }
  check(path === "/local/entry" && queues.includes(b.kind), "Заявка не распознана");
  const kind = b.kind,
    phase = phaseAt(config);
  validEmail();
  const cardAdmin = kind === "cards" && member && await hasAdminRole(get, member.email, initialAdmins);
  const adminCard = db.pg && cardAdmin;
  const generation = kind === "cards" && b.generationJob
    ? await cardGenerationForSave(db, author, b.generationJob, Boolean(adminCard)) : null;
  if (generation?.card_entry) return send({ id: Number(generation.card_entry) });
  if (kind === "cards" && !generation && (!cardAdmin || phase === 13)) {
    await admitParticipantCard(db);
    check(phase !== 13, "Создание открыток сейчас закрыто", 409);
    check(!(db.pg && accounts), "Сначала отправь фото на обработку в окошке открыток", 409);
  }
  const email = profile;
  check(member || b.email, "Выберите рабочую почту");
  const currentProfile = member && await withProfileCity(member);
  const row = {
    author,
    kind,
    email,
    name: member ? member.first + " " + member.last : string(b.name, 150, 1),
    city: member ? currentProfile.cityName : string(b.city, 150, 1),
    created: Date.now(),
    text: generation?.postcard ? captions[generation.layout.tx]
      : string(b.text, kind === "answers" ? 40 : kind === "chat" ? 300 : 3000, kind === "greetings" ? 0 : 1),
    status: kind === "chat" ? "approved" : "pending",
    ...(generation?.postcard ? { file: generation.postcard, mime: "image/jpeg" } : mediaOf(kind, b.media)),
  };
  const mine = ["chat", "air", "greetings", "cards"].includes(kind) ? [] : (await all(
    "SELECT id,kind,author,status,data,rev FROM entries WHERE kind=? AND author=?" + db.forUpdate,
    kind,
    author,
  )).map(unpack);
  if (!config.preview) {
    if (kind === "traditions")
      check(phase >= 8 && phase <= 12, "Доступно во время эфира");
    if (kind === "chat")
      check(chatAccepting(config), "Чат пока закрыт");
    if (kind === "answers") check(phase === b.round, "Приём ответов завершён");
    const door = { stories: 4, tracks: 2, cards: 6 }[kind];
    if (door && !generation && !adminCard) check(phase >= door && phase < 13, "Приём закрыт");
  }
  if (kind === "chat") {
    check(config.chat, "Чат отключён");
    const problem = chatProfanityError(row.text);
    check(!problem, problem, 422);
  }
  if (kind === "air")
    Object.assign(row, {
      phone: string(b.phone, 40, 5),
      team: string(b.team, 120),
      category: string(b.category, 80, 1),
    });
  if (kind === "greetings") {
    check(row.text || row.file, "Напишите привет или приложите запись");
    if (row.file) {
      // The author transaction lock also covers the quota check.
      const { bytes } = await get(
        "SELECT COALESCE(SUM(length(file)),0) AS bytes FROM entries WHERE kind='greetings' AND author=? AND file IS NOT NULL",
        author,
      );
      check(Number(bytes) + row.file.length <= 30 * 1024 * 1024,
        "Исчерпан лимит для аудиозаписей. Можно отправить текстовый привет.", 409);
    }
    Object.assign(row, { to: string(b.to, 140, 1), consent: b.consent === true });
  }
  if (kind === "stories") {
    if (member) row.verified = true;
    row.category = string(b.category, 120, 1);
    row.consent = b.consent === true;
    check(topics.includes(row.category), "Выберите категорию из списка");
    const problem = storyTextError(b.text);
    check(!problem, problem);
    check(b.edit || mine.length < 3, "Уже отправлено три истории");
  }
  if (kind === "tracks") {
    const city = currentProfile
      ? cityAt(currentProfile.city)
      : Number.isSafeInteger(b.cityId)
        ? cityAt(b.cityId)
        : profileCities.find((candidate) => keyFor(candidate.name) === keyFor(row.city));
    const region = city && regions[regionOf([city.name, city.region?.fullname, city.region?.district])];
    check(region, "Укажите в профиле город, для которого определён регион");
    check(keyFor(row.text).length >= 2 && row.text.length <= 100);
    check(mine.length < 3, "Уже отправлено три трека");
    check(!mine.some((x) => keyFor(x.text) === keyFor(row.text)), "Этот трек уже предложен");
    row.city = city.name;
    row.region = region;
  }
  if (kind === "cards" && !adminCard) {
    const reset = await cardLimitResetAt(db, author);
    row.created = Math.max(row.created, reset + 1);
    if (generation) row.generationCreated = Number(generation.created);
    if (!reset || (row.generationCreated ?? row.created) > reset) {
      check(await cardEntriesRemaining(db, author, reset) > 0, "Исчерпан лимит открыток");
    }
  }
  if (kind === "answers") {
    check(answerRounds.includes(b.round));
    check(!await get("SELECT draw FROM answer_rounds WHERE round=? AND draw IS NOT NULL", b.round),
      "Розыгрыш завершён, приём ответов закрыт", 409);
    if (member) Object.assign(row, { first: member.first, last: member.last, verified: true });
    row.round = b.round;
    const previous = mine.filter((x) => x.round === b.round);
    check(
      previous.length < 3 && !previous.some((x) => keyFor(x.text) === keyFor(row.text)),
      "Ответ уже принят или исчерпаны попытки",
    );
  }
  if (kind === "traditions")
    check(
      row.text.length >= 5 && row.text.length <= 300 && (!mine.length || b.edit),
      "Проверьте текст или ранее отправленную традицию",
    );
  if (b.edit) {
    const old = mine.find((x) => x.id === b.edit);
    check(
      ["traditions", "stories"].includes(kind) && old?.status === "pending",
      "Редактор уже обработал заявку",
      409,
    );
    const { author: a, kind: k, status, ...info } = row;
    info.created = old.created;
    await run("UPDATE entries SET data=?,rev=rev+1 WHERE id=?", JSON.stringify(info), old.id);
    return send({ id: old.id });
  }
  if (postingChat) {
    await admitChat(db, author, config.chatMode, context.metrics);
    row.created = Date.now();
  }
  const entry = await insert(row);
  if (generation) await run("UPDATE card_generation_jobs SET card_entry=?,result=NULL WHERE id=? AND author=?",
    entry, b.generationJob, author);
  return send(postingChat ? { id: entry, created: row.created } : { id: entry });
}
