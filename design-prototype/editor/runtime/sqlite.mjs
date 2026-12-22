// Single-user local preview. The server runtime uses PostgreSQL.
import { DatabaseSync } from "node:sqlite";
import { mkdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { examples } from "../fixtures.mjs";
import { defaults } from "../shared.mjs";
import { check, digest } from "./common.mjs";
import { participantAuthor } from "./auth.mjs";
import { foldUserSearch } from "./user-search.mjs";

export function sqliteStore(folder, publicOrigin) {
  mkdirSync(folder, { recursive: true, mode: 0o700 });
  check((statSync(folder).mode & 0o077) === 0, "Нужна личная папка для базы");
  const db = new DatabaseSync(join(folder, "radio.sqlite"));
  db.function("participant_author", { deterministic: true }, participantAuthor);
  db.function("user_search_fold", { deterministic: true }, foldUserSearch);
  db.exec(`PRAGMA journal_mode=WAL; PRAGMA busy_timeout=2000;
 CREATE TABLE IF NOT EXISTS admin(id INTEGER PRIMARY KEY CHECK(id=1), login TEXT NOT NULL,salt TEXT NOT NULL,hash BLOB NOT NULL);
 CREATE TABLE IF NOT EXISTS sessions(hash TEXT PRIMARY KEY, expires INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS participant_codes(visitor TEXT PRIMARY KEY, code TEXT NOT NULL, profile TEXT NOT NULL, expires INTEGER NOT NULL, attempts INTEGER NOT NULL DEFAULT 0);
 CREATE TABLE IF NOT EXISTS participant_sessions(hash TEXT PRIMARY KEY, profile TEXT NOT NULL, expires INTEGER NOT NULL);
 CREATE INDEX IF NOT EXISTS participant_sessions_email ON participant_sessions(lower(json_extract(profile,'$.email')));
 CREATE TABLE IF NOT EXISTS participant_accounts(
   email TEXT PRIMARY KEY, profile TEXT NOT NULL, password_salt TEXT, password_hash TEXT,
   consent_version TEXT, consent_at INTEGER, registered_at INTEGER, CHECK ((password_salt IS NULL) = (password_hash IS NULL))
 );
 CREATE TABLE IF NOT EXISTS participant_admins(
   email TEXT PRIMARY KEY REFERENCES participant_accounts(email) ON DELETE CASCADE,
   granted_by TEXT NOT NULL REFERENCES participant_accounts(email), CHECK (email <> granted_by)
 );
 CREATE TABLE IF NOT EXISTS participant_auth_actions(
   hash TEXT PRIMARY KEY, email TEXT NOT NULL, purpose TEXT NOT NULL CHECK (purpose IN ('register','quick','reset')),
   data TEXT, expires INTEGER NOT NULL, UNIQUE(email,purpose), CHECK ((purpose='register') = (data IS NOT NULL))
 );
 CREATE INDEX IF NOT EXISTS participant_auth_expiry ON participant_auth_actions(expires);
 CREATE TABLE IF NOT EXISTS participant_cities(email TEXT PRIMARY KEY, city INTEGER NOT NULL);
 CREATE TABLE IF NOT EXISTS site_documents(kind TEXT PRIMARY KEY, name TEXT NOT NULL, file BLOB NOT NULL);
 CREATE TABLE IF NOT EXISTS answer_rounds(round INTEGER PRIMARY KEY, correct TEXT NOT NULL, draw TEXT);
 CREATE TABLE IF NOT EXISTS entries(id INTEGER PRIMARY KEY,kind TEXT,author TEXT,status TEXT,data TEXT,rev INTEGER DEFAULT 0,file BLOB,mime TEXT);
 CREATE INDEX IF NOT EXISTS owner ON entries(author,kind);
 CREATE TABLE IF NOT EXISTS story_likes(story INTEGER NOT NULL REFERENCES entries(id) ON DELETE CASCADE,author TEXT NOT NULL,PRIMARY KEY(story,author));
 CREATE TABLE IF NOT EXISTS blocks(author TEXT PRIMARY KEY);
 CREATE TABLE IF NOT EXISTS events(author TEXT, name TEXT, value TEXT, created INTEGER);
 CREATE TABLE IF NOT EXISTS map_votes(author TEXT PRIMARY KEY, city INTEGER NOT NULL, region INTEGER NOT NULL, fx INTEGER NOT NULL, created INTEGER);
 CREATE TABLE IF NOT EXISTS settings(id INTEGER PRIMARY KEY, data TEXT,rev INTEGER DEFAULT 0);
 CREATE TABLE IF NOT EXISTS log(at INTEGER, action TEXT, target INTEGER);`);
  const run = (q, ...a) => db.prepare(q).run(...a),
    get = (q, ...a) => db.prepare(q).get(...a),
    all = (q, ...a) => db.prepare(q).all(...a);
  const insert = ({ kind, author, status, file = null, mime = null, ...data }) =>
    Number(
      run(
        "INSERT INTO entries(kind,author,status,data,file,mime) VALUES(?,?,?,?,?,?)",
        kind,
        author,
        status,
        JSON.stringify(data),
        file,
        mime,
      ).lastInsertRowid,
    );
  if (!all("PRAGMA table_info(site_documents)").some(({ name }) => name === "revision"))
    db.exec("ALTER TABLE site_documents ADD COLUMN revision TEXT NOT NULL DEFAULT ''");
  if (!all("PRAGMA table_info(participant_accounts)").some(({ name }) => name === "registered_at"))
    db.exec("ALTER TABLE participant_accounts ADD COLUMN registered_at INTEGER");
  if (!all("PRAGMA table_info(map_votes)").some(({ name }) => name === "created"))
    db.exec("ALTER TABLE map_votes ADD COLUMN created INTEGER");
  for (const { kind, file } of all("SELECT kind,file FROM site_documents WHERE revision=''")) {
    run("UPDATE site_documents SET revision=? WHERE kind=?", digest(file), kind);
  }
  db.exec(`INSERT OR IGNORE INTO participant_accounts(email,profile)
    SELECT lower(json_extract(profile,'$.email')),profile FROM participant_sessions
    WHERE json_extract(profile,'$.verified')=1 AND json_extract(profile,'$.email') LIKE '%@%'
    ORDER BY expires DESC,hash`);
  if (!get("SELECT id FROM settings")) {
    db.exec("BEGIN IMMEDIATE");
    run("INSERT INTO settings(id,data) VALUES(1,?)", JSON.stringify(defaults));
    if (!publicOrigin) examples(insert);
    db.exec("COMMIT");
  }
  const limits = new Map();
  function rate(key, max, interval) {
    const now = Date.now();
    if (!limits.has(key) || limits.get(key).end <= now) limits.set(key, { end: now + interval, hits: 0 });
    const bucket = limits.get(key);
    if (++bucket.hits > max) throw Object.assign(Error("Слишком много попыток. Попробуйте позже"),
      { http: 429, retryAfter: Math.ceil((bucket.end - now) / 1000) });
  }
  function mailRate(address, device) {
    const now = Date.now();
    const budgets = [
      [`mail-cooldown/${address}`, 1, 60000],
      [`mail-address/${address}`, 5, 3600000],
      [`mail-device/${device}`, 5, 3600000],
    ].map(([key, max, interval]) => {
      const current = limits.get(key);
      return { key, max, bucket: current?.end > now ? current : { end: now + interval, hits: 0 } };
    });
    const wait = Math.max(0, ...budgets.map(({ max, bucket }) => bucket.hits >= max ? bucket.end - now : 0));
    if (wait) return Math.ceil(wait / 1000);
    for (const { key, bucket } of budgets) limits.set(key, { ...bucket, hits: bucket.hits + 1 });
    return 0;
  }
  let tail = Promise.resolve();
  return {
    close: () => db.close(),
    ready: () => get("SELECT id FROM settings WHERE id=1"),
    transaction(_read, fn) {
      // A single SQLite connection may never interleave two async handlers.
      const result = tail.then(async () => {
        db.exec("BEGIN IMMEDIATE");
        try {
          const value = await fn({
            get, run, all, insert, rate, mailRate, lock: () => {}, forget: (key) => limits.delete(key),
            sessionEmail: "lower(json_extract(profile,'$.email'))",
            sampleExpr: (column) => "COALESCE(json_extract(" + column + ",'$.sample'),0)=0",
            roundExpr: "json_extract(data,'$.round')",
            forUpdate: "",
          });
          db.exec("COMMIT");
          return value;
        } catch (error) {
          db.exec("ROLLBACK");
          throw error;
        }
      });
      tail = result.catch(() => {});
      return result;
    },
  };
}
