import { randomInt } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { chatIntervals, chatBlockKey, chatModerator, regions, keyFor, onAir, phaseAt, storyLeaderLimit } from "../shared.mjs";
import { answerRounds, eligibleAnswers, answerSnapshot, summarizeDraw } from "../answer-draw.mjs";
import { chatProfanityError } from "../../story-text.mjs";
import { profileCities } from "../profile-cities.mjs";
import { adminRevocation, binding, participantAuthor, readAdminSession } from "./auth.mjs";
import { inviteParticipant } from "./account.mjs";
import { check, string, configOf, digest, token, unpack } from "./common.mjs";
import { dailyReport } from "./daily-report.mjs";
import { mailAddresses, mailAddressHistory, registrationRequests } from "./mail-history.mjs";
import { operationId } from "./operations.mjs";
import { uniSenderJobId } from "./unisender.mjs";
import { listUsers } from "./user-search.mjs";
import { registrationStatistics } from "./company-statistics.mjs";
import { cardIntakeLock, cardLimitResetAt, cardProcessingSettings } from "./card-generation.mjs";
import { portraitReady, providerSettings } from "./card-providers.mjs";

export async function editor(db, context) {
  const { get, all, run, insert } = db;
  const { path, post, b, send, cookie, config, settings, root, key, query, initialAdmins } = context;
  const audit = (event, id = null) => run("INSERT INTO log VALUES(?,?,?)", Date.now(), event, id);
  if (["/admin/api/login", "/admin/api/setup", "/admin/api/password", "/admin/api/logout", "/admin/api/logout-all"].includes(path))
    return send({ error: "Страница не найдена" }, undefined, 404);
  const authenticate = () => readAdminSession(get, cookie("radioMember"), config, initialAdmins);
  const admin = await authenticate();
  if (!post && path === "/admin/api/session")
    return send({ login: admin?.member.email ?? null });
  check(admin, "Войдите на сайт с аккаунтом администратора", 401);
  const sid = admin.hash;
  if (post && path === "/admin/api/account-invite") {
    await db.lock("admin-roles", true);
    const activeAdmin = await authenticate();
    check(activeAdmin, "Войдите на сайт с аккаунтом администратора", 401);
    return inviteParticipant(db, context, activeAdmin);
  }
  if (!post && path === "/admin/api/daily-report") {
    return send(await dailyReport(db, query.get("date") ?? ""));
  }
  if (!post && path === "/admin/api/card-generation") {
    return send(await providerSettings(db, context.cardRoutes, config));
  }
  if (post && ["/admin/api/card-intake", "/admin/api/card-processing", "/admin/api/card-provider", "/admin/api/card-admin-generation"].includes(path)) {
    await db.lock("admin-roles", true);
    check(await authenticate(), "Войдите на сайт с аккаунтом администратора", 401);
    const intake = path === "/admin/api/card-intake";
    const switchProvider = path === "/admin/api/card-provider";
    const adminGeneration = path === "/admin/api/card-admin-generation";
    if (adminGeneration) check(db.pg && typeof b.enabled === "boolean" && Object.keys(b).length === 1,
      "Укажите разрешение генерации для администраторов");
    else if (switchProvider) check(db.pg && context.cardRoutes.routes.has(b.provider), "Этот сервис обработки не настроен");
    else if (intake) check(typeof b.paused === "boolean", "Укажите состояние приёма заявок");
    else {
      const updates = Object.entries(b);
      check(updates.length && updates.every(([name, value]) => ["outpaint", "autoCenter"].includes(name) &&
        typeof value === "boolean"), "Проверьте настройки обработки фото");
    }
    if (db.pg) check(key, "Нужен идентификатор команды");
    const replay = await db.previous?.(sid, path, key, b);
    if (replay) return replay;
    await db.lock(cardIntakeLock);
    const { data } = await get("SELECT data FROM settings WHERE id=1" + db.forUpdate);
    const current = JSON.parse(data);
    if (adminGeneration) {
      if ((current.cardAdminAfterLive === true) !== b.enabled) {
        current.cardAdminAfterLive = b.enabled;
        await run("UPDATE settings SET data=? WHERE id=1", JSON.stringify(current));
        await audit(b.enabled ? "card-admin-generation-on" : "card-admin-generation-off");
      }
      return send(await providerSettings(db, context.cardRoutes, current));
    }
    if (switchProvider) {
      if (b.provider === "comfyui") check(await portraitReady(db), "Нет связи с ComfyUI. Проверьте подключение.", 503);
      if (current.cardProvider !== b.provider) {
        current.cardProvider = b.provider;
        await run("UPDATE settings SET data=? WHERE id=1", JSON.stringify(current));
        await audit("card-provider-" + b.provider);
      }
      return send(await providerSettings(db, context.cardRoutes, current));
    }
    if (!intake) {
      const previous = cardProcessingSettings(current.cardProcessing);
      const processing = { ...previous, ...b };
      if (processing.outpaint !== previous.outpaint || processing.autoCenter !== previous.autoCenter) {
        current.cardProcessing = processing;
        await run("UPDATE settings SET data=? WHERE id=1", JSON.stringify(current));
        await audit("card-processing");
      }
      return send({ processing });
    }
    if ((current.cardIntakePaused === true) !== b.paused) {
      current.cardIntakePaused = b.paused;
      await run("UPDATE settings SET data=? WHERE id=1", JSON.stringify(current));
      await audit(b.paused ? "card-intake-pause" : "card-intake-resume");
    }
    const { enabled } = await providerSettings(db, context.cardRoutes, current);
    return send({ paused: b.paused, enabled });
  }
  if (post && path === "/admin/api/user-reset-card-limit") {
    await db.lock("admin-roles");
    check(await authenticate(), "Войдите на сайт с аккаунтом администратора", 401);
    const email = string(b.email, 160, 3).toLowerCase();
    check(b.confirmed === true, "Подтвердите сброс лимита открыток");
    if (db.pg) check(key, "Нужен идентификатор команды");
    const replay = await db.previous?.(sid, path, key, b);
    if (replay) return replay;
    check(await get("SELECT 1 FROM participant_accounts WHERE email=?", email), "Аккаунт не найден", 404);
    const author = participantAuthor(email);
    await db.lock("author/" + author);
    if (db.pg) check(!await get("SELECT 1 FROM card_generation_jobs WHERE author=? AND NOT admin_test AND state IN ('queued','processing') LIMIT 1", author),
      "Дождитесь завершения текущей генерации и повторите сброс", 409);
    const reset = Math.max(Date.now(), await cardLimitResetAt(db, author) + 1);
    await run("INSERT INTO events VALUES(?,?,?,?)", author, "cardLimitReset", "", reset);
    await audit("card-limit-reset");
    await db.emit?.("user:" + author, { type: "mine" });
    await db.emit?.("admin", { type: "update" });
    return send({ ok: true });
  }
  if (post && path === "/admin/api/user-reset-advent") {
    await db.lock("admin-roles");
    check(await authenticate(), "Войдите на сайт с аккаунтом администратора", 401);
    const email = string(b.email, 160, 3).toLowerCase();
    check(b.confirmed === true, "Подтвердите сброс прогресса");
    if (db.pg) check(key, "Нужен идентификатор команды");
    const replay = await db.previous?.(sid, path, key, b);
    if (replay) return replay;
    check(await get("SELECT 1 FROM participant_accounts WHERE email=?", email), "Аккаунт не найден", 404);
    const author = participantAuthor(email);
    for (const round of answerRounds) await db.lock("round/" + round, true);
    await db.lock("author/" + author);
    const reader = digest("story-like/" + email);
    // Lock affected stories in the same order used for each individual like.
    await all(`SELECT id FROM entries WHERE kind='stories' AND
      (author=? OR id IN (SELECT story FROM story_likes WHERE author=?)) ORDER BY id${db.forUpdate}`, author, reader);
    const unliked = await all("DELETE FROM story_likes WHERE author=? RETURNING story", reader);
    const removed = await all(`DELETE FROM entries WHERE author=?
      AND kind IN ('tracks','stories','cards','traditions','answers') RETURNING id,kind,status`, author);
    await run(`DELETE FROM events WHERE author=? AND name IN
      ('quiz','forecast','forecastCategory','forecastSave','receiver','jingle','jingleSave','map','doorOpen','storyLike','starsStart','starsWin','pairsStart','pairsWin','confettiStart','confettiWin','warmStart','warmWin','globeStart','globeWin','adventReset')`, author);
    await run("DELETE FROM map_votes WHERE author=?", author);
    await run("INSERT INTO events VALUES(?,?,?,?)", author, "adventReset", token(), Date.now());
    await audit("advent-reset");
    if (db.emit) {
      for (const item of removed) {
        if (item.kind === "stories" && item.status === "approved") {
          await db.emit("public", { type: "hideStory", id: item.id });
        }
      }
      for (const { story } of unliked) {
        const row = await get(`SELECT COUNT(l.author) AS n FROM entries e
          LEFT JOIN story_likes l ON l.story=e.id WHERE e.id=? AND e.status='approved' GROUP BY e.id`, story);
        if (row) await db.emit("public", { type: "likes", id: story, count: Number(row.n), _reader: reader, liked: false });
      }
      await db.emit("user:" + author, { type: "mine" });
      await db.emit("admin", { type: "update" });
    }
    return send({ ok: true });
  }
  if (post && path === "/admin/api/user-role") {
    await db.lock("admin-roles");
    const actor = await authenticate();
    check(actor, "Войдите на сайт с аккаунтом администратора", 401);
    const email = string(b.email, 160, 3).toLowerCase();
    check(b.action === "grant" || b.action === "revoke", "Проверьте действие");
    if (db.pg) check(key, "Нужен идентификатор команды");
    const replay = await db.previous?.(sid, path, key, b);
    if (replay) return replay;
    check(!initialAdmins.has(email), "Этот администратор назначен при настройке сайта", 403);
    if (b.action === "grant") {
      check(email !== actor.member.email, "У пользователя уже есть роль администратора", 409);
      check(await get("SELECT 1 FROM participant_accounts WHERE email=?", email), "Аккаунт не найден", 404);
      const added = await run(`INSERT INTO participant_admins(email,granted_by) VALUES(?,?)
        ON CONFLICT(email) DO NOTHING`, email, actor.member.email);
      check(added.changes, "У пользователя уже есть роль администратора", 409);
    } else {
      const removed = await run("DELETE FROM participant_admins WHERE email=? AND granted_by=?", email, actor.member.email);
      check(removed.changes, "Вы можете снять роль только у назначенного вами администратора", 403);
      await db.emit?.(adminRevocation(email), {});
    }
    await db.emit?.("user:" + participantAuthor(email), { type: "mine" });
    await audit(b.action === "grant" ? "admin-grant" : "admin-revoke");
    return send({ ok: true });
  }
  if (context.uploadDocument) {
    const kind = context.uploadDocument;
    let filename;
    try {
      filename = decodeURIComponent(b.filename || "");
    } catch {
      check(false, "Проверьте имя файла");
    }
    const name = string(filename, 255, 1);
    check(/\.pdf$/i.test(name), "Выберите PDF-файл");
    check(b.file.subarray(0, 5).toString() === "%PDF-" &&
      b.file.subarray(-1024).includes("%%EOF"), "Выберите действительный PDF-файл");
    const revision = digest(b.file);
    if (db.pg) {
      check(key, "Нужен идентификатор команды");
      const replay = await db.previous(sid, path, key, { name, hash: revision });
      if (replay) return replay;
    }
    await db.lock("registration-terms");
    await run(`INSERT INTO site_documents(kind,name,file,revision) VALUES(?,?,?,?)
      ON CONFLICT(kind) DO UPDATE SET name=excluded.name,file=excluded.file,revision=excluded.revision`, kind, name, b.file, revision);
    await audit("document-" + kind);
    return send({ ok: true });
  }
  if (post && ["/admin/api/chat-mode", "/admin/api/message", "/admin/api/edit", "/admin/api/answer-key", "/admin/api/answer-draw", "/admin/api/settings", "/admin/api/foreign-city"].includes(path)) {
    if (db.pg) check(key, "Нужен идентификатор команды");
    const replay = await db.previous?.(sid, path, key, b);
    if (replay) return replay;
  }
  if (!post && path === "/admin/api/users-export") {
    const accounts = await all("SELECT email,profile FROM participant_accounts ORDER BY email");
    const rows = accounts.map(({ email, profile }) => {
      const { first, last, company } = JSON.parse(profile);
      return [[first, last].filter(Boolean).join(" "), email, company ?? ""];
    });
    return send({ rows });
  }
  if (!post && path === "/admin/api/users")
    return send(await listUsers(db, query, config.foreignCities, initialAdmins, admin.member.email));
  if (!post && path === "/admin/api/mail") {
    if (!db.pg) return send({ managed: false, jobs: [] });
    const term = (query.get("id") ?? "").trim();
    check(!term || uniSenderJobId.test(term), "Введите идентификатор письма или запроса");
    const localId = operationId.test(term);
    const where = localId ? " WHERE id=? OR request_id=? OR provider_job_id=?" : term ? " WHERE provider_job_id=?" : "";
    const params = localId ? [term, term, term] : term ? [term] : [];
    const jobs = await all(`SELECT id,request_id,template,state,reason,created,finished_at,attempts,
      provider_job_id,provider_status,provider_reason,provider_http,provider_code,provider_at,recipient_smtp_code
      FROM mail_jobs${where} ORDER BY created DESC,id DESC LIMIT 25`, ...params);
    return send({ managed: true, jobs });
  }
  if (!post && path === "/admin/api/mail-addresses") return send(await mailAddresses(db, query, context.deliveryTracking));
  if (!post && path === "/admin/api/mail-address") return send(await mailAddressHistory(db, query));
  if (!post && path === "/admin/api/registration-requests") return send(await registrationRequests(db, query));
  if (!post && path === "/admin/api/registration-history") return send(await mailAddressHistory(db, query, true));
  async function decorateStories(rows) {
    const byId = new Map(rows.filter((r) => r.kind === "stories").map((r) => [r.id, r]));
    if (!byId.size) return;
    for (const story of byId.values()) story.likes = 0;
    // Rank against every eligible story even if it is outside this page.
    const ranks = new Map();
    const ranked = await all(`SELECT e.id,e.data,e.status,COUNT(*) AS likes
      FROM story_likes l JOIN entries e ON e.id=l.story
      GROUP BY e.id ORDER BY likes DESC,e.id DESC`);
    for (const row of ranked) {
      const current = byId.get(row.id);
      if (current) current.likes = Number(row.likes);
      const { sample, category } = JSON.parse(row.data);
      if (sample || row.status !== "approved") continue;
      const rank = (ranks.get(category) ?? 0) + 1;
      ranks.set(category, rank);
      if (current && rank <= storyLeaderLimit) current.storyRank = rank;
    }
  }
  if (!post && path === "/admin/api/rows") {
    const ids = query.get("ids")?.split(",").map(Number);
    check(ids?.length && ids.length <= 100 && ids.every((id) => Number.isSafeInteger(id) && id > 0));
    const slots = ids.map(() => "?").join(",");
    const rows = await all("SELECT id,kind,author,status,data,rev,mime FROM entries WHERE id IN (" + slots + ")", ...ids);
    const items = rows.map(unpack);
    await decorateStories(items);
    return send({ rows: items });
  }
  async function statistics() {
    const updatedAt = Date.now();
    const accountAuthor = db.pg ? "encode(sha256(convert_to('participant/' || email,'UTF8')),'hex')" : "participant_author(email)";
    const authors = `WITH authors AS MATERIALIZED (SELECT ${accountAuthor} AS author FROM participant_accounts)`;
    const from = `FROM events e LEFT JOIN authors a ON a.author=e.author AND e.name<>'map' WHERE e.name NOT IN ('adventReset','cardLimitReset')`;
    const grouped = await all(`${authors} SELECT e.name,e.value,a.author IS NOT NULL AS enrolled,COUNT(*) n,COUNT(DISTINCT e.author) people
      ${from} GROUP BY e.name,e.value,a.author IS NOT NULL`);
    const activity = await get(`${authors} SELECT
      COUNT(DISTINCT CASE WHEN e.created>? AND a.author IS NOT NULL THEN e.author END) AS active,
      COUNT(CASE WHEN e.name='login' AND a.author IS NOT NULL THEN 1 END) AS logins,
      COUNT(DISTINCT CASE WHEN e.name='login' AND a.author IS NOT NULL THEN e.author END) AS login_people,
      COUNT(DISTINCT CASE WHEN a.author IS NULL THEN e.author END) AS historical_authors,
      COUNT(DISTINCT CASE WHEN e.name='quiz' AND a.author IS NOT NULL THEN e.author END) AS quiz_people,
      COUNT(DISTINCT CASE WHEN e.name='jingle' AND a.author IS NOT NULL THEN e.author END) AS makers,
      COUNT(DISTINCT CASE WHEN e.name='forecast' AND a.author IS NOT NULL THEN e.author END) AS listeners ${from}`, updatedAt - 86400000);
    const { companies, ...accounts } = await registrationStatistics(db);
    const votes = await all("SELECT region,fx,COUNT(*) AS n FROM map_votes GROUP BY region,fx");
    const events = grouped.filter((row) => row.enrolled);
    const historicalEvents = grouped.filter((row) => !row.enrolled);
    for (const vote of votes) events.push({ name: "map", value: `${vote.region},${vote.fx}`, n: Number(vote.n), people: Number(vote.n) });
    return { events, historicalEvents, metrics: { ...activity, ...accounts }, companies, updatedAt };
  }
  const counts = () => db.pg ? db.statistics(statistics) : statistics();
  if (!post && path === "/admin/api/statistics") return send(await counts());
  if (!post && path === "/admin/api/state") {
    const page = query.get("before");
    const limit = db.pg ? 250 : -1;
    check(!page || /^[1-9][0-9]{0,9}$/.test(page));
    const rows = (await all("SELECT id,kind,author,status,data,rev,mime FROM entries" +
      (page ? " WHERE id<?" : "") + " ORDER BY id DESC LIMIT ?", ...(page ? [Number(page), limit] : [limit]))).map(unpack);
    await decorateStories(rows);
    const next = rows.length === limit ? rows.at(-1).id : null;
    if (page) return send({ rows, next });
    return send({
      rows, next, stream: await context.stream(binding("admin", sid)),
      config,
      version: settings.rev,
      registrationInvites: db.pg === true && context.accounts,
      documents: Object.fromEntries((await all("SELECT kind,name FROM site_documents")).map(({ kind, name }) => [kind, name])),
      ...await counts(),
      blocked: (await all("SELECT author FROM blocks")).map((r) => r.author),
      answerRounds: (await all("SELECT round,correct,draw FROM answer_rounds ORDER BY round")).map((r) => ({
        ...r, draw: summarizeDraw(JSON.parse(r.draw)),
      })),
      answerDrawOpen: answerRounds.filter((round) => config.preview || phaseAt(config) > round),
    });
  }
  if (post && path === "/admin/api/answer-key") {
    check(answerRounds.includes(b.round));
    await db.lock("round/" + b.round);
    const correct = string(b.correct, 40, 1);
    check(keyFor(correct));
    const result = await run(`INSERT INTO answer_rounds(round,correct) VALUES(?,?)
      ON CONFLICT(round) DO UPDATE SET correct=excluded.correct WHERE answer_rounds.draw IS NULL`,
      b.round, correct);
    check(result.changes, "Результат уже зафиксирован", 409);
    await audit("answer-key", b.round);
    return send({ ok: true });
  }
  if (post && path === "/admin/api/answer-draw") {
    check(answerRounds.includes(b.round));
    check(config.preview || phaseAt(config) > b.round, "Дождитесь окончания приёма ответов", 409);
    await db.lock("round/" + b.round);
    const item = await get("SELECT correct,draw FROM answer_rounds WHERE round=?", b.round);
    check(item?.correct, "Сначала сохраните правильный ответ");
    check(!item.draw, "Розыгрыш по этому окошку уже проведён", 409);
    check(b.correct === item.correct, "Правильный ответ изменился. Обновите список", 409);
    const entries = (await all(`SELECT id,kind,status,data FROM entries
      WHERE kind='answers' AND ${db.roundExpr}=? AND author NOT IN (SELECT author FROM blocks)
      ORDER BY id`, b.round)).map(unpack);
    const candidates = eligibleAnswers(entries, b.round, item.correct);
    check(candidates.length, "Нет верных ответов от подтверждённых участников");
    const hash = digest(answerSnapshot(b.round, item.correct, candidates));
    check(b.hash === hash, "Список участников изменился. Обновите список", 409);
    const draw = { round: b.round, correct: item.correct, candidates, hash, at: Date.now(),
      winnerIndex: randomInt(candidates.length) };
    await run("UPDATE answer_rounds SET draw=? WHERE round=?", JSON.stringify(draw), b.round);
    await audit("answer-draw", b.round);
    return send(summarizeDraw(draw));
  }
  if (!post && /^\/admin\/api\/answer-draw\/(8|9|10|11)$/.test(path)) {
    const row = await get("SELECT draw FROM answer_rounds WHERE round=?", Number(path.split("/").at(-1)));
    check(row?.draw, "Розыгрыш ещё не проведён", 404);
    return send(JSON.parse(row.draw));
  }
  if (!post && /^\/admin\/media\/\d+$/.test(path)) {
    const row = await get("SELECT file,mime,data FROM entries WHERE id=?", Number(path.split("/").pop()));
    check(row, "Файл не найден", 404);
    const fixture = JSON.parse(row.data).fixture;
    if (fixture === "audio")
      return send(readFileSync(join(root, "../assets/snd/v1.mp3")), "audio/mpeg");
    if (fixture === "card")
      return send(readFileSync(join(root, "../assets/img/p13/radio.webp")), "image/webp");
    check(row.file, "Файл не найден", 404);
    return send(row.file, row.mime);
  }
  if (post && path === "/admin/api/chat-mode") {
    check(b.mode === "paused" || chatIntervals.includes(b.mode), "Выберите режим чата");
    const current = await get("SELECT rev,data FROM settings WHERE id=1" + db.forUpdate);
    check(current.rev === b.version, "Режим уже изменился. Проверьте настройки чата", 409);
    const latest = JSON.parse(current.data);
    latest.chatMode = b.mode;
    await run("UPDATE settings SET rev=rev+1,data=? WHERE id=1", JSON.stringify(latest));
    await audit("chat-mode-" + b.mode);
    return send({ version: current.rev + 1, mode: b.mode });
  }
  if (post && path === "/admin/api/open-final") {
    const current = await get("SELECT rev,data FROM settings WHERE id=1" + db.forUpdate);
    const latest = JSON.parse(current.data);
    if (latest.final === true) return send({ ok: true, version: current.rev });
    const changed = await run("UPDATE settings SET rev=rev+1,data=? WHERE id=1 AND rev=?",
      JSON.stringify({ ...latest, final: true }), current.rev);
    check(changed.changes, "Настройки уже изменились. Повторите открытие", 409);
    await audit("open-final");
    return send({ ok: true, version: current.rev + 1 });
  }
  if (post && ["/admin/api/settings", "/admin/api/foreign-city"].includes(path)) {
    const current = await get("SELECT rev,data FROM settings WHERE id=1" + db.forUpdate);
    check(b.version === current.rev, "Настройки уже изменились. Откройте раздел заново", 409);
    const latest = JSON.parse(current.data);
    const foreignCities = latest.foreignCities ?? [];
    let next;
    if (path === "/admin/api/foreign-city") {
      const name = string(b.name, 80, 1).replace(/\s+/gu, " ");
      const country = string(b.country, 80, 1).replace(/\s+/gu, " ");
      check([name, country].every((label) => /\p{L}/u.test(label) && !/\p{C}/u.test(label)),
        "Проверьте название города и страны");
      const matches = (city, place) => keyFor(city) === keyFor(name) && keyFor(place) === keyFor(country);
      check(!foreignCities.some(([city, place]) => matches(city, place)) &&
        !profileCities.some((city) => city.region?.district === "" && matches(city.name, city.region.fullname)),
        "Такой город уже есть в списке", 409);
      next = { ...latest, foreignCities: [...foreignCities, [name, country]] };
    } else {
      next = { ...configOf(b.config), chatMode: latest.chatMode ?? 0, final: latest.final === true, foreignCities, cardIntakePaused: latest.cardIntakePaused === true,
        cardAdminAfterLive: latest.cardAdminAfterLive === true,
        cardProvider: latest.cardProvider, cardProcessing: cardProcessingSettings(latest.cardProcessing) };
    }
    const changed = await run("UPDATE settings SET rev=rev+1,data=? WHERE id=1 AND rev=?", JSON.stringify(next), current.rev);
    check(changed.changes, "Настройки уже изменились", 409);
    await audit(path === "/admin/api/foreign-city" ? "foreign-city" : "settings");
    return send({ ok: true });
  }
  if (post && path === "/admin/api/message") {
    check(config.chat, "Включите чат в настройках");
    const text = string(b.text, 300, 1);
    const problem = chatProfanityError(text);
    check(!problem, problem, 422);
    const id = await insert({
      kind: "chat",
      name: chatModerator,
      text,
      host: true,
      author: "studio",
      created: Date.now(),
      status: "approved",
    });
    await audit("message", id);
    return send({ id });
  }
  if (post && path === "/admin/api/edit") {
    check(Number.isSafeInteger(b.id));
    if (b.action === "block") {
      const owner = await get("SELECT author FROM entries WHERE id=?", b.id);
      if (owner) await db.lock("author/" + owner.author);
    }
    const x = await get("SELECT * FROM entries WHERE id=?" + db.forUpdate, b.id);
    check(x && x.rev === b.rev, "Заявка уже изменилась. Обновите список", 409);
    const data = JSON.parse(x.data);
    if (b.action === "block") {
      check(!data.host && typeof b.blocked === "boolean");
      const block = x.kind === "chat" ? chatBlockKey(x.author) : x.author;
      if (b.blocked) await run("INSERT INTO blocks VALUES(?) ON CONFLICT DO NOTHING", block);
      else await run("DELETE FROM blocks WHERE author=?", block);
      await run("UPDATE entries SET rev=rev+1 WHERE author=?" + (x.kind === "chat" ? " AND kind='chat'" : ""), x.author);
    } else {
      let status = x.status;
      if (b.action === "status") {
        check(
          ["approved", "rejected", "pending"].includes(b.status) ||
            (onAir.includes(x.kind) && b.status === "aired"),
        );
        check(
          !(x.kind === "greetings" && !data.consent && b.status === "aired"),
          "Автор не разрешил передачу в эфир",
        );
        status = b.status;
      } else if (b.action === "track") {
        check(x.kind === "tracks" && regions.includes(b.region));
        data.original ??= data.text;
        data.text = string(b.text, 160, 2);
        data.region = b.region;
      } else {
        check(x.kind === "stories" && ["interesting", "selected"].includes(b.action));
        if (b.action === "selected" && !data.selected)
          check(data.consent === true, "Автор не разрешил озвучить историю в эфире");
        data[b.action] = !data[b.action];
      }
      await run(
        "UPDATE entries SET data=?,status=?,rev=rev+1 WHERE id=?",
        JSON.stringify(data),
        status,
        x.id,
      );
    }
    await audit(b.action === "status" ? b.status : b.action, x.id);
    return send({ ok: true });
  }
  return send({ error: "Страница не найдена" }, undefined, 404);
}
