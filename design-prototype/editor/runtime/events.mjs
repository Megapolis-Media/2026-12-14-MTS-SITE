import { unpack } from "./common.mjs";

// Project only display fields. Moderation data, contacts, files and credentials stay in SQL.
export async function publishChanges(db, { path, b, config }, result) {
  if (result.replay || result.code >= 300) return;
  if (path === "/admin/api/chat-mode") {
    await db.emit("public", { type: "chatMode", mode: result.content.mode });
    await db.emit("admin", { type: "chatRevision", ...result.content });
    return;
  }
  let changed;
  if (path.startsWith("/admin/api/documents/")) {
    const documents = (await db.all("SELECT kind FROM site_documents")).map((row) => row.kind);
    await db.emit("public", { type: "documents", documents });
  } else if (["/admin/api/settings", "/admin/api/foreign-city", "/admin/api/card-intake", "/admin/api/card-processing", "/admin/api/open-final"].includes(path)) {
    const { domains, allowed, ...visible } = b.config ?? config;
    if (domains !== config.domains || allowed !== config.allowed || visible.chat !== config.chat) {
      await db.emit("revalidate", {});
    } else {
      const current = JSON.parse((await db.get("SELECT data FROM settings WHERE id=1")).data);
      delete current.allowed;
      delete current.domains;
      delete current.cardProvider;
      delete current.cardAdminAfterLive;
      await db.emit("public", { type: "config", config: current });
    }
  } else if (["/local/entry", "/admin/api/message", "/admin/api/edit"].includes(path)) {
    const id = result.content.id ?? b.id;
    if (path !== "/admin/api/edit" || b.action !== "block") changed = id;
    const item = unpack(await db.get("SELECT id,kind,status,author,data FROM entries WHERE id=?", id));
    if (b.action === "block" && path === "/admin/api/edit") {
      await db.emit("user:" + item.author, { type: item.kind === "chat" ? "chatBlocked" : "blocked", blocked: b.blocked });
    } else if (item.kind === "chat") {
      if (item.status === "approved" && !item.sample && config.chat) {
        await db.emit("participants", { type: "chat", id, _author: item.author,
          text: item.text, created: item.created, host: !!item.host,
          name: item.host ? item.name : item.name.split(" ")[0] });
      } else if (path === "/admin/api/edit") {
        await db.emit("participants", { type: "hideChat", id });
      }
    } else if (item.kind === "answers" && path === "/local/entry") {
      // Only the author needs the new answer. Never broadcast contact or draw fields.
      const { kind, status, text, round, created } = item;
      await db.emit("user:" + item.author, { type: "mine", answer: { id, kind, status, text, round, created } });
    } else {
      await db.emit("user:" + item.author, { type: "mine" });
      if (item.kind === "stories" && path === "/admin/api/edit" && !item.sample) {
        if (item.status !== "approved") await db.emit("public", { type: "hideStory", id });
        else {
          const count = await db.get("SELECT COUNT(*) AS n FROM story_likes WHERE story=?", id);
          const byline = [item.name, item.city].filter(Boolean).join(" · ");
          await db.emit("public", { type: "story", id, byline,
            text: item.text, count: Number(count.n), category: item.category });
        }
      }
    }
  } else if (!["/admin/api/answer-key", "/admin/api/answer-draw", "/admin/api/user-role"].includes(path)) return;
  await db.emit("admin", { type: "update", id: changed });
}
