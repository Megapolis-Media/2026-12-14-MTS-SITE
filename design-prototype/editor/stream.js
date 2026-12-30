import { storyLeaderLimit } from "./shared.mjs";

// Retry a lost HTTP acknowledgement with exactly the same id and body.
export async function command(url, data, signal, interactionId) {
  const pdf = typeof File !== "undefined" && data instanceof File;
  const reliable = pdf || /\/(profile-city|entry|story-like|event|map-vote|account-register|account-resend|account-recover|account-invite|message|chat-mode|edit|settings|foreign-city|answer-key|answer-draw|user-role|user-reset-advent|user-reset-card-limit|card-generation|card-admin-generation|card-intake|card-processing|card-provider|card-delete|card-hide)$/.test(url);
  const headers = pdf ? { "Content-Type": "application/pdf", "X-Document-Name": encodeURIComponent(data.name) }
    : { "Content-Type": "application/json" };
  if (reliable) headers["Idempotency-Key"] = crypto.randomUUID();
  if (interactionId) headers["X-Interaction-ID"] = interactionId;
  const options = { method: "POST", headers, body: pdf ? data : JSON.stringify(data) };
  const send = () => fetch(url, { ...options, signal: signal ?? AbortSignal.timeout(15000) });
  try {
    return await send();
  } catch (error) {
    if (!reliable || signal?.aborted) throw error;
    return send();
  }
}

// Each connection starts from the same transactional snapshot as its cursor.
export function watch(path, load, apply, onError) {
  let socket, timer, deadline, stream, failures = 0, closed = false, loading;
  const clear = () => {
    clearTimeout(deadline);
    clearTimeout(timer);
    const old = socket;
    socket = null;
    old?.close();
  };
  function retry(snapshot) {
    if (closed) return;
    clear();
    const delay = Math.min(30000, 500 * 2 ** Math.min(failures++, 6));
    timer = setTimeout(snapshot || failures >= 4 ? refresh : connect, delay * (0.5 + Math.random()));
  }
  function connect() {
    if (closed) return;
    clear();
    if (!stream) return retry(true);
    const url = new URL(path, location.href);
    url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
    url.search = new URLSearchParams(stream);
    let ws;
    try {
      ws = socket = new WebSocket(url);
    } catch { return retry(true); }
    deadline = setTimeout(() => retry(false), 12000);
    ws.onclose = () => {
      if (socket === ws) retry(false);
    };
    ws.onmessage = ({ data }) => {
      if (socket !== ws) return;
      clearTimeout(deadline);
      try {
        const batch = JSON.parse(data);
        if (batch.type !== "batch") return retry(true);
        failures = 0;
        if (batch.cursor < stream.cursor) return;
        if (batch.events.length && apply(batch.events)) {
          clear();
          timer = setTimeout(refresh, 150 + Math.random() * 350);
          return;
        }
        stream.cursor = batch.cursor;
      } catch { retry(true); }
    };
  }
  async function refresh() {
    if (closed) return;
    if (loading) return loading;
    clear();
    loading = load().then((next) => {
      stream = next;
      if (!closed) connect();
    }).catch((error) => {
      if (!closed) { onError(error); retry(true); }
    }).finally(() => { loading = null; });
    return loading;
  }
  const resume = () => { if (!socket || socket.readyState > 1) refresh(); };
  window.addEventListener("online", resume);
  window.addEventListener("pageshow", resume);
  refresh();
  return {
    refresh,
    close() {
      closed = true;
      clear();
      window.removeEventListener("online", resume);
      window.removeEventListener("pageshow", resume);
    },
  };
}

export function updateSnapshot(snapshot, events) {
  for (const event of events) {
    if (event.type === "mine") {
      if (!event.answer) return true;
      if (!snapshot.mine.some(item => item.id === event.answer.id)) {
        snapshot.mine.unshift(event.answer);
        snapshot.mine.sort((a, b) => b.id - a.id);
      }
    }
    if (event.type === "documents") snapshot.documents = event.documents;
    if (event.type === "chatMode") snapshot.config = { ...snapshot.config, chatMode: event.mode };
    if (event.type === "config") snapshot.config = event.config;
    if (event.type === "blocked") snapshot.blocked = event.blocked;
    if (event.type === "chatBlocked") snapshot.chatBlocked = event.blocked;
    if (event.type === "phase") snapshot.phase = event.phase;
    if (event.type === "chat" || event.type === "hideChat") {
      snapshot.chat = snapshot.chat.filter((item) => item.id !== event.id);
      if (event.type === "chat") {
        if (event.mine) snapshot.chatSentAt = Math.max(snapshot.chatSentAt || 0, event.created);
        snapshot.chat.push({ ...event, status: "approved" });
        snapshot.chat.sort((a, b) => a.id - b.id);
        snapshot.chat = snapshot.chat.slice(-100);
      }
    }
    if (["story", "hideStory", "likes"].includes(event.type)) {
      const row = snapshot.stories.find((r) => r[3] === event.id);
      snapshot.stories = snapshot.stories.filter((r) => r !== row);
      if (event.type === "hideStory" && row?.[5]) (snapshot.hiddenLikes ??= new Set()).add(event.id);
      if (event.type === "story") snapshot.stories.push([
        event.byline, event.text, event.count, event.id, event.category, row?.[5] ?? Boolean(snapshot.hiddenLikes?.delete(event.id)),
      ]);
      if (event.type === "likes" && row) snapshot.stories.push([
        row[0], row[1], event.count, row[3], row[4], event.liked ?? row[5],
      ]);
      snapshot.stories.sort((a, b) => b[2] - a[2] || b[3] - a[3]);
    }
  }
  return false;
}

// A single changed row can move other stories into or out of the category leaders.
export function rankStories(rows) {
  const ranks = new Map(), positions = new Map();
  const candidates = rows.filter(r => r.kind === "stories" && !r.sample && r.status === "approved" && r.likes > 0);
  for (const story of candidates.sort((a, b) => b.likes - a.likes || b.id - a.id)) {
    const next = (positions.get(story.category) ?? 0) + 1;
    positions.set(story.category, next);
    if (next <= storyLeaderLimit) ranks.set(story.id, next);
  }
  return rows.map(row => row.kind === "stories" && row.storyRank !== ranks.get(row.id)
    ? { ...row, storyRank: ranks.get(row.id) } : row);
}
